'use strict';
// ── Dashboard share links ────────────────────────────────────────────────────
// An Owner can make a secret link that shows the stats dashboard (counts and
// shares, never a device) without signing in — for a screen on a wall, or to
// send to someone once. Each link can be limited to some sites and can expire.
//
//   const links = require('./lib/share-links').create({ dataDir, now });
//
// File, written atomically (temp file + rename) with mode 0600:
//   <dataDir>/share-links.json  { v, links: [{ id, name, hash, sites, createdAt, createdBy,
//                                              expiresAt, lastOpenedAt, opens }] }
//   hash is the sha256 of the token: the token itself is never stored, so the
//   file (or a backup of it) does not open anything. The token is handed out
//   once, when the link is made. A file that can't be read is set aside
//   (<file>.corrupt-<time>) and the store starts empty: every link stops working.
//
// Returned by create():
//   list()                           → public links (no hash), newest first, each with `expired`
//   make({ name, sites, days, createdBy }) → { link, token }; days 7 | 30 | 90 | 365 | null (never)
//   revoke(id)                       → the public link removed, or null
//   find(token)                      → the stored link, when the token is one of a link
//                                      that has not expired; null otherwise (one answer for
//                                      unknown, revoked and expired)
//   noteOpen(id, { page })           → counts an open of the page (page: true) or just
//                                      notes the time (the page reading its numbers again)
// Errors for the person (bad name, sites, expiry, too many) are thrown as
// Error with .userError = true and a message to show as it is.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const FILE_VERSION = 1;
const MAX_LINKS = 50;
const MAX_NAME = 80;
const EXPIRY_DAYS = [7, 30, 90, 365];
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;             // 32 random bytes, base64url
const SITE_ID_RE = /^-?\d{1,10}$/;
const DAY = 24 * 60 * 60 * 1000;
const SAVE_TIME_EVERY = 10 * 60 * 1000;             // a page re-reading its numbers moves "last opened" on disk at most this often

const userError = message => Object.assign(new Error(message), { userError: true });
const hashOf = token => crypto.createHash('sha256').update(String(token)).digest('hex');
const isObject = x => !!x && typeof x === 'object' && !Array.isArray(x);

function create({ dataDir, now = Date.now } = {}) {
  if (!dataDir) throw new Error('share-links: dataDir is required');
  const file = path.join(dataDir, 'share-links.json');
  let links = [];
  let lastSave = 0;

  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!isObject(data) || !Array.isArray(data.links) || !data.links.every(l => isObject(l) && typeof l.hash === 'string' && typeof l.id === 'string')) throw new Error('bad shape');
    links = data.links;
  } catch (err) {
    if (err.code !== 'ENOENT') {
      try { fs.renameSync(file, `${file}.corrupt-${now()}`); } catch { /* nothing to set aside */ }
      console.warn('[share] share-links.json could not be read; it was set aside and no share link works until it is restored');
    }
  }

  function save() {
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    const fd = fs.openSync(tmp, 'w', 0o600);
    try { fs.writeSync(fd, JSON.stringify({ v: FILE_VERSION, links })); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
    lastSave = now();
  }
  const expired = l => l.expiresAt !== null && l.expiresAt <= now();
  const publicLink = l => ({
    id: l.id, name: l.name, sites: Array.isArray(l.sites) ? [...l.sites] : null, createdAt: l.createdAt, createdBy: l.createdBy || null,
    expiresAt: l.expiresAt ?? null, lastOpenedAt: l.lastOpenedAt ?? null, opens: l.opens || 0, expired: expired(l),
  });

  function list() {
    return [...links].sort((a, b) => b.createdAt - a.createdAt).map(publicLink);
  }

  function make({ name, sites, days, createdBy } = {}) {
    const clean = typeof name === 'string' ? name.replace(/\s+/g, ' ').trim() : '';
    if (!clean) throw userError('Give the link a name, so you know later where it went (for example "Lobby screen").');
    if (clean.length > MAX_NAME) throw userError(`A name can be at most ${MAX_NAME} characters.`);
    if (links.some(l => l.name.toLowerCase() === clean.toLowerCase())) throw userError(`There is already a link called "${clean}". Choose another name.`);
    let siteList = null;
    if (sites !== null && sites !== undefined) {
      if (!Array.isArray(sites) || !sites.length) throw userError('Choose at least one site, or all sites.');
      siteList = [...new Set(sites.map(s => String(s).trim()))];
      if (siteList.length > 200 || siteList.some(s => !SITE_ID_RE.test(s))) throw userError("One of the chosen sites isn't valid.");
    }
    if (days !== null && !EXPIRY_DAYS.includes(days)) throw userError('Choose when the link stops working: after 7, 30, 90 or 365 days, or never.');
    if (links.length >= MAX_LINKS) throw userError(`At most ${MAX_LINKS} share links. Revoke one you no longer need first.`);
    const token = crypto.randomBytes(32).toString('base64url');
    const t = now();
    const link = {
      id: crypto.randomBytes(8).toString('hex'), name: clean, hash: hashOf(token), sites: siteList,
      createdAt: t, createdBy: createdBy || null, expiresAt: days === null ? null : t + days * DAY, lastOpenedAt: null, opens: 0,
    };
    links.push(link);
    save();
    return { link: publicLink(link), token };
  }

  function revoke(id) {
    const i = links.findIndex(l => l.id === id);
    if (i < 0) return null;
    const [gone] = links.splice(i, 1);
    save();
    return publicLink(gone);
  }

  function find(token) {
    if (typeof token !== 'string' || !TOKEN_RE.test(token)) return null;
    const want = Buffer.from(hashOf(token), 'hex');
    const hit = links.find(l => { const have = Buffer.from(l.hash, 'hex'); return have.length === want.length && crypto.timingSafeEqual(have, want); });
    return hit && !expired(hit) ? hit : null;
  }

  function noteOpen(id, { page = false } = {}) {
    const l = links.find(x => x.id === id);
    if (!l) return;
    l.lastOpenedAt = now();
    if (page) l.opens = (l.opens || 0) + 1;
    if (page || now() - lastSave >= SAVE_TIME_EVERY) {
      try { save(); } catch (err) { console.warn('[share] could not save:', err.message); }
    }
  }

  return { list, make, revoke, find, noteOpen, publicLink, EXPIRY_DAYS, MAX_LINKS };
}

module.exports = { create, EXPIRY_DAYS, MAX_LINKS, TOKEN_RE };
