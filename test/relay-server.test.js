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

describe('server: routes and destinations', () => {
  const KEY = require('crypto').randomBytes(32).toString('base64');
  let server, receiver, got = [];
  before(async () => {
    receiver = require('http').createServer((req, res) => { let b = ''; req.on('data', c => { b += c; }); req.on('end', () => { got.push({ headers: req.headers, body: b }); res.end('ok'); }); });
    await new Promise(r => receiver.listen(0, '127.0.0.1', r));
    server = await start(dataDir({ relay: { enabled: true } }), { MDMLENS_SECRET_KEY: KEY, RELAY_TICK_MS: '100' });
    await owner(server);
  });
  after(async () => { await server.stop(); await new Promise(r => receiver.close(r)); });

  test('a webhook that matches a route reaches its destination; the secret is never shown or stored in the clear', async () => {
    const target = `http://127.0.0.1:${receiver.address().port}/hook?token=very-secret-part`;
    // On the local network: refused until its host is allowed.
    let made = await api(server, 'POST', '/api/admin/relay/destinations', { name: 'Help desk', type: 'http', url: target, headerName: 'X-Desk', headerValue: 'desk-secret' });
    assert.equal(made.status, 200, made.text);
    const destId = made.json.id;
    const test1 = await api(server, 'POST', `/api/admin/relay/destinations/${destId}/test`);
    assert.equal(test1.status, 502);
    assert.match(test1.json.error, /Destinations on your network/);
    assert.equal((await api(server, 'PUT', '/api/admin/relay', { privateHosts: ['127.0.0.1'] })).status, 200);
    assert.equal((await api(server, 'POST', `/api/admin/relay/destinations/${destId}/test`)).status, 200);
    assert.equal(got.at(-1).headers['x-desk'], 'desk-secret');

    const list = await api(server, 'GET', '/api/admin/relay/destinations');
    assert.ok(!list.text.includes('very-secret-part') && !list.text.includes('desk-secret'));
    assert.equal(list.json.destinations[0].where, `POST 127.0.0.1:${receiver.address().port} · X-Desk header`);
    const db = fs.readFileSync(path.join(server.dir, 'relay.db'));
    assert.ok(!db.includes('very-secret-part') && !db.includes('desk-secret'));

    const route = await api(server, 'POST', '/api/admin/relay/routes', { name: 'Failed policies', destinationIds: [destId],
      spec: { events: ['ComputerPolicyFinished'], conditions: [{ field: 'outcome', op: 'is', value: 'failure' }], title: 'Failed on {{ device.name }}' } });
    assert.equal(route.status, 200, route.text);
    assert.equal(route.json.routes.length, 1);
    // A destination's own version is kept only while the route sends to that destination.
    const own = await api(server, 'PUT', `/api/admin/relay/routes/${route.json.routes[0].id}`, { name: 'Failed policies', destinationIds: [destId],
      spec: { events: ['ComputerPolicyFinished'], conditions: [{ field: 'outcome', op: 'is', value: 'failure' }], title: 'Failed on {{ device.name }}',
        versions: { [destId]: { title: 'Desk: {{ device.name }}', body: '' }, 999: { title: 'gone' } } } });
    assert.equal(own.status, 200, own.text);
    assert.deepEqual(Object.keys(own.json.routes[0].spec.versions), [String(destId)]);
    const back = await api(server, 'PUT', `/api/admin/relay/routes/${route.json.routes[0].id}`, { name: 'Failed policies', destinationIds: [destId],
      spec: { events: ['ComputerPolicyFinished'], conditions: [{ field: 'outcome', op: 'is', value: 'failure' }], title: 'Failed on {{ device.name }}' } });
    assert.deepEqual(back.json.routes[0].spec.versions, {});

    const { key } = (await api(server, 'POST', '/api/admin/relay/keys')).json;
    const before = got.length;
    await hook(server, { key, event: { computer: { jssID: 11, deviceName: 'Lab Mac', serialNumber: 'C02XYZ' }, policyId: 3, successful: false } });
    await hook(server, { key, event: { computer: { jssID: 11, deviceName: 'Lab Mac', serialNumber: 'C02XYZ' }, policyId: 3, successful: true } });
    await waitFor(async () => got.length > before, 'the message');
    const sent = JSON.parse(got.at(-1).body);
    assert.equal(sent.title, 'Failed on Lab Mac');
    assert.equal(sent.event.type, 'ComputerPolicyFinished');
    const ev = await waitFor(async () => {
      const rows = (await api(server, 'GET', '/api/admin/relay/events')).json.rows;
      return rows.find(r => r.outcome === 'failure' && r.status === 'delivered') && rows;
    }, 'delivered status');
    assert.equal(ev.find(r => r.outcome === 'success').status, 'unrouted');
    assert.equal(ev.find(r => r.outcome === 'failure').deliveries[0].destinationName, 'Help desk');

    // The preview counts the week's matches and renders the latest.
    const pv = await api(server, 'POST', '/api/admin/relay/routes/preview', { spec: { events: ['ComputerPolicyFinished'], conditions: [{ field: 'outcome', op: 'is', value: 'failure' }] } });
    assert.equal(pv.json.matches7d, 1);
    assert.equal(pv.json.message.title, 'Policy failed: Lab Mac');
    assert.deepEqual(pv.json.destinations.map(d => [d.type, d.example]), [['slack', true], ['teams', true], ['email', true]]);   // none picked: examples
    assert.ok(pv.json.destinations.every(d => Array.isArray(d.notes)));
    assert.equal((await api(server, 'POST', '/api/admin/relay/routes/preview', { spec: { events: ['X'], title: '{% if %}' } })).status, 400);
    // …and shows what Slack and Teams would get, from the layout or the route's own code.
    assert.match(pv.json.formats.slack.payload.blocks[0].text.text, /^\*Policy failed: Lab Mac\*/);
    assert.equal(pv.json.formats.teams.payload.attachments[0].content.type, 'AdaptiveCard');
    assert.equal(pv.json.message.vars, undefined);
    const coded = await api(server, 'POST', '/api/admin/relay/routes/preview', { spec: { events: ['ComputerPolicyFinished'], layout: { facts: ['device.serial'] },
      code: { slack: '[{"type": "section", "text": {"type": "mrkdwn", "text": "{{ facts[0].label | json_text }}: {{ facts[0].value | json_text }}"}}]' } } });
    assert.equal(coded.json.formats.slack.payload.blocks[0].text.text, 'Serial number: C02XYZ');
    assert.equal(coded.json.formats.slack.problem, null);
    const bad = await api(server, 'POST', '/api/admin/relay/routes/preview', { spec: { events: ['ComputerPolicyFinished'], code: { teams: '{"type": "message"}' } } });
    assert.equal(bad.status, 400);
    assert.match(bad.json.error, /Teams code has a problem/);
    const richView = (await api(server, 'GET', '/api/admin/relay/routes')).json.rich;
    assert.ok(richView.facts.length && richView.starters.slack.includes('"blocks"') && richView.layout.buttons === true);

    // Send again re-queues a delivered event's nothing, and routes an unrouted one again (still nothing matches).
    const ok = ev.find(r => r.outcome === 'success');
    assert.deepEqual((await api(server, 'POST', `/api/admin/relay/events/${ok.publicId}/resend`)).json.routed, { routes: 0, deliveries: 0, limited: 0 });

    // The device page's card.
    const card = await api(server, 'GET', '/api/relay/device-events?kind=computer&id=11');
    assert.equal(card.json.total, 2);
    assert.equal(card.json.rows[0].known.name, 'Lab Mac');
    assert.ok(!('raw' in card.json.rows[0]));

    // The event log as CSV, with the filters on screen; the export is in the access history.
    const csv = await fetch(`${server.base}/api/admin/relay/events?format=csv&status=delivered`, { headers: { Cookie: server.cookie } });
    assert.equal(csv.status, 200);
    assert.match(csv.headers.get('content-disposition'), /attachment; filename="MDMLens-events-\d{4}-\d\d-\d\d\.csv"/);
    const csvLines = (await csv.text()).trim().split('\r\n');
    assert.equal(csvLines[0], 'Received,Event,Type,Device or subject,Serial number,Site,Status,Sent to,ID');
    assert.equal(csvLines.length, 2);
    assert.match(csvLines[1], /,Policy failed,ComputerPolicyFinished,Lab Mac,C02XYZ,.*,delivered,Failed policies → Help desk \(delivered\),evt_/);

    // Routes can wait for quiet hours, collect, and choose MDMLens alerts by name.
    const rv = await api(server, 'GET', '/api/admin/relay/routes');
    assert.ok(rv.json.eventTypes.includes('MDMLensAlert'));
    assert.ok(rv.json.fields.alert && rv.json.fields.alertChange);
    const r2 = await api(server, 'PUT', `/api/admin/relay/routes/${route.json.id}`, { name: 'Failed policies', destinationIds: [destId],
      spec: { events: ['ComputerPolicyFinished', 'MDMLensAlert'], quiet: { from: '22:00', to: '07:00' }, collect: { minutes: 15 } } });
    assert.equal(r2.status, 200, r2.text);
    const saved = r2.json.routes.find(r => r.id === route.json.id).spec;
    assert.deepEqual([saved.quiet, saved.collect], [{ from: '22:00', to: '07:00' }, { minutes: 15 }]);
    assert.equal((await api(server, 'POST', `/api/admin/relay/routes/${route.json.id}/test`)).status, 200);

    // Removing a destination it uses leaves the route with none.
    assert.equal((await api(server, 'DELETE', `/api/admin/relay/destinations/${destId}`)).status, 200);
    assert.deepEqual((await api(server, 'GET', '/api/admin/relay/routes')).json.routes[0].destinationIds, []);
  });
});

describe('server: destinations need the encryption key', () => {
  test('without a key, a webhook destination is refused with a pointer to the guide; email is fine', async () => {
    const server = await start(dataDir({ relay: { enabled: true } }));
    try {
      await owner(server);
      const r = await api(server, 'POST', '/api/admin/relay/destinations', { name: 'Slack', type: 'slack', url: 'https://hooks.slack.com/services/x' });
      assert.equal(r.status, 409);
      assert.match(r.json.error, /encryption key/);
      assert.equal((await api(server, 'POST', '/api/admin/relay/destinations', { name: 'IT', type: 'email', to: 'it@example.org' })).status, 200);
    } finally { await server.stop(); }
  });
});

describe('server: MDMLens alerts through routes', () => {
  test('a route for MDMLens alerts gets an event when an alert is new, and the notifier keeps its levels', async () => {
    const dir = dataDir({ relay: { enabled: true } });
    fs.writeFileSync(path.join(dir, 'cache', 'mobile.json'), JSON.stringify({ v: CACHE_VERSION, ts: Date.now(), data: [] }));
    // As if routes had already looked once, when nothing was open.
    fs.writeFileSync(path.join(dir, 'notifications.json'), JSON.stringify({ v: 1, schedules: {}, alerts: { events: { baseline: true, levels: {}, toldAt: {} } } }));
    const server = await start(dir, { NOTIFY_SETTLE_MS: '50', RELAY_TICK_MS: '100' });
    try {
      await owner(server);
      const d = await api(server, 'POST', '/api/admin/relay/destinations', { name: 'IT', type: 'email', to: 'it@example.org' });
      assert.equal(d.status, 200, d.text);
      const r = await api(server, 'POST', '/api/admin/relay/routes', { name: 'Alerts', destinationIds: [d.json.id],
        spec: { events: ['MDMLensAlert'], conditions: [{ field: 'alert', op: 'is', value: 'unmanaged-computers' }] } });
      assert.equal(r.status, 200, r.text);
      assert.equal(r.json.fields.alert.names['unmanaged-computers'], 'Unmanaged computers');
      const ev = await waitFor(async () => (await api(server, 'GET', '/api/admin/relay/events?type=MDMLensAlert')).json.rows[0], 'the alert event');
      assert.equal(ev.subject, '1 computer is unmanaged');
      assert.equal(ev.source, 'mdmlens');
      assert.equal(ev.normalized.alert.change, 'new');
      assert.equal(ev.deliveries[0].routeName, 'Alerts');
      const st = JSON.parse(fs.readFileSync(path.join(dir, 'notifications.json'), 'utf8')).alerts.events;
      assert.equal(st.levels['unmanaged-computers'], 1);
      assert.match(server.output, /\[relay\] 1 alert new or risen; 1 message queued/);
    } finally { await server.stop(); }
  });
});
