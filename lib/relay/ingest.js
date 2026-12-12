'use strict';

// POST /in/jamf: where Jamf Pro delivers webhooks.
//
// In order, each request is:
//   1. refused with a plain 404 while the relay is off (as if the path did not exist);
//   2. paused (429) when its address has failed the key too often lately;
//   3. checked for the key, in the X-MDMLens-Key header (401 and counted if wrong);
//   4. checked against Jamf Cloud's addresses: noted on the event in "warn"
//      mode, refused (403) in "enforce" mode;
//   5. read as JSON (415 for another content type, 400 when unreadable);
//   6. stored, and only then answered 202, so Jamf Pro never waits on a
//      destination. Device details are added after the answer (onStored).
// Nothing of the body is ever written to the log.
//
// Keys are kept as SHA-256 hashes: [{ id, hash, createdAt, retiresAt }]. A key
// is shown once, when made; making a new one keeps the old ones working for a
// day (RETIRE_MS) so every webhook in Jamf Pro can be updated.

const crypto = require('crypto');
const jamf = require('./jamf');
const { Brake } = require('../brake');

const HEADER = 'x-mdmlens-key';
const RETIRE_MS = 24 * 60 * 60 * 1000;
const KEEP_DAYS = 30, HIGH_VOLUME_KEEP_DAYS = 3;

const hashKey = key => crypto.createHash('sha256').update(String(key)).digest('hex');

/** A new key → { key (show once), record (store) }; older keys get a retire time. */
function makeKey(existing = [], now = Date.now()) {
  const key = 'mlk_' + crypto.randomBytes(24).toString('base64url');
  const record = { id: crypto.randomBytes(4).toString('hex'), hash: hashKey(key), createdAt: now, retiresAt: null };
  const keys = existing.filter(k => !k.retiresAt || k.retiresAt > now)
    .map(k => ({ ...k, retiresAt: k.retiresAt && k.retiresAt < now + RETIRE_MS ? k.retiresAt : now + RETIRE_MS }));
  return { key, record, keys: [...keys, record] };
}

/** The key record matching `presented`, if it is still valid. Compares every key, in constant time each. */
function matchKey(keys, presented, now = Date.now()) {
  if (typeof presented !== 'string' || !presented || presented.length > 200) return null;
  const got = Buffer.from(hashKey(presented.trim()), 'hex');
  let hit = null;
  for (const k of keys || []) {
    if (!k || typeof k.hash !== 'string' || k.hash.length !== 64) continue;
    if (k.retiresAt && k.retiresAt <= now) continue;
    if (crypto.timingSafeEqual(got, Buffer.from(k.hash, 'hex')) && !hit) hit = k;
  }
  return hit;
}

/*  deps: { enabled(), store(), keys(), callerIp(req), ipCheck() → 'off'|'warn'|'enforce', isJamfIp(ip) → bool|null,
            onStored(stored, parsed)?, keepDays(type)?, now?, log? }
    Returns { gate, accept, stats }. Mount as app.post(path, gate, express.raw(...), accept):
    gate answers everything that needs no body (off, paused, key, address), so
    nobody without the key gets as far as sending one. */
function makeIngest(deps) {
  const now = deps.now || (() => Date.now());
  const log = deps.log || console;
  const failures = new Brake(20, { windowMs: 15 * 60 * 1000, max: 10000 });
  const stats = { accepted: 0, refusedKey: 0, refusedAddress: 0, unreadable: 0, notFromJamf: 0, lastAt: null, lastRefusal: null };
  const keepDays = deps.keepDays || (type => (jamf.HIGH_VOLUME.has(type) ? HIGH_VOLUME_KEEP_DAYS : KEEP_DAYS));
  const refuse = (res, status, error, why, ip) => {
    stats.lastRefusal = { at: now(), status, why, ip: ip || null };
    res.set('Connection', 'close').status(status).type('application/json').send(JSON.stringify({ error }));
  };

  function gate(req, res, next) {
    if (!deps.enabled()) return res.status(404).type('text/plain').send('Not found');
    const ip = deps.callerIp(req);
    if (failures.blocked(ip, now())) return refuse(res, 429, 'Too many attempts with a wrong key. Try again later.', 'paused', ip);
    const key = matchKey(deps.keys(), req.get(HEADER), now());
    if (!key) {
      failures.note(ip, now());
      stats.refusedKey++;
      log.warn(`[relay] Refused a webhook from ${ip}: ${req.get(HEADER) ? 'wrong' : 'no'} key`);
      return refuse(res, 401, 'Missing or wrong X-MDMLens-Key header.', 'key', ip);
    }
    const mode = deps.ipCheck();
    const fromJamf = mode === 'off' ? null : deps.isJamfIp(ip);
    if (fromJamf === false) {
      if (mode === 'enforce') {
        stats.refusedAddress++;
        log.warn(`[relay] Refused a webhook from ${ip}: not a Jamf Cloud address`);
        return refuse(res, 403, 'This address may not send webhooks here.', 'address', ip);
      }
      stats.notFromJamf++;
    }
    if (!req.is('application/json')) {
      stats.unreadable++;
      return refuse(res, 415, 'Send JSON: in the Jamf Pro webhook, set Content Type to JSON.', 'content-type', ip);
    }
    req.relay = { ip, fromJamf, keyId: key.id };
    next();
  }

  function accept(req, res) {
    const { ip, fromJamf, keyId } = req.relay || {};
    if (!keyId) return res.status(404).type('text/plain').send('Not found');     // gate did not run
    const text = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
    let parsed;
    try { parsed = jamf.parse(text, { now: now() }); } catch (err) {
      stats.unreadable++;
      return refuse(res, err.status || 400, err.message, 'unreadable', ip);
    }
    let stored;
    try {
      stored = deps.store().addEvent({
        source: 'jamf', type: parsed.type, receivedAt: now(), eventTime: parsed.eventTime, subject: parsed.subject,
        serial: parsed.serial, deviceKind: parsed.deviceKind, deviceId: parsed.deviceId, outcome: parsed.outcome,
        raw: text, keepDays: keepDays(parsed.type),
        normalized: { ...parsed.details, webhook: parsed.webhook, via: { ip, fromJamf, key: keyId } },
      });
    } catch (err) {
      log.error(`[relay] Could not store a ${parsed.type} event: ${err.message}`);
      return refuse(res, 503, 'The event could not be saved.', 'store', ip);
    }
    stats.accepted++;
    stats.lastAt = now();
    res.status(202).json({ id: stored.publicId });
    if (deps.onStored) setImmediate(() => { try { deps.onStored(stored, parsed); } catch (err) { log.warn(`[relay] after storing ${stored.publicId}: ${err.message}`); } });
  }

  return { gate, accept, stats: () => ({ ...stats }) };
}

module.exports = { makeIngest, makeKey, matchKey, hashKey, HEADER, RETIRE_MS };
