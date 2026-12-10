# TableTalk architecture

## The call, end to end

```
Caller dials the Twilio number
  │  POST /voice/incoming (Twilio webhook)
  ▼
TwiML: <Connect action="/voice/after-relay">
         <ConversationRelay url="wss://<host>/relay"
           welcomeGreeting="…" voice="…" language="en-US"
           transcriptionProvider="google" ttsProvider="google" />
       </Connect>
  │  Twilio opens a WebSocket to /relay and streams speech
  ▼
src/relay.js — one session per callSid
  │  setup    → open the call log, build the conversation (system prompt
  │             + caller phone + today's date in the restaurant timezone)
  │  prompt   → append the caller's words, run the LLM turn
  │  interrupt→ bump the generation counter; in-flight speech stops
  │  dtmf     → logged (reserved for future press-1 flows)
  │  error / call_ended → close the call log
  ▼
src/llm.js — OpenAI-compatible chat completions, function calling
  │  model picks a tool (or answers directly); tool results feed back
  │  in for up to 5 rounds; the final text is spoken sentence by sentence
  │  as {type:"text", token, last} messages.
  │  Provider "mock" is a deterministic stand-in used by tests and
  │  `npm run demo`; provider "openai" is the real HTTP client.
  ▼
src/tools.js — the reservation tools (the actual product logic)
  │  check_availability / create_reservation / find_reservation /
  │  cancel_reservation / change_reservation / join_waitlist /
  │  get_restaurant_info / leave_message / transfer_to_human
  ▼
src/db.js — SQLite (Node's built-in node:sqlite, no extra service)
  tables (10: three 2-tops, four 4-tops, two 6-tops, one 8-top)
  reservations (bound to one table, 2-hour seatings, confirmation code)
  waitlist · messages · calls
  Availability = smallest fitting table with no overlapping confirmed
  booking; alternatives searched at ±30/60/90 minutes.
  ▼
src/sms.js — Twilio SMS confirmation after a booking (best-effort;
  skipped with a log line when Twilio is not configured, so local
  testing never breaks on a missing credential)
```

When the agent decides the caller needs a person, `transfer_to_human`
sets a flag; the relay sends `{type:"end"}`, Twilio POSTs to
`/voice/after-relay`, and the server returns `<Dial>` to the staff number
(or a polite goodbye when no staff line is configured).

The waitlist closes the loop: `POST /api/waitlist/:id/call` places an
outbound Twilio call to the guest. The call connects to the same relay
with `context=waitlist`, so the agent greets them as a callback and books
the freed table.

## Failure handling

- **LLM down or slow (25 s timeout):** the agent apologizes on the call
  and offers to take a message for the manager instead of hanging up.
- **SMS fails:** the booking still stands; the failure is logged and the
  agent does not mention it.
- **Caller interrupts:** the generation counter invalidates in-flight
  speech tokens, so the agent stops talking mid-sentence and listens.
- **Twilio not configured:** the server still runs; calls are simulated
  by the test harness and the dashboard works. Nothing in the call flow
  throws on a missing credential.

## What the test harness proves

`npm test` runs the real server and a mock OpenAI-compatible LLM, then
drives a full call over a real WebSocket: TwiML answer, setup, prompt,
tool calls (availability → booking), spoken confirmation, and a reservation
row in the database — plus a hours question, the after-relay goodbye, and
the dashboard. No Twilio account, no LLM key, no network.

## Deploy

One stateless Node process plus a SQLite file. `Dockerfile` (node:24-alpine)
and `docker-compose.yml` are included; Render's free tier runs it with
`npm ci --omit=dev` and `node src/server.js`. The only external
requirements are a public https URL (for the `wss://` relay URL and the
Voice webhook) and the Twilio + LLM credentials in the environment.
