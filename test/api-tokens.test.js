'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { create, TOKEN_RE } = require('../lib/api-tokens');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mdmlens-tokens-'));

test('a token is handed out once, stored only as a hash, and found again', () => {
  const dir = tmp(), store = create({ dataDir: dir });
  const { token, secret } = store.make({ name: 'Power BI', scope: 'stats', days: 90, createdBy: 'owner' });
  assert.match(secret, TOKEN_RE);
  assert.equal(token.scope, 'stats');
  const file = fs.readFileSync(path.join(dir, 'api-tokens.json'), 'utf8');
  assert.ok(!file.includes(secret));
  assert.equal((fs.statSync(path.join(dir, 'api-tokens.json')).mode & 0o777), 0o600);
  assert.equal(create({ dataDir: dir }).find(secret).name, 'Power BI');
  assert.equal(store.find(secret.slice(0, -1) + (secret.endsWith('A') ? 'B' : 'A')), null);
  assert.equal(store.find('not a token'), null);
});

test('expired and revoked tokens stop working', () => {
  let t = 1_000_000;
  const store = create({ dataDir: tmp(), now: () => t });
  const a = store.make({ name: 'A', scope: 'devices', days: 30 });
  const b = store.make({ name: 'B', scope: 'stats', days: null });
  t += 31 * 86400000;
  assert.equal(store.find(a.secret), null);
  assert.ok(store.list().find(x => x.name === 'A').expired);
  assert.ok(store.find(b.secret));
  store.revoke(b.token.id);
  assert.equal(store.find(b.secret), null);
});

test('bad input is refused with a message for the person', () => {
  const store = create({ dataDir: tmp() });
  for (const bad of [{ name: '', scope: 'stats' }, { name: 'X', scope: 'write' }, { name: 'X', scope: 'stats', days: 7 }, { name: 'X', scope: 'stats', sites: [] }, { name: 'X', scope: 'stats', sites: ['abc'] }]) {
    assert.throws(() => store.make(bad), e => e.userError === true);
  }
  store.make({ name: 'Same', scope: 'stats', days: null });
  assert.throws(() => store.make({ name: 'same', scope: 'stats', days: null }), /already a token/);
});
