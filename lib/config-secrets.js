'use strict';

// Keeps the secrets in config.json encrypted on disk while the server works
// with them in plain text in memory.
//
//   jamf.clientSecret       the Jamf Pro API client secret
//   notify.smtp.password    the mail server password
//   notify.webhook.url      the chat webhook address (it is the credential)
//
// openSecrets(config, key)  after reading config.json: opens sealed values in
//   place. Returns { opened, plain, unreadable } (counts and paths). A value
//   that cannot be opened (no key, or another key) is LEFT sealed in memory, so
//   it is written back unchanged and nothing is lost; the connection that uses
//   it fails until the right key is back or the secret is entered again.
// forDisk(config, key)  before writing config.json: a copy with every plain
//   secret sealed. Without a key the copy is the same as the config, as before.

const box = require('./secret-box');

const PATHS = ['jamf.clientSecret', 'notify.smtp.password', 'notify.webhook.url'];
const label = p => `config:${p}`;

function parentOf(obj, p) {
  const parts = p.split('.');
  let o = obj;
  for (const k of parts.slice(0, -1)) {
    if (!o || typeof o !== 'object') return null;
    o = o[k];
  }
  return o && typeof o === 'object' ? [o, parts[parts.length - 1]] : null;
}

function openSecrets(config, key) {
  const out = { opened: [], plain: [], unreadable: [] };
  for (const p of PATHS) {
    const at = parentOf(config, p);
    if (!at) continue;
    const [o, k] = at;
    const v = o[k];
    if (typeof v !== 'string' || !v) continue;
    if (!box.isSealed(v)) { out.plain.push(p); continue; }
    if (!key) { out.unreadable.push(p); continue; }
    try { o[k] = box.open(v, key, label(p)); out.opened.push(p); } catch { out.unreadable.push(p); }
  }
  return out;
}

function forDisk(config, key) {
  if (!key) return config;
  const copy = structuredClone(config);
  for (const p of PATHS) {
    const at = parentOf(copy, p);
    if (!at) continue;
    const [o, k] = at;
    const v = o[k];
    if (typeof v === 'string' && v && !box.isSealed(v)) o[k] = box.seal(v, key, label(p));
  }
  return copy;
}

/** Is any secret held in plain text or unopened (what the start-up log should mention)? */
const describe = r => [
  r.opened.length ? `${r.opened.length} opened` : '',
  r.plain.length ? `${r.plain.length} not yet encrypted` : '',
  r.unreadable.length ? `${r.unreadable.length} could NOT be decrypted (${r.unreadable.join(', ')})` : '',
].filter(Boolean).join(', ');

module.exports = { openSecrets, forDisk, describe, PATHS };
