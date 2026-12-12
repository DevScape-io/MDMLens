'use strict';

// The relay's database: one SQLite file, <dataDir>/relay.db, in WAL mode.
// Events are written here BEFORE Jamf Pro gets its answer, and the delivery
// queue is the deliveries table itself, so a restart resumes where it stopped.
//
//   events            one row per webhook received (raw body kept as sent)
//   destinations      where messages go; secrets sealed with lib/secret-box
//   routes            which events go where, in order; spec is JSON
//   route_destinations
//   deliveries        one message for one destination; also the send queue
//   throttle_state    counters for "at most N per window", digests and repeats
//
// Backups: snapshot(file) writes a consistent copy (VACUUM INTO) that a plain
// tar of /data can carry; open() restores from <dataDir>/relay-snapshot.sqlite
// when relay.db is missing (a data folder restored from such a backup).
//
//   open({ dataDir, now? }) → store, with:
//     addEvent(e) → { id, publicId }       getEvent(publicId) → event | null
//     listEvents(filter) → { rows, total } setEventStatus(id, status)
//     addToEvent(id, fields)               (merged into the event's normalized JSON)
//     eventCounts({ since }) → { total, byStatus: {…}, byType: [{ type, count, last }] }
//     addDelivery(d) → id                  dueDeliveries(now, limit) → rows
//     updateDelivery(id, patch)            deliveriesFor(eventId) → rows
//     prune(now) → { events, throttle }    snapshot(file)     close()
//
// node:sqlite is still marked experimental on Node 22, which prints a warning
// the first time it loads; that one warning is kept out of the log.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DB_FILE = 'relay.db';
const SNAPSHOT_FILE = 'relay-snapshot.sqlite';
const DAY = 24 * 60 * 60 * 1000;
const STATUSES = ['new', 'unrouted', 'queued', 'delivered', 'retrying', 'failed', 'held'];
const DELIVERY_STATUSES = ['queued', 'retrying', 'delivered', 'failed', 'held', 'cancelled'];

let sqliteMemo = null;
function sqlite() {
  if (sqliteMemo) return sqliteMemo;
  const original = process.emitWarning;
  process.emitWarning = function (warning, ...rest) {
    const type = typeof rest[0] === 'string' ? rest[0] : rest[0] && rest[0].type;
    const name = (warning && warning.name) || type;
    const text = typeof warning === 'string' ? warning : (warning && warning.message) || '';
    if (name === 'ExperimentalWarning' && /sqlite/i.test(text)) return;
    return original.call(process, warning, ...rest);
  };
  try { sqliteMemo = require('node:sqlite'); } finally { process.emitWarning = original; }
  return sqliteMemo;
}

// Each entry moves the schema from version i to i + 1. Never edit one that has
// shipped: add another.
const MIGRATIONS = [
  `CREATE TABLE events (
     id           INTEGER PRIMARY KEY,
     public_id    TEXT NOT NULL UNIQUE,
     source       TEXT NOT NULL,
     type         TEXT NOT NULL,
     received_at  INTEGER NOT NULL,
     event_time   INTEGER,
     subject      TEXT,
     serial       TEXT,
     device_kind  TEXT,
     device_id    TEXT,
     outcome      TEXT,
     status       TEXT NOT NULL DEFAULT 'new',
     raw          TEXT NOT NULL,
     normalized   TEXT,
     keep_until   INTEGER NOT NULL
   );
   CREATE INDEX events_received ON events(received_at DESC);
   CREATE INDEX events_type     ON events(type, received_at DESC);
   CREATE INDEX events_device   ON events(device_kind, device_id, received_at DESC);
   CREATE INDEX events_status   ON events(status, received_at DESC);
   CREATE INDEX events_keep     ON events(keep_until);

   CREATE TABLE destinations (
     id           INTEGER PRIMARY KEY,
     name         TEXT NOT NULL,
     type         TEXT NOT NULL,
     settings     TEXT NOT NULL DEFAULT '{}',
     secrets      TEXT,
     enabled      INTEGER NOT NULL DEFAULT 1,
     paused_until INTEGER,
     created_at   INTEGER NOT NULL,
     updated_at   INTEGER NOT NULL
   );

   CREATE TABLE routes (
     id           INTEGER PRIMARY KEY,
     name         TEXT NOT NULL,
     position     INTEGER NOT NULL,
     enabled      INTEGER NOT NULL DEFAULT 1,
     builtin      TEXT UNIQUE,
     spec         TEXT NOT NULL DEFAULT '{}',
     created_at   INTEGER NOT NULL,
     updated_at   INTEGER NOT NULL
   );

   CREATE TABLE route_destinations (
     route_id       INTEGER NOT NULL REFERENCES routes(id) ON DELETE CASCADE,
     destination_id INTEGER NOT NULL REFERENCES destinations(id) ON DELETE CASCADE,
     PRIMARY KEY (route_id, destination_id)
   );

   CREATE TABLE deliveries (
     id              INTEGER PRIMARY KEY,
     event_id        INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
     route_id        INTEGER REFERENCES routes(id) ON DELETE SET NULL,
     destination_id  INTEGER REFERENCES destinations(id) ON DELETE SET NULL,
     status          TEXT NOT NULL DEFAULT 'queued',
     attempts        INTEGER NOT NULL DEFAULT 0,
     next_attempt_at INTEGER,
     last_attempt_at INTEGER,
     last_status     INTEGER,
     last_error      TEXT,
     body            TEXT,
     created_at      INTEGER NOT NULL,
     done_at         INTEGER
   );
   CREATE INDEX deliveries_due   ON deliveries(status, next_attempt_at);
   CREATE INDEX deliveries_event ON deliveries(event_id);

   CREATE TABLE throttle_state (
     key          TEXT PRIMARY KEY,
     window_start INTEGER NOT NULL,
     count        INTEGER NOT NULL,
     expires_at   INTEGER NOT NULL,
     data         TEXT
   );
   CREATE INDEX throttle_expires ON throttle_state(expires_at);`,
];

const newPublicId = () => 'evt_' + crypto.randomBytes(9).toString('base64url');
const n = v => (v === undefined ? null : v);
const json = v => (v === undefined || v === null ? null : JSON.stringify(v));
const parse = v => { if (v === null || v === undefined) return null; try { return JSON.parse(v); } catch { return null; } };

function eventRow(r) {
  if (!r) return null;
  return {
    id: r.id, publicId: r.public_id, source: r.source, type: r.type,
    receivedAt: r.received_at, eventTime: r.event_time, subject: r.subject, serial: r.serial,
    deviceKind: r.device_kind, deviceId: r.device_id, outcome: r.outcome, status: r.status,
    raw: r.raw, normalized: parse(r.normalized), keepUntil: r.keep_until,
  };
}
function deliveryRow(r) {
  return {
    id: r.id, eventId: r.event_id, routeId: r.route_id, destinationId: r.destination_id, status: r.status,
    attempts: r.attempts, nextAttemptAt: r.next_attempt_at, lastAttemptAt: r.last_attempt_at,
    lastStatus: r.last_status, lastError: r.last_error, body: r.body, createdAt: r.created_at, doneAt: r.done_at,
  };
}

function migrate(db) {
  const at = db.prepare('PRAGMA user_version').get().user_version;
  if (at > MIGRATIONS.length) throw new Error(`relay.db is from a newer MDMLens (schema ${at}, this version knows ${MIGRATIONS.length})`);
  for (let v = at; v < MIGRATIONS.length; v++) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(MIGRATIONS[v]);
      db.exec(`PRAGMA user_version = ${v + 1}`);
      db.exec('COMMIT');
    } catch (err) { db.exec('ROLLBACK'); throw err; }
  }
}

function open({ dataDir, now = () => Date.now(), log = console } = {}) {
  if (!dataDir) throw new Error('dataDir is required');
  const { DatabaseSync } = sqlite();
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, DB_FILE);
  const snap = path.join(dataDir, SNAPSHOT_FILE);
  if (!fs.existsSync(file) && fs.existsSync(snap)) {
    fs.copyFileSync(snap, file);
    log.log(`[relay] Restored ${DB_FILE} from ${SNAPSHOT_FILE}`);
  }
  const db = new DatabaseSync(file);
  try { fs.chmodSync(file, 0o600); } catch { /* not ours to change */ }
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  migrate(db);

  const q = {
    addEvent: db.prepare(`INSERT INTO events (public_id, source, type, received_at, event_time, subject, serial, device_kind, device_id, outcome, status, raw, normalized, keep_until)
                          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    getEvent: db.prepare('SELECT * FROM events WHERE public_id = ?'),
    setStatus: db.prepare('UPDATE events SET status = ? WHERE id = ?'),
    addTo: db.prepare("UPDATE events SET normalized = json_patch(COALESCE(normalized, '{}'), ?) WHERE id = ?"),
    addDelivery: db.prepare(`INSERT INTO deliveries (event_id, route_id, destination_id, status, next_attempt_at, body, created_at)
                             VALUES (?, ?, ?, ?, ?, ?, ?)`),
    due: db.prepare(`SELECT * FROM deliveries WHERE status IN ('queued', 'retrying') AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
                     ORDER BY next_attempt_at, id LIMIT ?`),
    forEvent: db.prepare('SELECT * FROM deliveries WHERE event_id = ? ORDER BY id'),
    pruneEvents: db.prepare('DELETE FROM events WHERE keep_until < ?'),
    pruneThrottle: db.prepare('DELETE FROM throttle_state WHERE expires_at < ?'),
  };

  function addEvent(e) {
    if (!e || typeof e.type !== 'string' || !e.type) throw new Error('An event needs a type');
    if (typeof e.raw !== 'string') throw new Error('An event needs its raw body as text');
    const receivedAt = e.receivedAt ?? now();
    const keepDays = Number.isFinite(e.keepDays) && e.keepDays > 0 ? e.keepDays : 30;
    const publicId = newPublicId();
    const status = STATUSES.includes(e.status) ? e.status : 'new';
    const r = q.addEvent.run(publicId, e.source || 'jamf', e.type, receivedAt, n(e.eventTime), n(e.subject), n(e.serial),
      n(e.deviceKind), e.deviceId === undefined || e.deviceId === null ? null : String(e.deviceId), n(e.outcome), status,
      e.raw, json(e.normalized), receivedAt + keepDays * DAY);
    return { id: Number(r.lastInsertRowid), publicId };
  }

  /** filter: { status?, type?, source?, deviceKind?, deviceId?, q?, since?, until?, limit? (≤ 500), offset? } */
  function listEvents(f = {}) {
    const where = [], args = [];
    if (f.status) { where.push('status = ?'); args.push(f.status); }
    if (f.type) { where.push('type = ?'); args.push(f.type); }
    if (f.source) { where.push('source = ?'); args.push(f.source); }
    if (f.deviceKind) { where.push('device_kind = ?'); args.push(f.deviceKind); }
    if (f.deviceId !== undefined && f.deviceId !== null) { where.push('device_id = ?'); args.push(String(f.deviceId)); }
    if (Number.isFinite(f.since)) { where.push('received_at >= ?'); args.push(f.since); }
    if (Number.isFinite(f.until)) { where.push('received_at < ?'); args.push(f.until); }
    if (typeof f.q === 'string' && f.q.trim()) {
      const like = '%' + f.q.trim().replace(/[\\%_]/g, c => '\\' + c) + '%';
      where.push("(subject LIKE ? ESCAPE '\\' OR serial LIKE ? ESCAPE '\\' OR type LIKE ? ESCAPE '\\' OR public_id = ?)");
      args.push(like, like, like, f.q.trim());
    }
    const w = where.length ? 'WHERE ' + where.join(' AND ') : '';
    const limit = Math.max(1, Math.min(500, Number(f.limit) || 25));
    const offset = Math.max(0, Number(f.offset) || 0);
    const total = db.prepare(`SELECT COUNT(*) AS c FROM events ${w}`).get(...args).c;
    const rows = db.prepare(`SELECT * FROM events ${w} ORDER BY received_at DESC, id DESC LIMIT ? OFFSET ?`).all(...args, limit, offset).map(eventRow);
    return { rows, total };
  }

  function eventCounts({ since } = {}) {
    const from = Number.isFinite(since) ? since : now() - DAY;
    const byStatus = {};
    for (const r of db.prepare('SELECT status, COUNT(*) AS c FROM events WHERE received_at >= ? GROUP BY status').all(from)) byStatus[r.status] = r.c;
    const byType = db.prepare('SELECT type, COUNT(*) AS count, MAX(received_at) AS last FROM events WHERE received_at >= ? GROUP BY type ORDER BY count DESC').all(from)
      .map(r => ({ type: r.type, count: r.count, last: r.last }));
    const total = Object.values(byStatus).reduce((a, b) => a + b, 0);
    return { total, byStatus, byType };
  }

  function setEventStatus(id, status) {
    if (!STATUSES.includes(status)) throw new Error(`Unknown event status ${status}`);
    q.setStatus.run(status, id);
  }

  /** Merges `fields` into the event's normalized JSON (RFC 7396: null removes a key). */
  function addToEvent(id, fields) {
    if (!fields || typeof fields !== 'object') return;
    q.addTo.run(JSON.stringify(fields), id);
  }

  function addDelivery(d) {
    const status = DELIVERY_STATUSES.includes(d.status) ? d.status : 'queued';
    const r = q.addDelivery.run(d.eventId, n(d.routeId), n(d.destinationId), status, n(d.nextAttemptAt), n(d.body), now());
    return Number(r.lastInsertRowid);
  }

  const DELIVERY_FIELDS = { status: 'status', attempts: 'attempts', nextAttemptAt: 'next_attempt_at', lastAttemptAt: 'last_attempt_at',
    lastStatus: 'last_status', lastError: 'last_error', body: 'body', doneAt: 'done_at' };
  function updateDelivery(id, patch = {}) {
    if (patch.status !== undefined && !DELIVERY_STATUSES.includes(patch.status)) throw new Error(`Unknown delivery status ${patch.status}`);
    const sets = [], args = [];
    for (const [k, col] of Object.entries(DELIVERY_FIELDS)) if (patch[k] !== undefined) { sets.push(`${col} = ?`); args.push(n(patch[k])); }
    if (!sets.length) return;
    db.prepare(`UPDATE deliveries SET ${sets.join(', ')} WHERE id = ?`).run(...args, id);
  }

  const dueDeliveries = (at = now(), limit = 20) => q.due.all(at, limit).map(deliveryRow);
  const deliveriesFor = eventId => q.forEvent.all(eventId).map(deliveryRow);
  const getEvent = publicId => eventRow(q.getEvent.get(String(publicId)));

  function prune(at = now()) {
    const events = Number(q.pruneEvents.run(at).changes);
    const throttle = Number(q.pruneThrottle.run(at).changes);
    return { events, throttle };
  }

  /** A consistent copy of the whole database, written to a temporary name and then renamed. */
  function snapshot(target = snap) {
    const tmp = `${target}.tmp`;
    fs.rmSync(tmp, { force: true });
    db.prepare('VACUUM INTO ?').run(tmp);
    try { fs.chmodSync(tmp, 0o600); } catch { /* ignore */ }
    fs.renameSync(tmp, target);
    return target;
  }

  const close = () => db.close();

  return { addEvent, getEvent, listEvents, eventCounts, setEventStatus, addToEvent, addDelivery, updateDelivery, dueDeliveries, deliveriesFor, prune, snapshot, close, db };
}

module.exports = { open, DB_FILE, SNAPSHOT_FILE, STATUSES, DELIVERY_STATUSES };
