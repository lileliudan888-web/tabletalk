# TableTalk — the AI maître d' people actually want to talk to

**Track 1: The Voice AI Agent** — Twilio Voice AI Hackathon (Devpost 31893)

TableTalk answers a restaurant's phone and does the job of a real front-of-house
host: it books tables against a real table map, changes and cancels reservations,
handles late arrivals, runs a waitlist with callbacks, texts confirmations, and
takes messages for the manager. When a caller needs a person, it hands the call
to a staff member. It is a working hotline, not a chatbot on a phone line.

> Demo status (honest): the code below is complete and tested end to end
> without a Twilio account or an LLM key. A **live phone number, a public demo
> URL, and the demo video still need a Twilio account** (free trial) and a
> free host — see [What is still missing](#what-is-still-missing).

## Why this wins

- **It does real work on a real call.** A booking completes a transaction:
  a named table is held, a confirmation code is issued, and an SMS goes out.
  Nothing is faked.
- **It handles the messy parts of hospitality**, not just the happy path:
  fully-booked times get nearest alternatives and a waitlist; late arrivals
  get a 15-minute hold; parties over 8 get a manager handoff; cancellations
  free the table for the waitlist.
- **It is built for the judging criteria**: real-time speech with barge-in
  handling (ConversationRelay), a fitting voice and graceful failure
  (Design), a specific audience with a real problem (Potential Impact), and
  a concept that goes past a standard support bot (Innovation).

## Twilio products used

| Product | What it does here |
|---|---|
| **Twilio Voice** | Receives the inbound call; the phone number is the front door. |
| **ConversationRelay** | Real-time speech-to-speech on the live call: transcription, text-to-speech, turn-taking, barge-in, DTMF. |
| **Twilio SMS** | Sends the booking confirmation text (and the code the caller needs to change or cancel). |

The LLM is bring-your-own: any OpenAI-compatible chat completions endpoint,
with function calling for the reservation tools. No Twilio-side AI product is
required.

## How it works

```
Caller ──phone──▶ Twilio Voice ──TwiML──▶ ConversationRelay
                                        │
                                        ▼ wss://…/relay
                              TableTalk server (Node.js)
                                 ├─ LLM loop (OpenAI-compatible, tool calls)
                                 ├─ tools: availability, book, change, cancel,
                                 │         waitlist, info, message, transfer
                                 ├─ SQLite: tables, reservations, waitlist
                                 ├─ Twilio SMS confirmations
                                 └─ staff dashboard at /dashboard
```

- `POST /voice/incoming` answers with TwiML that connects the call to the
  relay WebSocket.
- `src/relay.js` runs the conversation: speech in, LLM turn with tools,
  spoken reply out, sentence by sentence, stopping cleanly on barge-in.
- `src/tools.js` is the reservation logic: a real table map (10 tables,
  2–8 seats), 2-hour seatings, nearest-alternative search, waitlist.
- `POST /voice/after-relay` transfers the call to staff when the agent
  asked for a human, otherwise says goodbye.
- `POST /api/waitlist/:id/call` calls a waitlisted guest back when a table
  frees up — the agent greets them as a callback and books them in.
- `GET /dashboard` is the staff view: today's book, table map, waitlist.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the full write-up.

## Run it locally (no Twilio account, no LLM key)

```bash
npm install
npm test          # full call flow against a mock LLM — see below
npm run demo      # start with the built-in mock LLM on http://localhost:3000
```

`npm test` starts a mock OpenAI-compatible server and the real app, then
drives a complete call: TwiML answer → ConversationRelay WebSocket →
"book a table for four tomorrow at 7pm" → a reservation actually stored in
the database. 12 checks, all offline.

With a real LLM key:

```bash
cp .env.example .env   # set LLM_API_KEY (and LLM_BASE_URL / LLM_MODEL if not OpenAI)
npm start
```

## Connect a real Twilio number

1. Create a free Twilio account and get a phone number (trial credit is free).
2. Set `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_PHONE_NUMBER` in
   `.env`, and `PUBLIC_URL` to the public https URL of this app.
3. Point the number's Voice webhook at `POST {PUBLIC_URL}/voice/incoming`,
   and the Status Callback at `POST {PUBLIC_URL}/voice/status`.
4. Call the number. Try: "I'd like a table for four tomorrow at 7pm",
   "What time do you close?", "I need to cancel my booking",
   "Can I speak to a person?"

Optional: set `STAFF_PHONE` and the agent can transfer callers to a human.

## Deploy for free

- **Render (free tier):** new Web Service → connect this repo → build
  `npm ci --omit=dev`, start `node src/server.js` → set the env vars →
  copy the `https://…onrender.com` URL into `PUBLIC_URL`.
- **Docker:** `docker compose up --build` (or `docker build -t tabletalk .`
  and run with `-e` vars). The SQLite file lives in `./data`.
- **Local dev with a public URL:** `npx localtunnel --port 3000` (or any
  tunnel) and set `PUBLIC_URL` to the tunnel URL. Note: tunnel URLs are
  temporary — fine for a demo, not for judging.

## Environment variables

| Variable | Required | What it is |
|---|---|---|
| `PORT` | no (3000) | HTTP port |
| `PUBLIC_URL` | for real calls | Public https base, e.g. `https://tabletalk-abc.onrender.com` |
| `TWILIO_ACCOUNT_SID` / `TWILIO_AUTH_TOKEN` / `TWILIO_PHONE_NUMBER` | for real calls + SMS | Twilio credentials and the hotline number |
| `STAFF_PHONE` | no | Number the agent transfers callers to |
| `LLM_PROVIDER` | no (`openai`) | `openai` or `mock` |
| `LLM_BASE_URL` / `LLM_API_KEY` / `LLM_MODEL` | for real LLM | Any OpenAI-compatible endpoint; default OpenAI `gpt-4o-mini` |
| `RELAY_VOICE` / `RELAY_LANGUAGE` | no | ConversationRelay voice and language |
| `RESTAURANT_*` | no | Name, address, hours, timezone of the restaurant |
| `DB_PATH` | no (`./data/tabletalk.db`) | SQLite file (`:memory:` in tests) |

Secrets stay in `.env`, never in the repo.

## Demo video (script, to record once the number is live)

Under 3 minutes, public on YouTube. Show a live call in the first 15 seconds:

1. **0:00–0:15** — a real phone call: "Table for four tomorrow at 7pm"
   → the agent confirms, books, and the SMS arrives on screen.
2. **0:15–1:00** — a second call: a fully-booked time → nearest
   alternatives → waitlist; then cancel the first booking from the dashboard
   and show the callback.
3. **1:00–2:00** — the dashboard: today's book, table map, waitlist.
4. **2:00–2:45** — how it works: Twilio Voice → ConversationRelay →
   LLM tools → SQLite + SMS (architecture diagram in `docs/ARCHITECTURE.md`).

## What is still missing

- **Twilio account + phone number** — needs the owner's phone/email
  verification; not something the code can do. Free trial.
- **Public demo URL** — deploy above (Render free tier) and set `PUBLIC_URL`.
- **Demo video** — record the script above once the number is live;
  nothing is pre-recorded or faked.
- **Devpost submission** — the form (project name, pitch, repo, video,
  phone number) is filled and submitted by the owner; this repo is the code
  it points to.

## License

MIT — see [LICENSE](LICENSE).
