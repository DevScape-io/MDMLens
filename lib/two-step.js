'use strict';
// ── Two-step sign-in: codes from an authenticator app ────────────────────────
// Time-based one-time codes as authenticator apps make them (RFC 6238 on top
// of RFC 4226), and the one-time recovery codes that stand in for a lost
// phone. Node built-ins only; nothing here touches a file. lib/accounts.js
// keeps the secret and decides who has two-step sign-in on.
//
//   newSecret()                         → a fresh 20-byte secret as base32 (32 characters)
//   codeAt(secret, timeMs, opts?)       → the code for that moment, e.g. '287082'
//   verify(secret, typed, { now, window, after })
//                                       → the time-step the code belongs to, or null.
//                                         `window` steps either side of now are accepted
//                                         (1: the previous, current and next code); a step
//                                         at or before `after` is refused, which is how a
//                                         code is kept from being used twice.
//   stepAt(timeMs)                      → the 30-second time-step a moment falls in
//   groupKey(secret)                    → 'ABCD EFGH …' for typing into an app by hand
//   otpauthUri({ secret, account, issuer }) → the otpauth:// address apps understand
//   looksLikeCode(typed)                → true for six digits (spaces allowed)
//   newRecoveryCodes(n = 10)            → ['k7m2p-x9w4r', …]
//   cleanRecoveryCode(typed)            → the code as stored ('k7m2px9w4r'), or '' when it can't be one
//   base32Encode(buffer), base32Decode(text)
//
// opts for codeAt/hotp: { digits = 6, algorithm = 'sha1', step = 30 }. The
// defaults are the ones every authenticator app supports; the others exist for
// the RFC's test vectors.

const crypto = require('crypto');

const STEP_SECONDS = 30;
const DIGITS = 6;
const SECRET_BYTES = 20;
const ISSUER = 'MDMLens';
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
// Recovery codes: no 0/o, 1/i/l, so one read aloud or copied by hand survives.
const RECOVERY_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
const RECOVERY_LENGTH = 10;

function base32Encode(buf) {
  let bits = 0, value = 0, out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

// Spaces, hyphens, padding and lower case are fine; anything else throws.
function base32Decode(text) {
  const clean = String(text).toUpperCase().replace(/[\s=-]/g, '');
  const bytes = [];
  let bits = 0, value = 0;
  for (const ch of clean) {
    const i = B32.indexOf(ch);
    if (i < 0) throw new Error('two-step: not a base32 key');
    value = ((value << 5) | i) & 0xfff;
    bits += 5;
    if (bits >= 8) { bytes.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(bytes);
}

const newSecret = () => base32Encode(crypto.randomBytes(SECRET_BYTES));

// RFC 4226: HMAC over the 8-byte counter, dynamic truncation, last `digits` digits.
function hotp(key, counter, { digits = DIGITS, algorithm = 'sha1' } = {}) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const mac = crypto.createHmac(algorithm, key).update(msg).digest();
  const at = mac[mac.length - 1] & 15;
  const number = ((mac[at] & 0x7f) << 24) | (mac[at + 1] << 16) | (mac[at + 2] << 8) | mac[at + 3];
  return String(number % 10 ** digits).padStart(digits, '0');
}

const stepAt = (timeMs, step = STEP_SECONDS) => Math.floor(timeMs / 1000 / step);

function codeAt(secret, timeMs, opts = {}) {
  const key = Buffer.isBuffer(secret) ? secret : base32Decode(secret);
  return hotp(key, stepAt(timeMs, opts.step), opts);
}

const digitsOnly = typed => (typeof typed === 'string' ? typed.replace(/[\s-]/g, '') : '');
const looksLikeCode = typed => /^\d{6}$/.test(digitsOnly(typed));

function verify(secret, typed, { now = Date.now(), window = 1, after = null } = {}) {
  const code = digitsOnly(typed);
  if (!/^\d{6}$/.test(code)) return null;
  let key;
  try { key = Buffer.isBuffer(secret) ? secret : base32Decode(secret); } catch { return null; }
  if (!key.length) return null;
  const current = stepAt(now), given = Buffer.from(code);
  let found = null;
  // Every candidate is worked out and compared, whichever one matches.
  for (let step = current - window; step <= current + window; step++) {
    if (step < 0) continue;
    const same = crypto.timingSafeEqual(Buffer.from(hotp(key, step)), given);
    if (same && found === null) found = step;
  }
  if (found === null) return null;
  if (Number.isFinite(after) && found <= after) return null;
  return found;
}

const groupKey = secret => String(secret).replace(/(.{4})(?=.)/g, '$1 ');

function otpauthUri({ secret, account, issuer = ISSUER }) {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
  return `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}`;
}

function newRecoveryCodes(n = 10) {
  const one = () => {
    let s = '';
    for (let i = 0; i < RECOVERY_LENGTH; i++) s += RECOVERY_ALPHABET[crypto.randomInt(RECOVERY_ALPHABET.length)];
    return `${s.slice(0, 5)}-${s.slice(5)}`;
  };
  const codes = new Set();
  while (codes.size < n) codes.add(one());
  return [...codes];
}

function cleanRecoveryCode(typed) {
  if (typeof typed !== 'string' || typed.length > 64) return '';
  const code = typed.toLowerCase().replace(/[\s-]/g, '');
  return code.length === RECOVERY_LENGTH && [...code].every(c => RECOVERY_ALPHABET.includes(c)) ? code : '';
}

module.exports = {
  newSecret, codeAt, verify, stepAt, hotp, groupKey, otpauthUri, looksLikeCode,
  newRecoveryCodes, cleanRecoveryCode, base32Encode, base32Decode,
  STEP_SECONDS, DIGITS, ISSUER,
};
