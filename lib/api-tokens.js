'use strict';
// ── Read-only API tokens ─────────────────────────────────────────────────────
// An Owner can make a token for another tool (Power BI, Grafana, a script) to
// read MDMLens's figures over HTTPS without an account:
//   Authorization: Bearer mdml_…   on GET /api/read/…
// Each token is read-only by construction (only GET routes under /api/read
// accept it), may be limited to some sites, and can expire. Its scope says
// what it reads:
//   'stats'    counts, shares, trends and alerts — never a device (like a share link)
//   'devices'  the above plus the computer and mobile device lists
//
//   const tokens = require('./lib/api-tokens').create({ dataDir, now });
//
// File, written atomically with mode 0600:
//   <dataDir>/api-tokens.json  { v, tokens: [{ id, name, hash, scope, sites, createdAt, createdBy,
//                                              expiresAt, lastUsedAt, uses }] }
//   hash is the sha256 of the token; the token itself is handed out once and
//   never stored. A file that can't be read is set aside and every token stops working.
//
// Returned by create():
//   list()                                        → public tokens (no hash), newest first
//   make({ name, scope, sites, days, createdBy }) → { token: public, secret }; days 30 | 90 | 365 | null
//   revoke(id)                                    → the public token removed, or null
//   find(secret)                                  → the stored token if it matches one that has not expired, else null
//   noteUse(id)                                   → records a use (saved at most every 10 minutes)
// Errors for the person are thrown with .userError = true.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const FILE_VERSION = 1;
const MAX_TOKENS = 25;
const MAX_NAME = 80;
const EXPIRY_DAYS = [30, 90, 365];
const SCOPES = ['stats', 'devices'];
const PREFIX = 'mdml_';
const TOKEN_RE = /^mdml_[A-Za-z0-9_-]{43}$/;          // prefix + 32 random bytes, base64url
const SITE_ID_RE = /^-?\d{1,10}$/;
const DAY = 24 * 60 * 60 * 1000;
const SAVE_EVERY = 10 * 60 * 1000;

const userError = message => Object.assign(new Error(message), { userError: true });
const hashOf = secret => crypto.createHash('sha256').update(String(secret)).digest('hex');
const isObject = x => !!x && typeof x === 'object' && !Array.isArray(x);

function create({ dataDir, now = Date.now } = {}) {
  if (!dataDir) throw new Error('api-tokens: dataDir is required');
  const file = path.join(dataDir, 'api-tokens.json');
  let tokens = [];
  let lastSave = 0;

  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!isObject(data) || !Array.isArray(data.tokens) || !data.tokens.every(t => isObject(t) && typeof t.hash === 'string' && typeof t.id === 'string')) throw new Error('bad shape');
    tokens = data.tokens;
  } catch (err) {
    if (err.code !== 'ENOENT') {
      try { fs.renameSync(file, `${file}.corrupt-${now()}`); } catch { /* nothing to set aside */ }
      console.warn('[api-tokens] api-tokens.json could not be read; it was set aside and no API token works until it is restored');
    }
  }

  function save() {
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    const fd = fs.openSync(tmp, 'w', 0o600);
    try { fs.writeSync(fd, JSON.stringify({ v: FILE_VERSION, tokens })); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
    lastSave = now();
  }
  const expired = t => t.expiresAt !== null && t.expiresAt <= now();
  const publicToken = t => ({
    id: t.id, name: t.name, scope: t.scope, sites: Array.isArray(t.sites) ? [...t.sites] : null, createdAt: t.createdAt, createdBy: t.createdBy || null,
    expiresAt: t.expiresAt ?? null, lastUsedAt: t.lastUsedAt ?? null, uses: t.uses || 0, expired: expired(t),
  });

  const list = () => [...tokens].sort((a, b) => b.createdAt - a.createdAt).map(publicToken);

  function make({ name, scope, sites, days, createdBy } = {}) {
    const clean = typeof name === 'string' ? name.replace(/\s+/g, ' ').trim() : '';
    if (!clean) throw userError('Give the token a name, so you know later which tool uses it (for example "Power BI").');
    if (clean.length > MAX_NAME) throw userError(`A name can be at most ${MAX_NAME} characters.`);
    if (tokens.some(t => t.name.toLowerCase() === clean.toLowerCase())) throw userError(`There is already a token called "${clean}". Choose another name.`);
    if (!SCOPES.includes(scope)) throw userError('Choose what the token may read: statistics only, or statistics and device lists.');
    let siteList = null;
    if (sites !== null && sites !== undefined) {
      if (!Array.isArray(sites) || !sites.length) throw userError('Choose at least one site, or all sites.');
      siteList = [...new Set(sites.map(s => String(s).trim()))];
      if (siteList.length > 200 || siteList.some(s => !SITE_ID_RE.test(s))) throw userError("One of the chosen sites isn't valid.");
    }
    if (days !== null && !EXPIRY_DAYS.includes(days)) throw userError('Choose when the token stops working: after 30, 90 or 365 days, or never.');
    if (tokens.length >= MAX_TOKENS) throw userError(`At most ${MAX_TOKENS} API tokens. Revoke one you no longer need first.`);
    const secret = PREFIX + crypto.randomBytes(32).toString('base64url');
    const t = now();
    const token = {
      id: crypto.randomBytes(8).toString('hex'), name: clean, hash: hashOf(secret), scope, sites: siteList,
      createdAt: t, createdBy: createdBy || null, expiresAt: days === null ? null : t + days * DAY, lastUsedAt: null, uses: 0,
    };
    tokens.push(token);
    save();
    return { token: publicToken(token), secret };
  }

  function revoke(id) {
    const i = tokens.findIndex(t => t.id === id);
    if (i < 0) return null;
    const [gone] = tokens.splice(i, 1);
    save();
    return publicToken(gone);
  }

  function find(secret) {
    if (typeof secret !== 'string' || !TOKEN_RE.test(secret)) return null;
    const want = Buffer.from(hashOf(secret), 'hex');
    const hit = tokens.find(t => { const have = Buffer.from(t.hash, 'hex'); return have.length === want.length && crypto.timingSafeEqual(have, want); });
    return hit && !expired(hit) ? hit : null;
  }

  function noteUse(id) {
    const t = tokens.find(x => x.id === id);
    if (!t) return;
    t.lastUsedAt = now();
    t.uses = (t.uses || 0) + 1;
    if (now() - lastSave >= SAVE_EVERY) {
      try { save(); } catch (err) { console.warn('[api-tokens] could not save:', err.message); }
    }
  }

  return { list, make, revoke, find, noteUse, EXPIRY_DAYS, SCOPES, MAX_TOKENS };
}

module.exports = { create, EXPIRY_DAYS, SCOPES, MAX_TOKENS, TOKEN_RE };
