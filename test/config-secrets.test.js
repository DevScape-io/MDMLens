'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const box = require('../lib/secret-box');
const cs = require('../lib/config-secrets');

const key = crypto.randomBytes(32);
const sample = () => ({
  jamf: { baseUrl: 'https://x.jamfcloud.com', clientId: 'id', clientSecret: 'jamf-secret' },
  notify: { smtp: { host: 'mail.example.org', password: 'mail-pass' }, webhook: { url: 'https://hooks.slack.com/T/B/x', format: 'slack' } },
});

test('forDisk seals every secret and leaves the rest alone; openSecrets reverses it', () => {
  const cfg = sample();
  const disk = cs.forDisk(cfg, key);
  assert.equal(cfg.jamf.clientSecret, 'jamf-secret');                 // the config in memory is untouched
  assert.ok(box.isSealed(disk.jamf.clientSecret));
  assert.ok(box.isSealed(disk.notify.smtp.password));
  assert.ok(box.isSealed(disk.notify.webhook.url));
  assert.equal(disk.jamf.clientId, 'id');
  assert.equal(disk.notify.smtp.host, 'mail.example.org');
  const back = JSON.parse(JSON.stringify(disk));
  const r = cs.openSecrets(back, key);
  assert.deepEqual(back, cfg);
  assert.equal(r.opened.length, 3);
  assert.equal(cs.forDisk(disk, key).jamf.clientSecret, disk.jamf.clientSecret);   // never sealed twice
});

test('without a key nothing changes on disk, and plain secrets are reported', () => {
  const cfg = sample();
  assert.equal(cs.forDisk(cfg, null), cfg);
  const r = cs.openSecrets(cfg, key);
  assert.deepEqual(r.plain, cs.PATHS);
  assert.match(cs.describe(r), /3 not yet encrypted/);
});

test('a secret sealed with another key stays sealed and is written back unchanged', () => {
  const disk = cs.forDisk(sample(), crypto.randomBytes(32));
  const sealed = disk.notify.smtp.password;
  const r = cs.openSecrets(disk, key);
  assert.equal(r.unreadable.length, 3);
  assert.equal(disk.notify.smtp.password, sealed);
  assert.equal(cs.forDisk(disk, key).notify.smtp.password, sealed);
  assert.match(cs.describe(r), /could NOT be decrypted/);
  const none = cs.forDisk(sample(), key);
  assert.equal(cs.openSecrets(none, null).unreadable.length, 3);        // key taken away
});

test('missing sections and empty values are skipped', () => {
  const cfg = { jamf: { clientSecret: '' }, notify: {} };
  assert.deepEqual(cs.forDisk(cfg, key), cfg);
  assert.deepEqual(cs.openSecrets({}, key), { opened: [], plain: [], unreadable: [] });
});

test('the server encrypts plain secrets in config.json at start-up when it has a key', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mdmlens-cfg-'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(sample()));
  const env = { ...process.env, DATA_DIR: dir, PORT: '0', HOST: '127.0.0.1', MDMLENS_SECRET_KEY: key.toString('base64'),
    APPLE_SECURITY_FEED: 'off', ADMIN_PASSWORD: 'x'.repeat(16) };
  delete env.MDMLENS_SECRET_KEY_FILE;
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', d => { out += d; });
  child.stderr.on('data', d => { out += d; });
  const deadline = Date.now() + 15000;
  while (!/MDMLens\s+http/.test(out) && Date.now() < deadline) await new Promise(r => setTimeout(r, 100));
  child.kill('SIGTERM');
  await new Promise(r => child.once('exit', r));
  assert.match(out, /Encryption key loaded \(fingerprint [0-9a-f]{8}\)/);
  assert.match(out, /Encrypted 3 stored secrets/);
  const stored = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
  assert.ok(box.isSealed(stored.jamf.clientSecret));
  assert.equal(box.open(stored.notify.webhook.url, key, 'config:notify.webhook.url'), 'https://hooks.slack.com/T/B/x');
  assert.doesNotMatch(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'), /jamf-secret|mail-pass|hooks\.slack/);
  fs.rmSync(dir, { recursive: true, force: true });
});
