'use strict';
/**
 * The tools the voice agent can call: real reservation work against
 * the table map, the waitlist, messages, and human handoff.
 * Every executor returns plain JSON that becomes the tool result.
 */
const { addDays, todayInTz, toMinutes } = require('./db');

const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

/** Normalize a date the model may give us ("tomorrow", "Friday", "2027-01-15"). */
function normalizeDate(raw, timezone) {
  if (!raw) return null;
  const s = String(raw).trim().toLowerCase();
  const today = todayInTz(timezone);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  if (s === 'today') return today;
  if (s === 'tomorrow') return addDays(today, 1);
  const wd = WEEKDAYS.indexOf(s);
  if (wd >= 0) {
    const [y, m, d] = today.split('-').map(Number);
    const now = new Date(Date.UTC(y, m - 1, d));
    let delta = (wd - now.getUTCDay() + 7) % 7;
    if (delta === 0) delta = 7; // "Friday" means next Friday
    return addDays(today, delta);
  }
  return null;
}

/** Normalize a time ("7pm", "7:30 pm", "19:00", "7") to "HH:MM". */
function normalizeTime(raw) {
  if (!raw) return null;
  let s = String(raw).trim().toLowerCase().replace(/\./g, '');
  const m = s.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/);
  if (!m) return null;
  let h = parseInt(m[1], 10);
  const min = parseInt(m[2] || '0', 10);
  const ap = m[3];
  if (ap === 'pm' && h < 12) h += 12;
  if (ap === 'am' && h === 12) h = 0;
  if (h > 23 || min > 59) return null;
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
}

const TOOL_DEFINITIONS = [
  {
    type: 'function',
    function: {
      name: 'check_availability',
      description: 'Check whether a table is free for a party at a date and time.',
      parameters: {
        type: 'object',
        properties: {
          date: { type: 'string', description: 'Date as YYYY-MM-DD. Use the current date context: today is given in your instructions.' },
          time: { type: 'string', description: 'Time as 24-hour HH:MM, e.g. "19:00".' },
          party_size: { type: 'integer', description: 'Number of guests.' },
        },
        required: ['date', 'time', 'party_size'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'create_reservation',
      description: 'Book a table. Only call after check_availability said a table is free, and after confirming the details with the caller.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: "The guest's name." },
          phone: { type: 'string', description: "The guest's phone number." },
          date: { type: 'string', description: 'Date as YYYY-MM-DD.' },
          time: { type: 'string', description: 'Time as 24-hour HH:MM.' },
          party_size: { type: 'integer' },
          occasion: { type: 'string', description: 'Birthday, anniversary, business dinner, or empty.' },
          notes: { type: 'string', description: 'Dietary needs, high chair, window seat, or anything else the guest asked for.' },
        },
        required: ['name', 'phone', 'date', 'time', 'party_size'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'find_reservation',
      description: 'Find an existing reservation by the caller phone number or by confirmation code.',
      parameters: {
        type: 'object',
        properties: {
          phone: { type: 'string' },
          code: { type: 'string', description: 'Confirmation code like TT-ABC123.' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'cancel_reservation',
      description: 'Cancel a reservation by confirmation code.',
      parameters: {
        type: 'object',
        properties: { code: { type: 'string' } },
        required: ['code'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'change_reservation',
      description: 'Move a reservation to a different date, time, or party size.',
      parameters: {
        type: 'object',
        properties: {
          code: { type: 'string' },
          date: { type: 'string', description: 'New date as YYYY-MM-DD.' },
          time: { type: 'string', description: 'New time as 24-hour HH:MM.' },
          party_size: { type: 'integer' },
        },
        required: ['code'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'join_waitlist',
      description: 'Add the caller to the waitlist for a date and time that is fully booked. We call them back if a table frees up.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          phone: { type: 'string' },
          date: { type: 'string', description: 'Date as YYYY-MM-DD.' },
          time: { type: 'string', description: 'Time as 24-hour HH:MM.' },
          party_size: { type: 'integer' },
        },
        required: ['name', 'phone', 'date', 'time', 'party_size'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_restaurant_info',
      description: 'Get hours, address, cuisine, and phone number. Use for any question about the restaurant itself.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'leave_message',
      description: 'Take a message for the manager when the caller asks for something the agent cannot do.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          phone: { type: 'string' },
          message: { type: 'string' },
        },
        required: ['name', 'phone', 'message'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'transfer_to_human',
      description: 'Hand the call to a staff member. Use when the caller asks for a human, is upset, or the request is beyond what you can do.',
      parameters: {
        type: 'object',
        properties: {
          reason: { type: 'string', description: 'One line on why the caller needs a human.' },
        },
      },
    },
  },
];

function createExecutor({ db, config, sendSms }) {
  const tz = config.restaurant.timezone;

  async function execute(name, args, ctx) {
    const a = args || {};
    switch (name) {
      case 'check_availability': {
        const date = normalizeDate(a.date, tz);
        const time = normalizeTime(a.time);
        if (!date || !time) return { ok: false, reason: 'I need a clear date and time to check.' };
        return { ok: true, date, time, ...db.checkAvailability(date, time, a.party_size || 2) };
      }
      case 'create_reservation': {
        const date = normalizeDate(a.date, tz);
        const time = normalizeTime(a.time);
        if (!date || !time) return { ok: false, reason: 'I need a clear date and time to book.' };
        const result = db.createReservation({
          name: a.name,
          phone: a.phone || ctx.callerPhone,
          party_size: a.party_size,
          date,
          time,
          occasion: a.occasion || '',
          notes: a.notes || '',
        });
        if (!result.ok) return result;
        const r = result.reservation;
        let sms = { sent: false, skipped: true };
        if (config.twilioConfigured) {
          sms = await sendSms(
            r.phone,
            `${config.restaurant.name}: You're booked, ${r.name}! Table for ${r.party_size} on ${r.date} at ${r.time}. Confirmation ${r.code}. Reply CANCEL to cancel.`
          );
        }
        return { ...result, sms_sent: sms.sent === true };
      }
      case 'find_reservation': {
        if (a.code) {
          const row = db.getReservationByCode(String(a.code).toUpperCase());
          return row ? { ok: true, reservation: row } : { ok: false, reason: 'No reservation with that code.' };
        }
        const rows = db.getReservationsByPhone(a.phone || ctx.callerPhone);
        return { ok: true, reservations: rows };
      }
      case 'cancel_reservation': {
        return db.cancelReservation(String(a.code || '').toUpperCase());
      }
      case 'change_reservation': {
        const date = a.date ? normalizeDate(a.date, tz) : undefined;
        const time = a.time ? normalizeTime(a.time) : undefined;
        return db.updateReservation(String(a.code || '').toUpperCase(), {
          date,
          time,
          party_size: a.party_size,
        });
      }
      case 'join_waitlist': {
        const date = normalizeDate(a.date, tz);
        const time = normalizeTime(a.time);
        if (!date || !time) return { ok: false, reason: 'I need a clear date and time for the waitlist.' };
        const entry = db.addWaitlist({
          name: a.name,
          phone: a.phone || ctx.callerPhone,
          party_size: a.party_size,
          date,
          time,
        });
        return { ok: true, waitlist: entry };
      }
      case 'get_restaurant_info': {
        return {
          ok: true,
          name: config.restaurant.name,
          address: config.restaurant.address,
          phone: config.restaurant.phone,
          cuisine: config.restaurant.cuisine,
          hours: config.restaurant.hours,
        };
      }
      case 'leave_message': {
        const entry = db.addMessage({
          name: a.name,
          phone: a.phone || ctx.callerPhone,
          message: a.message,
        });
        return { ok: true, message: entry };
      }
      case 'transfer_to_human': {
        if (!config.twilio.staffPhone) {
          return {
            ok: false,
            transfer_available: false,
            reason: 'No staff line is configured right now, so take a message for the manager instead.',
          };
        }
        return { ok: true, transfer_available: true, reason: a.reason || '' };
      }
      default:
        return { ok: false, reason: `Unknown tool: ${name}` };
    }
  }

  return { definitions: TOOL_DEFINITIONS, execute };
}

module.exports = { createExecutor, normalizeDate, normalizeTime, TOOL_DEFINITIONS };
