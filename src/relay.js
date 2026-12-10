'use strict';
/**
 * ConversationRelay side of TableTalk: the WebSocket a live Twilio call
 * talks to. Twilio streams the caller's speech as `prompt` messages;
 * we answer with `text` messages that Twilio speaks back.
 *
 * Message flow (Twilio -> us): setup, prompt, interrupt, dtmf, error, call_ended
 * Message flow (us -> Twilio): text, end
 */
const { WebSocketServer } = require('ws');
const { chat } = require('./llm');
const { buildSystemPrompt } = require('./prompt');
const { todayInTz } = require('./db');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function splitSentences(text) {
  const safe = text.replace(/\ba\.m\./gi, 'AM').replace(/\bp\.m\./gi, 'PM');
  return safe
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function attachRelay(httpServer, { config, db, sessions, executor, sendSms }) {
  const wss = new WebSocketServer({ server: httpServer, path: '/relay' });

  wss.on('connection', (ws) => {
    let session = null;

    ws.on('message', async (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      try {
        await handleMessage(ws, msg);
      } catch (err) {
        console.error('[relay] handler error:', err);
      }
    });

    ws.on('close', () => {
      if (session && !session.ended) {
        session.ended = true;
        db.logCallEnd(session.callSid, 'disconnected');
      }
    });

    ws.on('error', (err) => console.error('[relay] ws error:', err.message));

    async function handleMessage(ws, msg) {
      switch (msg.type) {
        case 'setup': {
          const today = todayInTz(config.restaurant.timezone);
          session = {
            callSid: msg.callSid || '',
            from: msg.from || '',
            to: msg.to || '',
            context: (msg.customParameters && msg.customParameters.context) || '',
            history: [
              { role: 'system', content: buildSystemPrompt(config.restaurant, today) },
              {
                role: 'system',
                content: `Caller phone: ${msg.from || 'unknown'}. Today is ${today}. The caller's number is the default phone number for bookings unless they give another.`,
              },
            ],
            generation: 0,
            transferRequested: false,
            ended: false,
            ctx: {
              callerPhone: msg.from || '',
              today,
              timezone: config.restaurant.timezone,
            },
          };
          if (session.context === 'waitlist') {
            session.history.push({
              role: 'system',
              content:
                'This is a callback to a guest on the waitlist. Greet them, say a table just freed up, and book it for them if they still want it.',
            });
          }
          sessions.set(session.callSid, session);
          db.logCallStart(session.callSid, session.from);
          console.log(`[relay] setup call ${session.callSid} from ${session.from}`);
          break;
        }
        case 'prompt': {
          if (!session || session.ended) return;
          const userText = (msg.voicePrompt || '').trim();
          if (!userText) return;
          console.log(`[relay] caller: ${userText}`);
          session.history.push({ role: 'user', content: userText });
          await runTurn(ws, session);
          break;
        }
        case 'interrupt': {
          if (session) {
            session.generation += 1;
            console.log('[relay] caller interrupted the agent');
          }
          break;
        }
        case 'dtmf':
          console.log(`[relay] dtmf: ${msg.digit}`);
          break;
        case 'error':
          console.error('[relay] twilio error:', msg.description || msg);
          break;
        case 'call_ended': {
          if (session) {
            session.ended = true;
            db.logCallEnd(session.callSid, 'completed');
            sessions.delete(session.callSid);
          }
          break;
        }
        default:
          console.log('[relay] unknown message type:', msg.type);
      }
    }

    async function runTurn(ws, session) {
      const myGeneration = session.generation;
      let rounds = 0;
      while (rounds < 5) {
        rounds += 1;
        let reply;
        try {
          reply = await chat(config, session.history, executor.definitions, session.ctx);
        } catch (err) {
          console.error('[relay] llm error:', err.message);
          session.history.push({
            role: 'assistant',
            content: 'I had a little trouble on my end and offered to take a message.',
          });
          await sendText(
            ws,
            session,
            "I'm sorry, I'm having a little trouble on my end. May I take a message for the manager? They'll call you right back.",
            myGeneration
          );
          return;
        }

        if (reply.tool_calls && reply.tool_calls.length > 0) {
          session.history.push({
            role: 'assistant',
            content: reply.content || null,
            tool_calls: reply.tool_calls,
          });
          for (const call of reply.tool_calls) {
            let args = {};
            try {
              args = JSON.parse(call.function.arguments || '{}');
            } catch {
              args = {};
            }
            let result;
            try {
              result = await executor.execute(call.function.name, args, session.ctx);
            } catch (err) {
              result = { ok: false, reason: `Tool failed: ${err.message}` };
            }
            if (call.function.name === 'transfer_to_human' && result.transfer_available) {
              session.transferRequested = true;
            }
            session.history.push({
              role: 'tool',
              tool_call_id: call.id,
              content: JSON.stringify(result),
            });
          }
          continue;
        }

        const text = (reply.content || '').trim();
        if (text) {
          session.history.push({ role: 'assistant', content: text });
          await sendText(ws, session, text, myGeneration);
        }
        break;
      }

      if (session.transferRequested && !session.ended) {
        ws.send(JSON.stringify({ type: 'end', handoffData: JSON.stringify({ reason: 'transfer_to_human' }) }));
        session.ended = true;
        console.log('[relay] ending relay for human transfer');
      }
    }

    async function sendText(ws, session, text, generation) {
      const sentences = splitSentences(text);
      for (let i = 0; i < sentences.length; i++) {
        if (session.generation !== generation || session.ended) return;
        const last = i === sentences.length - 1;
        ws.send(JSON.stringify({ type: 'text', token: sentences[i], last }));
        if (!last) await sleep(60);
      }
    }
  });

  return wss;
}

module.exports = { attachRelay };
