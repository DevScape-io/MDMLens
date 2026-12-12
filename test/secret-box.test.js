'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const box = require('../lib/secret-box');

const key = crypto.randomBytes(32);

test('seal and open round-trip, with a fresh IV each time', () => {
  const a = box.seal('hunter2 ✓', key, 'smtp:password');
  const b = box.seal('hunter2 ✓', key, 'smtp:password');
  assert.notEqual(a, b);
  assert.ok(box.isSealed(a));
  assert.equal(box.open(a, key, 'smtp:password'), 'hunter2 ✓');
});

test('the wrong key, the wrong label or a changed value does not open', () => {
  const s = box.seal('secret', key, 'destination:1:url');
  assert.throws(() => box.open(s, crypto.randomBytes(32), 'destination:1:url'), /could not be decrypted/);
  assert.throws(() => box.open(s, key, 'destination:2:url'), /could not be decrypted/);
  const parts = s.split('.');
  parts[3] = Buffer.from('tampered').toString('base64url');
  assert.throws(() => box.open(parts.join('.'), key, 'destination:1:url'), /could not be decrypted/);
  assert.throws(() => box.open('plain text', key), /Not a sealed value/);
  assert.equal(box.isSealed('https://hooks.slack.com/x'), false);
});

test('no key: sealing refuses', () => {
  assert.throws(() => box.seal('x', null), /No encryption key/);
  assert.throws(() => box.seal('x', Buffer.alloc(16)), /No encryption key/);
});

test('loadKey reads base64, base64url or hex, from the variable or a file', () => {
  assert.equal(box.loadKey({}), null);
  assert.deepEqual(box.loadKey({ MDMLENS_SECRET_KEY: key.toString('base64') }), key);
  assert.deepEqual(box.loadKey({ MDMLENS_SECRET_KEY: key.toString('base64url') }), key);
  assert.deepEqual(box.loadKey({ MDMLENS_SECRET_KEY: key.toString('hex') + '\n' }), key);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mdmlens-key-'));
  const file = path.join(dir, 'k');
  fs.writeFileSync(file, key.toString('base64') + '\n');
  assert.deepEqual(box.loadKey({ MDMLENS_SECRET_KEY_FILE: file }), key);
  assert.throws(() => box.loadKey({ MDMLENS_SECRET_KEY_FILE: path.join(dir, 'missing') }), /Could not read/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('loadKey refuses a key of the wrong size', () => {
  assert.throws(() => box.loadKey({ MDMLENS_SECRET_KEY: crypto.randomBytes(16).toString('base64') }), /32 random bytes/);
  assert.throws(() => box.loadKey({ MDMLENS_SECRET_KEY: 'not a key!' }), /32 random bytes/);
});

test('fingerprint is 8 hex digits and matches `base64 -d | sha256sum`', () => {
  const fp = box.fingerprint(key);
  assert.match(fp, /^[0-9a-f]{8}$/);
  assert.equal(fp, crypto.createHash('sha256').update(key).digest('hex').slice(0, 8));
});
