'use strict';
/**
 * The LLM side of TableTalk: one OpenAI-compatible chat completions client,
 * plus a deterministic mock provider so the whole call flow can be tested
 * and demoed with no API key and no network.
 *
 * `chat()` always returns the assistant message object:
 *   { role: 'assistant', content: string | null, tool_calls?: [...] }
 */
const { normalizeDate, normalizeTime } = require('./tools');

const WORD_NUMBERS = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
};

function parsePartySize(text) {
  const num = (raw) => {
    const lower = raw.toLowerCase();
    return WORD_NUMBERS[lower] || parseInt(raw, 10);
  };
  let m = text.match(/table for (\d+|one|two|three|four|five|six|seven|eight|nine|ten)/i);
  if (m) return num(m[1]);
  m = text.match(/(\d+|one|two|three|four|five|six|seven|eight|nine|ten)\s*(people|guests|persons|seats|top)/i);
  if (m) return num(m[1]);
  return 2;
}

function parseTime(text) {
  const m = text.match(/(\d{1,2})(?::(\d{2}))?\s*(am|pm)/i) || text.match(/(\d{1,2}):(\d{2})/);
  if (!m) return '19:00';
  return normalizeTime(`${m[1]}${m[2] ? ':' + m[2] : ''}${m[3] ? ' ' + m[3] : ''}`) || '19:00';
}

function parseName(text) {
  const m = text.match(/(?:my name is|i'm|this is|name's)\s+([A-Za-z]+)/i);
  return m ? m[1] : 'Guest';
}

/**
 * Deterministic stand-in for a real model. It follows the same tool
 * sequence a good model would: check availability -> book -> confirm.
 * Shared by the in-process mock provider and the mock HTTP server in tests/.
 */
function mockChat(messages, tools, ctx) {
  const userMessages = messages.filter((m) => m.role === 'user');
  const lastUser = (userMessages[userMessages.length - 1] || {}).content || '';
  const text = lastUser.toLowerCase();
  const toolResults = messages.filter((m) => m.role === 'tool');
  const lastTool = toolResults[toolResults.length - 1];
  let lastToolJson = null;
  try {
    lastToolJson = lastTool ? JSON.parse(lastTool.content) : null;
  } catch {
    lastToolJson = null;
  }

  const toolCall = (name, args) => ({
    role: 'assistant',
    content: null,
    tool_calls: [
      { id: `call_mock_${Date.now()}`, type: 'function', function: { name, arguments: JSON.stringify(args) } },
    ],
  });
  const say = (content) => ({ role: 'assistant', content, tool_calls: undefined });

  // After a successful availability check, book the table.
  if (lastToolJson && lastToolJson.available === true && lastToolJson.table) {
    const party = parsePartySize(text);
    return toolCall('create_reservation', {
      name: parseName(lastUser),
      phone: ctx.callerPhone,
      date: lastToolJson.date || ctx.today,
      time: lastToolJson.time || '19:00',
      party_size: party,
    });
  }
  // Availability check said no: ask about alternatives or the waitlist.
  if (lastToolJson && lastToolJson.available === false) {
    const alts = (lastToolJson.alternatives || []).map((a) => a.time).join(', ');
    return say(
      alts
        ? `That time is fully booked, but I do have ${alts} open. Would one of those work, or shall I put you on the waitlist and call you back if a table frees up?`
        : `That time is fully booked. Shall I put you on the waitlist and call you back if a table frees up?`
    );
  }
  // After a find_reservation that returned a booking, cancel it.
  if (lastToolJson && lastToolJson.reservation && /cancel/i.test(text)) {
    return toolCall('cancel_reservation', { code: lastToolJson.reservation.code });
  }
  if (lastToolJson && lastToolJson.reservations && /cancel/i.test(text)) {
    const first = lastToolJson.reservations[0];
    if (first) return toolCall('cancel_reservation', { code: first.code });
  }
  if (lastToolJson && lastToolJson.ok === false && /cancel/i.test(text)) {
    return say('I could not find a reservation under that number. Could you give me the confirmation code from your text message?');
  }
  if (lastToolJson && lastToolJson.reservation && lastToolJson.reservation.status === 'cancelled') {
    return say(`Done — your reservation ${lastToolJson.reservation.code} is cancelled. Is there anything else I can do?`);
  }
  // After a successful booking, confirm it out loud.
  if (lastToolJson && lastToolJson.reservation && lastToolJson.reservation.status === 'confirmed') {
    const r = lastToolJson.reservation;
    return say(
      `You're all set, ${r.name} — table for ${r.party_size} on ${r.date} at ${r.time}, confirmation code ${r.code}. Is there anything else I can help with?`
    );
  }
  if (lastToolJson && lastToolJson.waitlist) {
    return say(`You're on the waitlist for ${lastToolJson.waitlist.party_size} on ${lastToolJson.waitlist.date} at ${lastToolJson.waitlist.time}. We'll call you right away if a table frees up.`);
  }
  if (lastToolJson && lastToolJson.name && lastToolJson.hours) {
    return say(`We're open ${lastToolJson.hours}. We're at ${lastToolJson.address}. Would you like to book a table?`);
  }

  if (/\b(book|reserve|reservation|table for)\b/.test(text)) {
    const date = normalizeDate(
      /\btomorrow\b/.test(text) ? 'tomorrow' : /\btoday\b/.test(text) ? 'today' : 'tomorrow',
      ctx.timezone
    );
    const time = parseTime(text);
    return toolCall('check_availability', { date, time, party_size: parsePartySize(text) });
  }
  if (/\bcancel\b/.test(text)) {
    return toolCall('find_reservation', { phone: ctx.callerPhone });
  }
  if (/\b(hours|open|close|menu|location|address|where are you|parking)\b/.test(text)) {
    return toolCall('get_restaurant_info', {});
  }
  if (/\b(human|manager|person|someone real|staff)\b/.test(text)) {
    return toolCall('transfer_to_human', { reason: 'Caller asked for a person.' });
  }
  return say('Happy to help. Are you looking to book a table, change a reservation, or ask about the restaurant?');
}

async function realChat(config, messages, tools) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25000);
  let res;
  try {
    res = await fetch(`${config.llm.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.llm.apiKey}`,
      },
      body: JSON.stringify({
        model: config.llm.model,
        messages,
        tools,
        tool_choice: 'auto',
        temperature: 0.6,
      }),
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`LLM request failed (${res.status}): ${body.slice(0, 300)}`);
  }
  const data = await res.json();
  return data.choices[0].message;
}

/** One chat turn. Returns the assistant message (content and/or tool_calls). */
async function chat(config, messages, tools, ctx) {
  if (config.llm.provider === 'mock') {
    return mockChat(messages, tools, ctx);
  }
  return realChat(config, messages, tools);
}

module.exports = { chat, mockChat, realChat };
