'use strict';

// Encrypts secrets that MDMLens keeps in /data (passwords, keys and webhook
// addresses for destinations) with a key that is NOT in /data, so a copy of
// the data folder or of a backup cannot be read on its own.
//
// The key is 32 random bytes, written base64 (or hex) in MDMLENS_SECRET_KEY.
// In Docker the container's start script reads it from a root-only file,
// /run/secrets/mdmlens_key (deploy/secret-key.sh makes and mounts it), before
// it hands over to the unprivileged user; MDMLENS_SECRET_KEY_FILE names
// another file. No key: secrets cannot be stored, and the server says so at
// start-up, but everything else works.
//
//   loadKey(env)            → Buffer(32) | null; throws on a key that is present but malformed
//   fingerprint(key)        → first 8 hex digits of SHA-256 of the key, safe to log and compare
//   seal(text, key, label)  → 'v1.<iv>.<tag>.<ciphertext>' (base64url), AES-256-GCM
//   open(sealed, key, label)→ text; throws if the key or label is wrong or the value was changed
//
// `label` binds a value to where it is used (e.g. 'destination:7:url'), so a
// sealed value copied into another field does not open there.

const crypto = require('crypto');
const fs = require('fs');

const KEY_BYTES = 32;
const IV_BYTES = 12;
const VERSION = 'v1';

function decodeKey(raw) {
  const text = String(raw).trim();
  let buf = null;
  if (/^[0-9a-f]{64}$/i.test(text)) buf = Buffer.from(text, 'hex');
  else if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(text)) buf = Buffer.from(text.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  if (!buf || buf.length !== KEY_BYTES) {
    throw new Error(`The encryption key must be ${KEY_BYTES} random bytes, written as base64 or hex (make one with: openssl rand -base64 32)`);
  }
  return buf;
}

function loadKey(env = process.env) {
  if (env.MDMLENS_SECRET_KEY) return decodeKey(env.MDMLENS_SECRET_KEY);
  if (env.MDMLENS_SECRET_KEY_FILE) {
    let raw;
    try { raw = fs.readFileSync(env.MDMLENS_SECRET_KEY_FILE, 'utf8'); } catch (err) {
      throw new Error(`Could not read the encryption key file ${env.MDMLENS_SECRET_KEY_FILE}: ${err.code || err.message}`);
    }
    return decodeKey(raw);
  }
  return null;
}

const fingerprint = key => crypto.createHash('sha256').update(key).digest('hex').slice(0, 8);

function seal(text, key, label = '') {
  if (!Buffer.isBuffer(key) || key.length !== KEY_BYTES) throw new Error('No encryption key');
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(`${VERSION}\n${label}`));
  const ct = Buffer.concat([cipher.update(String(text), 'utf8'), cipher.final()]);
  return [VERSION, iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), ct.toString('base64url')].join('.');
}

function open(sealed, key, label = '') {
  if (!Buffer.isBuffer(key) || key.length !== KEY_BYTES) throw new Error('No encryption key');
  const parts = typeof sealed === 'string' ? sealed.split('.') : [];
  if (parts.length !== 4 || parts[0] !== VERSION) throw new Error('Not a sealed value');
  const [, iv, tag, ct] = parts.map((p, i) => (i ? Buffer.from(p, 'base64url') : p));
  if (iv.length !== IV_BYTES || tag.length !== 16) throw new Error('Not a sealed value');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(Buffer.from(`${VERSION}\n${label}`));
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  } catch {
    throw new Error('The value could not be decrypted: wrong encryption key, or it was changed');
  }
}

const isSealed = v => typeof v === 'string' && v.startsWith(`${VERSION}.`) && v.split('.').length === 4;

module.exports = { loadKey, fingerprint, seal, open, isSealed, KEY_BYTES };
