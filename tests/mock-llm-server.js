'use strict';
/**
 * A tiny OpenAI-compatible chat completions server that answers with the
 * deterministic mock in src/llm.js. It exists so the end-to-end test can
 * exercise the real HTTP client path with no API key and no network.
 *
 * Usage: node tests/mock-llm-server.js [port]   (default 3101)
 * Or:    const { startMockLlm } = require('./mock-llm-server');
 */
const http = require('http');
const { mockChat } = require('../src/llm');
const { todayInTz } = require('../src/db');

const TIMEZONE = process.env.RESTAURANT_TIMEZONE || 'America/New_York';

function callerPhoneFrom(messages) {
  for (const m of messages) {
    if (m.role === 'system' && typeof m.content === 'string') {
      const hit = m.content.match(/Caller phone:\s*(\+?[0-9 ()-]+)/);
      if (hit) return hit[1].trim();
    }
  }
  return '+15551234567';
}

function handleCompletion(body) {
  const messages = body.messages || [];
  const tools = body.tools || [];
  const ctx = {
    callerPhone: callerPhoneFrom(messages),
    today: todayInTz(TIMEZONE),
    timezone: TIMEZONE,
  };
  const message = mockChat(messages, tools, ctx);
  const finish = message.tool_calls && message.tool_calls.length ? 'tool_calls' : 'stop';
  return {
    id: 'chatcmpl-mock',
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: body.model || 'mock',
    choices: [{ index: 0, message, finish_reason: finish }],
  };
}

function startMockLlm(port) {
  const server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      let raw = '';
      req.on('data', (chunk) => (raw += chunk));
      req.on('end', () => {
        try {
          const out = handleCompletion(JSON.parse(raw));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(out));
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: String(err && err.message) }));
        }
      });
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });
  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

if (require.main === module) {
  const port = parseInt(process.argv[2] || '3101', 10);
  startMockLlm(port).then(() => console.log(`[mock-llm] listening on http://127.0.0.1:${port}/v1`));
}

module.exports = { startMockLlm, handleCompletion };
