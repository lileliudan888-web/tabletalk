'use strict';
/**
 * TableTalk HTTP server.
 *
 * Twilio webhooks:
 *  POST /voice/incoming      — a call arrives; answer with ConversationRelay TwiML
 *  POST /voice/after-relay   — relay ended; transfer to staff or say goodbye
 *  POST /voice/status        — Twilio call status callbacks
 *
 * Staff + demo APIs:
 *  GET  /health, /api/reservations, /api/availability, /api/tables, /api/waitlist
 *  POST /api/waitlist/:id/call — call a waitlisted guest back
 *  GET  /dashboard            — today's book, table map, waitlist
 */
const path = require('path');
const express = require('express');
const { twiml } = require('twilio');
const config = require('./config');
const { createDb, todayInTz } = require('./db');
const { createExecutor } = require('./tools');
const { createSmsSender } = require('./sms');
const { attachRelay } = require('./relay');

function baseUrl(req) {
  if (config.publicUrl) return config.publicUrl;
  const proto = req.protocol;
  return `${proto}://${req.get('host')}`;
}

function relayUrl(req) {
  return baseUrl(req).replace(/^http/, 'ws') + '/relay';
}

function createServer() {
  const app = express();
  app.set('trust proxy', true);
  app.use(express.urlencoded({ extended: false }));
  app.use(express.json());
  app.use(express.static(path.join(__dirname, '..', 'public')));

  const db = createDb(config.dbPath);
  const sendSms = createSmsSender(config);
  const executor = createExecutor({ db, config, sendSms });
  const sessions = new Map();

  app.get('/', (req, res) => {
    res.type('html').send(`<!doctype html><html><head><meta charset="utf-8"><title>${config.restaurant.name} — TableTalk</title></head>
<body style="font-family:system-ui;max-width:640px;margin:40px auto;padding:0 16px">
<h1>${config.restaurant.name} — TableTalk</h1>
<p>The AI maître d'. Call <b>${config.restaurant.phone}</b> to book a table, or see the <a href="/dashboard">staff dashboard</a>.</p>
<ul>
<li><a href="/health">health</a></li>
<li><a href="/api/reservations">today's reservations (JSON)</a></li>
<li><a href="/api/availability?date=${todayInTz(config.restaurant.timezone)}&time=19:00&party_size=2">availability check</a></li>
</ul>
<p>Twilio: ${config.twilioConfigured ? 'configured' : 'not configured — set TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_PHONE_NUMBER'}.
LLM: ${config.llm.provider} (${config.llm.model}).</p>
</body></html>`);
  });

  app.get('/dashboard', (req, res) => {
    res.sendFile(path.join(__dirname, '..', 'public', 'dashboard.html'));
  });

  app.get('/health', (req, res) => {
    res.json({ status: 'ok', restaurant: config.restaurant.name, time: new Date().toISOString() });
  });

  app.post('/voice/incoming', (req, res) => {
    const context = req.query.context || '';
    const greeting =
      context === 'waitlist'
        ? `Hi, this is ${config.restaurant.name} calling back. A table just freed up for the time you asked about — would you still like to book it?`
        : config.relay.welcomeGreeting;
    const response = new twiml.VoiceResponse();
    const connect = response.connect({ action: '/voice/after-relay', method: 'POST' });
    const relay = connect.conversationRelay({
      url: relayUrl(req),
      welcomeGreeting: greeting,
      voice: config.relay.voice,
      language: config.relay.language,
      transcriptionProvider: config.relay.transcriptionProvider,
      ttsProvider: config.relay.ttsProvider,
      interruptible: true,
      reportInputDuringAgentSpeech: 'speech',
      dtmfDetection: true,
    });
    if (context) relay.parameter({ name: 'context', value: context });
    res.type('text/xml').send(response.toString());
  });

  app.post('/voice/after-relay', (req, res) => {
    const callSid = req.body.CallSid || '';
    const session = sessions.get(callSid);
    const response = new twiml.VoiceResponse();
    if (session && session.transferRequested && config.twilio.staffPhone) {
      console.log(`[voice] transferring ${callSid} to staff ${config.twilio.staffPhone}`);
      response.dial(config.twilio.staffPhone);
      db.logCallEnd(callSid, 'transferred');
    } else {
      response.say(`Thanks for calling ${config.restaurant.name}. Goodbye!`);
      response.hangup();
      db.logCallEnd(callSid, 'completed');
    }
    sessions.delete(callSid);
    res.type('text/xml').send(response.toString());
  });

  app.post('/voice/status', (req, res) => {
    if (req.body.CallStatus === 'completed' && req.body.CallSid) {
      db.logCallEnd(req.body.CallSid, 'completed');
    }
    res.sendStatus(204);
  });

  app.get('/api/reservations', (req, res) => {
    const date = req.query.date || todayInTz(config.restaurant.timezone);
    res.json({ date, reservations: db.listReservations(date) });
  });

  app.get('/api/availability', (req, res) => {
    const { date, time } = req.query;
    const partySize = parseInt(req.query.party_size || '2', 10);
    if (!date || !time) return res.status(400).json({ ok: false, reason: 'date and time are required' });
    res.json({ date, time, party_size: partySize, ...db.checkAvailability(date, time, partySize) });
  });

  app.get('/api/tables', (req, res) => {
    const date = req.query.date || todayInTz(config.restaurant.timezone);
    const tables = db.raw.prepare('SELECT * FROM tables ORDER BY seats, name').all();
    const reservations = db.listReservations(date);
    res.json({ date, tables, reservations });
  });

  app.get('/api/waitlist', (req, res) => {
    const date = req.query.date || todayInTz(config.restaurant.timezone);
    res.json({ date, waitlist: db.listWaitlist(date) });
  });

  app.post('/api/waitlist/:id/call', async (req, res) => {
    if (!config.twilioConfigured) {
      return res.status(400).json({ ok: false, reason: 'Twilio is not configured.' });
    }
    const entry = db.raw.prepare('SELECT * FROM waitlist WHERE id = ?').get(req.params.id);
    if (!entry) return res.status(404).json({ ok: false, reason: 'Waitlist entry not found.' });
    const client = require('twilio')(config.twilio.accountSid, config.twilio.authToken);
    try {
      const call = await client.calls.create({
        to: entry.phone,
        from: config.twilio.phoneNumber,
        url: `${baseUrl(req)}/voice/incoming?context=waitlist&waitlistId=${entry.id}`,
        method: 'POST',
      });
      db.markWaitlistCalled(entry.id);
      res.json({ ok: true, callSid: call.sid });
    } catch (err) {
      res.status(500).json({ ok: false, reason: err.message });
    }
  });

  app.use((req, res) => res.status(404).json({ ok: false, reason: 'Not found' }));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    console.error('[server] error:', err);
    res.status(500).json({ ok: false, reason: 'Internal error' });
  });

  const http = require('http');
  const server = http.createServer(app);
  attachRelay(server, { config, db, sessions, executor, sendSms });

  return { app, server, db, config, sessions };
}

if (require.main === module) {
  const { server } = createServer();
  server.listen(config.port, config.host, () => {
    console.log(`[tabletalk] ${config.restaurant.name} listening on http://${config.host}:${config.port}`);
    console.log(`[tabletalk] twilio: ${config.twilioConfigured ? 'configured' : 'NOT configured (calls + SMS disabled)'}`);
    console.log(`[tabletalk] llm: ${config.llm.provider} (${config.llm.model}) @ ${config.llm.baseUrl}`);
    console.log(`[tabletalk] dashboard: http://localhost:${config.port}/dashboard`);
  });
}

module.exports = { createServer };
