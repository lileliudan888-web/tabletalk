'use strict';
/**
 * End-to-end test for TableTalk. No Twilio account, no LLM key, no network.
 * It starts the mock LLM server and the real app, then drives a full call:
 *   TwiML answer -> ConversationRelay WebSocket -> booking -> reservation in DB.
 *
 * Run: npm test
 * Exit code 0 = all checks passed.
 */
process.env.DB_PATH = ':memory:';
process.env.PORT = '3100';
process.env.LLM_PROVIDER = 'openai'; // exercise the real HTTP client path
process.env.LLM_BASE_URL = 'http://127.0.0.1:3101/v1';
process.env.LLM_API_KEY = 'test-key';
process.env.LLM_MODEL = 'mock';
process.env.RESTAURANT_TIMEZONE = 'America/New_York';
delete process.env.TWILIO_ACCOUNT_SID;
delete process.env.TWILIO_AUTH_TOKEN;
delete process.env.TWILIO_PHONE_NUMBER;

const WebSocket = require('ws');
const { startMockLlm } = require('./mock-llm-server');
const { createServer } = require('../src/server');
const { todayInTz, addDays } = require('../src/db');

const BASE = 'http://127.0.0.1:3100';
const results = [];

function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail: detail || '' });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

function waitForText(ws, timeoutMs) {
  return new Promise((resolve, reject) => {
    const texts = [];
    const timer = setTimeout(() => reject(new Error(`timed out waiting for final text (got: ${texts.join(' | ')})`)), timeoutMs);
    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (msg.type === 'text') {
        texts.push(msg.token);
        if (msg.last) {
          clearTimeout(timer);
          resolve(texts.join(' '));
        }
      }
    });
    ws.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function runCallFlow({ callSid, from, promptText }) {
  const ws = new WebSocket('ws://127.0.0.1:3100/relay');
  await new Promise((resolve, reject) => {
    ws.on('open', resolve);
    ws.on('error', reject);
  });
  const finalText = waitForText(ws, 15000);
  ws.send(JSON.stringify({ type: 'setup', sessionId: `sess-${callSid}`, callSid, from, to: '+15557654321', customParameters: {} }));
  await new Promise((r) => setTimeout(r, 150));
  ws.send(JSON.stringify({ type: 'prompt', voicePrompt: promptText }));
  const text = await finalText;
  ws.close();
  return text;
}

async function main() {
  const mock = await startMockLlm(3101);
  const { server, db } = createServer();
  await new Promise((resolve) => server.listen(3100, '127.0.0.1', resolve));

  const tomorrow = addDays(todayInTz('America/New_York'), 1);

  try {
    // 1. Health
    const health = await fetch(`${BASE}/health`).then((r) => r.json());
    check('health endpoint', health.status === 'ok', JSON.stringify(health));

    // 2. Landing page
    const landing = await fetch(`${BASE}/`).then((r) => r.text());
    check('landing page', landing.includes('TableTalk'), 'contains restaurant name');

    // 3. Table map seeded
    const tables = await fetch(`${BASE}/api/tables`).then((r) => r.json());
    check('table map seeded', tables.tables.length === 10, `${tables.tables.length} tables`);

    // 4. Party of 9 does not fit any table
    const big = await fetch(`${BASE}/api/availability?date=${tomorrow}&time=19:00&party_size=9`).then((r) => r.json());
    check('party of 9 rejected', big.available === false, big.reason || '');

    // 5. A normal slot is free
    const free = await fetch(`${BASE}/api/availability?date=${tomorrow}&time=19:00&party_size=4`).then((r) => r.json());
    check('7pm tomorrow free for 4', free.available === true && free.table === 'T4', `table ${free.table}`);

    // 6. Incoming-call TwiML answers with ConversationRelay
    const twiml = await fetch(`${BASE}/voice/incoming`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ CallSid: 'CA_TEST_1', From: '+15551234567', To: '+15557654321' }),
    }).then((r) => r.text());
    check(
      'incoming TwiML has ConversationRelay',
      twiml.includes('<ConversationRelay') && twiml.includes('/relay') && twiml.includes('welcomeGreeting'),
      twiml.slice(0, 120).replace(/\n/g, ' ')
    );

    // 7. Full call flow: book a table for four tomorrow at 7pm
    const said = await runCallFlow({
      callSid: 'CA_TEST_1',
      from: '+15551234567',
      promptText: "Hi, I'd like to book a table for four tomorrow at 7pm. My name is Alex.",
    });
    check('agent confirms the booking out loud', /all set/i.test(said) && /Alex/.test(said), said);

    // 8. The reservation is actually in the database
    const booked = await fetch(`${BASE}/api/reservations?date=${tomorrow}`).then((r) => r.json());
    const alex = booked.reservations.find((x) => x.name === 'Alex');
    check(
      'reservation stored',
      !!alex && alex.party_size === 4 && alex.time === '19:00' && alex.status === 'confirmed',
      alex ? `${alex.name} party of ${alex.party_size} at ${alex.time}, table ${alex.table}, code ${alex.code}` : 'no Alex reservation'
    );

    // 9. The same slot still has other tables, but a second 4-top booking takes the next table
    const free2 = await fetch(`${BASE}/api/availability?date=${tomorrow}&time=19:00&party_size=4`).then((r) => r.json());
    check('next 4-top still free', free2.available === true && free2.table === 'T5', `table ${free2.table}`);

    // 10. Hours question answered from restaurant info
    const hoursSaid = await runCallFlow({
      callSid: 'CA_TEST_2',
      from: '+15559876543',
      promptText: 'What time do you close?',
    });
    check('agent answers hours', /10:00 PM/.test(hoursSaid), hoursSaid);

    // 11. After-relay says goodbye when no transfer is requested
    const after = await fetch(`${BASE}/voice/after-relay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ CallSid: 'CA_TEST_1' }),
    }).then((r) => r.text());
    check('after-relay goodbye', after.includes('Thanks for calling'), after.slice(0, 120).replace(/\n/g, ' '));

    // 12. Dashboard renders
    const dash = await fetch(`${BASE}/dashboard`).then((r) => r.text());
    check('dashboard renders', dash.includes('Staff Dashboard') && dash.includes('Reservations'), 'staff dashboard html');
  } catch (err) {
    check('test run completed without exception', false, String((err && err.stack) || err));
  } finally {
    server.close();
    mock.close();
    db.close();
  }

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
  process.exit(failed ? 1 : 0);
}

main();
