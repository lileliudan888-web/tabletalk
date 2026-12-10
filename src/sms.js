'use strict';
/**
 * SMS confirmations via Twilio.
 * When Twilio is not configured (local testing), sending is a no-op
 * that logs what would have been sent — the call flow never breaks.
 */
function createSmsSender(config) {
  if (!config.twilioConfigured) {
    return async (to, body) => {
      console.log(`[sms] skipped (Twilio not configured) -> ${to}: ${body}`);
      return { sent: false, skipped: true };
    };
  }
  const client = require('twilio')(config.twilio.accountSid, config.twilio.authToken);
  return async (to, body) => {
    try {
      const msg = await client.messages.create({
        from: config.twilio.phoneNumber,
        to,
        body,
      });
      console.log(`[sms] sent to ${to}: ${msg.sid}`);
      return { sent: true, sid: msg.sid };
    } catch (err) {
      console.error('[sms] failed:', err.message);
      return { sent: false, error: err.message };
    }
  };
}

module.exports = { createSmsSender };
