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
//     destinations: listDestinations() getDestination(id) saveDestination(d) deleteDestination(id)
//     routes:       listRoutes() getRoute(id) saveRoute(r) deleteRoute(id) orderRoutes(ids)
//     throttleHit(key, { limit, windowMs }) → true when this one may go
//     deliveryRows({ eventIds }) / destinationHealth() / routeCounts(since) for the pages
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
const DELIVERY_STATUSES = ['queued', 'retrying', 'delivered', 'failed', 'held', 'cancelled', 'collected'];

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
  // "Collect into one message": the first message of a batch has batch_id = its own id
  // and is the one sent; the others wait as 'collected' with batch_id = the first's id.
  `ALTER TABLE deliveries ADD COLUMN batch_id INTEGER;
   CREATE INDEX deliveries_batch ON deliveries(batch_id);`,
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
    batchId: r.batch_id ?? null,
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
    addDelivery: db.prepare(`INSERT INTO deliveries (event_id, route_id, destination_id, status, next_attempt_at, body, created_at, batch_id)
                             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`),
    due: db.prepare(`SELECT * FROM deliveries WHERE status IN ('queued', 'retrying') AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
                     AND (batch_id IS NULL OR batch_id = id) ORDER BY next_attempt_at, id LIMIT ?`),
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
    if (f.serial) { where.push('serial = ?'); args.push(String(f.serial)); }
    if (f.outcome) { where.push('outcome = ?'); args.push(String(f.outcome)); }
    // Site-limited readers: only events MDMLens could place at one of their sites.
    if (Array.isArray(f.sites)) {
      if (!f.sites.length) where.push('0');
      else { where.push(`json_extract(normalized, '$.known.siteId') IN (${f.sites.map(() => '?').join(', ')})`); args.push(...f.sites.map(String)); }
    }
    if (f.site) { where.push("json_extract(normalized, '$.known.siteId') = ?"); args.push(String(f.site)); }
    if (f.statuses) { where.push(`status IN (${f.statuses.map(() => '?').join(', ')})`); args.push(...f.statuses); }
    if (Number.isFinite(f.since)) { where.push('received_at >= ?'); args.push(f.since); }
    if (Number.isFinite(f.until)) { where.push('received_at < ?'); args.push(f.until); }
    if (typeof f.q === 'string' && f.q.trim()) {
      const like = '%' + f.q.trim().replace(/[\\%_]/g, c => '\\' + c) + '%';
      where.push("(subject LIKE ? ESCAPE '\\' OR serial LIKE ? ESCAPE '\\' OR type LIKE ? ESCAPE '\\' OR public_id = ?)");
      args.push(like, like, like, f.q.trim());
    }
    const w = where.length ? 'WHERE ' + where.join(' AND ') : '';
    const limit = Math.max(1, Math.min(f.max || 500, Number(f.limit) || 25));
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
    const r = q.addDelivery.run(d.eventId, n(d.routeId), n(d.destinationId), status, n(d.nextAttemptAt), n(d.body), now(), n(d.batchId === 'self' ? null : d.batchId));
    const id = Number(r.lastInsertRowid);
    if (d.batchId === 'self') db.prepare('UPDATE deliveries SET batch_id = id WHERE id = ?').run(id);
    return id;
  }

  /** The batch still collecting for a route and destination: its first message, or null. */
  function openBatch(routeId, destinationId, windowMs, at = now()) {
    const r = db.prepare(`SELECT * FROM deliveries WHERE route_id = ? AND destination_id = ? AND batch_id = id
                          AND status IN ('queued', 'held') AND attempts = 0 AND created_at + ? > ? ORDER BY id DESC LIMIT 1`)
      .get(Number(routeId), Number(destinationId), windowMs, at);
    return r ? deliveryRow(r) : null;
  }
  /** Every message of a batch, the first one first. */
  const batchRows = leaderId => db.prepare('SELECT * FROM deliveries WHERE batch_id = ? ORDER BY id').all(Number(leaderId)).map(deliveryRow);
  /** The first message of a batch is done: the others take its outcome. → their event ids */
  function finishBatch(leaderId) {
    const l = db.prepare('SELECT * FROM deliveries WHERE id = ?').get(Number(leaderId));
    if (!l || !['delivered', 'failed', 'cancelled'].includes(l.status)) return [];
    const rows = db.prepare("SELECT event_id FROM deliveries WHERE batch_id = ? AND id != ? AND status = 'collected'").all(l.id, l.id);
    db.prepare(`UPDATE deliveries SET status = ?, attempts = ?, last_attempt_at = ?, last_status = ?, last_error = ?, done_at = ?
                WHERE batch_id = ? AND id != ? AND status = 'collected'`)
      .run(l.status, l.attempts, l.last_attempt_at, l.last_status, l.last_error, l.done_at, l.id, l.id);
    return [...new Set(rows.map(r => r.event_id))];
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


  // ── Destinations ──
  const destRow = r => (r ? {
    id: r.id, name: r.name, type: r.type, settings: parse(r.settings) || {}, secrets: r.secrets || null,
    enabled: !!r.enabled, pausedUntil: r.paused_until, createdAt: r.created_at, updatedAt: r.updated_at,
  } : null);
  const listDestinations = () => db.prepare('SELECT * FROM destinations ORDER BY name COLLATE NOCASE, id').all().map(destRow);
  const getDestination = id => destRow(db.prepare('SELECT * FROM destinations WHERE id = ?').get(Number(id)));
  /** { id?, name, type, settings, secrets (sealed text or null), enabled } → id */
  function saveDestination(d) {
    const t = now();
    if (d.id) {
      db.prepare('UPDATE destinations SET name = ?, type = ?, settings = ?, secrets = ?, enabled = ?, updated_at = ? WHERE id = ?')
        .run(d.name, d.type, JSON.stringify(d.settings || {}), n(d.secrets), d.enabled === false ? 0 : 1, t, Number(d.id));
      return Number(d.id);
    }
    const r = db.prepare('INSERT INTO destinations (name, type, settings, secrets, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(d.name, d.type, JSON.stringify(d.settings || {}), n(d.secrets), d.enabled === false ? 0 : 1, t, t);
    return Number(r.lastInsertRowid);
  }
  /** Removing a destination cancels what was still waiting for it. */
  function deleteDestination(id) {
    db.exec('BEGIN');
    try {
      db.prepare("UPDATE deliveries SET status = 'cancelled', done_at = ? WHERE destination_id = ? AND status IN ('queued', 'retrying', 'held', 'collected')").run(now(), Number(id));
      const c = Number(db.prepare('DELETE FROM destinations WHERE id = ?').run(Number(id)).changes);
      db.exec('COMMIT');
      return c > 0;
    } catch (err) { db.exec('ROLLBACK'); throw err; }
  }

  // ── Routes ──
  const routeRow = r => (r ? {
    id: r.id, name: r.name, position: r.position, enabled: !!r.enabled, builtin: r.builtin, spec: parse(r.spec) || {},
    destinationIds: db.prepare('SELECT destination_id FROM route_destinations WHERE route_id = ? ORDER BY destination_id').all(r.id).map(x => x.destination_id),
    createdAt: r.created_at, updatedAt: r.updated_at,
  } : null);
  const listRoutes = () => db.prepare('SELECT * FROM routes ORDER BY position, id').all().map(routeRow);
  const getRoute = id => routeRow(db.prepare('SELECT * FROM routes WHERE id = ?').get(Number(id)));
  /** { id?, name, enabled, spec, destinationIds } → id */
  function saveRoute(r) {
    const t = now();
    db.exec('BEGIN');
    try {
      let id = Number(r.id) || 0;
      if (id) {
        db.prepare('UPDATE routes SET name = ?, enabled = ?, spec = ?, updated_at = ? WHERE id = ?').run(r.name, r.enabled === false ? 0 : 1, JSON.stringify(r.spec || {}), t, id);
      } else {
        const pos = (db.prepare('SELECT MAX(position) AS p FROM routes').get().p ?? -1) + 1;
        id = Number(db.prepare('INSERT INTO routes (name, position, enabled, builtin, spec, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(r.name, pos, r.enabled === false ? 0 : 1, n(r.builtin), JSON.stringify(r.spec || {}), t, t).lastInsertRowid);
      }
      if (Array.isArray(r.destinationIds)) {
        db.prepare('DELETE FROM route_destinations WHERE route_id = ?').run(id);
        const add = db.prepare('INSERT OR IGNORE INTO route_destinations (route_id, destination_id) VALUES (?, ?)');
        for (const d of r.destinationIds) add.run(id, Number(d));
      }
      db.exec('COMMIT');
      return id;
    } catch (err) { db.exec('ROLLBACK'); throw err; }
  }
  const deleteRoute = id => Number(db.prepare('DELETE FROM routes WHERE id = ?').run(Number(id)).changes) > 0;
  function orderRoutes(ids) {
    const set = db.prepare('UPDATE routes SET position = ? WHERE id = ?');
    db.exec('BEGIN');
    try { ids.forEach((id, i) => set.run(i, Number(id))); db.exec('COMMIT'); } catch (err) { db.exec('ROLLBACK'); throw err; }
  }

  // ── "At most N per window" ──
  function throttleHit(key, { limit, windowMs }, at = now()) {
    const row = db.prepare('SELECT window_start, count FROM throttle_state WHERE key = ?').get(key);
    if (!row || row.window_start + windowMs <= at) {
      db.prepare('INSERT INTO throttle_state (key, window_start, count, expires_at) VALUES (?, ?, 1, ?) ON CONFLICT(key) DO UPDATE SET window_start = excluded.window_start, count = 1, expires_at = excluded.expires_at')
        .run(key, at, at + windowMs);
      return true;
    }
    if (row.count >= limit) return false;
    db.prepare('UPDATE throttle_state SET count = count + 1 WHERE key = ?').run(key);
    return true;
  }

  // ── For the pages ──
  /** Deliveries of several events, with route and destination names. */
  function deliveryRows(eventIds) {
    if (!eventIds.length) return [];
    return db.prepare(`SELECT d.*, r.name AS route_name, x.name AS destination_name, x.type AS destination_type FROM deliveries d
                       LEFT JOIN routes r ON r.id = d.route_id LEFT JOIN destinations x ON x.id = d.destination_id
                       WHERE d.event_id IN (${eventIds.map(() => '?').join(', ')}) ORDER BY d.id`).all(...eventIds)
      .map(r => ({ ...deliveryRow(r), routeName: r.route_name, destinationName: r.destination_name, destinationType: r.destination_type }));
  }
  /** Per destination: the last delivery tried, how many wait, sent in 7 days. */
  function destinationHealth(at = now()) {
    const out = {};
    for (const r of db.prepare(`SELECT destination_id AS id,
        SUM(status IN ('queued', 'retrying', 'collected')) AS waiting, SUM(status = 'held') AS held,
        SUM(status = 'delivered' AND done_at >= ?) AS sent7, SUM(status = 'failed' AND done_at >= ?) AS failed7
        FROM deliveries WHERE destination_id IS NOT NULL GROUP BY destination_id`).all(at - 7 * DAY, at - 7 * DAY)) {
      out[r.id] = { waiting: r.waiting || 0, held: r.held || 0, sent7: r.sent7 || 0, failed7: r.failed7 || 0, last: null };
    }
    for (const r of db.prepare(`SELECT d.* FROM deliveries d JOIN (SELECT destination_id, MAX(last_attempt_at) AS t FROM deliveries
        WHERE last_attempt_at IS NOT NULL GROUP BY destination_id) m ON m.destination_id = d.destination_id AND m.t = d.last_attempt_at`).all()) {
      const h = (out[r.destination_id] ||= { waiting: 0, held: 0, sent7: 0, failed7: 0, last: null });
      if (!h.last || r.id > h.last.id) h.last = deliveryRow(r);
    }
    return out;
  }
  /** Per route: messages delivered and failed since `since`. */
  function routeCounts(since) {
    const out = {};
    for (const r of db.prepare(`SELECT route_id AS id, SUM(status = 'delivered') AS sent, SUM(status = 'failed') AS failed,
        SUM(status IN ('queued', 'retrying', 'collected')) AS waiting FROM deliveries WHERE route_id IS NOT NULL AND created_at >= ? GROUP BY route_id`).all(since)) {
      out[r.id] = { sent: r.sent || 0, failed: r.failed || 0, waiting: r.waiting || 0 };
    }
    return out;
  }
  /** Send a delivery again from the start (Send again). A message of a batch goes on
      its own; the first of a batch takes the others with it. */
  function requeue(id, at = now()) {
    const r = db.prepare('SELECT id, batch_id FROM deliveries WHERE id = ?').get(Number(id));
    if (!r) return;
    const leader = r.batch_id !== null && r.batch_id === r.id;
    db.prepare(`UPDATE deliveries SET status = 'queued', attempts = 0, next_attempt_at = ?, done_at = NULL${leader || r.batch_id === null ? '' : ', batch_id = NULL'} WHERE id = ?`).run(at, r.id);
    if (leader) db.prepare("UPDATE deliveries SET status = 'collected', done_at = NULL WHERE batch_id = ? AND id != ? AND status IN ('failed', 'cancelled')").run(r.id, r.id);
  }
  /** A destination turned back on: what was held for it goes. */
  const releaseHeld = (destinationId, at = now()) =>
    Number(db.prepare("UPDATE deliveries SET status = 'queued', next_attempt_at = ? WHERE destination_id = ? AND status = 'held'").run(at, Number(destinationId)).changes);
  /** Failed deliveries in the last `since` ms, newest first, for Home and the Destinations page. */
  const failedSince = since => db.prepare(`SELECT COUNT(*) AS c, COUNT(DISTINCT destination_id) AS d FROM deliveries WHERE status = 'failed' AND done_at >= ?`).get(since);
  const getEventById = id => eventRow(db.prepare('SELECT * FROM events WHERE id = ?').get(Number(id)));
  const getDelivery = id => { const r = db.prepare('SELECT * FROM deliveries WHERE id = ?').get(Number(id)); return r ? deliveryRow(r) : null; };
  /** An event's status, from its deliveries. */
  function settleEvent(eventId) {
    const ds = q.forEvent.all(eventId).map(deliveryRow);
    let status;
    if (!ds.length) status = 'unrouted';
    else if (ds.some(d => d.status === 'failed')) status = 'failed';
    else if (ds.some(d => d.status === 'retrying')) status = 'retrying';
    else if (ds.some(d => d.status === 'queued' || d.status === 'collected')) status = 'queued';
    else if (ds.some(d => d.status === 'held')) status = 'held';
    else if (ds.some(d => d.status === 'delivered')) status = 'delivered';
    else status = 'unrouted';            // every one cancelled
    q.setStatus.run(status, eventId);
    return status;
  }

  const close = () => db.close();

  return {
    addEvent, getEvent, getEventById, listEvents, eventCounts, setEventStatus, addToEvent, settleEvent,
    addDelivery, updateDelivery, getDelivery, requeue, openBatch, batchRows, finishBatch, releaseHeld, failedSince, dueDeliveries, deliveriesFor, deliveryRows,
    listDestinations, getDestination, saveDestination, deleteDestination, destinationHealth,
    listRoutes, getRoute, saveRoute, deleteRoute, orderRoutes, routeCounts, throttleHit,
    prune, snapshot, close, db,
  };
}

module.exports = { open, DB_FILE, SNAPSHOT_FILE, STATUSES, DELIVERY_STATUSES };
