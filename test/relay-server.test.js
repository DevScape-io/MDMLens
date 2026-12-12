'use strict';
// POST /in/jamf and the relay's settings, through a real server.
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const CACHE_VERSION = Number(/const CACHE_VERSION = (\d+);/.exec(fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8'))[1]);
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mdmlens-relay-server-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  s.on('error', reject);
});

let dirs = 0;
function dataDir(config = {}) {
  const dir = path.join(scratch, `data-${++dirs}`);
  fs.mkdirSync(path.join(dir, 'cache'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ display: { orgName: 'Example Org' }, ...config }));
  fs.writeFileSync(path.join(dir, 'cache', 'computers.json'), JSON.stringify({ v: CACHE_VERSION, ts: Date.now(),
    data: [{ id: 11, name: 'Lab Mac', serialNumber: 'C02XYZ', siteId: -1, hardwareModel: 'MacBook Air', operatingSystemVersion: '15.2' }] }));
  return dir;
}

async function start(dir, env = {}) {
  const port = await freePort();
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, TMPDIR: os.tmpdir(), PASSWORD_HASH_COST: '10', PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dir,
      APPLE_SECURITY_FEED: 'off', RELAY_JAMF_IPS: 'off', ...env },
  });
  const server = { base: `http://127.0.0.1:${port}`, dir, output: '', cookie: '' };
  child.stdout.on('data', d => { server.output += d; });
  child.stderr.on('data', d => { server.output += d; });
  server.stop = () => new Promise(r => { if (child.exitCode !== null) return r(); child.once('exit', r); child.kill(); });
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw new Error(`server exited:\n${server.output}`);
    try { await fetch(`${server.base}/api/status`); return server; } catch { await new Promise(r => setTimeout(r, 50)); }
  }
  await server.stop();
  throw new Error(`server did not start:\n${server.output}`);
}

async function api(server, method, url, body) {
  const r = await fetch(server.base + url, {
    method, headers: { 'Content-Type': 'application/json', ...(server.cookie ? { Cookie: server.cookie } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const set = r.headers.get('set-cookie');
  if (set && /mdmlens_session=([0-9a-f]+)/.test(set)) server.cookie = `mdmlens_session=${/mdmlens_session=([0-9a-f]+)/.exec(set)[1]}`;
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* text */ }
  return { status: r.status, json, text };
}
const owner = server => api(server, 'POST', '/api/auth/setup', { username: 'owner', name: 'Owner', password: 'relay-plum-kettle-41' });

const hook = (server, { key, type = 'ComputerPolicyFinished', event, headers = {}, raw } = {}) => fetch(`${server.base}/in/jamf`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...(key ? { 'X-MDMLens-Key': key } : {}), ...headers },
  body: raw ?? JSON.stringify({ webhook: { id: 1, name: 'MDMLens', webhookEvent: type, eventTimestamp: Date.now() },
    event: event ?? { computer: { jssID: 11, deviceName: 'Lab Mac', serialNumber: 'C02XYZ' }, policyId: 3, successful: true } }),
});

const waitFor = async (fn, what) => {
  for (let i = 0; i < 60; i++) { const v = await fn(); if (v) return v; await new Promise(r => setTimeout(r, 25)); }
  assert.fail(`timed out waiting for ${what}`);
};

describe('server: Jamf webhook intake', () => {
  let server;
  before(async () => { server = await start(dataDir()); assert.equal((await owner(server)).status, 200); });
  after(() => server.stop());

  test('while the relay is off, /in/jamf is not there and relay.db is never made', async () => {
    const r = await hook(server, { key: 'mlk_anything' });
    assert.equal(r.status, 404);
    const view = await api(server, 'GET', '/api/admin/relay');
    assert.equal(view.status, 200);
    assert.equal(view.json.on, false);
    assert.equal(view.json.counts, null);
    assert.equal(fs.existsSync(path.join(server.dir, 'relay.db')), false);
  });

  let key;
  test('the owner turns it on and makes a key, which is shown once and stored only as a hash', async () => {
    assert.equal((await api(server, 'PUT', '/api/admin/relay', { enabled: true })).json.on, true);
    const made = await api(server, 'POST', '/api/admin/relay/keys');
    assert.equal(made.status, 200);
    key = made.json.key;
    assert.match(key, /^mlk_/);
    assert.equal(made.json.keys.length, 1);
    const saved = fs.readFileSync(path.join(server.dir, 'config.json'), 'utf8');
    assert.ok(!saved.includes(key));
    assert.ok(!JSON.stringify((await api(server, 'GET', '/api/admin/relay')).json).includes(key));
    assert.match(fs.readFileSync(path.join(server.dir, 'access-log.jsonl'), 'utf8'), /Made a new key for Jamf webhooks/);
  });

  test('no key or a wrong key: 401, nothing stored', async () => {
    assert.equal((await hook(server)).status, 401);
    assert.equal((await hook(server, { key: 'mlk_wrong' })).status, 401);
    assert.equal((await api(server, 'GET', '/api/admin/relay/events')).json.total, 0);
    assert.match(server.output, /Refused a webhook from 127\.0\.0\.1: wrong key/);
  });

  test('a webhook with the key is stored, answered 202, and given the device as MDMLens knows it', async () => {
    const r = await hook(server, { key });
    assert.equal(r.status, 202);
    const { id } = await r.json();
    assert.match(id, /^evt_/);
    const e = await waitFor(async () => { const x = (await api(server, 'GET', `/api/admin/relay/events/${id}`)).json; return x?.normalized?.known && x; }, 'the device details');
    assert.equal(e.type, 'ComputerPolicyFinished');
    assert.equal(e.deviceKind, 'computer');
    assert.equal(e.outcome, 'success');
    assert.equal(e.normalized.known.site, 'Unassigned');
    assert.equal(e.normalized.known.model, 'MacBook Air');
    assert.equal(e.normalized.via.ip, '127.0.0.1');
    assert.equal(e.normalized.via.fromJamf, false);      // warn mode: noted, not refused
    assert.ok(e.raw.includes('"policyId":3'));
    const list = (await api(server, 'GET', '/api/admin/relay/events?q=C02XYZ')).json;
    assert.equal(list.total, 1);
    assert.ok(!('raw' in list.rows[0]));
    assert.equal(fs.existsSync(path.join(server.dir, 'relay.db')), true);
  });

  test('XML, unreadable JSON and oversize bodies are refused', async () => {
    assert.equal((await hook(server, { key, headers: { 'Content-Type': 'application/xml' }, raw: '<x/>' })).status, 415);
    assert.equal((await hook(server, { key, raw: '{"webhook":{}}' })).status, 400);
    assert.equal((await hook(server, { key, raw: JSON.stringify({ webhook: { webhookEvent: 'JSSStartup' }, pad: 'x'.repeat(1100 * 1024) }) })).status, 413);
  });

  test('enforce refuses an address that is not Jamf Cloud', async () => {
    assert.equal((await api(server, 'PUT', '/api/admin/relay', { ipCheck: 'enforce' })).status, 200);
    assert.equal((await hook(server, { key })).status, 403);
    assert.equal((await api(server, 'PUT', '/api/admin/relay', { ipCheck: 'sometimes' })).status, 400);
    assert.equal((await api(server, 'PUT', '/api/admin/relay', { jamfRegion: 'mars-1' })).status, 400);
    assert.equal((await api(server, 'PUT', '/api/admin/relay', { ipCheck: 'warn' })).status, 200);
  });

  test('without TRUST_PROXY, a CF-Connecting-IP header is not believed', async () => {
    const r = await hook(server, { key, headers: { 'CF-Connecting-IP': '140.150.102.9' } });
    const { id } = await r.json();
    const e = (await api(server, 'GET', `/api/admin/relay/events/${id}`)).json;
    assert.equal(e.normalized.via.ip, '127.0.0.1');
  });

  test('a removed key stops working', async () => {
    const view = (await api(server, 'GET', '/api/admin/relay')).json;
    assert.equal((await api(server, 'DELETE', `/api/admin/relay/keys/${view.keys[0].id}`)).status, 200);
    assert.equal((await hook(server, { key })).status, 401);
    assert.equal((await api(server, 'DELETE', `/api/admin/relay/keys/${view.keys[0].id}`)).status, 404);
  });
});

describe('server: Jamf webhooks behind Cloudflare and a trusted proxy', () => {
  test('CF-Connecting-IP from the trusted proxy is the caller; a Jamf Cloud address passes enforce', async () => {
    const dir = dataDir({ relay: { enabled: true, ipCheck: 'enforce' } });
    const server = await start(dir, { TRUST_PROXY: '127.0.0.1' });
    try {
      await owner(server);
      const { key } = (await api(server, 'POST', '/api/admin/relay/keys')).json;
      assert.equal((await hook(server, { key, headers: { 'CF-Connecting-IP': '140.150.102.9' } })).status, 202);
      assert.equal((await hook(server, { key, headers: { 'CF-Connecting-IP': '203.0.113.9' } })).status, 403);
      assert.equal((await hook(server, { key, headers: { 'CF-Connecting-IP': 'not an address' } })).status, 403);
      const rows = (await api(server, 'GET', '/api/admin/relay/events')).json.rows;
      assert.equal(rows.length, 1);
      assert.equal(rows[0].normalized.via.ip, '140.150.102.9');
      assert.equal(rows[0].normalized.via.fromJamf, true);
      assert.match(server.output, /\[relay\] On\./);
    } finally { await server.stop(); }
  });
});
