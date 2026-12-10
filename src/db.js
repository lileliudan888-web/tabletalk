'use strict';
/**
 * Storage for TableTalk, built on Node's built-in SQLite (node:sqlite).
 * No external database needed; the file lives under ./data by default.
 *
 * Model:
 *  - tables: the restaurant's real table map (name + seats)
 *  - reservations: confirmed / cancelled bookings, each bound to one table
 *  - waitlist: parties we could not seat, offered a callback
 *  - messages: messages left for the manager
 *  - calls: a log of every relay session
 */
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const SEED_TABLES = [
  ['T1', 2],
  ['T2', 2],
  ['T3', 2],
  ['T4', 4],
  ['T5', 4],
  ['T6', 4],
  ['T7', 4],
  ['T8', 6],
  ['T9', 6],
  ['T10', 8],
];

// Service window. A seating lasts 120 minutes; last seating 8:00 PM.
const SERVICE = { openMin: 11 * 60 + 30, closeMin: 22 * 60, lastSeatingMin: 20 * 60, durationMin: 120 };

function toMinutes(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

function toTimeStr(minutes) {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function addDays(dateStr, n) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return dt.toISOString().slice(0, 10);
}

/** Today's date (YYYY-MM-DD) in the given IANA timezone. */
function todayInTz(timezone) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function makeCode(id) {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  let code = '';
  let n = id * 2654435761 + Date.now() % 100000;
  for (let i = 0; i < 6; i++) {
    code += alphabet[n % alphabet.length];
    n = Math.floor(n / alphabet.length) || 7;
  }
  return `TT-${code}`;
}

function createDb(dbPath) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS tables (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT UNIQUE NOT NULL,
      seats INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS reservations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT UNIQUE,
      name TEXT NOT NULL,
      phone TEXT NOT NULL,
      party_size INTEGER NOT NULL,
      date TEXT NOT NULL,
      time TEXT NOT NULL,
      table_id INTEGER NOT NULL REFERENCES tables(id),
      status TEXT NOT NULL DEFAULT 'confirmed',
      occasion TEXT DEFAULT '',
      notes TEXT DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS waitlist (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      phone TEXT NOT NULL,
      party_size INTEGER NOT NULL,
      date TEXT NOT NULL,
      time TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'waiting',
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      phone TEXT NOT NULL,
      message TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS calls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      call_sid TEXT,
      from_number TEXT,
      started_at TEXT NOT NULL,
      ended_at TEXT,
      outcome TEXT DEFAULT ''
    );
  `);

  const count = db.prepare('SELECT COUNT(*) AS n FROM tables').get().n;
  if (count === 0) {
    const insert = db.prepare('INSERT INTO tables (name, seats) VALUES (?, ?)');
    for (const [name, seats] of SEED_TABLES) insert.run(name, seats);
  }

  function tableById(id) {
    return db.prepare('SELECT * FROM tables WHERE id = ?').get(id);
  }

  /** Is this table free for a seating starting at `time` on `date`? */
  function isTableFree(tableId, date, time, excludeReservationId) {
    const start = toMinutes(time);
    const end = start + SERVICE.durationMin;
    const rows = db
      .prepare(
        `SELECT time FROM reservations
          WHERE table_id = ? AND date = ? AND status = 'confirmed'
            AND id != COALESCE(?, -1)`
      )
      .all(tableId, date, excludeReservationId || null);
    for (const row of rows) {
      const s = toMinutes(row.time);
      const e = s + SERVICE.durationMin;
      if (s < end && e > start) return false;
    }
    return true;
  }

  /** Smallest table that fits the party and is free at that slot. */
  function findAvailableTable(date, time, partySize, excludeReservationId) {
    const candidates = db
      .prepare('SELECT * FROM tables WHERE seats >= ? ORDER BY seats ASC, name ASC')
      .all(partySize);
    for (const table of candidates) {
      if (isTableFree(table.id, date, time, excludeReservationId)) return table;
    }
    return null;
  }

  /** Nearest alternative seatings (±30/60/90 min) that have a table. */
  function findAlternatives(date, time, partySize) {
    const wanted = toMinutes(time);
    const out = [];
    for (const delta of [-90, -60, -30, 30, 60, 90]) {
      const t = wanted + delta;
      if (t < SERVICE.openMin || t > SERVICE.lastSeatingMin) continue;
      const timeStr = toTimeStr(t);
      const table = findAvailableTable(date, timeStr, partySize);
      if (table) out.push({ time: timeStr, table: table.name, seats: table.seats });
      if (out.length >= 3) break;
    }
    return out;
  }

  function checkAvailability(date, time, partySize) {
    const start = toMinutes(time);
    if (Number.isNaN(start) || start < SERVICE.openMin || start > SERVICE.lastSeatingMin) {
      return {
        available: false,
        reason: `We seat guests from ${toTimeStr(SERVICE.openMin)} to ${toTimeStr(SERVICE.lastSeatingMin)}.`,
        alternatives: [],
      };
    }
    if (partySize > 8) {
      return {
        available: false,
        reason: 'Our largest table seats 8. For a bigger party, please call and ask for the manager — we can push tables together.',
        alternatives: [],
      };
    }
    const table = findAvailableTable(date, time, partySize);
    if (table) {
      return { available: true, table: table.name, seats: table.seats, alternatives: [] };
    }
    return {
      available: false,
      reason: 'That time is fully booked.',
      alternatives: findAlternatives(date, time, partySize),
    };
  }

  function createReservation({ name, phone, party_size, date, time, occasion = '', notes = '' }) {
    const availability = checkAvailability(date, time, party_size);
    if (!availability.available) {
      return { ok: false, ...availability };
    }
    const table = db.prepare('SELECT * FROM tables WHERE name = ?').get(availability.table);
    const now = new Date().toISOString();
    const result = db
      .prepare(
        `INSERT INTO reservations (name, phone, party_size, date, time, table_id, status, occasion, notes, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'confirmed', ?, ?, ?)`
      )
      .run(name, phone, party_size, date, time, table.id, occasion, notes, now);
    const code = makeCode(result.lastInsertRowid);
    db.prepare('UPDATE reservations SET code = ? WHERE id = ?').run(code, result.lastInsertRowid);
    const row = db.prepare('SELECT * FROM reservations WHERE id = ?').get(result.lastInsertRowid);
    return { ok: true, reservation: { ...row, table: table.name } };
  }

  function getReservationByCode(code) {
    const row = db
      .prepare(
        `SELECT r.*, t.name AS "table" FROM reservations r
         JOIN tables t ON t.id = r.table_id WHERE r.code = ?`
      )
     .get(code);
    return row || null;
  }

  function getReservationsByPhone(phone) {
    return db
      .prepare(
        `SELECT r.*, t.name AS "table" FROM reservations r
         JOIN tables t ON t.id = r.table_id
         WHERE r.phone = ? AND r.status = 'confirmed' ORDER BY r.date, r.time`
      )
      .all(phone);
  }

  function listReservations(date) {
    return db
      .prepare(
        `SELECT r.*, t.name AS "table" FROM reservations r
         JOIN tables t ON t.id = r.table_id
         WHERE r.date = ? ORDER BY r.time, r.id`
      )
      .all(date);
  }

  function cancelReservation(code) {
    const row = getReservationByCode(code);
    if (!row) return { ok: false, reason: 'No reservation found with that code.' };
    if (row.status === 'cancelled') return { ok: false, reason: 'That reservation is already cancelled.' };
    db.prepare("UPDATE reservations SET status = 'cancelled' WHERE id = ?").run(row.id);
    return { ok: true, reservation: { ...row, status: 'cancelled' } };
  }

  function updateReservation(code, { date, time, party_size }) {
    const row = getReservationByCode(code);
    if (!row) return { ok: false, reason: 'No reservation found with that code.' };
    const next = {
      date: date || row.date,
      time: time || row.time,
      party_size: party_size || row.party_size,
    };
    const start = toMinutes(next.time);
    if (Number.isNaN(start) || start < SERVICE.openMin || start > SERVICE.lastSeatingMin) {
      return {
        ok: false,
        reason: `We seat guests from ${toTimeStr(SERVICE.openMin)} to ${toTimeStr(SERVICE.lastSeatingMin)}.`,
      };
    }
    if (next.party_size > 8) {
      return {
        ok: false,
        reason: 'Our largest table seats 8. For a bigger party, please call and ask for the manager — we can push tables together.',
      };
    }
    // Free excluding this reservation itself, so moving within the same slot works.
    const table = findAvailableTable(next.date, next.time, next.party_size, row.id);
    if (!table) {
      return {
        ok: false,
        reason: 'That new time is fully booked.',
        alternatives: findAlternatives(next.date, next.time, next.party_size),
      };
    }
    db.prepare(
      'UPDATE reservations SET date = ?, time = ?, party_size = ?, table_id = ? WHERE id = ?'
    ).run(next.date, next.time, next.party_size, table.id, row.id);
    const updated = getReservationByCode(code);
    return { ok: true, reservation: updated };
  }

  function addWaitlist({ name, phone, party_size, date, time }) {
    const now = new Date().toISOString();
    const result = db
      .prepare(
        `INSERT INTO waitlist (name, phone, party_size, date, time, status, created_at)
         VALUES (?, ?, ?, ?, ?, 'waiting', ?)`
      )
      .run(name, phone, party_size, date, time, now);
    return db.prepare('SELECT * FROM waitlist WHERE id = ?').get(result.lastInsertRowid);
  }

  function listWaitlist(date) {
    return db
      .prepare("SELECT * FROM waitlist WHERE date = ? AND status = 'waiting' ORDER BY created_at")
      .all(date);
  }

  function markWaitlistCalled(id) {
    db.prepare("UPDATE waitlist SET status = 'called' WHERE id = ?").run(id);
  }

  function addMessage({ name, phone, message }) {
    const now = new Date().toISOString();
    const result = db
      .prepare('INSERT INTO messages (name, phone, message, created_at) VALUES (?, ?, ?, ?)')
      .run(name, phone, message, now);
    return db.prepare('SELECT * FROM messages WHERE id = ?').get(result.lastInsertRowid);
  }

  function logCallStart(callSid, fromNumber) {
    const now = new Date().toISOString();
    const result = db
      .prepare('INSERT INTO calls (call_sid, from_number, started_at) VALUES (?, ?, ?)')
      .run(callSid || '', fromNumber || '', now);
    return result.lastInsertRowid;
  }

  function logCallEnd(callSid, outcome) {
    const now = new Date().toISOString();
    db.prepare('UPDATE calls SET ended_at = ?, outcome = ? WHERE call_sid = ?').run(
      now,
      outcome || '',
      callSid || ''
    );
  }

  return {
    raw: db,
    SERVICE,
    toMinutes,
    toTimeStr,
    addDays,
    todayInTz,
    tableById,
    findAvailableTable,
    findAlternatives,
    checkAvailability,
    createReservation,
    getReservationByCode,
    getReservationsByPhone,
    listReservations,
    cancelReservation,
    updateReservation,
    addWaitlist,
    listWaitlist,
    markWaitlistCalled,
    addMessage,
    logCallStart,
    logCallEnd,
    close: () => db.close(),
  };
}

module.exports = { createDb, SERVICE, toMinutes, toTimeStr, addDays, todayInTz };
