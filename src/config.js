'use strict';
/**
 * Configuration for TableTalk.
 * Everything comes from environment variables; secrets never live in code.
 * See .env.example for the full list.
 */
require('dotenv').config();

function bool(value, fallback) {
  if (value === undefined || value === '') return fallback;
  return value === '1' || value.toLowerCase() === 'true';
}

const config = {
  // Server
  port: parseInt(process.env.PORT || '3000', 10),
  host: process.env.HOST || '0.0.0.0',
  // PUBLIC_URL is the public https base of this app (e.g. https://tabletalk-abc.onrender.com).
  // It is used to build the wss:// ConversationRelay URL in the TwiML.
  // When unset, the voice webhook derives the URL from the incoming request.
  publicUrl: (process.env.PUBLIC_URL || '').replace(/\/$/, ''),

  // Restaurant identity (the fictional restaurant this agent hosts for)
  restaurant: {
    name: process.env.RESTAURANT_NAME || 'TableTalk Bistro',
    address: process.env.RESTAURANT_ADDRESS || '128 Orchard Lane, New York, NY 10012',
    phone: process.env.RESTAURANT_PHONE || '+1 (212) 555-0148',
    cuisine: process.env.RESTAURANT_CUISINE || 'Modern American, seasonal menu',
    hours: process.env.RESTAURANT_HOURS || 'Lunch 11:30 AM - 2:30 PM, Dinner 5:30 PM - 10:00 PM, daily',
    timezone: process.env.RESTAURANT_TIMEZONE || 'America/New_York',
  },

  // Twilio (all optional for local testing; required for real calls and SMS)
  twilio: {
    accountSid: process.env.TWILIO_ACCOUNT_SID || '',
    authToken: process.env.TWILIO_AUTH_TOKEN || '',
    phoneNumber: process.env.TWILIO_PHONE_NUMBER || '',
    // If set, the agent can transfer a caller to a real person.
    staffPhone: process.env.STAFF_PHONE || '',
  },

  // LLM — any OpenAI-compatible chat completions endpoint.
  llm: {
    provider: process.env.LLM_PROVIDER || 'openai', // 'openai' or 'mock'
    baseUrl: (process.env.LLM_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, ''),
    apiKey: process.env.LLM_API_KEY || '',
    model: process.env.LLM_MODEL || 'gpt-4o-mini',
  },

  // ConversationRelay voice settings
  relay: {
    voice: process.env.RELAY_VOICE || 'Google.en-US-Chirp3-HD-Aoede',
    language: process.env.RELAY_LANGUAGE || 'en-US',
    transcriptionProvider: process.env.RELAY_TRANSCRIPTION_PROVIDER || 'google',
    ttsProvider: process.env.RELAY_TTS_PROVIDER || 'google',
    welcomeGreeting:
      process.env.RELAY_WELCOME_GREETING ||
      'Hello, thanks for calling TableTalk Bistro. I can book a table, change or cancel a reservation, or answer questions about the restaurant. How can I help?',
  },

  // Storage
  dbPath: process.env.DB_PATH || './data/tabletalk.db',
};

config.twilioConfigured = Boolean(
  config.twilio.accountSid && config.twilio.authToken && config.twilio.phoneNumber
);

module.exports = config;
