'use strict';
// End-to-end tests for sign-in, accounts and roles. Each suite starts the real
// server.js as a child process on a spare port with a scratch DATA_DIR, a
// stand-in for Jamf Pro on another spare port, and a stand-in for the PDF
// printer (PYTHON_BIN) that keeps a copy of the report HTML it was handed.
//
//   node --test test/server-accounts.test.js
//
// Scratch files go under os.tmpdir(); set TMPDIR to put them somewhere else.

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
// What /api/status calls this build: 'dev' in a plain checkout, the commit's first
// 12 hex digits when VERSION was stamped (git archive, the release workflow).
const BUILD = (() => {
  const sha = fs.readFileSync(path.join(ROOT, 'VERSION'), 'utf8').trim().split(/\s+/)[0];
  return /^[0-9a-f]{12,40}$/.test(sha) ? sha.slice(0, 12) : 'dev';
})();
const RELEASE = require('../package.json').version;
const CACHE_VERSION = Number(/const CACHE_VERSION = (\d+);/.exec(fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8'))[1]);
const DAY = 24 * 60 * 60 * 1000;

const ADMIN_PW = 'first-owner-password';
// How the earlier open mode kept its single admin password in config.json.
const OLD_ADMIN_PW = 'old-open-mode-password';
const OLD_ADMIN = (() => {
  const salt = 'ab'.repeat(16);
  return { salt, hash: require('node:crypto').scryptSync(OLD_ADMIN_PW, salt, 64).toString('hex') };
})();
const SITES = [{ id: '1', name: 'North' }, { id: '2', name: 'South' }, { id: '3', name: 'East' }];
const SITE_NAME = { 1: 'North', 2: 'South', 3: 'East' };

// ── Fleet used by every suite: one computer and one mobile device per site,
//    plus one of each with no site. Ids: computers 11–14, mobile 21–24. ──────
const computer = (id, name, siteId) => ({
  id: String(id), udid: `u${id}`, name, serialNumber: `C0${id}`, mdmManaged: true,
  operatingSystemVersion: '15.6', hardwareModel: 'MacBook Air (M2, 2022)', siteId,
  bootstrapTokenAllowed: true, bootstrapTokenEscrowedStatus: 'NOT_ESCROWED',   // a gap, so the security report lists every computer by name
  lastContactTime: new Date(Date.now() - DAY).toISOString(), enrolledDate: '2025-01-10T10:00:00Z',
  purchaseDate: '2024-06-01', warrantyDate: '2027-06-01', fileVault2Status: 'ALL_ENCRYPTED',
  fvPartitionState: 'ENCRYPTED', fvEnabled: true, recoveryKeyStatus: 'VALID',
  user: `Person ${name}`, username: `user${id}`, email: `user${id}@example.org`, storageMb: 256000,
});
const mobile = (id, name, siteId, app) => ({
  id, name, serialNumber: `DMP${id}`, managed: true, osVersion: '18.6', model: 'iPad (9th generation)',
  deviceType: 'iOS', applications: [{ name: app, version: '1.0', bundleId: `com.example.${app.toLowerCase()}`, status: 'Managed' }],
  siteId, supervised: true, realName: `Person ${name}`, username: `m${id}`,
  lastInventory: new Date(Date.now() - DAY).toISOString(), enrolledDate: '2025-02-01T10:00:00Z',
  purchaseDate: '2024-06-01', warrantyDate: '2027-06-01', capacityMb: 64000,
});
const COMPUTERS = [computer(11, 'MAC-NORTH', '1'), computer(12, 'MAC-SOUTH', '2'), computer(13, 'MAC-EAST', '3'), computer(14, 'MAC-NOSITE', '-1')];
const MOBILE = [mobile(21, 'IPAD-NORTH', 1, 'North'), mobile(22, 'IPAD-SOUTH', 2, 'South'), mobile(23, 'IPAD-EAST', 3, 'East'), mobile(24, 'IPAD-NOSITE', -1, 'North')];
const TRACKED_APPS = [
  { name: 'North App', bundleId: 'com.example.north', sites: ['1'] },
  { name: 'East App', bundleId: 'com.example.east', sites: ['3'] },
  { name: 'Shared App', bundleId: 'com.example.south', sites: ['2', '3'] },
  { name: 'Everywhere App', bundleId: 'com.example.all' },
];

// ── Stand-in for Jamf Pro ────────────────────────────────────────────────────
function startJamf() {
  const site = id => (SITE_NAME[id] ? { id: String(id), name: SITE_NAME[id] } : { id: '-1', name: 'None' });
  const server = http.createServer((req, res) => {
    const url = req.url.split('?')[0];
    let body = null, m;
    if (url === '/api/oauth/token') body = { access_token: 'token', expires_in: 600 };
    else if (url === '/api/v1/sites') body = { totalCount: SITES.length, results: SITES };
    else if ((m = /^\/api\/v1\/computers-inventory-detail\/(\d+)$/.exec(url))) {
      const c = COMPUTERS.find(x => x.id === m[1]);
      if (c) body = { id: c.id, general: { name: c.name, site: site(c.siteId) }, hardware: { serialNumber: c.serialNumber }, operatingSystem: {}, security: {}, userAndLocation: {} };
    } else if ((m = /^\/JSSResource\/mobiledevices\/id\/(\d+)$/.exec(url))) {
      const d = MOBILE.find(x => String(x.id) === m[1]);
      if (d) body = { mobile_device: { general: { id: d.id, device_name: d.name, site: site(d.siteId) }, location: {}, security: {}, network: {} } };
    } else if (/^\/api\/v2\/mobile-devices\/\d+\/detail$/.test(url)) body = { groups: [] };
    req.resume();
    res.writeHead(body ? 200 : 404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body || {}));
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

// ── Scratch data ─────────────────────────────────────────────────────────────
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mdmlens-accounts-test-'));
const fakePrinter = path.join(scratch, 'print.sh');
fs.writeFileSync(fakePrinter, `#!/bin/sh
# Stands in for the PDF printer: keeps the HTML, writes a token PDF.
while [ $# -gt 0 ]; do
  case "$1" in
    --html) cp "$2" "$REPORT_COPY" ;;
    --output) printf '%%PDF-1.4 stand-in' > "$2" ;;
  esac
  shift
done
`, { mode: 0o755 });

let dirCount = 0;
function newDataDir({ jamfUrl, config = {}, fleet = true } = {}) {
  const dir = path.join(scratch, `data-${++dirCount}`);
  fs.mkdirSync(path.join(dir, 'cache'), { recursive: true });
  const jamf = jamfUrl ? { jamf: { baseUrl: jamfUrl, clientId: 'client', clientSecret: 'secret' } } : {};
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ ...jamf, display: { orgName: 'Example Org', trackedApps: TRACKED_APPS }, ...config }));
  if (fleet) {
    const ts = Date.now();
    fs.writeFileSync(path.join(dir, 'cache', 'computers.json'), JSON.stringify({ v: CACHE_VERSION, data: COMPUTERS, ts }));
    fs.writeFileSync(path.join(dir, 'cache', 'mobile.json'), JSON.stringify({ v: CACHE_VERSION, data: MOBILE, ts }));
    // Three days of history, the last one today, so no snapshot is taken during the run.
    const counts = n => ({ c: n, cM: n, cT: n, cS: 0, fvOn: n, fvK: n, tok: n, m: n, mM: n, mT: n, mS: 0, aI: n, aT: n, cv: { 15: n }, mv: { 18: n } });
    const history = {};
    for (let i = 2; i >= 0; i--) {
      history[new Date(ts - i * DAY).toISOString().slice(0, 10)] = { ts: ts - i * DAY, sites: { 1: counts(10 - i), 2: counts(200 + i), 3: counts(3000 + i), '-1': counts(40000) } };
    }
    fs.writeFileSync(path.join(dir, 'history.json'), JSON.stringify(history));
    fs.writeFileSync(path.join(dir, 'alerts.json'), JSON.stringify({
      marks: {
        'stale|all': { status: 'ack', count: 99, at: ts }, 'stale|1': { status: 'ack', count: 1, at: ts },
        'stale|2': { status: 'dismissed', count: 2, at: ts }, 'stale|3': { status: 'ack', count: 3, at: ts },
      },
      disabled: ['unmanaged'],
    }));
  }
  return dir;
}

// ── The server under test ────────────────────────────────────────────────────
async function startServer(dataDir, env = {}) {
  const port = await freePort();
  const reportCopy = path.join(dataDir, 'last-report.html');
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      PATH: process.env.PATH, TMPDIR: os.tmpdir(), PASSWORD_HASH_COST: '10', PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dataDir,
      PYTHON_BIN: fakePrinter, REPORT_COPY: reportCopy, APPLE_SECURITY_FEED: 'off', ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const server = { base: `http://127.0.0.1:${port}`, port, dataDir, reportCopy, output: '', child };
  child.stdout.on('data', d => { server.output += d; });
  child.stderr.on('data', d => { server.output += d; });
  server.stop = () => new Promise(resolve => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once('exit', resolve);
    child.kill();
  });
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw new Error(`server exited early:\n${server.output}`);
    try { await request(server, {}, 'GET', '/api/status'); return server; } catch { await new Promise(r => setTimeout(r, 50)); }
  }
  await server.stop();
  throw new Error(`server did not start:\n${server.output}`);
}

// One HTTP call. `who` is a cookie jar ({ cookies: Map, from?: source address }).
function request(server, who, method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const headers = { 'User-Agent': who.agent || 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15' };
    if (payload !== null) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(payload); }
    Object.assign(headers, who.headers || {});
    if (who.cookies?.size) headers.Cookie = [...who.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    const req = http.request({ host: '127.0.0.1', port: server.port, method, path: urlPath, headers, localAddress: who.from }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        const setCookie = res.headers['set-cookie'] || [];
        for (const line of setCookie) {
          const [pair] = line.split(';');
          const i = pair.indexOf('=');
          const name = pair.slice(0, i), value = pair.slice(i + 1);
          who.cookies ||= new Map();
          if (!value || /Max-Age=0\b/.test(line)) who.cookies.delete(name); else who.cookies.set(name, value);
        }
        let json = null;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, setCookie, text, json });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}
const actor = (from) => ({ cookies: new Map(), from });
const logLines = server => {
  try { return fs.readFileSync(path.join(server.dataDir, 'access-log.jsonl'), 'utf8').split('\n').filter(Boolean).map(x => JSON.parse(x)); } catch { return []; }
};
// Views are noted just after the response goes out.
async function waitForLog(server, match) {
  for (let i = 0; i < 40; i++) {
    const hit = logLines(server).find(match);
    if (hit) return hit;
    await new Promise(r => setTimeout(r, 25));
  }
  return null;
}

let jamf, jamfUrl;
before(async () => { jamf = await startJamf(); jamfUrl = `http://127.0.0.1:${jamf.address().port}`; });
after(async () => {
  jamf.closeAllConnections();
  await new Promise(resolve => jamf.close(resolve));
  fs.rmSync(scratch, { recursive: true, force: true });
});

const NO_CACHE = 'no-cache, no-store, must-revalidate';      // what every static file is served with
// What a signed-in account's status carries about the dashboard.
const STATUS_KEYS = ['configured', 'baseUrl', 'isAdmin', 'role', 'can', 'version', 'versionDate', 'orgName', 'reportedBy',
  'fiscalYearStartMonth', 'trackedApps', 'patchPolicy', 'staleDays', 'refreshHours', 'roleTool', 'twoStep', 'accessMode'];
// Routes of the earlier open mode and its single admin password. Gone: signed out
// they get the same 401 as any route, signed in the same 404 as a route that never existed.
const REMOVED_ROUTES = [
  ['POST', '/api/admin/setup', { password: OLD_ADMIN_PW }], ['POST', '/api/admin/login', { password: OLD_ADMIN_PW }],
  ['POST', '/api/admin/logout'], ['POST', '/api/admin/password', { current: OLD_ADMIN_PW, password: 'another-long-password' }],
  ['PUT', '/api/admin/access', { mode: 'open' }], ['PUT', '/api/admin/access', { mode: 'accounts' }],
];
const DATA_ROUTES = [
  ['GET', '/api/sites'], ['GET', '/api/computers'], ['GET', '/api/computers/11'], ['GET', '/api/mobile-devices'],
  ['GET', '/api/mobile-devices/21'], ['GET', '/api/products'], ['GET', '/api/history'], ['GET', '/api/alerts'],
  ['POST', '/api/reports', { type: 'computers' }], ['POST', '/api/reports/estimate', { type: 'computers' }],
];
const ADMIN_ROUTES = [
  ['GET', '/api/admin/config'], ['PUT', '/api/admin/config', { baseUrl: 'https://example.org', clientId: 'x', clientSecret: 'y' }],
  ['DELETE', '/api/admin/config'], ['PUT', '/api/admin/display', { orgName: 'Changed by a viewer' }],
  ['GET', '/api/admin/mobile-attributes'], ['POST', '/api/admin/alerts', { id: 'stale', action: 'disable' }],
  ['GET', '/api/admin/users'],
  ['POST', '/api/admin/users', { username: 'sneaky', name: 'Sneaky', role: 'admin' }],
  ['PUT', '/api/admin/users/admin', { status: 'disabled' }], ['POST', '/api/admin/users/admin/reset-password'],
  ['DELETE', '/api/admin/users/admin', { confirm: 'admin' }], ['GET', '/api/admin/access-history'],
  ['GET', '/api/admin/access-history?format=csv'], ['GET', '/api/debug/mobile-detail'],
];

// ═════════════════════════════════════════════════════════════════════════════
describe('one server, from an open-mode config to accounts in use', () => {
  let server;
  const anyone = actor(), admin = actor(), north = actor(), pair = actor(), nosite = actor();
  const pw = {};                                   // username → current password
  const call = (who, method, p, body) => request(server, who, method, p, body);
  const signIn = (who, username, password) => call(who, 'POST', '/api/auth/login', { username, password });
  const savedConfig = () => JSON.parse(fs.readFileSync(path.join(server.dataDir, 'config.json'), 'utf8'));

  // Written by an earlier version running open mode, with its admin password set.
  before(async () => { server = await startServer(newDataDir({ jamfUrl, config: { access: { mode: 'open' }, admin: OLD_ADMIN } })); });
  after(() => server.stop());

  // ── Upgrading from open mode ───────────────────────────────────────────────
  test('upgrade: a config that says open mode starts signed-in-only, with first-time setup', async () => {
    const r = await call(anyone, 'GET', '/api/status');
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { accessMode: 'accounts', signedIn: false, setupRequired: true, version: BUILD, release: RELEASE, orgName: 'Example Org', setupNeedsAdminPassword: false, setupCodeFrom: '', setupBlocked: false });
    assert.equal(r.headers['cache-control'], 'no-store');
    for (const [method, p, body] of [...DATA_ROUTES, ...ADMIN_ROUTES]) {
      const res = await call(anyone, method, p, body);
      assert.equal(res.status, 401, `${method} ${p}`);
      assert.equal(res.json.signInRequired, true, `${method} ${p}`);
      assert.doesNotMatch(res.text, /MAC-|IPAD-/);
    }
    assert.match(server.output, /access mode and admin password from earlier versions are ignored/);
    assert.match(server.output, /No accounts yet/);
  });

  test('upgrade: the old admin password signs nobody in, and is not made into an account', async () => {
    const who = actor();
    for (const username of ['admin', 'owner']) {
      const r = await signIn(who, username, OLD_ADMIN_PW);
      assert.equal(r.status, 409);
      assert.equal(r.json.setupRequired, true);
    }
    for (const [method, p, body] of REMOVED_ROUTES) {
      const r = await call(who, method, p, body);
      assert.equal(r.status, 401, `${method} ${p}`);
      assert.equal(r.json.signInRequired, true, `${method} ${p}`);
      assert.equal(r.setCookie.length, 0, `${method} ${p}`);
    }
    // An admin cookie from the earlier version is no better than none.
    const oldCookie = { cookies: new Map([['jd_admin', 'f'.repeat(64)]]) };
    assert.equal((await call(oldCookie, 'GET', '/api/admin/config')).status, 401);
    assert.equal((await call(oldCookie, 'GET', '/api/status')).json.signedIn, false);
    assert.equal(who.cookies.size, 0);
    assert.equal(fs.existsSync(path.join(server.dataDir, 'users.json')), false);
  });

  test('upgrade: first-time setup makes the first owner, who is signed in', async () => {
    const r = await call(admin, 'POST', '/api/auth/setup', { username: 'admin', name: 'Owner', password: ADMIN_PW });
    assert.equal(r.status, 200);
    assert.equal(r.json.user.username, 'admin');
    assert.equal(r.json.user.role, 'owner');
    assert.equal(r.json.user.name, 'Owner');
    assert.ok(!('hash' in r.json.user) && !('salt' in r.json.user));
    assert.match(r.setCookie.find(c => c.startsWith('mdmlens_session=')), /^mdmlens_session=[0-9a-f]{64}; HttpOnly; SameSite=Strict; Secure; Path=\/; Max-Age=\d+$/);
    pw.admin = ADMIN_PW;
    assert.equal((await call(admin, 'GET', '/api/auth/me')).json.user.username, 'admin');
    assert.equal((await signIn(actor(), 'admin', OLD_ADMIN_PW)).status, 401);       // the old password is not this account's
    const again = actor();
    assert.equal((await signIn(again, 'admin', ADMIN_PW)).status, 200);
    await call(again, 'POST', '/api/auth/logout');
    assert.equal(fs.statSync(path.join(server.dataDir, 'users.json')).mode & 0o777, 0o600);
  });

  test('upgrade: the old settings are dropped at the next save, and the rest is kept', async () => {
    assert.equal((await call(admin, 'PUT', '/api/admin/display', { staleDays: 45 })).json.staleDays, 45);
    assert.equal((await call(admin, 'PUT', '/api/admin/display', { attentionSeenDays: 30 })).json.attentionSeenDays, 30);
    assert.equal((await call(admin, 'PUT', '/api/admin/display', { attentionSeenDays: 5000 })).status, 400);
    assert.equal((await call(admin, 'PUT', '/api/admin/display', { attentionSeenDays: 0 })).json.attentionSeenDays, null);
    const saved = savedConfig();
    assert.equal(saved.admin, undefined);
    assert.equal(saved.access?.mode, undefined);
    assert.equal(saved.jamf.clientId, 'client');
    assert.equal(saved.display.orgName, 'Example Org');
    assert.equal(saved.display.staleDays, 45);
  });

  test('owner: every data route has the whole fleet, the detailed FileVault report included', async () => {
    const sites = await call(admin, 'GET', '/api/sites');
    assert.deepEqual(sites.json, { sites: SITES, total: 3 });
    const computers = await call(admin, 'GET', '/api/computers');
    assert.deepEqual(Object.keys(computers.json), ['computers', 'total', 'cachedAt']);
    assert.equal(computers.json.total, 4);
    assert.ok(computers.json.computers.every(c => !('email' in c) && c.username));
    const mobiles = await call(admin, 'GET', '/api/mobile-devices');
    assert.deepEqual(mobiles.json.devices.map(d => d.name), MOBILE.map(d => d.name));
    assert.equal((await call(admin, 'GET', '/api/computers/13')).json.name, 'MAC-EAST');
    assert.equal((await call(admin, 'GET', '/api/mobile-devices/23')).json.name, 'IPAD-EAST');
    assert.ok((await call(admin, 'GET', '/api/products')).json.count > 0);
    const history = await call(admin, 'GET', '/api/history');
    assert.equal(history.json.days.length, 3);
    assert.deepEqual(Object.keys(history.json.days[0].sites).sort(), ['-1', '1', '2', '3']);
    const alerts = await call(admin, 'GET', '/api/alerts');
    assert.equal(Object.keys(alerts.json.marks).length, 4);
    const estimate = await call(admin, 'POST', '/api/reports/estimate', { type: 'computers', site: '3' });
    assert.equal(estimate.status, 200);
    assert.ok(estimate.json.pages >= 1);
    const report = await call(admin, 'POST', '/api/reports', { type: 'security', variant: 'detailed', site: '3' });
    assert.equal(report.status, 200);
    assert.equal(report.headers['content-type'], 'application/pdf');
    assert.match(fs.readFileSync(server.reportCopy, 'utf8'), /MAC-EAST/);
    assert.equal((await call(admin, 'POST', '/api/reports', { type: 'filevault', variant: 'detailed' })).status, 200);
  });

  test('owner: automatic refresh is every 4 hours unless set, and only the offered intervals are taken', async () => {
    assert.equal((await call(admin, 'GET', '/api/status')).json.refreshHours, 4);
    assert.equal((await call(admin, 'PUT', '/api/admin/display', { refreshHours: 12 })).json.refreshHours, 12);
    assert.equal((await call(admin, 'PUT', '/api/admin/display', { refreshHours: 0 })).json.refreshHours, 0);
    assert.equal((await call(admin, 'PUT', '/api/admin/display', { refreshHours: 3 })).status, 400);
    assert.equal((await call(admin, 'PUT', '/api/admin/display', { refreshHours: '4' })).status, 400);
    assert.equal((await call(admin, 'GET', '/api/status')).json.refreshHours, 0);
    // "Who sees Needs attention" belonged to open mode: it is no setting any more.
    const before = savedConfig();
    assert.equal((await call(admin, 'PUT', '/api/admin/display', { attentionView: 'admins' })).status, 200);
    assert.deepEqual(savedConfig(), before);
    assert.equal('attentionView' in (await call(admin, 'GET', '/api/status')).json, false);
    assert.equal('attentionView' in (await call(admin, 'GET', '/api/admin/config')).json, false);
  });

  test('removed: the open-mode routes are not there even for an owner, and change nothing', async () => {
    const before = savedConfig(), users = fs.readFileSync(path.join(server.dataDir, 'users.json'), 'utf8');
    for (const [method, p, body] of REMOVED_ROUTES) {
      const r = await call(admin, method, p, body);
      assert.equal(r.status, 404, `${method} ${p}`);
      assert.ok(!r.setCookie.some(c => c.startsWith('jd_admin=')), `${method} ${p}`);
    }
    assert.deepEqual(savedConfig(), before);
    assert.equal(fs.readFileSync(path.join(server.dataDir, 'users.json'), 'utf8'), users);
    assert.equal((await call(admin, 'GET', '/api/auth/me')).status, 200);         // and the owner is still signed in
    const cfg = (await call(admin, 'GET', '/api/admin/config')).json;
    assert.equal('passwordFromEnv' in cfg, false);
    assert.equal(cfg.requireTwoStep, false);
  });

  test('security headers: on every response, and no page may run inline scripts', async () => {
    const home = await call(anyone, 'GET', '/'), v2 = await call(anyone, 'GET', '/v2/'), api = await call(anyone, 'GET', '/api/status');
    for (const r of [home, v2, api]) {
      assert.equal(r.headers['x-content-type-options'], 'nosniff');
      assert.equal(r.headers['x-frame-options'], 'DENY');
      assert.equal(r.headers['referrer-policy'], 'same-origin');
      assert.equal(r.headers['x-powered-by'], undefined);
      assert.match(r.headers['content-security-policy'], /default-src 'self'.*frame-ancestors 'none'/);
      assert.equal(/script-src ([^;]*)/.exec(r.headers['content-security-policy'])[1], "'self'");
      assert.doesNotMatch(r.headers['content-security-policy'], /fonts\.googleapis|fonts\.gstatic/);
    }
    assert.equal(home.headers['content-security-policy'], v2.headers['content-security-policy']);
  });

  // ── Signed out ─────────────────────────────────────────────────────────────
  test('signed out: status gives the sign-in screen its fields and nothing about the fleet', async () => {
    const r = await call(anyone, 'GET', '/api/status');
    assert.deepEqual(r.json, { accessMode: 'accounts', signedIn: false, setupRequired: false, version: BUILD, release: RELEASE, orgName: 'Example Org' });
    assert.equal(r.headers['cache-control'], 'no-store');
  });

  test('signed out: every data and admin route answers 401 signInRequired', async () => {
    const all = [...DATA_ROUTES, ...ADMIN_ROUTES, ['GET', '/api/me/access-history'], ['POST', '/api/log/download', { kind: 'computers-csv' }],
      ['GET', '/api/computers/'], ['GET', '/API/Computers'], ['GET', '/api/no-such-route']];
    for (const [method, p, body] of all) {
      const r = await call(anyone, method, p, body);
      assert.equal(r.status, 401, `${method} ${p}`);
      assert.equal(r.json.signInRequired, true, `${method} ${p}`);
      assert.doesNotMatch(r.text, /MAC-|IPAD-|North|South|East/);
    }
    assert.equal((await call(anyone, 'GET', '/api/auth/me')).status, 401);
    assert.equal((await call(anyone, 'GET', '/api/auth/me')).json.signInRequired, true);
    assert.equal((await call(anyone, 'POST', '/api/auth/password', { current: 'x', password: 'y' })).json.signInRequired, true);
    // A forged or stale cookie is no better than none.
    const forged = { cookies: new Map([['mdmlens_session', 'f'.repeat(64)], ['jd_admin', 'f'.repeat(64)]]) };
    assert.equal((await call(forged, 'GET', '/api/computers')).status, 401);
    assert.equal((await call(forged, 'GET', '/api/admin/users')).status, 401);
  });

  test('signed out: the single-password routes answer like any other, the page itself still loads', async () => {
    for (const p of ['setup', 'login', 'logout', 'password']) {
      const r = await call(anyone, 'POST', `/api/admin/${p}`, { password: OLD_ADMIN_PW });
      assert.equal(r.status, 401, p);
      assert.equal(r.json.signInRequired, true, p);
      assert.equal(r.setCookie.length, 0);
    }
    const page = await call(anyone, 'GET', '/');
    assert.match(page.headers['content-security-policy'], /script-src 'self'(;|$)/);      // no inline scripts at /
    assert.equal(page.status, 200);
    assert.match(page.text, /<title>/);
    assert.equal((await call(anyone, 'POST', '/api/auth/setup', { username: 'second', name: 'Second', password: 'a-long-plum-kettle-1' })).status, 409);
  });

  test('signed out: / and /v2/ are the page in public/v2, with the same no-cache headers as every static file', async () => {
    const page = fs.readFileSync(path.join(ROOT, 'public', 'v2', 'index.html'), 'utf8');
    for (const p of ['/', '/?from=bookmark', '/v2/', '/v2/index.html']) {
      const r = await call(anyone, 'GET', p);
      assert.equal(r.status, 200, p);
      assert.equal(r.text, page, p);
      assert.equal(r.headers['cache-control'], NO_CACHE, p);
      assert.match(r.headers['content-type'], /^text\/html/, p);
    }
    // Its own files and the shared ones load signed out (they hold no fleet data), with the same headers.
    for (const [p, type] of [['/v2/app.js', /javascript/], ['/v2/theme.css', /^text\/css/], ['/v2/pages/overview.js', /javascript/],
      ['/shared/fleet.js', /javascript/], ['/brand/mdmlens-logo-color-on-light.svg', /svg/]]) {
      const r = await call(anyone, 'GET', p);
      assert.equal(r.status, 200, p);
      assert.match(r.headers['content-type'], type, p);
      assert.equal(r.headers['cache-control'], NO_CACHE, p);
    }
    // Every address the page uses starts at the root, so it works from / and from /v2/ alike.
    for (const m of page.matchAll(/(?:src|href)="([^"]+)"/g)) assert.match(m[1], /^\//, m[1]);
    // Bookmarks of the earlier open-mode page's files land at /.
    for (const p of ['/index.html', '/index-dark.html']) {
      const r = await call(anyone, 'GET', p);
      assert.equal(r.status, 301, p);
      assert.equal(r.headers.location, '/', p);
    }
    assert.equal(fs.existsSync(path.join(ROOT, 'public', 'index.html')), false);
    // Only GET / is redirected to the folder: nothing else under / changes meaning.
    assert.equal((await call(anyone, 'POST', '/', {})).status, 404);
  });

  // ── Sign-in ────────────────────────────────────────────────────────────────
  test('sign-in: wrong password and unknown username get the same answer', async () => {
    const who = actor();
    const wrong = await signIn(who, 'admin', 'not-the-password');
    const unknown = await signIn(who, 'nobody', 'not-the-password');
    assert.equal(wrong.status, 401);
    assert.equal(unknown.status, 401);
    assert.deepEqual(wrong.json, { error: 'Incorrect username or password.' });
    assert.deepEqual(unknown.json, wrong.json);
    assert.equal(who.cookies.size, 0);
    assert.equal((await signIn(who, { $gt: '' }, ['x'])).status, 401);
    assert.equal((await call(who, 'POST', '/api/auth/login')).status, 401);
  });

  test('sign-in: an administrator signs in, and status then carries the account', async () => {
    await call(admin, 'POST', '/api/auth/logout');
    assert.equal((await call(admin, 'GET', '/api/auth/me')).status, 401);
    const r = await signIn(admin, ' Admin ', ADMIN_PW);
    assert.equal(r.status, 200);
    assert.equal(r.json.user.username, 'admin');
    assert.equal(r.json.mustChangePassword, false);
    assert.ok(r.json.sessionExpires > Date.now());
    const me = await call(admin, 'GET', '/api/auth/me');
    assert.equal(me.json.isAdmin, true);
    assert.ok(me.json.user.lastSignInAt);
    const status = await call(admin, 'GET', '/api/status');
    for (const k of STATUS_KEYS) assert.ok(k in status.json, k);
    for (const k of ['adminSessionExpires', 'adminSetupRequired', 'attentionView']) assert.ok(!(k in status.json), k);
    assert.equal(status.json.accessMode, 'accounts');
    assert.equal(status.json.signedIn, true);
    assert.equal(status.json.isAdmin, true);
    assert.equal(status.json.role, 'owner');
    assert.ok(Object.values(status.json.can).every(v => v === true));
    assert.equal(status.json.mustChangePassword, false);
    assert.equal(status.json.user.username, 'admin');
    assert.equal(status.json.baseUrl, jamfUrl);
    assert.equal(status.json.trackedApps.length, 4);
    for (const [method, p, body] of DATA_ROUTES) assert.equal((await call(admin, method, p, body)).status, 200, `${method} ${p}`);
    assert.equal((await call(admin, 'GET', '/api/computers')).json.total, 4);
    assert.equal((await call(admin, 'GET', '/api/admin/config')).json.clientId, 'client');
  });

  // ── User accounts ──────────────────────────────────────────────────────────
  test('accounts: an administrator creates viewers, each with a one-time temporary password', async () => {
    for (const [username, name, sites] of [['north', 'Nora North', ['1']], ['pair', 'Pat Pair', ['1', '2']], ['nosite', 'Nico Nosite', ['-1']], ['spare', 'Sam Spare', null]]) {
      const r = await call(admin, 'POST', '/api/admin/users', { username, name, role: 'viewer', sites });
      assert.equal(r.status, 200, username);
      assert.equal(r.json.user.mustChangePassword, true);
      assert.deepEqual(r.json.user.sites, sites);
      assert.equal(r.json.user.createdBy, 'admin');
      assert.match(r.json.temporaryPassword, /^[a-z]+-[a-z]+-\d\d-[a-z]+$/);
      pw[username] = r.json.temporaryPassword;
    }
    const list = await call(admin, 'GET', '/api/admin/users');
    assert.deepEqual(list.json.users.map(u => u.username).sort(), ['admin', 'north', 'nosite', 'pair', 'spare']);
    const adminRow = list.json.users.find(u => u.username === 'admin');
    assert.ok(adminRow.summary.count >= 1);
    assert.equal(adminRow.summary.last.user, 'admin');
    assert.deepEqual(list.json.users.find(u => u.username === 'spare').summary, { count: 0, last: null });
    assert.doesNotMatch(list.text, /"hash"|"salt"|temporaryPassword/);
  });

  test('accounts: the guards hold', async () => {
    const bad = async (method, p, body, status, code) => {
      const r = await call(admin, method, p, body);
      assert.equal(r.status, status, `${method} ${p} ${JSON.stringify(body)}`);
      if (code) assert.equal(r.json.code, code);
      assert.ok(r.json.error);
    };
    await bad('POST', '/api/admin/users', { username: 'north', name: 'Again', role: 'viewer' }, 409, 'username-taken');
    await bad('POST', '/api/admin/users', { username: 'Bad Name', name: 'X', role: 'viewer' }, 400, 'invalid-username');
    await bad('POST', '/api/admin/users', { username: 'okname', name: '', role: 'viewer' }, 400, 'invalid-name');
    await bad('POST', '/api/admin/users', { username: 'okname', name: 'X', role: 'superuser' }, 400, 'invalid-role');
    await bad('POST', '/api/admin/users', { username: 'okname', name: 'X', role: 'viewer', sites: [] }, 400, 'invalid-sites');
    await bad('POST', '/api/admin/users', { username: 'okname', name: 'X', role: 'viewer', sites: ['north'] }, 400, 'invalid-sites');
    await bad('POST', '/api/admin/users', undefined, 400, 'invalid-username');
    await bad('PUT', '/api/admin/users/ghost', { name: 'X' }, 404, 'not-found');
    await bad('PUT', '/api/admin/users/north', { username: 'renamed' }, 400, 'username-immutable');
    await bad('PUT', '/api/admin/users/north', { status: 'asleep' }, 400, 'invalid-status');
    await bad('PUT', '/api/admin/users/admin', { status: 'disabled' }, 403, 'self');
    await bad('PUT', '/api/admin/users/admin', { role: 'viewer' }, 409, 'last-owner');
    await bad('PUT', '/api/admin/users/admin', { role: 'admin' }, 409, 'last-owner');
    await bad('POST', '/api/admin/users/ghost/reset-password', undefined, 404, 'not-found');
    await bad('DELETE', '/api/admin/users/ghost', { confirm: 'ghost' }, 404, 'not-found');
    await bad('DELETE', '/api/admin/users/spare', undefined, 400, 'confirm-required');
    await bad('DELETE', '/api/admin/users/spare', { confirm: 'north' }, 400, 'confirm-required');
    await bad('DELETE', '/api/admin/users/admin', { confirm: 'admin' }, 403, 'self');
    assert.equal((await call(admin, 'GET', '/api/admin/users')).json.users.length, 5);
  });

  test('accounts: update, disable, enable, reset and delete', async () => {
    const edited = await call(admin, 'PUT', '/api/admin/users/spare', { name: 'Sam Spare-Wheel', sites: ['2', '3'] });
    assert.equal(edited.json.user.name, 'Sam Spare-Wheel');
    assert.deepEqual(edited.json.user.sites, ['2', '3']);

    // A disabled account is told so only when the password is right.
    const spare = actor();
    assert.equal((await call(admin, 'PUT', '/api/admin/users/spare', { status: 'disabled' })).json.user.status, 'disabled');
    const disabled = await signIn(spare, 'spare', pw.spare);
    assert.equal(disabled.status, 403);
    assert.match(disabled.json.error, /disabled/);
    assert.deepEqual((await signIn(spare, 'spare', 'not-the-password')).json, { error: 'Incorrect username or password.' });
    assert.equal((await call(admin, 'PUT', '/api/admin/users/spare', { status: 'active' })).json.user.status, 'active');
    assert.equal((await signIn(spare, 'spare', pw.spare)).status, 200);

    // A reset signs them out everywhere and gives a new temporary password.
    const reset = await call(admin, 'POST', '/api/admin/users/spare/reset-password');
    assert.equal(reset.json.user.mustChangePassword, true);
    assert.notEqual(reset.json.temporaryPassword, pw.spare);
    assert.equal((await call(spare, 'GET', '/api/auth/me')).status, 401);
    assert.equal((await signIn(spare, 'spare', pw.spare)).status, 401);
    assert.equal((await signIn(spare, 'spare', reset.json.temporaryPassword)).status, 200);

    // An administrator keeps the site limit, an auditor has none; deleting ends the session and retires the name.
    assert.deepEqual((await call(admin, 'PUT', '/api/admin/users/spare', { role: 'admin' })).json.user.sites, ['2', '3']);
    assert.deepEqual((await call(admin, 'PUT', '/api/admin/users/spare', { role: 'auditor' })).json.user.sites, null);
    assert.equal((await call(admin, 'PUT', '/api/admin/users/spare', { role: 'viewer' })).json.user.role, 'viewer');
    const gone = await call(admin, 'DELETE', '/api/admin/users/spare', { confirm: 'spare' });
    assert.equal(gone.status, 200);
    assert.equal(gone.json.user.username, 'spare');
    assert.equal((await call(spare, 'GET', '/api/auth/me')).status, 401);
    assert.equal((await signIn(spare, 'spare', reset.json.temporaryPassword)).status, 401);
    const reuse = await call(admin, 'POST', '/api/admin/users', { username: 'spare', name: 'Another', role: 'viewer' });
    assert.equal(reuse.status, 409);
    assert.equal(reuse.json.code, 'username-retired');
  });

  // ── Temporary passwords ────────────────────────────────────────────────────
  test('must change: a temporary password opens nothing but the way to replace it', async () => {
    const r = await signIn(north, 'north', pw.north);
    assert.equal(r.status, 200);
    assert.equal(r.json.mustChangePassword, true);
    const all = [...DATA_ROUTES, ...ADMIN_ROUTES, ['GET', '/api/me/access-history'], ['POST', '/api/log/download', { kind: 'computers-csv' }]];
    for (const [method, p, body] of all) {
      const res = await call(north, method, p, body);
      assert.equal(res.status, 403, `${method} ${p}`);
      assert.equal(res.json.mustChangePassword, true, `${method} ${p}`);
    }
    const status = await call(north, 'GET', '/api/status');
    assert.deepEqual(Object.keys(status.json).sort(), ['accessMode', 'idleMinutes', 'mustChangePassword', 'orgName', 'release', 'sessionEndsBy', 'sessionExpires', 'setupRequired', 'signedIn', 'user', 'version']);
    assert.equal(status.json.mustChangePassword, true);
    assert.equal((await call(north, 'GET', '/api/auth/me')).json.mustChangePassword, true);

    // 401 here means "wrong current password", not "signed out".
    const wrong = await call(north, 'POST', '/api/auth/password', { current: 'not-the-password', password: 'north-own-plum-kettle-1' });
    assert.equal(wrong.status, 401);
    assert.equal(wrong.json.code, 'wrong-password');
    assert.equal(wrong.json.signInRequired, undefined);
    assert.equal((await call(north, 'POST', '/api/auth/password', { current: pw.north, password: 'short' })).status, 400);
    assert.equal((await call(north, 'POST', '/api/auth/password', { current: pw.north, password: pw.north })).status, 409);
    assert.equal((await call(north, 'GET', '/api/auth/me')).status, 200);

    const second = actor();                          // another session of the same account
    await signIn(second, 'north', pw.north);
    const ok = await call(north, 'POST', '/api/auth/password', { current: pw.north, password: 'north-own-plum-kettle-1' });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.user.mustChangePassword, false);
    assert.equal(ok.setCookie.length, 0);
    assert.equal((await call(north, 'GET', '/api/computers')).status, 200);   // this session carries on
    assert.equal((await call(second, 'GET', '/api/auth/me')).status, 401);    // the other one ended
    assert.equal((await signIn(second, 'north', pw.north)).status, 401);
    pw.north = 'north-own-plum-kettle-1';

    for (const [who, username] of [[pair, 'pair'], [nosite, 'nosite']]) {
      await signIn(who, username, pw[username]);
      const own = `${username}-own-plum-kettle-1`;
      assert.equal((await call(who, 'POST', '/api/auth/password', { current: pw[username], password: own })).status, 200);
      pw[username] = own;
    }
  });

  // ── Roles ──────────────────────────────────────────────────────────────────
  test('viewer: every admin route answers 403 and changes nothing', async () => {
    for (const [method, p, body] of ADMIN_ROUTES) {
      const r = await call(north, method, p, body);
      assert.equal(r.status, 403, `${method} ${p}`);
      assert.equal(r.json.forbidden, true, `${method} ${p}`);
    }
    const status = await call(north, 'GET', '/api/status');
    assert.equal(status.json.isAdmin, false);
    assert.equal(status.json.role, 'viewer');
    assert.ok(Object.entries(status.json.can).every(([k, v]) => v === (k === 'viewDevices' || k === 'viewDashboard')));
    assert.equal(status.json.orgName, 'Example Org');
    assert.equal((await call(admin, 'GET', '/api/admin/config')).json.clientId, 'client');
    assert.equal((await call(admin, 'GET', '/api/admin/users')).json.users.find(u => u.username === 'admin').status, 'active');
    assert.equal((await call(admin, 'GET', '/api/status')).json.accessMode, 'accounts');
    const denied = logLines(server).filter(e => e.type === 'denied' && e.user === 'north');
    assert.equal(denied.length, ADMIN_ROUTES.length);
    assert.ok(denied.some(e => e.what === 'Not allowed for the Viewer role: GET /api/admin/users'));
  });

  // ── Site limits ────────────────────────────────────────────────────────────
  const OTHERS = /MAC-SOUTH|MAC-EAST|MAC-NOSITE|IPAD-SOUTH|IPAD-EAST|IPAD-NOSITE|South|East|Unassigned|user12|user13|user14/;

  test('site limit: lists, sites, history and alerts hold only the viewer\'s sites', async () => {
    const computers = await call(north, 'GET', '/api/computers');
    assert.deepEqual(computers.json.computers.map(c => c.name), ['MAC-NORTH']);
    assert.equal(computers.json.total, 1);
    assert.doesNotMatch(computers.text, OTHERS);
    assert.doesNotMatch(computers.text, /@example\.org/);
    const mobiles = await call(north, 'GET', '/api/mobile-devices');
    assert.deepEqual(mobiles.json.devices.map(d => d.name), ['IPAD-NORTH']);
    assert.equal(mobiles.json.total, 1);
    assert.doesNotMatch(mobiles.text, OTHERS);
    assert.deepEqual((await call(north, 'GET', '/api/computers?refresh=0')).json.total, 1);

    assert.deepEqual((await call(north, 'GET', '/api/sites')).json, { sites: [SITES[0]], total: 1 });
    assert.deepEqual((await call(pair, 'GET', '/api/sites')).json.sites.map(s => s.name), ['North', 'South']);
    assert.deepEqual((await call(nosite, 'GET', '/api/sites')).json, { sites: [], total: 0 });
    assert.deepEqual((await call(nosite, 'GET', '/api/computers')).json.computers.map(c => c.name), ['MAC-NOSITE']);
    assert.deepEqual((await call(nosite, 'GET', '/api/mobile-devices')).json.devices.map(d => d.name), ['IPAD-NOSITE']);
    assert.deepEqual((await call(pair, 'GET', '/api/computers')).json.computers.map(c => c.name), ['MAC-NORTH', 'MAC-SOUTH']);

    const history = await call(north, 'GET', '/api/history?days=400');
    assert.equal(history.json.days.length, 3);
    for (const day of history.json.days) assert.deepEqual(Object.keys(day.sites), ['1']);
    assert.deepEqual(history.json.days.map(d => d.sites['1'].c), [8, 9, 10]);
    assert.ok(history.json.days.every(d => !JSON.stringify(d.sites).includes('4000')));
    for (const day of (await call(nosite, 'GET', '/api/history')).json.days) assert.deepEqual(Object.keys(day.sites), ['-1']);

    // Viewers get no alerts at all (the site-limited kind is checked with the roles below).
    assert.deepEqual((await call(north, 'GET', '/api/alerts')).json, { marks: {}, disabled: [], hidden: true });
    assert.equal(Object.keys((await call(admin, 'GET', '/api/alerts')).json.marks).length, 4);

    // Tracked apps limited to other sites are left out; shared ones lose the other sites.
    const apps = (await call(north, 'GET', '/api/status')).json.trackedApps;
    assert.deepEqual(apps.map(a => a.name), ['North App', 'Everywhere App']);
    assert.deepEqual((await call(pair, 'GET', '/api/status')).json.trackedApps.find(a => a.name === 'Shared App').sites, ['2']);
  });

  test('site limit: a device at another site is "not found", exactly as a missing one', async () => {
    assert.equal((await call(north, 'GET', '/api/computers/11')).json.name, 'MAC-NORTH');
    assert.equal((await call(north, 'GET', '/api/mobile-devices/21')).json.name, 'IPAD-NORTH');
    for (const [p, missing] of [['/api/computers/13', '/api/computers/999'], ['/api/mobile-devices/23', '/api/mobile-devices/999'],
      ['/api/computers/14', '/api/computers/999'], ['/api/mobile-devices/24', '/api/mobile-devices/999']]) {
      const hidden = await call(north, 'GET', p), absent = await call(north, 'GET', missing);
      assert.equal(hidden.status, 404, p);
      assert.deepEqual(hidden.json, absent.json, p);
      assert.equal((await call(admin, 'GET', p)).status, 200, p);
    }
    assert.equal((await call(nosite, 'GET', '/api/computers/14')).json.name, 'MAC-NOSITE');
    assert.equal((await call(nosite, 'GET', '/api/mobile-devices/24')).json.name, 'IPAD-NOSITE');
    assert.equal((await call(nosite, 'GET', '/api/computers/11')).status, 404);
    assert.equal((await call(pair, 'GET', '/api/computers/12')).status, 200);
    assert.equal((await call(pair, 'GET', '/api/computers/13')).status, 404);
  });

  test('site limit: reports and estimates are refused for another site', async () => {
    for (const p of ['/api/reports', '/api/reports/estimate']) {
      for (const site of ['2', '3', '-1', '0', 'nonsense']) {
        const r = await call(north, 'POST', p, { type: 'computers', variant: 'detailed', site });
        assert.equal(r.status, 403, `${p} ${site}`);
        assert.doesNotMatch(r.text, OTHERS);
      }
      assert.equal((await call(pair, 'POST', p, { type: 'computers', site: '2' })).status, 200);
      assert.equal((await call(pair, 'POST', p, { type: 'computers', site: '3' })).status, 403);
      assert.equal((await call(admin, 'POST', p, { type: 'computers', site: '3' })).status, 200);
    }
    const fv = await call(north, 'POST', '/api/reports', { type: 'filevault', variant: 'detailed' });
    assert.equal(fv.status, 403);
    assert.equal(fv.json.forbidden, true);
    assert.equal((await call(admin, 'POST', '/api/reports', { type: 'filevault', variant: 'detailed' })).status, 200);
    assert.match(fs.readFileSync(server.reportCopy, 'utf8'), /user13@example\.org/);
  });

  test('site limit: "all sites" in a report means all of the viewer\'s sites, for every report type', async () => {
    const { REPORT_TYPES } = require(path.join(ROOT, 'report_download', 'build-report.js'));
    const built = { north: 0, pair: 0 };
    for (const [who, name, mine, hidden] of [
      [north, 'north', /MAC-NORTH|IPAD-NORTH/, OTHERS],
      [pair, 'pair', /MAC-|IPAD-/, /MAC-EAST|MAC-NOSITE|IPAD-EAST|IPAD-NOSITE|East|Unassigned|user13|user14|300\d|4000\d|3,00\d|40,00\d/],
    ]) {
      for (const type of REPORT_TYPES) {
        for (const variant of ['overview', 'detailed']) {
          if (type === 'filevault' && variant === 'detailed') continue;
          const body = { type, variant, site: 'all', days: 90 };
          const estimate = await call(who, 'POST', '/api/reports/estimate', body);
          assert.equal(estimate.status, 200, `${name} estimate ${type}/${variant}`);
          assert.doesNotMatch(estimate.text, hidden, `${name} estimate ${type}/${variant}`);
          fs.rmSync(server.reportCopy, { force: true });
          const r = await call(who, 'POST', '/api/reports', body);
          if (r.status === 400) { assert.doesNotMatch(r.text, hidden); continue; }   // nothing to report for this selection
          assert.equal(r.status, 200, `${name} ${type}/${variant}: ${r.text}`);
          const html = fs.readFileSync(server.reportCopy, 'utf8').replace(/<style>[\s\S]*?<\/style>/, '');
          assert.doesNotMatch(html, hidden, `${name} ${type}/${variant}`);
          if (type === 'security' && variant === 'detailed') assert.match(html, mine, `${name} ${type}`);
          built[name]++;
        }
      }
    }
    assert.ok(built.north >= 20 && built.pair >= 20, JSON.stringify(built));

    // The site comparison: two sites for the two-site viewer, none to compare for one site.
    fs.rmSync(server.reportCopy, { force: true });
    assert.equal((await call(pair, 'POST', '/api/reports', { type: 'sitetrends', variant: 'detailed', days: 90 })).status, 200);
    const comparison = fs.readFileSync(server.reportCopy, 'utf8');
    assert.match(comparison, /North/);
    assert.match(comparison, /South/);
    assert.doesNotMatch(comparison, /East|Unassigned/);
    assert.equal((await call(north, 'POST', '/api/reports', { type: 'sitetrends', days: 90 })).status, 400);
    // The same report for an administrator does include them (so the check above can fail).
    assert.equal((await call(admin, 'POST', '/api/reports', { type: 'sitetrends', variant: 'detailed', days: 90 })).status, 200);
    assert.match(fs.readFileSync(server.reportCopy, 'utf8'), /East/);
    assert.equal((await call(admin, 'POST', '/api/reports', { type: 'security', variant: 'detailed' })).status, 200);
    assert.match(fs.readFileSync(server.reportCopy, 'utf8'), /MAC-EAST/);
    // What can't be made is worked out per account, not shared from the last caller.
    const blockedNorth = (await call(north, 'POST', '/api/reports/estimate', { type: 'computers' })).json.blocked;
    const blockedAdmin = (await call(admin, 'POST', '/api/reports/estimate', { type: 'computers' })).json.blocked;
    assert.ok('sitetrends' in blockedNorth);
    assert.ok(!('sitetrends' in blockedAdmin));
  });

  // ── Access history ─────────────────────────────────────────────────────────
  test('history: changes by an administrator are recorded, without secrets', async () => {
    await call(admin, 'PUT', '/api/admin/display', { orgName: 'Example Org', staleDays: 60, trackedApps: TRACKED_APPS.map(a => (a.name === 'Everywhere App' ? { ...a, targetVersion: '2.0' } : a)) });
    await call(admin, 'POST', '/api/admin/alerts', { id: 'stale', action: 'ack', site: '2', count: 5 });
    await call(admin, 'POST', '/api/admin/alerts', { id: 'old-os', action: 'disable' });
    const saved = await call(admin, 'PUT', '/api/admin/config', { baseUrl: jamfUrl, clientId: 'client', clientSecret: 'a-new-secret-value' });
    assert.equal(saved.status, 200);
    const changed = logLines(server).filter(e => e.type === 'changed').map(e => `${e.user}: ${e.what} [${e.site}]`);
    const has = text => assert.ok(changed.some(x => x.includes(text)), `${text}\n${changed.join('\n')}`);
    has('admin: Created the first owner account "admin"');
    has('admin: Created the account "north" for Nora North (Viewer) [North]');
    has('admin: Created the account "pair" for Pat Pair (Viewer) [North, South]');
    has('admin: Changed the account "spare": name to "Sam Spare-Wheel"; sites to East, South');
    has('admin: Changed the account "spare": disabled it');
    has('admin: Changed spare from Viewer to Administrator');
    has('admin: Changed spare from Administrator to Auditor');
    has('admin: Changed the account "spare": sites to All sites');
    has('admin: Changed spare from Auditor to Viewer');
    has('admin: Reset the password of the account "spare"');
    has('admin: Deleted the account "spare" (Sam Spare-Wheel)');
    has('north: Changed their own password');
    has('admin: Changed settings: stale devices to 60 days; tracked apps changed: Everywhere App');
    has('admin: Acknowledged the alert "stale" [South]');
    has('admin: Turned off the alert "old-os" []');
    has(`admin: Saved the Jamf Pro connection (${jamfUrl}, client client)`);
    // Nothing a viewer was refused got through, and nothing unchanged was noted.
    assert.ok(!changed.some(x => x.includes('Changed by a viewer') || x.includes('sneaky')));
    assert.equal(changed.filter(x => x.includes('organization name')).length, 0);
  });

  test('history: views, downloads and refusals are recorded with the site', async () => {
    await call(pair, 'GET', '/api/computers');
    await call(nosite, 'GET', '/api/mobile-devices');
    await call(north, 'GET', '/api/computers/11');
    await call(nosite, 'GET', '/api/mobile-devices/24');
    assert.ok(await waitForLog(server, e => e.type === 'viewed' && e.user === 'pair' && e.what === 'Computers list' && e.site === 'North, South'));
    assert.ok(await waitForLog(server, e => e.type === 'viewed' && e.user === 'nosite' && e.what === 'Mobile devices list' && e.site === 'Unassigned'));
    const log = logLines(server);
    const find = (type, user, what, site) => assert.ok(log.some(e => e.type === type && e.user === user && e.what === what && (site === undefined || e.site === site)),
      `${type} ${user} ${what} ${site}\n${log.filter(e => e.type === type && e.user === user).map(e => `${e.what} [${e.site}]`).join('\n')}`);
    find('viewed', 'admin', 'Computers list', 'All sites');
    find('viewed', 'north', 'Computers list', 'North');
    find('viewed', 'north', 'Mobile devices list', 'North');
    find('viewed', 'north', 'Computer MAC-NORTH', 'North');
    find('viewed', 'admin', 'Computer MAC-EAST', 'East');
    find('viewed', 'nosite', 'Mobile device IPAD-NOSITE', 'Unassigned');
    find('denied', 'north', "Computer 13: outside this account's sites");
    find('denied', 'north', "Mobile device 23: outside this account's sites");
    find('denied', 'north', "Report for a site outside this account's sites");
    find('denied', 'north', "Report estimate for a site outside this account's sites");
    find('denied', 'north', 'Detailed FileVault report');
    find('downloaded', 'north', 'Computer Report (PDF, detailed)', 'North');
    find('downloaded', 'pair', 'Computer Report (PDF, overview)', 'South');
    find('downloaded', 'pair', 'Site Comparison Report (PDF, detailed)', 'North, South');
    find('downloaded', 'admin', 'FileVault Report (PDF, detailed)', 'All sites');
    find('downloaded', 'admin', 'Computer Report (PDF, overview)', 'East');
    // Repeats of the same view inside five minutes are one entry; polling leaves none.
    assert.equal(log.filter(e => e.type === 'viewed' && e.user === 'north' && e.what === 'Computers list').length, 1);
    assert.ok(!log.some(e => /status|auth\/me|Report estimate \(|Sites|History/.test(e.what) && e.type === 'viewed'));
    for (const e of log) {
      assert.ok(e.ip === '127.0.0.1' || e.ip === '::ffff:127.0.0.1', e.ip);
      assert.equal(e.client, 'Safari on macOS');
    }
  });

  test('history: CSV files made in the browser are noted through /api/log/download', async () => {
    assert.deepEqual((await call(north, 'POST', '/api/log/download', { kind: 'computers-csv', rows: 1, site: '1' })).json, { success: true });
    assert.equal((await call(pair, 'POST', '/api/log/download', { kind: 'mobile-csv', rows: 2 })).status, 200);
    assert.equal((await call(admin, 'POST', '/api/log/download', { kind: 'computers-csv', rows: 4, site: '3' })).status, 200);
    assert.equal((await call(north, 'POST', '/api/log/download', { kind: 'computers-csv', rows: 'lots <script>' })).status, 200);
    assert.equal((await call(north, 'POST', '/api/log/download', { kind: 'anything else', rows: 1 })).status, 400);
    assert.equal((await call(north, 'POST', '/api/log/download', { kind: 'constructor', rows: 1 })).status, 400);
    assert.equal((await call(north, 'POST', '/api/log/download', { kind: 'computers-csv', site: 'East' })).status, 400);
    assert.equal((await call(north, 'POST', '/api/log/download', { kind: 'computers-csv', rows: 1, site: '3' })).status, 403);
    const got = logLines(server).filter(e => e.type === 'downloaded' && /CSV/.test(e.what)).map(e => `${e.user}: ${e.what} [${e.site}]`);
    assert.deepEqual(got, [
      'north: Computers list (CSV, 1 row) [North]', 'pair: Mobile devices list (CSV, 2 rows) [North, South]',
      'admin: Computers list (CSV, 4 rows) [East]', 'north: Computers list (CSV) [North]',
    ]);
    assert.ok(logLines(server).some(e => e.type === 'denied' && e.user === 'north' && e.what === "Computers list (CSV) for a site outside this account's sites"));
  });

  test('history: failed sign-ins carry the reason, and the name only when it is an account', async () => {
    const stranger = actor();
    stranger.agent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
    await signIn(stranger, 'north', 'not-the-password');
    await signIn(stranger, 'Mallory', 'not-the-password');
    const failed = logLines(server).filter(e => e.type === 'failed-sign-in');
    const mine = failed.filter(e => e.client === 'Chrome on Windows');
    assert.deepEqual(mine.map(e => [e.user, e.name, e.what]), [['north', 'Nora North', 'Wrong password'], ['', 'Unknown', 'Unknown username']]);
    // What was typed for an unknown name (perhaps a password in the wrong box) is kept nowhere.
    assert.ok(!fs.readFileSync(path.join(server.dataDir, 'access-log.jsonl'), 'utf8').toLowerCase().includes('mallory'));
    assert.ok(failed.some(e => e.user === 'spare' && e.what === 'Account disabled'));
    assert.ok(failed.some(e => e.user === 'admin' && e.what === 'Wrong password'));
    assert.ok(failed.some(e => e.user === '' && e.what === 'Unknown username'));
  });

  test('history: an administrator can search and page through everything', async () => {
    const all = await call(admin, 'GET', '/api/admin/access-history?limit=500');
    assert.equal(all.status, 200);
    assert.equal(all.json.total, logLines(server).length);
    assert.equal(all.json.entries.length, Math.min(500, all.json.total));
    assert.ok(all.json.entries[0].at >= all.json.entries[all.json.entries.length - 1].at);
    for (const type of ['sign-in', 'failed-sign-in', 'sign-out', 'viewed', 'downloaded', 'changed', 'denied']) {
      const r = await call(admin, 'GET', `/api/admin/access-history?type=${type}&limit=500`);
      assert.ok(r.json.total > 0, type);
      assert.ok(r.json.entries.every(e => e.type === type), type);
    }
    const two = await call(admin, 'GET', '/api/admin/access-history?type=viewed,denied&user=north&limit=500');
    assert.ok(two.json.total > 2);
    assert.ok(two.json.entries.every(e => e.user === 'north' && ['viewed', 'denied'].includes(e.type)));
    const page = await call(admin, 'GET', '/api/admin/access-history?limit=2&offset=1');
    assert.deepEqual(page.json.entries.map(e => e.id), all.json.entries.slice(1, 3).map(e => e.id));
    assert.ok((await call(admin, 'GET', '/api/admin/access-history?search=mac-north')).json.entries.every(e => /MAC-NORTH/.test(e.what)));
    assert.ok((await call(admin, 'GET', '/api/admin/access-history?site=East')).json.entries.every(e => e.site === 'East'));
    assert.equal((await call(admin, 'GET', `/api/admin/access-history?since=${Date.now() + DAY}`)).json.total, 0);
    assert.equal((await call(admin, 'GET', `/api/admin/access-history?until=${Date.now() - DAY}`)).json.total, 0);
    assert.equal((await call(admin, 'GET', '/api/admin/access-history?type=everything')).status, 400);
  });

  test('history: the CSV export is an attachment, and is itself recorded', async () => {
    const before = logLines(server).filter(e => e.user === 'north').length;
    const r = await call(admin, 'GET', '/api/admin/access-history?format=csv&user=north');
    assert.equal(r.status, 200);
    assert.equal(r.headers['content-type'], 'text/csv; charset=utf-8');
    assert.match(r.headers['content-disposition'], /^attachment; filename="MDMLens-access-history-\d{4}-\d\d-\d\d\.csv"$/);
    const lines = r.text.split('\r\n');
    assert.equal(lines[0], 'When,Account,Name,Type,What,Site,Device,IP address');
    assert.equal(lines.length, before + 2);
    assert.ok(lines.slice(1, -1).every(l => /^\d{4}-\d\d-\d\dT[^,]+,north,Nora North,/.test(l)));
    assert.ok(logLines(server).some(e => e.type === 'downloaded' && e.user === 'admin' && e.what === `Access history (CSV, ${before} entries)`));
  });

  test('history: a viewer sees their own entries and nobody else\'s', async () => {
    const mine = await call(north, 'GET', '/api/me/access-history?limit=500');
    assert.equal(mine.status, 200);
    assert.ok(mine.json.total > 5);
    assert.ok(mine.json.entries.every(e => e.user === 'north'));
    assert.ok(mine.json.entries.some(e => e.type === 'failed-sign-in'));
    // Asking for someone else's is not an error: the filter simply isn't theirs to set.
    const other = await call(north, 'GET', '/api/me/access-history?user=admin&limit=500');
    assert.equal(other.json.total, mine.json.total);
    assert.ok(other.json.entries.every(e => e.user === 'north'));
    assert.ok((await call(north, 'GET', '/api/me/access-history?type=denied')).json.entries.every(e => e.type === 'denied'));
    assert.equal((await call(north, 'GET', '/api/admin/access-history')).status, 403);
    assert.equal((await call(north, 'GET', '/api/admin/access-history?format=csv')).status, 403);
  });

  test('history: temporary passwords are in no log, file or console line', () => {
    const files = ['access-log.jsonl', 'config.json', 'sessions.json'].map(f => fs.readFileSync(path.join(server.dataDir, f), 'utf8')).join('\n');
    const temp = /\b[a-z]{3,9}-[a-z]{3,9}-\d\d-[a-z]{3,9}\b/;
    assert.doesNotMatch(files, temp);
    assert.doesNotMatch(server.output, temp);
    for (const secret of [ADMIN_PW, 'north-own-plum-kettle-1', 'not-the-password', 'a-new-secret-value']) {
      assert.ok(!server.output.includes(secret), secret);
      assert.ok(!fs.readFileSync(path.join(server.dataDir, 'access-log.jsonl'), 'utf8').includes(secret), secret);
    }
    assert.equal(fs.statSync(path.join(server.dataDir, 'access-log.jsonl')).mode & 0o777, 0o600);
  });

  // ── Sign-out ───────────────────────────────────────────────────────────────
  test('sign-out ends the session and is recorded', async () => {
    const token = north.cookies.get('mdmlens_session');
    const r = await call(north, 'POST', '/api/auth/logout');
    assert.deepEqual(r.json, { success: true });
    assert.match(r.setCookie[0], /^mdmlens_session=; HttpOnly; SameSite=Strict; Secure; Path=\/; Max-Age=0$/);
    assert.equal((await call({ cookies: new Map([['mdmlens_session', token]]) }, 'GET', '/api/computers')).status, 401);
    assert.equal((await call(north, 'POST', '/api/auth/logout')).status, 200);
    const outs = logLines(server).filter(e => e.type === 'sign-out' && e.user === 'north');
    assert.equal(outs.length, 1);
    assert.equal((await signIn(north, 'north', pw.north)).status, 200);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe('sign-in brakes and restarts', () => {
  let server, dataDir, tempPw;
  const admin = actor();
  const call = (who, method, p, body) => request(server, who, method, p, body);
  const signIn = (who, username, password) => call(who, 'POST', '/api/auth/login', { username, password });
  // Each address is its own client as far as the per-address brake goes.
  let addressesWork = true;

  before(async () => {
    dataDir = newDataDir({ jamfUrl });
    server = await startServer(dataDir);
    const made = await call(admin, 'POST', '/api/auth/setup', { username: 'root', name: 'Root Admin', password: 'root-admin-password' });
    assert.equal(made.status, 200);
    for (const username of ['victim', 'bystander']) {
      const r = await call(admin, 'POST', '/api/admin/users', { username, name: username, role: 'viewer' });
      const who = actor();
      await signIn(who, username, r.json.temporaryPassword);
      await call(who, 'POST', '/api/auth/password', { current: r.json.temporaryPassword, password: `${username}-plum-kettle-1` });
    }
    try { await call(actor('127.0.0.9'), 'GET', '/api/status'); } catch { addressesWork = false; }
  });
  after(() => server.stop());

  test('per address and username: five wrong passwords pause that name from that address, right password or not', async t => {
    if (!addressesWork) return t.skip('needs more than one loopback address');
    const attacker = actor('127.0.0.2');
    for (let i = 0; i < 5; i++) assert.equal((await signIn(attacker, 'bystander', `guess${i}`)).status, 401);
    const blocked = await signIn(attacker, 'bystander', 'bystander-plum-kettle-1');
    assert.equal(blocked.status, 429);
    assert.match(blocked.json.error, /Too many failed attempts/);
    assert.equal(attacker.cookies.size, 0);
    assert.equal((await signIn(actor('127.0.0.3'), 'bystander', 'bystander-plum-kettle-1')).status, 200);
    // Paused attempts are not looked at, so they add nothing to the history.
    assert.equal(logLines(server).filter(e => e.type === 'failed-sign-in' && e.ip === '127.0.0.2').length, 5);
  });

  test('per address: twenty wrong passwords across usernames pause that address', async t => {
    if (!addressesWork) return t.skip('needs more than one loopback address');
    const sprayer = actor('127.0.0.12');
    for (let i = 0; i < 20; i++) assert.equal((await signIn(sprayer, `name${i}`, 'not-the-password')).status, 401);
    assert.equal((await signIn(sprayer, 'bystander', 'bystander-plum-kettle-1')).status, 429);
    assert.equal(sprayer.cookies.size, 0);
  });

  test('per username: ten wrong passwords from several addresses pause the account everywhere', async t => {
    if (!addressesWork) return t.skip('needs more than one loopback address');
    for (const from of ['127.0.0.4', '127.0.0.5']) {
      for (let i = 0; i < 5; i++) assert.equal((await signIn(actor(from), ' Victim ', 'not-the-password')).status, 401);
    }
    const fresh = actor('127.0.0.6');
    const blocked = await signIn(fresh, 'victim', 'victim-plum-kettle-1');
    assert.equal(blocked.status, 429);
    assert.equal((await signIn(fresh, 'bystander', 'bystander-plum-kettle-1')).status, 200);
    // An administrator's reset lifts the pause.
    const reset = await call(admin, 'POST', '/api/admin/users/victim/reset-password');
    tempPw = reset.json.temporaryPassword;
    assert.equal((await signIn(actor('127.0.0.6'), 'victim', tempPw)).status, 200);
  });

  test('a correct sign-in clears that name\'s count, not the address\'s', async t => {
    if (!addressesWork) return t.skip('needs more than one loopback address');
    const who = actor('127.0.0.7');
    // Typos then the right password: the name's count starts again each time.
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < 4; i++) assert.equal((await signIn(who, 'bystander', 'not-the-password')).status, 401);
      assert.equal((await signIn(who, 'bystander', 'bystander-plum-kettle-1')).status, 200);
    }
    // Guessing at others in between your own sign-ins: the address still fills up (12 so far).
    for (let i = 0; i < 8; i++) assert.equal((await signIn(who, `other${i}`, 'not-the-password')).status, 401);
    assert.equal((await signIn(who, 'bystander', 'bystander-plum-kettle-1')).status, 429);
  });

  test('a browser that has signed in to an account before is not locked out by strangers', async t => {
    if (!addressesWork) return t.skip('needs more than one loopback address');
    const r = await call(admin, 'POST', '/api/admin/users', { username: 'regular', name: 'Regular', role: 'viewer' });
    const known = actor('127.0.0.13');
    await signIn(known, 'regular', r.json.temporaryPassword);
    await call(known, 'POST', '/api/auth/password', { current: r.json.temporaryPassword, password: 'regular-plum-kettle-1' });
    const device = known.cookies.get('mdmlens_device');
    assert.match(device, /^regular\.\d+\.[\w-]+$/);
    await call(known, 'POST', '/api/auth/logout');
    for (const from of ['127.0.0.14', '127.0.0.15']) {
      for (let i = 0; i < 5; i++) assert.equal((await signIn(actor(from), 'regular', 'not-the-password')).status, 401);
    }
    assert.equal((await signIn(actor('127.0.0.16'), 'regular', 'regular-plum-kettle-1')).status, 429);
    // An altered cookie counts for nothing.
    const forger = actor('127.0.0.18');
    forger.cookies = new Map([['mdmlens_device', device.slice(0, -2) + (device.endsWith('AA') ? 'BB' : 'AA')]]);
    assert.equal((await signIn(forger, 'regular', 'regular-plum-kettle-1')).status, 429);
    assert.equal((await signIn(known, 'regular', 'regular-plum-kettle-1')).status, 200);
  });

  test('the sign-out after inactivity: 15 minutes unless the owner chooses another', async () => {
    const status = async who => (await call(who, 'GET', '/api/status')).json;
    const before = await status(admin);
    assert.equal(before.idleMinutes, 15);
    assert.equal(before.sessionEndsBy, 'idle');
    assert.ok(before.sessionExpires <= Date.now() + 15 * 60 * 1000 + 1000);
    assert.deepEqual((await call(admin, 'GET', '/api/admin/config')).json.idleChoices, [5, 10, 15, 30, 60, 120, 240, 480]);
    for (const minutes of [0, 7, '15', null, 1000]) assert.equal((await call(admin, 'PUT', '/api/admin/idle-timeout', { minutes })).status, 400, String(minutes));
    const r = await call(admin, 'PUT', '/api/admin/idle-timeout', { minutes: 60 });
    assert.equal(r.json.minutes, 60);
    assert.equal((await status(admin)).idleMinutes, 60);
    assert.equal((await call(admin, 'GET', '/api/admin/config')).json.idleMinutes, 60);
    assert.ok(logLines(server).some(e => e.user === 'root' && e.what === 'Set the sign-out after inactivity to 60 minutes'));
    // Only the owner may change it.
    const who = actor();
    await signIn(who, 'bystander', 'bystander-plum-kettle-1');
    assert.equal((await call(who, 'PUT', '/api/admin/idle-timeout', { minutes: 480 })).status, 403);
    assert.equal((await call(admin, 'PUT', '/api/admin/idle-timeout', { minutes: 15 })).json.minutes, 15);
  });

  test('changes from another site are refused, whatever the cookie', async () => {
    const r = await call(admin, 'POST', '/api/admin/users', { username: 'samesite', name: 'Same Site', role: 'viewer' });
    assert.equal(r.status, 200);
    for (const from of ['cross-site', 'same-site']) {
      const forged = { cookies: admin.cookies, headers: { 'Sec-Fetch-Site': from, Origin: 'https://other.example.org' } };
      assert.equal((await call(forged, 'POST', '/api/admin/users/samesite/reset-password')).status, 403, from);
      assert.equal((await call(forged, 'GET', '/api/admin/users')).status, 200, `${from}: reading is fine`);
    }
    const ours = { cookies: admin.cookies, headers: { 'Sec-Fetch-Site': 'same-origin' } };
    assert.equal((await call(ours, 'DELETE', '/api/admin/users/samesite', { confirm: 'samesite' })).status, 200);
  });

  test('wrong current passwords are braked too, without ending the session', async t => {
    if (!addressesWork) return t.skip('needs more than one loopback address');
    const who = actor('127.0.0.8');
    assert.equal((await signIn(who, 'bystander', 'bystander-plum-kettle-1')).status, 200);
    for (let i = 0; i < 10; i++) {
      assert.equal((await call(who, 'POST', '/api/auth/password', { current: 'not-the-password', password: 'another-plum-kettle-1' })).status, 401);
    }
    assert.equal((await call(who, 'POST', '/api/auth/password', { current: 'bystander-plum-kettle-1', password: 'another-plum-kettle-1' })).status, 429);
    assert.equal((await call(who, 'GET', '/api/auth/me')).status, 200);
  });

  test('sessions survive a restart; the brakes do not need to', async () => {
    assert.equal((await call(admin, 'GET', '/api/auth/me')).status, 200);
    await server.stop();
    server = await startServer(dataDir);
    const me = await call(admin, 'GET', '/api/auth/me');
    assert.equal(me.status, 200);
    assert.equal(me.json.user.username, 'root');
    assert.equal((await call(admin, 'GET', '/api/admin/users')).json.users.length, addressesWork ? 4 : 3);
    assert.equal(fs.statSync(path.join(dataDir, 'sessions.json')).mode & 0o777, 0o600);
  });

  test('ACCESS_MODE=open, left over from an earlier version, opens nothing', async () => {
    await server.stop();
    server = await startServer(dataDir, { ACCESS_MODE: 'open', ADMIN_PASSWORD: 'recovery-plum-kettle-1' });
    assert.match(server.output, /ACCESS_MODE is no longer used/);
    const anyone = actor();
    const status = await call(anyone, 'GET', '/api/status');
    assert.equal(status.json.signedIn, false);
    assert.equal(status.json.setupRequired, false);
    assert.equal((await call(anyone, 'GET', '/api/computers')).status, 401);
    assert.equal((await call(anyone, 'POST', '/api/admin/login', { password: 'recovery-plum-kettle-1' })).status, 401);
    assert.equal((await signIn(anyone, 'admin', 'recovery-plum-kettle-1')).status, 401);
    assert.equal((await call(admin, 'GET', '/api/auth/me')).json.user.username, 'root');    // sessions carry on as before
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe('first-time setup', () => {
  const servers = [];
  const start = async (dir, env) => { const s = await startServer(dir, env); servers.push(s); return s; };
  after(() => Promise.all(servers.map(s => s.stop())));
  const first = { username: 'first', name: 'First Admin', password: 'first-admin-password' };

  test('a fresh install: whoever arrives first creates the administrator, once', async () => {
    const server = await start(newDataDir({ fleet: false }));
    const who = actor();
    const status = await request(server, who, 'GET', '/api/status');
    assert.deepEqual(status.json, { accessMode: 'accounts', signedIn: false, setupRequired: true, version: BUILD, release: RELEASE, orgName: 'Example Org', setupNeedsAdminPassword: false, setupCodeFrom: '', setupBlocked: false });
    const early = await request(server, who, 'POST', '/api/auth/login', { username: 'first', password: first.password });
    assert.equal(early.status, 409);
    assert.equal(early.json.setupRequired, true);
    assert.equal((await request(server, who, 'GET', '/api/computers')).status, 401);
    assert.equal((await request(server, who, 'POST', '/api/auth/setup', { ...first, password: 'short' })).status, 400);
    assert.equal((await request(server, who, 'POST', '/api/auth/setup', { ...first, username: 'Not Valid' })).status, 400);
    assert.equal((await request(server, who, 'POST', '/api/auth/setup', { ...first, name: ' ' })).status, 400);
    assert.equal((await request(server, who, 'GET', '/api/status')).json.setupRequired, true);

    const made = await request(server, who, 'POST', '/api/auth/setup', first);
    assert.equal(made.status, 200);
    assert.equal(made.json.user.role, 'owner');
    assert.equal(made.json.user.mustChangePassword, false);
    assert.ok(who.cookies.has('mdmlens_session'));
    const after = await request(server, who, 'GET', '/api/status');
    assert.equal(after.json.signedIn, true);
    assert.equal(after.json.isAdmin, true);
    assert.equal(after.json.configured, false);
    assert.equal((await request(server, who, 'GET', '/api/admin/users')).json.users.length, 1);

    const again = await request(server, actor(), 'POST', '/api/auth/setup', { username: 'second', name: 'Second', password: 'second-admin-password' });
    assert.equal(again.status, 409);
    assert.equal(again.json.code, 'already-set-up');
    const types = logLines(server).map(e => `${e.type}: ${e.what}`);
    assert.deepEqual(types, ['changed: Created the first owner account "first"', 'sign-in: Signed in']);

  });

  test('with ADMIN_PASSWORD set, setup asks for it as proof, and it signs nobody in', async () => {
    const server = await start(newDataDir({ fleet: false, config: { access: { mode: 'open' } } }), { ADMIN_PASSWORD: 'env-admin-password' });
    const legacy = actor();
    assert.equal((await request(server, legacy, 'POST', '/api/admin/login', { password: 'env-admin-password' })).status, 401);
    assert.equal((await request(server, legacy, 'POST', '/api/auth/login', { username: 'admin', password: 'env-admin-password' })).status, 409);
    assert.equal(fs.existsSync(path.join(server.dataDir, 'users.json')), false);

    const who = actor();
    const status = await request(server, who, 'GET', '/api/status');
    assert.equal(status.json.setupRequired, true);
    assert.equal(status.json.setupNeedsAdminPassword, true);
    for (const adminPassword of [undefined, '', 'wrong-admin-password']) {
      const r = await request(server, who, 'POST', '/api/auth/setup', { ...first, adminPassword });
      assert.equal(r.status, 401);
      assert.equal(r.json.adminPasswordRequired, true);
    }
    assert.equal((await request(server, who, 'GET', '/api/status')).json.setupRequired, true);
    const made = await request(server, who, 'POST', '/api/auth/setup', { ...first, adminPassword: 'env-admin-password' });
    assert.equal(made.status, 200);
    assert.equal((await request(server, who, 'GET', '/api/auth/me')).json.user.username, 'first');
    assert.ok(!server.output.includes('env-admin-password'));
  });

  test('guesses at the ADMIN_PASSWORD during setup are braked', async () => {
    const server = await start(newDataDir({ fleet: false }), { ADMIN_PASSWORD: 'env-admin-password' });
    const who = actor();
    for (let i = 0; i < 5; i++) assert.equal((await request(server, who, 'POST', '/api/auth/setup', { ...first, adminPassword: `guess-number-${i}` })).status, 401);
    assert.equal((await request(server, who, 'POST', '/api/auth/setup', { ...first, adminPassword: 'env-admin-password' })).status, 429);
  });

  test('listening beyond loopback without ADMIN_PASSWORD, setup asks for a one-time code from the log', async () => {
    const server = await start(newDataDir({ fleet: false }), { HOST: '0.0.0.0' });
    const code = (server.output.match(/Setup code for the first owner account: ([A-Z0-9-]+)/) || [])[1];
    assert.match(code || '', /^[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/, 'the code is in the log');
    const who = actor();
    const status = await request(server, who, 'GET', '/api/status');
    assert.equal(status.json.setupNeedsAdminPassword, true);
    assert.equal(status.json.setupCodeFrom, 'log');
    for (const adminPassword of [undefined, '', 'AAAA-BBBB-CCCC']) {
      const r = await request(server, who, 'POST', '/api/auth/setup', { ...first, adminPassword });
      assert.equal(r.status, 401);
      assert.match(r.json.error, /setup code/);
    }
    assert.equal((await request(server, who, 'POST', '/api/auth/setup', { ...first, adminPassword: code })).status, 200);
  });

  test('setup guesses from many addresses never keep the real installer out', async () => {
    const server = await start(newDataDir({ fleet: false }), { ADMIN_PASSWORD: 'env-admin-password', TRUST_PROXY: '127.0.0.1' });
    const from = ip => ({ cookies: new Map(), headers: { 'X-Forwarded-For': ip } });
    for (let i = 0; i < 12; i++) {
      assert.equal((await request(server, from(`10.0.1.${i + 1}`), 'POST', '/api/auth/setup', { ...first, adminPassword: `guess-${i}` })).status, 401);
    }
    assert.equal((await request(server, from('10.0.2.1'), 'POST', '/api/auth/setup', { ...first, adminPassword: 'env-admin-password' })).status, 200);
  });

  test('a damaged users.json never reopens first-time setup, even after a restart', async () => {
    const dir = newDataDir({ fleet: false, config: { access: { mode: 'accounts' }, admin: { salt: 'aa', hash: 'bb' } } });
    fs.writeFileSync(path.join(dir, 'users.json'), '{"v":1,"users":{"root":{"username":"root","na');
    let server = await start(dir);
    for (let round = 0; round < 2; round++) {
      const status = await request(server, actor(), 'GET', '/api/status');
      assert.equal(status.json.setupRequired, true, `round ${round}`);
      assert.equal(status.json.setupBlocked, true, `round ${round}`);
      const r = await request(server, actor(), 'POST', '/api/auth/setup', first);
      assert.equal(r.status, 409, `round ${round}`);
      assert.equal(r.json.setupBlocked, true);
      assert.equal((await request(server, actor(), 'POST', '/api/auth/login', { username: 'admin', password: 'anything-at-all' })).status, 409);
      assert.equal(fs.existsSync(path.join(dir, 'users.json')), false);      // and nothing was made from the old password
      assert.equal(fs.readdirSync(dir).filter(f => f.startsWith('users.json.corrupt-')).length, 1);
      await server.stop();
      server = await start(dir);
    }
    // Once someone has dealt with the copy, setup is available again.
    await server.stop();
    for (const f of fs.readdirSync(dir)) if (f.startsWith('users.json.corrupt-')) fs.rmSync(path.join(dir, f));
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ access: { mode: 'accounts' } }));
    server = await start(dir);
    assert.equal((await request(server, actor(), 'GET', '/api/status')).json.setupBlocked, false);
    assert.equal((await request(server, actor(), 'POST', '/api/auth/setup', first)).status, 200);
  });

  test('an open-mode config with an admin password and no accounts: first-time setup, nothing carried over', async () => {
    const dir = newDataDir({ fleet: false, config: { access: { mode: 'open' }, admin: OLD_ADMIN } });
    let server = await start(dir);
    const status = await request(server, actor(), 'GET', '/api/status');
    assert.equal(status.json.setupRequired, true);
    assert.equal(status.json.setupNeedsAdminPassword, false);
    assert.equal((await request(server, actor(), 'POST', '/api/auth/login', { username: 'admin', password: OLD_ADMIN_PW })).status, 409);
    // Restarting changes nothing: still no account, still setup.
    await server.stop();
    server = await start(dir);
    assert.equal((await request(server, actor(), 'GET', '/api/status')).json.setupRequired, true);
    const who = actor();
    assert.equal((await request(server, who, 'POST', '/api/auth/setup', first)).status, 200);
    assert.equal((await request(server, who, 'GET', '/api/auth/me')).json.isAdmin, true);
    assert.equal((await request(server, actor(), 'POST', '/api/auth/login', { username: 'admin', password: OLD_ADMIN_PW })).status, 401);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// Four roles. `sadmin` is an administrator limited to North and South,
// `sviewer` a viewer limited to North; the others see every site.
describe('roles', () => {
  let server;
  const ROLE_ORDER = ['owner', 'admin', 'sadmin', 'viewer', 'sviewer', 'auditor'];
  const who = Object.fromEntries(ROLE_ORDER.map(r => [r, actor()]));
  const pw = { owner: 'owner-plum-kettle-1' };
  const call = (as, method, p, body) => request(server, typeof as === 'string' ? who[as] : as, method, p, body);
  const usersNow = async () => (await call('owner', 'GET', '/api/admin/users')).json.users;
  const account = async username => (await usersNow()).find(u => u.username === username);

  before(async () => {
    server = await startServer(newDataDir({ jamfUrl, config: { access: { mode: 'accounts' } } }));
    assert.equal((await call('owner', 'POST', '/api/auth/setup', { username: 'owner', name: 'Olive Owner', password: pw.owner })).status, 200);
    for (const [username, role, sites] of [['admin', 'admin', null], ['sadmin', 'admin', ['1', '2']], ['viewer', 'viewer', null], ['sviewer', 'viewer', ['1']], ['auditor', 'auditor', null]]) {
      const made = await call('owner', 'POST', '/api/admin/users', { username, name: `${username} person`, role, sites });
      assert.equal(made.status, 200, username);
      pw[username] = `${username}-plum-kettle-1`;
      assert.equal((await call(username, 'POST', '/api/auth/login', { username, password: made.json.temporaryPassword })).status, 200);
      // Everyone may change their own password, whatever their role.
      assert.equal((await call(username, 'POST', '/api/auth/password', { current: made.json.temporaryPassword, password: pw[username] })).status, 200);
    }
  });
  after(() => server.stop());

  test('a site-limited administrator reads the access history of their accounts and their own, nobody else\'s', async () => {
    const users = async (as, q = '') => (await call(as, 'GET', `/api/admin/access-history?limit=500${q}`)).json;
    // Everyone signed in during setup, so every account has entries.
    const everyone = new Set((await users('admin')).entries.map(e => e.user));
    for (const name of ROLE_ORDER) assert.ok(everyone.has(name), `an administrator with every site sees ${name}`);
    // sadmin (North, South) looks after sviewer (North); the rest see every site.
    const limited = await users('sadmin');
    assert.deepEqual([...new Set(limited.entries.map(e => e.user))].sort(), ['sadmin', 'sviewer']);
    assert.equal(limited.total, limited.entries.length);
    // Asking for someone else by name, or searching for them, finds nothing.
    for (const other of ['owner', 'admin', 'viewer', 'auditor']) {
      assert.equal((await users('sadmin', `&user=${other}`)).total, 0, other);
    }
    for (const other of ['Olive Owner', 'auditor person']) assert.equal((await users('sadmin', `&search=${encodeURIComponent(other)}`)).total, 0, other);
    assert.ok((await users('sadmin', '&user=sviewer')).total > 0);
    // The list of accounts and the history agree on who is in their care.
    const listed = (await call('sadmin', 'GET', '/api/admin/users')).json.users.map(u => u.username).sort();
    assert.deepEqual(listed, ['sadmin', 'sviewer']);
    // An account moved out of their sites drops out of their history too.
    assert.equal((await call('owner', 'PUT', '/api/admin/users/sviewer', { sites: ['3'] })).status, 200);
    assert.deepEqual([...new Set((await users('sadmin')).entries.map(e => e.user))], ['sadmin']);
    assert.equal((await call('owner', 'PUT', '/api/admin/users/sviewer', { sites: ['1'] })).status, 200);
    assert.ok((await users('sadmin', '&user=sviewer')).total > 0);
  });

  test('status and /api/auth/me say what each role can do, so a page never has to know the roles', async () => {
    //                     owner  admin  sadmin viewer sviewer auditor
    const matrix = {
      viewDevices:       [true,  true,  true,  true,  true,  true],
      viewDashboard:     [true,  true,  true,  true,  true,  true],
      editDashboard:     [true,  true,  true,  false, false, false],
      configure:         [true,  false, false, false, false, false],
      readSettings:      [true,  true,  true,  false, false, true],
      viewUsers:         [true,  true,  true,  false, false, true],
      manageUsers:       [true,  true,  true,  false, false, false],
      seeAlerts:         [true,  true,  true,  false, false, true],
      actOnAlerts:       [true,  true,  true,  false, false, false],
      viewAccessHistory: [true,  true,  true,  false, false, true],
      exportLogs:        [true,  false, false, false, false, true],
      fileVaultDetail:   [true,  true,  true,  false, false, true],
    };
    const roleOf = { owner: 'owner', admin: 'admin', sadmin: 'admin', viewer: 'viewer', sviewer: 'viewer', auditor: 'auditor' };
    for (const [i, name] of ROLE_ORDER.entries()) {
      const expected = Object.fromEntries(Object.entries(matrix).map(([k, row]) => [k, row[i]]));
      const status = (await call(name, 'GET', '/api/status')).json;
      assert.deepEqual(status.can, expected, name);
      assert.equal(status.role, roleOf[name], name);
      assert.equal(status.isAdmin, ['owner', 'admin', 'sadmin'].includes(name), name);
      const me = (await call(name, 'GET', '/api/auth/me')).json;
      assert.deepEqual(me.can, expected, name);
      assert.equal(me.role, roleOf[name], name);
      assert.equal(me.isAdmin, status.isAdmin, name);
    }
  });

  // One row per class of route: [what, method, path, body, status for owner, admin, sadmin, viewer, sviewer, auditor].
  const ack = site => ({ id: 'old-os', action: 'ack', site, count: 3 });
  const TABLE = [
    // Reading devices and reports
    ['device list',                 'GET',  '/api/computers', undefined,                                   [200, 200, 200, 200, 200, 200]],
    ['mobile list',                 'GET',  '/api/mobile-devices', undefined,                              [200, 200, 200, 200, 200, 200]],
    ['sites',                       'GET',  '/api/sites', undefined,                                       [200, 200, 200, 200, 200, 200]],
    ['history',                     'GET',  '/api/history', undefined,                                     [200, 200, 200, 200, 200, 200]],
    ['products',                    'GET',  '/api/products', undefined,                                    [200, 200, 200, 200, 200, 200]],
    ['device in North',             'GET',  '/api/computers/11', undefined,                                [200, 200, 200, 200, 200, 200]],
    ['device in East',              'GET',  '/api/computers/13', undefined,                                [200, 200, 404, 200, 404, 200]],
    ['mobile device in East',       'GET',  '/api/mobile-devices/23', undefined,                           [200, 200, 404, 200, 404, 200]],
    ['report, all sites',           'POST', '/api/reports', { type: 'computers' },                         [200, 200, 200, 200, 200, 200]],
    ['report for South',            'POST', '/api/reports', { type: 'computers', site: '2' },              [200, 200, 200, 200, 403, 200]],
    ['report for East',             'POST', '/api/reports', { type: 'computers', site: '3' },              [200, 200, 403, 200, 403, 200]],
    ['estimate for East',           'POST', '/api/reports/estimate', { type: 'computers', site: '3' },     [200, 200, 403, 200, 403, 200]],
    ['detailed FileVault report',   'POST', '/api/reports', { type: 'filevault', variant: 'detailed' },    [200, 200, 200, 403, 403, 200]],
    ['FileVault overview',          'POST', '/api/reports', { type: 'filevault' },                         [200, 200, 200, 200, 200, 200]],
    ['alerts',                      'GET',  '/api/alerts', undefined,                                      [200, 200, 200, 200, 200, 200]],
    ['note a CSV download',         'POST', '/api/log/download', { kind: 'computers-csv', rows: 1 },       [200, 200, 200, 200, 200, 200]],
    ['own access history',          'GET',  '/api/me/access-history', undefined,                           [200, 200, 200, 200, 200, 200]],
    // Reading settings, accounts and everyone's history
    ['read settings',               'GET',  '/api/admin/config', undefined,                                [200, 200, 200, 403, 403, 200]],
    ['extension attribute names',   'GET',  '/api/admin/mobile-attributes', undefined,                     [200, 200, 200, 403, 403, 200]],
    ['list accounts',               'GET',  '/api/admin/users', undefined,                                 [200, 200, 200, 403, 403, 200]],
    ['access history',              'GET',  '/api/admin/access-history', undefined,                        [200, 200, 200, 403, 403, 200]],
    ['access history as CSV',       'GET',  '/api/admin/access-history?format=csv', undefined,             [200, 403, 403, 403, 403, 200]],
    ['debug dump',                  'GET',  '/api/debug/mobile-detail', undefined,                           [200, 403, 403, 403, 403, 403]],
    // Configuration: owner only
    ['save display settings',       'PUT',  '/api/admin/display', { staleDays: 30 },                       [200, 403, 403, 403, 403, 403]],
    ['save org name',               'PUT',  '/api/admin/display', { orgName: 'Example Org' },              [200, 403, 403, 403, 403, 403]],
    ['save tracked apps',           'PUT',  '/api/admin/display', { trackedApps: TRACKED_APPS },           [200, 403, 403, 403, 403, 403]],
    ['save patch policy',           'PUT',  '/api/admin/display', { patchPolicy: { mac: { mode: 'latest' } } }, [200, 403, 403, 403, 403, 403]],
    ['save role tool',              'PUT',  '/api/admin/display', { roleTool: { enabled: false } },        [200, 403, 403, 403, 403, 403]],
    ['save Jamf connection',        'PUT',  '/api/admin/config', { baseUrl: 'JAMF', clientId: 'client', clientSecret: 'secret' }, [200, 403, 403, 403, 403, 403]],
    ['remove Jamf connection',      'DELETE', '/api/admin/config', undefined,                              [null, 403, 403, 403, 403, 403]],
    ['turn an alert off',           'POST', '/api/admin/alerts', { id: 'old-os', action: 'disable' },      [200, 403, 403, 403, 403, 403]],
    ['turn an alert on',            'POST', '/api/admin/alerts', { id: 'old-os', action: 'enable' },       [200, 403, 403, 403, 403, 403]],
    // Acting on alerts: owner and administrators, within their sites
    ['acknowledge, North',          'POST', '/api/admin/alerts', ack('1'),                                 [200, 200, 200, 403, 403, 403]],
    ['dismiss, North',              'POST', '/api/admin/alerts', { ...ack('1'), action: 'dismiss' },       [200, 200, 200, 403, 403, 403]],
    ['reopen, North',               'POST', '/api/admin/alerts', { id: 'old-os', action: 'clear', site: '1' }, [200, 200, 200, 403, 403, 403]],
    ['acknowledge, East',           'POST', '/api/admin/alerts', ack('3'),                                 [200, 200, 403, 403, 403, 403]],
    ['acknowledge, all sites',      'POST', '/api/admin/alerts', ack('all'),                               [200, 200, 403, 403, 403, 403]],
    ['reopen, all sites',           'POST', '/api/admin/alerts', { id: 'old-os', action: 'clear', site: 'all' }, [200, 200, 403, 403, 403, 403]],
    // Accounts: owner and administrators (the bounds are tested further down)
    ['create a North viewer',       'POST', '/api/admin/users', { username: 'NAME', name: 'New', role: 'viewer', sites: ['1'] }, [200, 200, 200, 403, 403, 403]],
    ['rename the North viewer',     'PUT',  '/api/admin/users/sviewer', { name: 'sviewer person' },        [200, 200, 200, 403, 403, 403]],
    ['disable the North viewer',    'PUT',  '/api/admin/users/sviewer', { status: 'disabled' },            [null, null, null, 403, 403, 403]],
    ['reset the North viewer',      'POST', '/api/admin/users/sviewer/reset-password', undefined,          [null, null, null, 403, 403, 403]],
    ['delete the North viewer',     'DELETE', '/api/admin/users/sviewer', { confirm: 'sviewer' },          [null, null, null, 403, 403, 403]],
    ['change the owner',            'PUT',  '/api/admin/users/owner', { name: 'Olive Owner' },             [200, 403, 403, 403, 403, 403]],
    ['reset the owner',             'POST', '/api/admin/users/owner/reset-password', undefined,            [null, 403, 403, 403, 403, 403]],
    ['delete the owner',            'DELETE', '/api/admin/users/owner', { confirm: 'owner' },              [403, 403, 403, 403, 403, 403]],
    ['create an owner',             'POST', '/api/admin/users', { username: 'NAME', name: 'New', role: 'owner' }, [null, 403, 403, 403, 403, 403]],
  ];

  test('every class of route, as every role', async () => {
    let made = 0;
    const shape = users => users.map(u => [u.username, u.role, u.sites, u.status, u.name]);
    const settings = async () => { const { updatedAt, tokenExpiresAt, ...rest } = (await call('owner', 'GET', '/api/admin/config')).json; return rest; };
    const usersBefore = shape(await usersNow()), settingsBefore = await settings();
    for (const [what, method, p, rawBody, expected] of TABLE) {
      for (const [i, name] of ROLE_ORDER.entries()) {
        if (expected[i] === null) continue;            // would get in the way of the rest; covered elsewhere
        let body = rawBody;
        if (body?.username === 'NAME') body = { ...body, username: `made${++made}` };
        if (body?.baseUrl === 'JAMF') body = { ...body, baseUrl: jamfUrl };
        const r = await call(name, method, p, body);
        assert.equal(r.status, expected[i], `${what} as ${name}: ${r.text.slice(0, 200)}`);
        if (r.status === 403) assert.ok(r.json.error, `${what} as ${name}`);
        assert.doesNotMatch(r.text, /"clientSecret"|"hash"|"salt"/, `${what} as ${name}`);
        if (!['owner'].includes(name) && /config|status|users/.test(p)) assert.ok(!r.text.includes('"secret"') && !/[a-z]+-[a-z]+-\d\d-[a-z]+/.test(r.status === 403 ? r.text : ''), `${what} as ${name}`);
      }
    }
    // After all that, only the three made-up viewers are new; nothing else moved.
    const users = await usersNow();
    assert.deepEqual(users.map(u => u.username).filter(u => u.startsWith('made')).sort(), ['made1', 'made2', 'made3']);
    assert.deepEqual(shape(users.filter(u => !u.username.startsWith('made'))), usersBefore);
    assert.deepEqual(await settings(), settingsBefore);
    // The routes of the earlier open mode are not there for any role, and are no refusal either.
    for (const name of ROLE_ORDER) {
      for (const [method, p, body] of REMOVED_ROUTES) assert.equal((await call(name, method, p, body)).status, 404, `${method} ${p} as ${name}`);
    }
    // Every refusal is in the access history under the account that tried.
    const denied = logLines(server).filter(e => e.type === 'denied');
    for (const [i, name] of ROLE_ORDER.entries()) {
      // (The owner's one 403 is "you can't delete yourself", a rule for everyone rather than a refusal by role.)
      const expectedCount = name === 'owner' ? 0 : TABLE.filter(row => row[4][i] === 403 || row[4][i] === 404).length;   // 404 = a device outside their sites
      assert.equal(denied.filter(e => e.user === name).length, expectedCount, name);
    }
    assert.ok(denied.some(e => e.user === 'auditor' && e.what === 'Not allowed for the Auditor role: PUT /api/admin/display'));
    assert.ok(denied.some(e => e.user === 'admin' && e.what === 'Not allowed for the Administrator role: PUT /api/admin/config'));
    assert.ok(denied.some(e => e.user === 'admin' && e.what === 'Turning the alert "old-os" off for everyone'));
    assert.ok(denied.some(e => e.user === 'sadmin' && e.what === 'Marking the alert "old-os" for a site outside this account\'s sites'));
    assert.ok(denied.some(e => e.user === 'admin' && e.what === 'Changing the account "owner"'));
    assert.ok(denied.some(e => e.user === 'admin' && /^Creating the Owner account "made\d+"$/.test(e.what)));
  });

  test('viewer: no alerts, no accounts, nobody else\'s history', async () => {
    for (const name of ['viewer', 'sviewer']) {
      assert.deepEqual((await call(name, 'GET', '/api/alerts')).json, { marks: {}, disabled: [], hidden: true }, name);
      assert.equal((await call(name, 'GET', '/api/admin/users')).status, 403);
      assert.equal((await call(name, 'GET', '/api/admin/access-history?user=owner')).status, 403);
      const mine = await call(name, 'GET', '/api/me/access-history?user=owner&limit=500');
      assert.ok(mine.json.total > 0);
      assert.ok(mine.json.entries.every(e => e.user === name));
    }
  });

  test('auditor: reads everything an owner reads, changes nothing but their own password', async () => {
    assert.equal((await call('auditor', 'GET', '/api/computers')).json.total, 4);
    const marks = Object.keys((await call('auditor', 'GET', '/api/alerts')).json.marks);
    for (const key of ['stale|all', 'stale|1', 'stale|2', 'stale|3']) assert.ok(marks.includes(key), key);
    const config = await call('auditor', 'GET', '/api/admin/config');
    assert.equal(config.json.clientId, 'client');
    assert.equal(config.json.hasSecret, true);
    assert.ok(!config.text.includes('"secret"'));
    const users = await call('auditor', 'GET', '/api/admin/users');
    assert.ok(users.json.users.length >= 6);
    assert.ok(users.json.users.every(u => u.manageable === false));
    const history = await call('auditor', 'GET', '/api/admin/access-history?limit=500');
    assert.ok(history.json.entries.some(e => e.user === 'owner'));
    const csv = await call('auditor', 'GET', '/api/admin/access-history?format=csv');
    assert.match(csv.headers['content-disposition'], /^attachment/);
    fs.rmSync(server.reportCopy, { force: true });
    assert.equal((await call('auditor', 'POST', '/api/reports', { type: 'filevault', variant: 'detailed' })).status, 200);
    assert.match(fs.readFileSync(server.reportCopy, 'utf8'), /user13@example\.org/);
    // An auditor made with a site list still sees every site.
    const made = await call('owner', 'POST', '/api/admin/users', { username: 'aud2', name: 'Second Auditor', role: 'auditor', sites: ['1'] });
    assert.equal(made.json.user.sites, null);
    // Their own password is theirs to change.
    assert.equal((await call('auditor', 'POST', '/api/auth/password', { current: pw.auditor, password: 'auditor-plum-kettle-2' })).status, 200);
    pw.auditor = 'auditor-plum-kettle-2';
    assert.equal((await call('auditor', 'GET', '/api/computers')).status, 200);
  });

  test('site-limited administrator: everything they see is scoped like a limited viewer', async () => {
    assert.deepEqual((await call('sadmin', 'GET', '/api/computers')).json.computers.map(c => c.name), ['MAC-NORTH', 'MAC-SOUTH']);
    assert.deepEqual((await call('sadmin', 'GET', '/api/mobile-devices')).json.devices.map(d => d.name), ['IPAD-NORTH', 'IPAD-SOUTH']);
    assert.deepEqual((await call('sadmin', 'GET', '/api/sites')).json.sites.map(x => x.name), ['North', 'South']);
    for (const day of (await call('sadmin', 'GET', '/api/history')).json.days) assert.deepEqual(Object.keys(day.sites), ['1', '2']);
    const alerts = (await call('sadmin', 'GET', '/api/alerts')).json;
    assert.deepEqual(Object.keys(alerts.marks).sort(), ['stale|1', 'stale|2']);
    assert.equal(alerts.hidden, undefined);
    // Acting on an alert answers with their sites' marks only, never the fleet-wide ones.
    const acted = await call('sadmin', 'POST', '/api/admin/alerts', { id: 'stale', action: 'ack', site: '2', count: 7 });
    assert.deepEqual(Object.keys(acted.json.marks).sort(), ['stale|1', 'stale|2']);
    assert.equal(acted.json.marks['stale|2'].count, 7);
    assert.equal((await call('owner', 'GET', '/api/alerts')).json.marks['stale|all'].count, 99);
    // Settings they may read leave out the tracked apps of other sites.
    const config = (await call('sadmin', 'GET', '/api/admin/config')).json;
    assert.deepEqual(config.trackedApps.map(a => [a.name, a.sites]), [['North App', ['1']], ['Shared App', ['2']], ['Everywhere App', undefined]]);
    assert.equal((await call('admin', 'GET', '/api/admin/config')).json.trackedApps.length, 4);
    // The detailed FileVault report is theirs, for their sites.
    fs.rmSync(server.reportCopy, { force: true });
    assert.equal((await call('sadmin', 'POST', '/api/reports', { type: 'filevault', variant: 'detailed' })).status, 200);
    const html = fs.readFileSync(server.reportCopy, 'utf8');
    assert.match(html, /user11@example\.org/);
    assert.match(html, /user12@example\.org/);
    assert.doesNotMatch(html, /user13@example\.org|user14@example\.org|MAC-EAST|MAC-NOSITE|East/);
    assert.equal((await call('sadmin', 'POST', '/api/reports', { type: 'filevault', variant: 'detailed', site: '3' })).status, 403);
  });

  test('site-limited administrator: sees and manages only accounts inside their sites', async () => {
    const list = (await call('sadmin', 'GET', '/api/admin/users')).json.users;
    assert.deepEqual(list.map(u => u.username).sort(), ['made1', 'made2', 'made3', 'sadmin', 'sviewer']);
    assert.ok(list.every(u => u.manageable));
    const full = (await call('admin', 'GET', '/api/admin/users')).json.users;
    assert.equal(full.find(u => u.username === 'owner').manageable, false);
    assert.equal(full.find(u => u.username === 'viewer').manageable, true);
    assert.equal(full.find(u => u.username === 'auditor').manageable, false);

    const refused = async (method, p, body) => {
      const r = await call('sadmin', method, p, body);
      assert.equal(r.status, 403, `${method} ${p} ${JSON.stringify(body)}: ${r.text}`);
      assert.equal(r.json.forbidden, true);
      assert.doesNotMatch(r.text, /temporaryPassword/);
    };
    // Granting more than they have.
    await refused('POST', '/api/admin/users', { username: 'wide1', name: 'W', role: 'viewer' });
    await refused('POST', '/api/admin/users', { username: 'wide1', name: 'W', role: 'viewer', sites: null });
    await refused('POST', '/api/admin/users', { username: 'wide1', name: 'W', role: 'viewer', sites: ['3'] });
    await refused('POST', '/api/admin/users', { username: 'wide1', name: 'W', role: 'viewer', sites: ['1', '3'] });
    await refused('POST', '/api/admin/users', { username: 'wide1', name: 'W', role: 'viewer', sites: ['-1'] });
    await refused('POST', '/api/admin/users', { username: 'wide1', name: 'W', role: 'admin' });
    await refused('POST', '/api/admin/users', { username: 'wide1', name: 'W', role: 'admin', sites: ['1', '2', '3'] });
    await refused('POST', '/api/admin/users', { username: 'wide1', name: 'W', role: 'auditor' });
    await refused('POST', '/api/admin/users', { username: 'wide1', name: 'W', role: 'auditor', sites: ['1'] });
    await refused('POST', '/api/admin/users', { username: 'wide1', name: 'W', role: 'owner', sites: ['1'] });
    await refused('PUT', '/api/admin/users/sviewer', { sites: ['3'] });
    await refused('PUT', '/api/admin/users/sviewer', { sites: ['1', '2', '3'] });
    await refused('PUT', '/api/admin/users/sviewer', { sites: null });
    await refused('PUT', '/api/admin/users/sviewer', { role: 'auditor' });
    await refused('PUT', '/api/admin/users/sviewer', { role: 'owner' });
    // Their own account too.
    await refused('PUT', '/api/admin/users/sadmin', { sites: null });
    await refused('PUT', '/api/admin/users/sadmin', { sites: ['1', '2', '3'] });
    await refused('PUT', '/api/admin/users/sadmin', { role: 'owner' });
    await refused('PUT', '/api/admin/users/sadmin', { role: 'auditor' });
    // Accounts that reach outside their sites: all-sites accounts, auditors, owners.
    for (const target of ['viewer', 'admin', 'auditor', 'owner']) {
      await refused('PUT', `/api/admin/users/${target}`, { name: 'Renamed by sadmin' });
      await refused('PUT', `/api/admin/users/${target}`, { sites: ['1'] });
      await refused('PUT', `/api/admin/users/${target}`, { status: 'disabled' });
      await refused('POST', `/api/admin/users/${target}/reset-password`);
      await refused('DELETE', `/api/admin/users/${target}`, { confirm: target });
    }
    assert.equal((await account('wide1')), undefined);
    assert.deepEqual((await account('sviewer')).sites, ['1']);
    assert.deepEqual((await account('sadmin')).sites, ['1', '2']);
    for (const target of ['viewer', 'admin', 'auditor', 'owner']) {
      const a = await account(target);
      assert.deepEqual([a.name, a.sites, a.status, a.mustChangePassword], [`${target === 'owner' ? 'Olive Owner' : `${target} person`}`, null, 'active', false], target);
    }
    // The sessions of the accounts they tried to reset are still alive.
    for (const target of ['viewer', 'admin', 'auditor', 'owner']) assert.equal((await call(target, 'GET', '/api/auth/me')).status, 200, target);

    // Inside their sites they can do the whole job, administrators included.
    const made = await call('sadmin', 'POST', '/api/admin/users', { username: 'southadm', name: 'South Admin', role: 'admin', sites: ['2'] });
    assert.equal(made.status, 200);
    assert.deepEqual(made.json.user.sites, ['2']);
    assert.equal((await call('sadmin', 'PUT', '/api/admin/users/southadm', { sites: ['1', '2'], role: 'viewer' })).status, 200);
    assert.equal((await call('sadmin', 'PUT', '/api/admin/users/southadm', { status: 'disabled' })).status, 200);
    assert.equal((await call('sadmin', 'POST', '/api/admin/users/southadm/reset-password')).status, 200);
    assert.equal((await call('sadmin', 'DELETE', '/api/admin/users/southadm', { confirm: 'southadm' })).status, 200);
    // Narrowing themself is allowed; it can't be undone by them.
    assert.equal((await call('sadmin', 'PUT', '/api/admin/users/sadmin', { sites: ['1'] })).status, 200);
    await refused('PUT', '/api/admin/users/sadmin', { sites: ['1', '2'] });
    assert.equal((await call('owner', 'PUT', '/api/admin/users/sadmin', { sites: ['1', '2'] })).status, 200);
  });

  test('administrator: never an owner — not created, changed, reset, deleted or become', async () => {
    const refused = async (method, p, body) => {
      const r = await call('admin', method, p, body);
      assert.equal(r.status, 403, `${method} ${p} ${JSON.stringify(body)}: ${r.text}`);
      assert.match(r.json.error, /owner/i);
    };
    await refused('POST', '/api/admin/users', { username: 'owner2', name: 'Second Owner', role: 'owner' });
    await refused('PUT', '/api/admin/users/owner', { name: 'Renamed' });
    await refused('PUT', '/api/admin/users/owner', { role: 'admin' });
    await refused('PUT', '/api/admin/users/owner', { role: 'viewer', sites: ['1'] });
    await refused('PUT', '/api/admin/users/owner', { status: 'disabled' });
    await refused('POST', '/api/admin/users/owner/reset-password');
    await refused('DELETE', '/api/admin/users/owner', { confirm: 'owner' });
    await refused('PUT', '/api/admin/users/viewer', { role: 'owner' });
    await refused('PUT', '/api/admin/users/admin', { role: 'owner' });
    await refused('PUT', '/api/admin/users/Admin', { role: 'owner' });
    for (const role of ['Owner', 'OWNER', ' owner', ['owner'], { role: 'owner' }, 0]) {
      const r = await call('admin', 'PUT', '/api/admin/users/viewer', { role });
      assert.equal(r.status, 400, JSON.stringify(role));
      assert.equal(r.json.code, 'invalid-role');
    }
    assert.equal((await account('owner')).role, 'owner');
    assert.equal((await account('owner')).name, 'Olive Owner');
    assert.equal((await account('viewer')).role, 'viewer');
    assert.equal((await account('admin')).role, 'admin');
    assert.equal((await account('owner2')), undefined);
    assert.equal((await call('owner', 'GET', '/api/auth/me')).status, 200);
    assert.equal((await call('owner', 'POST', '/api/auth/login', { username: 'owner', password: pw.owner })).status, 200);

    // What an administrator for all sites can do: administrators and viewers, any sites.
    for (const [username, role, sites] of [['byadmin1', 'admin', null], ['byadmin2', 'viewer', ['3']], ['byadmin4', 'admin', ['-1']]]) {
      const r = await call('admin', 'POST', '/api/admin/users', { username, name: username, role, sites });
      assert.equal(r.status, 200, username);
      assert.deepEqual(r.json.user.sites, sites);
    }
    assert.equal((await call('admin', 'DELETE', '/api/admin/users/byadmin1', { confirm: 'byadmin1' })).status, 200);
    // Auditors watch what administrators do: an administrator can't make one, become one,
    // or reset, change or delete one (and so can't sign in as one either).
    const auditorRefused = async (method, p, body) => {
      const r = await call('admin', method, p, body);
      assert.equal(r.status, 403, `${method} ${p} ${JSON.stringify(body)}: ${r.text}`);
      assert.match(r.json.error, /auditor/i);
    };
    await auditorRefused('POST', '/api/admin/users', { username: 'byadmin3', name: 'byadmin3', role: 'auditor' });
    await auditorRefused('PUT', '/api/admin/users/byadmin2', { role: 'auditor' });
    await auditorRefused('PUT', '/api/admin/users/admin', { role: 'auditor' });
    await auditorRefused('PUT', '/api/admin/users/auditor', { name: 'Renamed' });
    await auditorRefused('POST', '/api/admin/users/auditor/reset-password');
    await auditorRefused('POST', '/api/admin/users/auditor/reset-two-step');
    await auditorRefused('DELETE', '/api/admin/users/auditor', { confirm: 'auditor' });
    assert.equal((await account('admin')).role, 'admin');
    assert.equal((await account('byadmin3')), undefined);
    // The owner can.
    assert.equal((await call('owner', 'POST', '/api/admin/users', { username: 'byadmin3', name: 'byadmin3', role: 'auditor' })).status, 200);
    assert.equal((await call('owner', 'PUT', '/api/admin/users/byadmin3', { role: 'viewer', sites: ['1'] })).status, 200);
  });

  test('owner: makes and unmakes owners, and the last one always stays', async () => {
    const second = await call('owner', 'POST', '/api/admin/users', { username: 'owner2', name: 'Second Owner', role: 'owner', sites: ['1'] });
    assert.equal(second.status, 200);
    assert.equal(second.json.user.role, 'owner');
    assert.equal(second.json.user.sites, null);
    assert.equal((await call('owner', 'PUT', '/api/admin/users/viewer', { role: 'admin' })).json.user.role, 'admin');
    assert.equal((await call('owner', 'PUT', '/api/admin/users/viewer', { role: 'owner' })).json.user.role, 'owner');
    assert.equal((await call('owner', 'PUT', '/api/admin/users/viewer', { role: 'viewer' })).json.user.role, 'viewer');
    assert.equal((await call('owner', 'POST', '/api/admin/users/owner2/reset-password')).status, 200);
    assert.equal((await call('owner', 'PUT', '/api/admin/users/owner2', { status: 'disabled' })).status, 200);
    // A disabled owner is no cover: the last active one can't be demoted, disabled or deleted.
    for (const patch of [{ role: 'admin' }, { role: 'auditor' }, { role: 'viewer' }]) {
      const r = await call('owner', 'PUT', '/api/admin/users/owner', patch);
      assert.equal(r.status, 409);
      assert.equal(r.json.code, 'last-owner');
    }
    assert.equal((await call('owner', 'PUT', '/api/admin/users/owner', { status: 'disabled' })).status, 403);
    assert.equal((await call('owner', 'DELETE', '/api/admin/users/owner', { confirm: 'owner' })).status, 403);
    assert.equal((await call('owner', 'DELETE', '/api/admin/users/owner2', { confirm: 'owner2' })).status, 200);
    assert.equal((await account('owner')).role, 'owner');

    const changed = logLines(server).filter(e => e.type === 'changed').map(e => `${e.user}: ${e.what}`);
    for (const line of ['owner: Changed viewer from Viewer to Administrator', 'owner: Changed viewer from Administrator to Owner',
      'owner: Changed viewer from Owner to Viewer', 'sadmin: Changed southadm from Administrator to Viewer',
      'owner: Changed byadmin3 from Auditor to Viewer', 'owner: Created the account "owner2" for Second Owner (Owner)',
      'owner: Created the account "byadmin3" for byadmin3 (Auditor)']) {
      assert.ok(changed.includes(line), `${line}\n${changed.join('\n')}`);
    }
  });

  test('a role change takes effect on the very next request', async () => {
    assert.equal((await call('viewer', 'GET', '/api/admin/users')).status, 403);
    await call('owner', 'PUT', '/api/admin/users/viewer', { role: 'auditor' });
    assert.equal((await call('viewer', 'GET', '/api/admin/users')).status, 200);
    assert.equal((await call('viewer', 'GET', '/api/status')).json.role, 'auditor');
    await call('owner', 'PUT', '/api/admin/users/viewer', { role: 'viewer', sites: ['2'] });
    assert.equal((await call('viewer', 'GET', '/api/admin/users')).status, 403);
    assert.deepEqual((await call('viewer', 'GET', '/api/computers')).json.computers.map(c => c.name), ['MAC-SOUTH']);
    await call('owner', 'PUT', '/api/admin/users/viewer', { sites: null });
  });
  test('notification settings: only the Owner gets the whole-fleet alert list', async () => {
    const own = await call('owner', 'GET', '/api/admin/notifications');
    assert.equal(own.status, 200);
    assert.ok(Array.isArray(own.json.alertList));
    const adm = await call('admin', 'GET', '/api/admin/notifications');
    assert.equal(adm.status, 200);
    assert.equal(adm.json.alertList, undefined);
  });
});

describe('behind a reverse proxy', () => {
  const attempt = async (server, forwardedFor) => {
    const who = { cookies: new Map(), headers: { 'X-Forwarded-For': forwardedFor } };
    await request(server, { cookies: new Map() }, 'POST', '/api/auth/setup', { username: 'owner', name: 'Owner', password: 'a-long-plum-kettle-1' });
    await request(server, who, 'POST', '/api/auth/login', { username: 'nobody', password: 'wrong-plum-kettle-123' });
    return (await waitForLog(server, e => e.type === 'failed-sign-in' && e.what === 'Unknown username')).ip;
  };

  test('TRUST_PROXY: the visitor address comes from the named proxy, and from nobody else', async () => {
    const trusted = await startServer(newDataDir({ jamfUrl }), { TRUST_PROXY: '127.0.0.1' });
    const plain = await startServer(newDataDir({ jamfUrl }));
    const other = await startServer(newDataDir({ jamfUrl }), { TRUST_PROXY: '10.20.30.40' });
    try {
      assert.equal(await attempt(trusted, '203.0.113.9'), '203.0.113.9');
      // A made-up address earlier in the chain is not believed: only the hop the proxy added counts.
      fs.rmSync(path.join(trusted.dataDir, 'access-log.jsonl'), { force: true });
      assert.equal(await attempt(trusted, '198.51.100.1, 203.0.113.9'), '203.0.113.9');
      assert.match(await attempt(plain, '203.0.113.9'), /127\.0\.0\.1$/);
      assert.match(await attempt(other, '203.0.113.9'), /127\.0\.0\.1$/);
    } finally { await trusted.stop(); await plain.stop(); await other.stop(); }
  });

  test('TRUST_PROXY: a value that is not an address stops the server at start-up', async () => {
    await assert.rejects(startServer(newDataDir({ jamfUrl }), { TRUST_PROXY: 'true' }), /TRUST_PROXY must be a list/);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// Two-step sign-in. The server keeps real time, and a code works once per
// 30-second step, so each account here signs in with a code at most once after
// setting it up (the code for the step after the one that confirmed the key)
// and with recovery codes after that.
describe('two-step sign-in', () => {
  const twoStep = require('../lib/two-step');
  let server, dataDir;
  const owner = actor(), ada = actor(), vic = actor();
  const pw = { owner: 'owner-plum-kettle-1' };
  const kept = {};                                  // username → { secret, recoveryCodes }
  const call = (who, method, p, body) => request(server, who, method, p, body);
  const signIn = (who, username, password) => call(who, 'POST', '/api/auth/login', { username, password });
  const secondStep = (who, pendingToken, code) => call(who, 'POST', '/api/auth/two-step', { pendingToken, code });
  const codeNow = secret => twoStep.codeAt(secret, Date.now());
  const codeNext = secret => twoStep.codeAt(secret, Date.now() + 30000);
  // A six-digit code that is none of the ones the server would accept right now.
  const wrongCode = secret => {
    const good = [-2, -1, 0, 1, 2].map(n => twoStep.codeAt(secret, Date.now() + n * 30000));
    for (let n = 0; ; n++) { const c = String(n).padStart(6, '0'); if (!good.includes(c)) return c; }
  };
  async function enrol(who, username) {
    const begun = await call(who, 'POST', '/api/auth/two-step/setup');
    assert.equal(begun.status, 200, JSON.stringify(begun.json));
    const secret = begun.json.key.replace(/ /g, '');
    const done = await call(who, 'POST', '/api/auth/two-step/confirm', { code: codeNow(secret) });
    assert.equal(done.status, 200, JSON.stringify(done.json));
    kept[username] = { secret, recoveryCodes: done.json.recoveryCodes };
    return { begun, done };
  }
  // Password, then a recovery code: a whole sign-in for an account with two-step on.
  async function signInWithRecovery(who, username) {
    const first = await signIn(who, username, pw[username]);
    assert.equal(first.json.twoStepRequired, true);
    return secondStep(who, first.json.pendingToken, kept[username].recoveryCodes.shift());
  }
  const changes = () => logLines(server).filter(e => e.type === 'changed').map(e => `${e.user}: ${e.what}`);

  before(async () => {
    dataDir = newDataDir({ jamfUrl, config: { access: { mode: 'accounts' } } });
    server = await startServer(dataDir);
    assert.equal((await call(owner, 'POST', '/api/auth/setup', { username: 'owner', name: 'Olive Owner', password: pw.owner })).status, 200);
    for (const [who, username, role] of [[ada, 'ada', 'admin'], [vic, 'vic', 'viewer']]) {
      const made = await call(owner, 'POST', '/api/admin/users', { username, name: `${username} person`, role });
      pw[username] = `${username}-plum-kettle-1`;
      await signIn(who, username, made.json.temporaryPassword);
      assert.equal((await call(who, 'POST', '/api/auth/password', { current: made.json.temporaryPassword, password: pw[username] })).status, 200);
    }
  });
  after(() => server.stop());

  test('off by default: status says so, and signed out nothing about it answers', async () => {
    const status = await call(owner, 'GET', '/api/status');
    assert.deepEqual(status.json.twoStep, { on: false, since: null, recoveryLeft: 0, required: false });
    assert.equal(status.json.user.twoStep, false);
    const nobody = actor();
    for (const route of ['setup', 'confirm', 'off', 'recovery-codes']) {
      const r = await call(nobody, 'POST', `/api/auth/two-step/${route}`, { code: '123456', password: 'x' });
      assert.equal(r.status, 401, route);
      assert.equal(r.json.signInRequired, true, route);
    }
    assert.equal((await call(nobody, 'POST', '/api/admin/users/owner/reset-two-step')).status, 401);
    // The second step without a first one.
    for (const body of [{}, { pendingToken: 'nope', code: '123456' }, { pendingToken: ['x'], code: '123456' }, { pendingToken: 'a'.repeat(5000), code: '1' }]) {
      const r = await call(nobody, 'POST', '/api/auth/two-step', body);
      assert.equal(r.status, 401);
      assert.equal(r.json.startAgain, true);
      assert.equal(r.json.signInRequired, undefined);
    }
    assert.equal(nobody.cookies.size, 0);
  });

  test('setting it up: a key, then a code from the app, then ten recovery codes shown once', async () => {
    const begun = await call(ada, 'POST', '/api/auth/two-step/setup');
    // The same address also comes as a QR code: a square of 0s and 1s with the three finder corners.
    const qr = begun.json.qr;
    assert.ok(Array.isArray(qr) && qr.length >= 21 && qr.every(row => row.length === qr.length && /^[01]+$/.test(row)));
    assert.ok(qr[0].startsWith('1111111') && qr[0].endsWith('1111111') && qr[qr.length - 1].startsWith('1111111'));
    assert.equal(begun.status, 200);
    assert.match(begun.json.key, /^([A-Z2-7]{4} ){7}[A-Z2-7]{4}$/);
    const secret = begun.json.key.replace(/ /g, '');
    assert.equal(begun.json.uri, `otpauth://totp/MDMLens:ada?secret=${secret}&issuer=MDMLens`);
    assert.ok(begun.json.expiresAt > Date.now());
    // Not on until confirmed.
    assert.equal((await call(ada, 'GET', '/api/status')).json.twoStep.on, false);
    assert.equal((await signIn(actor(), 'ada', pw.ada)).json.success, true);

    const wrong = await call(ada, 'POST', '/api/auth/two-step/confirm', { code: wrongCode(secret) });
    assert.equal(wrong.status, 401);
    assert.equal(wrong.json.code, 'wrong-code');
    assert.equal(wrong.json.signInRequired, undefined);
    assert.equal((await call(ada, 'POST', '/api/auth/two-step/confirm', {})).status, 401);
    assert.equal((await call(ada, 'GET', '/api/auth/me')).status, 200);                 // still signed in

    const done = await call(ada, 'POST', '/api/auth/two-step/confirm', { code: codeNow(secret) });
    assert.equal(done.status, 200);
    assert.equal(done.json.user.twoStep, true);
    assert.equal(done.json.recoveryCodes.length, 10);
    assert.ok(done.json.recoveryCodes.every(c => /^[a-z2-9]{5}-[a-z2-9]{5}$/.test(c)));
    assert.equal(done.setCookie.length, 0);
    kept.ada = { secret, recoveryCodes: done.json.recoveryCodes };

    const status = await call(ada, 'GET', '/api/status');
    assert.equal(status.json.twoStep.on, true);
    assert.equal(status.json.twoStep.recoveryLeft, 10);
    assert.ok(status.json.twoStep.since <= Date.now());
    assert.equal(status.json.user.twoStep, true);
    // It can't be set up twice, and nothing hands the key out again.
    assert.equal((await call(ada, 'POST', '/api/auth/two-step/setup')).status, 409);
    assert.equal((await call(ada, 'POST', '/api/auth/two-step/confirm', { code: codeNext(secret) })).status, 409);
    for (const r of [status, await call(ada, 'GET', '/api/auth/me'), await call(owner, 'GET', '/api/admin/users')]) {
      assert.ok(!r.text.includes(secret) && !/secret|hashes|lastStep/.test(r.text));
      for (const c of kept.ada.recoveryCodes) assert.ok(!r.text.includes(c));
    }
    assert.ok(changes().includes('ada: Turned on two-step sign-in'));
    if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dataDir, 'users.json')).mode & 0o777, 0o600);
  });

  test('sign-in: the password alone no longer signs in', async () => {
    const who = actor();
    const first = await signIn(who, 'ada', pw.ada);
    assert.equal(first.status, 200);
    assert.deepEqual(Object.keys(first.json).sort(), ['pendingExpires', 'pendingToken', 'twoStepRequired']);
    assert.equal(first.json.twoStepRequired, true);
    assert.match(first.json.pendingToken, /^[0-9a-f]{64}$/);
    const left = first.json.pendingExpires - Date.now();
    assert.ok(left > 4.9 * 60 * 1000 && left <= 5 * 60 * 1000, `pending for ${left} ms`);
    assert.equal(who.cookies.size, 0);
    assert.equal((await call(who, 'GET', '/api/status')).json.signedIn, false);
    assert.equal((await call(who, 'GET', '/api/computers')).status, 401);
    // The pending token is good for the second step only: as a session cookie it is nothing.
    const sneaky = actor();
    sneaky.cookies.set('mdmlens_session', first.json.pendingToken);
    assert.equal((await call(sneaky, 'GET', '/api/computers')).status, 401);
    assert.equal((await call(sneaky, 'GET', '/api/auth/me')).status, 401);
    // A wrong password is answered exactly as for any other account.
    assert.deepEqual((await signIn(actor(), 'ada', 'not-the-password')).json, { error: 'Incorrect username or password.' });

    const wrong = await secondStep(who, first.json.pendingToken, wrongCode(kept.ada.secret));
    assert.equal(wrong.status, 401);
    assert.equal(wrong.json.code, 'wrong-code');
    assert.match(wrong.json.error, /code isn't right/);
    assert.equal(who.cookies.size, 0);
    assert.equal((await secondStep(who, first.json.pendingToken, '')).status, 401);
    assert.equal((await secondStep(who, first.json.pendingToken, { $gt: '' })).status, 401);
    const failed = logLines(server).filter(e => e.type === 'failed-sign-in' && e.user === 'ada');
    assert.equal(failed.filter(e => e.what === 'Wrong two-step sign-in code').length, 3);

    // The same token still works for the right code.
    const code = codeNext(kept.ada.secret);
    const ok = await secondStep(who, first.json.pendingToken, ` ${code.slice(0, 3)} ${code.slice(3)} `);
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    assert.equal(ok.json.user.username, 'ada');
    assert.equal(ok.json.mustChangePassword, false);
    assert.ok(ok.json.sessionExpires > Date.now());
    assert.equal(ok.json.recoveryLeft, undefined);
    assert.ok(who.cookies.get('mdmlens_session'));
    assert.equal((await call(who, 'GET', '/api/computers')).status, 200);
    assert.ok(logLines(server).some(e => e.type === 'sign-in' && e.user === 'ada' && e.what === 'Signed in with two-step sign-in'));

    // Used once: neither the token nor the code works again.
    const again = await secondStep(actor(), first.json.pendingToken, code);
    assert.equal(again.status, 401);
    assert.equal(again.json.startAgain, true);
    const second = await signIn(actor(), 'ada', pw.ada);
    const replay = await secondStep(actor(), second.json.pendingToken, code);
    assert.equal(replay.status, 401);
    assert.equal(replay.json.code, 'used-code');
    assert.match(replay.json.error, /already been used/);
    assert.ok(logLines(server).some(e => e.type === 'failed-sign-in' && e.user === 'ada' && e.what === 'Two-step sign-in code used a second time'));
  });

  test('sign-in: a recovery code works once', async () => {
    const who = actor();
    const first = await signIn(who, 'ada', pw.ada);
    const recovery = kept.ada.recoveryCodes.shift();
    const ok = await secondStep(who, first.json.pendingToken, recovery.toUpperCase());
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    assert.equal(ok.json.recoveryLeft, 9);
    assert.equal((await call(who, 'GET', '/api/status')).json.twoStep.recoveryLeft, 9);
    assert.ok(logLines(server).some(e => e.type === 'sign-in' && e.user === 'ada' && e.what === 'Signed in with a recovery code (9 left)'));

    const other = actor();
    const again = await signIn(other, 'ada', pw.ada);
    const used = await secondStep(other, again.json.pendingToken, recovery);
    assert.equal(used.status, 401);
    assert.equal(used.json.code, 'wrong-recovery');
    assert.equal(other.cookies.size, 0);
    assert.ok(logLines(server).some(e => e.type === 'failed-sign-in' && e.user === 'ada' && e.what === 'Wrong recovery code'));
    // Somebody else's recovery code is no use either.
    await enrol(vic, 'vic');
    assert.equal((await secondStep(other, again.json.pendingToken, kept.vic.recoveryCodes[0])).status, 401);
    assert.equal((await call(ada, 'GET', '/api/status')).json.twoStep.recoveryLeft, 9);
  });

  test('new recovery codes and turning it off ask for the password', async () => {
    for (const route of ['recovery-codes', 'off']) {
      for (const body of [{}, { password: 'not-the-password' }, { password: ['x'] }]) {
        const r = await call(vic, 'POST', `/api/auth/two-step/${route}`, body);
        assert.equal(r.status, 401, route);
        assert.equal(r.json.code, 'wrong-password');
        assert.equal(r.json.signInRequired, undefined);
      }
    }
    assert.equal((await call(vic, 'GET', '/api/status')).json.twoStep.on, true);

    const old = kept.vic.recoveryCodes;
    const fresh = await call(vic, 'POST', '/api/auth/two-step/recovery-codes', { password: pw.vic });
    assert.equal(fresh.status, 200);
    assert.equal(fresh.json.recoveryCodes.length, 10);
    assert.ok(fresh.json.recoveryCodes.every(c => !old.includes(c)));
    kept.vic.recoveryCodes = fresh.json.recoveryCodes;
    const who = actor();
    const first = await signIn(who, 'vic', pw.vic);
    assert.equal((await secondStep(who, first.json.pendingToken, old[0])).status, 401);
    assert.equal((await secondStep(who, first.json.pendingToken, kept.vic.recoveryCodes.shift())).status, 200);

    const off = await call(vic, 'POST', '/api/auth/two-step/off', { password: pw.vic });
    assert.equal(off.status, 200);
    assert.equal(off.json.user.twoStep, false);
    assert.equal((await call(vic, 'GET', '/api/status')).json.twoStep.on, false);
    assert.equal((await call(vic, 'POST', '/api/auth/two-step/off', { password: pw.vic })).status, 409);
    assert.equal((await call(vic, 'POST', '/api/auth/two-step/recovery-codes', { password: pw.vic })).status, 409);
    assert.equal((await signIn(actor(), 'vic', pw.vic)).json.success, true);
    const log = changes();
    assert.ok(log.includes('vic: Turned on two-step sign-in'));
    assert.ok(log.includes('vic: Made new recovery codes for two-step sign-in'));
    assert.ok(log.includes('vic: Turned off two-step sign-in'));
  });

  test('a temporary password comes first: nothing of two-step answers until it is replaced', async () => {
    const made = await call(owner, 'POST', '/api/admin/users', { username: 'newbie', name: 'New Person', role: 'viewer' });
    const who = actor();
    await signIn(who, 'newbie', made.json.temporaryPassword);
    for (const route of ['setup', 'confirm', 'off', 'recovery-codes']) {
      const r = await call(who, 'POST', `/api/auth/two-step/${route}`, { code: '123456', password: made.json.temporaryPassword });
      assert.equal(r.status, 403, route);
      assert.equal(r.json.mustChangePassword, true, route);
    }
  });

  test('lost phone: whoever may manage the account resets it, and the list shows who has it on', async () => {
    await enrol(owner, 'owner');
    await enrol(vic, 'vic');
    const list = (await call(owner, 'GET', '/api/admin/users')).json.users;
    assert.deepEqual(Object.fromEntries(list.map(u => [u.username, u.twoStep])), { ada: true, newbie: false, owner: true, vic: true });

    const reset = (who, username) => call(who, 'POST', `/api/admin/users/${username}/reset-two-step`);
    // A viewer may not; an administrator may not touch an owner; nobody resets their own this way.
    assert.equal((await reset(vic, 'ada')).status, 403);
    const adminOnOwner = await reset(ada, 'owner');
    assert.equal(adminOnOwner.status, 403);
    assert.match(adminOnOwner.json.error, /Only an owner/);
    const self = await reset(owner, 'owner');
    assert.equal(self.status, 400);
    assert.match(self.json.error, /Profile/);
    assert.equal((await reset(owner, 'newbie')).status, 409);
    assert.equal((await reset(owner, 'nobody')).status, 404);
    assert.equal((await call(owner, 'GET', '/api/status')).json.twoStep.on, true);
    assert.ok(logLines(server).some(e => e.type === 'denied' && e.user === 'ada' && e.what === 'Resetting two-step sign-in for the account "owner"'));

    // An administrator resets a viewer. A sign-in that was waiting for its code starts again.
    const waiting = actor();
    const first = await signIn(waiting, 'vic', pw.vic);
    assert.equal(first.json.twoStepRequired, true);
    const done = await reset(ada, 'vic');
    assert.equal(done.status, 200);
    assert.equal(done.json.user.twoStep, false);
    assert.ok(changes().includes('ada: Reset two-step sign-in for the account "vic"'));
    const stale = await secondStep(waiting, first.json.pendingToken, kept.vic.recoveryCodes[0]);
    assert.equal(stale.status, 401);
    assert.equal(stale.json.startAgain, true);
    assert.equal((await signIn(waiting, 'vic', pw.vic)).json.success, true);
    // vic's own session carried on, and can set it up again with a new key.
    assert.equal((await call(vic, 'GET', '/api/status')).json.twoStep.on, false);
    const oldSecret = kept.vic.secret;
    await enrol(vic, 'vic');
    assert.notEqual(kept.vic.secret, oldSecret);
    // The owner resets the administrator.
    assert.equal((await reset(owner, 'ada')).status, 200);
    assert.equal((await signIn(actor(), 'ada', pw.ada)).json.success, true);
    await enrol(ada, 'ada');
  });

  test('wrong codes pause sign-in the way wrong passwords do', async t => {
    try { await call(actor('127.0.0.9'), 'GET', '/api/status'); } catch { return t.skip('needs more than one loopback address'); }
    // Per address: five wrong codes, and that address is paused even with the right one.
    const attacker = actor('127.0.0.21');
    const first = await signIn(attacker, 'ada', pw.ada);
    for (let i = 0; i < 5; i++) assert.equal((await secondStep(attacker, first.json.pendingToken, wrongCode(kept.ada.secret))).status, 401);
    // The fifth wrong code also used up that password entry.
    const usedUp = await secondStep(attacker, first.json.pendingToken, kept.ada.recoveryCodes[0]);
    assert.equal(usedUp.status, 401);
    assert.equal(usedUp.json.startAgain, true);
    const paused = await signIn(attacker, 'ada', pw.ada);
    assert.equal(paused.status, 429);
    assert.match(paused.json.error, /Too many failed attempts/);
    assert.equal((await call(ada, 'GET', '/api/status')).json.twoStep.recoveryLeft, 10);     // the recovery code was not looked at
    // A right password in between does not wipe the count: only a completed sign-in does.
    const patient = actor('127.0.0.22');
    for (let i = 0; i < 4; i++) {
      const again = await signIn(patient, 'vic', pw.vic);
      assert.equal(again.json.twoStepRequired, true);
      assert.equal((await secondStep(patient, again.json.pendingToken, wrongCode(kept.vic.secret))).status, 401);
    }
    const last = await signIn(patient, 'vic', pw.vic);
    assert.equal((await secondStep(patient, last.json.pendingToken, wrongCode(kept.vic.secret))).status, 401);
    assert.equal((await signIn(patient, 'vic', pw.vic)).status, 429);
    // Per account: ten wrong codes across addresses pause it everywhere (ada has five, vic five).
    const other = actor('127.0.0.23');
    const token = (await signIn(other, 'vic', pw.vic)).json.pendingToken;
    for (let i = 0; i < 4; i++) assert.equal((await secondStep(other, token, wrongCode(kept.vic.secret))).status, 401);
    const tenth = actor('127.0.0.24');
    const token2 = (await signIn(tenth, 'vic', pw.vic)).json.pendingToken;
    assert.equal((await secondStep(tenth, token2, wrongCode(kept.vic.secret))).status, 401);
    const everywhere = actor('127.0.0.25');
    assert.equal((await signIn(everywhere, 'vic', pw.vic)).status, 429);
    assert.equal((await secondStep(everywhere, token2, kept.vic.recoveryCodes[0])).status, 429);
    assert.equal(logLines(server).filter(e => e.type === 'failed-sign-in' && e.user === 'vic' && e.what === 'Wrong two-step sign-in code').length, 10);
    // ada, from an address that is not paused, still gets in.
    assert.equal((await signInWithRecovery(actor('127.0.0.26'), 'ada')).status, 200);
  });

  test('nothing secret reaches the access history or the server log', () => {
    const history = fs.readFileSync(path.join(dataDir, 'access-log.jsonl'), 'utf8');
    for (const [name, text] of [['access history', history], ['server log', server.output]]) {
      for (const { secret, recoveryCodes } of Object.values(kept)) {
        assert.ok(!text.includes(secret), `${name}: an authenticator key`);
        for (const c of recoveryCodes) assert.ok(!text.includes(c), `${name}: a recovery code`);
      }
      assert.ok(!/otpauth|[0-9a-f]{64}/.test(text), `${name}: an address or a token`);
    }
    // On disk: the key (readable, in the 0600 account file) and the recovery codes as hashes only.
    const users = fs.readFileSync(path.join(dataDir, 'users.json'), 'utf8');
    assert.ok(users.includes(kept.ada.secret));
    for (const c of kept.ada.recoveryCodes) assert.ok(!users.includes(c) && !users.includes(c.replace('-', '')));
    assert.ok(!fs.readFileSync(path.join(dataDir, 'sessions.json'), 'utf8').includes(kept.ada.secret));
  });

  test('locked out entirely: starting once with TWO_STEP_RESET removes it from the named account', async () => {
    await server.stop();
    server = await startServer(dataDir, { TWO_STEP_RESET: ' Owner ' });
    assert.match(server.output, /TWO_STEP_RESET: two-step sign-in was removed from the account "owner"/);
    const who = actor();
    const r = await signIn(who, 'owner', pw.owner);
    assert.equal(r.json.success, true);
    assert.equal((await call(who, 'GET', '/api/status')).json.twoStep.on, false);
    const users = (await call(who, 'GET', '/api/admin/users')).json.users;
    assert.equal(users.find(u => u.username === 'ada').twoStep, true);                  // nobody else is touched
    assert.ok(logLines(server).some(e => e.type === 'changed' && e.name === 'Server setting' && e.what === 'Reset two-step sign-in for the account "owner" (TWO_STEP_RESET)'));
    // Left in place it does nothing more, and a name that isn't an account is only noted.
    await server.stop();
    server = await startServer(dataDir, { TWO_STEP_RESET: 'nobody' });
    assert.match(server.output, /TWO_STEP_RESET: there is no account "nobody"/);
    assert.equal((await signIn(actor(), 'owner', pw.owner)).json.success, true);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// The owner's requirement: two-step sign-in for owners and administrators.
describe('two-step sign-in required for owners and administrators', () => {
  const twoStep = require('../lib/two-step');
  let server, dataDir;
  const owner = actor(), ada = actor(), vic = actor(), aud = actor();
  const pw = { owner: 'owner-plum-kettle-1' };
  const call = (who, method, p, body) => request(server, who, method, p, body);
  const signIn = (who, username, password = pw[username]) => call(who, 'POST', '/api/auth/login', { username, password });
  const policy = (who, required) => call(who, 'PUT', '/api/admin/two-step-policy', { required });
  const savedConfig = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8'));
  async function enrol(who) {
    const begun = await call(who, 'POST', '/api/auth/two-step/setup');
    assert.equal(begun.status, 200, JSON.stringify(begun.json));
    const secret = begun.json.key.replace(/ /g, '');
    const done = await call(who, 'POST', '/api/auth/two-step/confirm', { code: twoStep.codeAt(secret, Date.now()) });
    assert.equal(done.status, 200, JSON.stringify(done.json));
    return { secret, recoveryCodes: done.json.recoveryCodes };
  }

  before(async () => {
    dataDir = newDataDir({ jamfUrl, config: { access: { mode: 'accounts' } } });
    server = await startServer(dataDir);
    assert.equal((await call(owner, 'POST', '/api/auth/setup', { username: 'owner', name: 'Olive Owner', password: pw.owner })).status, 200);
    for (const [who, username, role] of [[ada, 'ada', 'admin'], [vic, 'vic', 'viewer'], [aud, 'aud', 'auditor']]) {
      const made = await call(owner, 'POST', '/api/admin/users', { username, name: `${username} person`, role });
      pw[username] = `${username}-plum-kettle-1`;
      await signIn(who, username, made.json.temporaryPassword);
      assert.equal((await call(who, 'POST', '/api/auth/password', { current: made.json.temporaryPassword, password: pw[username] })).status, 200);
    }
  });
  after(() => server.stop());

  test('off by default, and only an owner can change it', async () => {
    assert.equal((await call(owner, 'GET', '/api/admin/config')).json.requireTwoStep, false);
    assert.equal((await call(owner, 'GET', '/api/status')).json.twoStep.required, false);
    assert.equal(savedConfig().access.requireTwoStep, undefined);
    for (const who of [ada, vic, aud]) {
      const r = await policy(who, true);
      assert.equal(r.status, 403);
      assert.equal(r.json.forbidden, true);
    }
    assert.equal((await policy(actor(), true)).status, 401);
    for (const bad of [undefined, 'yes', 1, null]) assert.equal((await policy(owner, bad)).status, 400);
    assert.equal(savedConfig().access.requireTwoStep, undefined);
    assert.ok(logLines(server).some(e => e.type === 'denied' && e.user === 'ada' && /two-step-policy/.test(e.what)));
    // Administrators and auditors can read the setting.
    assert.equal((await call(ada, 'GET', '/api/admin/config')).json.requireTwoStep, false);
    assert.equal((await call(aud, 'GET', '/api/admin/config')).json.requireTwoStep, false);
  });

  test('turning it on locks nobody out: sessions that are running carry on', async () => {
    const r = await policy(owner, true);
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { success: true, required: true });
    assert.equal(savedConfig().access.requireTwoStep, true);
    assert.equal(savedConfig().access.mode, undefined);                 // the old setting went with this save
    assert.ok(logLines(server).some(e => e.type === 'changed' && e.user === 'owner' && e.what === 'Turned on the two-step sign-in requirement for Owners and Administrators'));
    // Said twice, noted once.
    await policy(owner, true);
    assert.equal(logLines(server).filter(e => /Turned on the two-step sign-in requirement/.test(e.what)).length, 1);

    for (const who of [owner, ada]) {
      const status = await call(who, 'GET', '/api/status');
      assert.equal(status.json.mustSetUpTwoStep, undefined);
      assert.deepEqual([status.json.twoStep.on, status.json.twoStep.required], [false, true]);
      assert.equal((await call(who, 'GET', '/api/computers')).status, 200);
      assert.equal((await call(who, 'GET', '/api/admin/users')).status, 200);
    }
    assert.equal((await call(owner, 'GET', '/api/admin/config')).json.requireTwoStep, true);
    assert.equal((await call(vic, 'GET', '/api/status')).json.twoStep.required, false);
    assert.equal((await call(aud, 'GET', '/api/status')).json.twoStep.required, false);
  });

  test('viewers and auditors sign in as before', async () => {
    for (const username of ['vic', 'aud']) {
      const who = actor();
      const r = await signIn(who, username);
      assert.equal(r.json.success, true);
      assert.equal(r.json.mustSetUpTwoStep, undefined);
      assert.equal((await call(who, 'GET', '/api/computers')).status, 200);
    }
  });

  test('an administrator without it is taken to setting it up at the next sign-in, and can do nothing else', async () => {
    const who = actor();
    const r = await signIn(who, 'ada');
    assert.equal(r.status, 200);
    assert.equal(r.json.mustSetUpTwoStep, true);
    assert.ok(who.cookies.get('mdmlens_session'));
    const status = await call(who, 'GET', '/api/status');
    assert.deepEqual(Object.keys(status.json).sort(), ['accessMode', 'idleMinutes', 'mustChangePassword', 'mustSetUpTwoStep', 'orgName', 'release', 'sessionEndsBy', 'sessionExpires', 'setupRequired', 'signedIn', 'user', 'version']);
    assert.equal(status.json.mustSetUpTwoStep, true);
    const me = await call(who, 'GET', '/api/auth/me');
    assert.equal(me.json.mustSetUpTwoStep, true);
    assert.equal(me.json.isAdmin, false);
    assert.ok(Object.values(me.json.can).every(v => v === false));
    const all = [...DATA_ROUTES, ...ADMIN_ROUTES, ['GET', '/api/me/access-history'], ['POST', '/api/log/download', { kind: 'computers-csv' }],
      ['PUT', '/api/admin/two-step-policy', { required: false }], ['POST', '/api/admin/users/vic/reset-two-step'],
      ['POST', '/api/auth/two-step/off', { password: pw.ada }], ['POST', '/api/auth/two-step/recovery-codes', { password: pw.ada }]];
    for (const [method, p, body] of all) {
      const res = await call(who, method, p, body);
      assert.equal(res.status, 403, `${method} ${p}`);
      assert.equal(res.json.mustSetUpTwoStep, true, `${method} ${p}`);
    }
    assert.equal(savedConfig().access.requireTwoStep, true);
    // The earlier session of the same account is untouched by this one.
    assert.equal((await call(ada, 'GET', '/api/computers')).status, 200);

    // Setting it up is the way through; a wrong code leaves things as they are.
    const begun = await call(who, 'POST', '/api/auth/two-step/setup');
    assert.equal(begun.status, 200);
    const secret = begun.json.key.replace(/ /g, '');
    assert.equal((await call(who, 'POST', '/api/auth/two-step/confirm', { code: '12345' })).status, 401);
    assert.equal((await call(who, 'GET', '/api/computers')).status, 403);
    const done = await call(who, 'POST', '/api/auth/two-step/confirm', { code: twoStep.codeAt(secret, Date.now()) });
    assert.equal(done.status, 200);
    assert.equal(done.json.recoveryCodes.length, 10);
    const after = await call(who, 'GET', '/api/status');
    assert.equal(after.json.mustSetUpTwoStep, undefined);
    assert.deepEqual([after.json.twoStep.on, after.json.twoStep.required], [true, true]);
    assert.equal(after.json.isAdmin, true);
    assert.equal((await call(who, 'GET', '/api/computers')).status, 200);
    assert.equal((await call(who, 'GET', '/api/admin/users')).status, 200);

    // From now on the password is followed by a code, and it can't be turned off.
    const next = await signIn(actor(), 'ada');
    assert.equal(next.json.twoStepRequired, true);
    const off = await call(who, 'POST', '/api/auth/two-step/off', { password: pw.ada });
    assert.equal(off.status, 409);
    assert.equal(off.json.code, 'two-step-required');
    assert.match(off.json.error, /required for Owners and Administrators/);
    assert.equal((await call(who, 'GET', '/api/status')).json.twoStep.on, true);
    assert.equal((await call(who, 'POST', '/api/auth/two-step/recovery-codes', { password: pw.ada })).status, 200);
  });

  test('the owner who turned it on is taken through it at their own next sign-in', async () => {
    assert.equal((await call(owner, 'GET', '/api/computers')).status, 200);          // still the session that turned it on
    const who = actor();
    const r = await signIn(who, 'owner');
    assert.equal(r.json.mustSetUpTwoStep, true);
    assert.equal((await call(who, 'GET', '/api/admin/config')).status, 403);
    assert.equal((await policy(who, false)).status, 403);
    await enrol(who);
    assert.equal((await call(who, 'GET', '/api/admin/config')).status, 200);
    assert.equal((await call(owner, 'GET', '/api/status')).json.twoStep.on, true);
  });

  test('a temporary password is replaced first, then two-step sign-in is set up', async () => {
    const made = await call(owner, 'POST', '/api/admin/users', { username: 'newadmin', name: 'New Admin', role: 'admin' });
    const who = actor();
    const r = await signIn(who, 'newadmin', made.json.temporaryPassword);
    assert.equal(r.json.mustChangePassword, true);
    const status = await call(who, 'GET', '/api/status');
    assert.equal(status.json.mustChangePassword, true);
    assert.equal(status.json.mustSetUpTwoStep, undefined);
    const early = await call(who, 'POST', '/api/auth/two-step/setup');
    assert.equal(early.status, 403);
    assert.equal(early.json.mustChangePassword, true);
    pw.newadmin = 'newadmin-plum-kettle-1';
    assert.equal((await call(who, 'POST', '/api/auth/password', { current: made.json.temporaryPassword, password: pw.newadmin })).status, 200);
    assert.equal((await call(who, 'GET', '/api/status')).json.mustSetUpTwoStep, true);
    assert.equal((await call(who, 'GET', '/api/computers')).json.mustSetUpTwoStep, true);
    await enrol(who);
    assert.equal((await call(who, 'GET', '/api/computers')).status, 200);
  });

  test('a reset for a lost phone leads back through setting it up; a viewer made an administrator is asked too', async () => {
    assert.equal((await call(owner, 'POST', '/api/admin/users/ada/reset-two-step')).status, 200);
    const who = actor();
    const r = await signIn(who, 'ada');
    assert.equal(r.json.success, true);
    assert.equal(r.json.mustSetUpTwoStep, true);
    assert.equal((await call(who, 'GET', '/api/computers')).status, 403);
    await enrol(who);
    assert.equal((await call(who, 'GET', '/api/computers')).status, 200);

    assert.equal((await call(owner, 'PUT', '/api/admin/users/vic', { role: 'admin' })).status, 200);
    assert.equal((await call(vic, 'GET', '/api/computers')).status, 200);            // the running session carries on
    assert.equal((await signIn(actor(), 'vic')).json.mustSetUpTwoStep, true);
    assert.equal((await call(owner, 'PUT', '/api/admin/users/vic', { role: 'viewer' })).status, 200);
  });

  test('turning the requirement off frees a session that was waiting, and survives a restart either way', async () => {
    assert.equal((await call(owner, 'POST', '/api/admin/users/newadmin/reset-two-step')).status, 200);
    const waiting = actor();
    assert.equal((await signIn(waiting, 'newadmin')).json.mustSetUpTwoStep, true);
    assert.equal((await call(waiting, 'GET', '/api/computers')).status, 403);
    // Kept across a restart: the requirement and the session that owes the set-up.
    await server.stop();
    server = await startServer(dataDir);
    assert.equal((await call(owner, 'GET', '/api/admin/config')).json.requireTwoStep, true);
    assert.equal((await call(waiting, 'GET', '/api/computers')).status, 403);

    const off = await policy(owner, false);
    assert.deepEqual(off.json, { success: true, required: false });
    assert.equal(savedConfig().access.requireTwoStep, false);
    assert.ok(logLines(server).some(e => e.type === 'changed' && e.what === 'Turned off the two-step sign-in requirement for Owners and Administrators'));
    assert.equal((await call(waiting, 'GET', '/api/computers')).status, 200);
    assert.equal((await call(waiting, 'GET', '/api/status')).json.mustSetUpTwoStep, undefined);
    assert.equal((await signIn(actor(), 'newadmin')).json.mustSetUpTwoStep, undefined);
    // Those who have it keep it, and may now turn it off.
    assert.equal((await signIn(actor(), 'ada')).json.twoStepRequired, true);
    assert.equal((await call(owner, 'POST', '/api/auth/two-step/off', { password: pw.owner })).status, 200);
  });
});
