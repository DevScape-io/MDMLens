'use strict';
// The stats dashboard, the Executive role and dashboard share links.
//
//   node --test test/dashboard.test.js
//
// The fleet.js part runs in-process. The server part starts the real server.js
// as a child process on a spare port with a scratch DATA_DIR and a stand-in for
// Jamf Pro (the start-up helpers are copied from server-accounts.test.js).
// Scratch files go under os.tmpdir(); set TMPDIR to put them somewhere else.

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const fleet = require('../public/shared/fleet.js');
const accountsLib = require('../lib/accounts');
const CACHE_VERSION = Number(/const CACHE_VERSION = (\d+);/.exec(fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8'))[1]);
const DAY = 24 * 60 * 60 * 1000;

const SITES = [{ id: '1', name: 'North' }, { id: '2', name: 'South' }, { id: '3', name: 'East' }];
const SITE_NAME = { 1: 'North', 2: 'South', 3: 'East' };

// ── The fleet: a mix of OS versions, an old Intel Mac that cannot run macOS 26,
//    an unmanaged Mac, a Mac not seen for months, and an iPad that is behind. ──
const computer = (id, name, siteId, extra = {}) => ({
  id: String(id), udid: `u${id}`, name, serialNumber: `SERIALC${id}`, mdmManaged: true,
  operatingSystemVersion: '26.1', hardwareModel: 'MacBook Air (M2, 2022)', siteId,
  bootstrapTokenAllowed: true, bootstrapTokenEscrowedStatus: 'ESCROWED',
  lastContactTime: new Date(Date.now() - DAY).toISOString(), enrolledDate: '2025-01-10T10:00:00Z',
  purchaseDate: '2024-06-01', warrantyDate: '2027-06-01', fileVault2Status: 'ALL_ENCRYPTED',
  fvPartitionState: 'ENCRYPTED', fvEnabled: true, recoveryKeyStatus: 'VALID',
  user: `Person ${name}`, username: `user${id}`, email: `user${id}@example.org`, storageMb: 256000, ...extra,
});
const mobile = (id, name, siteId, extra = {}) => ({
  id, name, serialNumber: `SERIALM${id}`, managed: true, osVersion: '26.1', model: 'iPad (10th generation)',
  deviceType: 'iOS', applications: [{ name: 'Field', version: '2.0', bundleId: 'com.example.field', status: 'Managed' }],
  siteId, supervised: true, realName: `Person ${name}`, username: `m${id}`,
  lastInventory: new Date(Date.now() - DAY).toISOString(), enrolledDate: '2025-02-01T10:00:00Z',
  purchaseDate: '2024-06-01', warrantyDate: '2027-06-01', capacityMb: 64000, ...extra,
});
const COMPUTERS = [
  computer(11, 'MAC-NORTH-ONE', '1'),
  computer(12, 'MAC-NORTH-OLD', '1', { operatingSystemVersion: '14.7', hardwareModel: 'MacBook Pro (15-inch, 2017)', fileVault2Status: 'NOT_ENCRYPTED', fvPartitionState: 'UNENCRYPTED', bootstrapTokenEscrowedStatus: 'NOT_ESCROWED' }),
  computer(13, 'MAC-SOUTH-ONE', '2', { operatingSystemVersion: '15.6' }),
  computer(14, 'MAC-SOUTH-LOST', '2', { lastContactTime: new Date(Date.now() - 90 * DAY).toISOString() }),
  computer(15, 'MAC-EAST-FREE', '3', { mdmManaged: false }),
  computer(16, 'MAC-NOSITE', '-1'),
];
const MOBILE = [
  mobile(21, 'IPAD-NORTH-ONE', 1),
  mobile(22, 'IPAD-SOUTH-ONE', 2, { osVersion: '17.5', applications: [{ name: 'Field', version: '1.0', bundleId: 'com.example.field', status: 'Managed' }] }),
  mobile(23, 'IPAD-EAST-ONE', 3, { managed: false }),
  mobile(24, 'IPAD-NOSITE', -1),
];
const TRACKED_APPS = [{ name: 'Field', bundleId: 'com.example.field' }];
// Everything about a device that must never reach a dashboard.
const PRIVATE = [
  ...COMPUTERS.flatMap(c => [c.name, c.serialNumber, c.user, c.username, c.email, c.udid, c.hardwareModel]),
  ...MOBILE.flatMap(d => [d.name, d.serialNumber, d.realName, d.username, d.model]),
];
function assertNoDeviceData(json, where) {
  const text = JSON.stringify(json);
  for (const word of PRIVATE) assert.ok(!text.includes(word), `${where}: "${word}" must not be in the answer`);
  // And no field that names a device in any shape.
  for (const key of ['serialNumber', 'username', 'realName', 'email', 'hardwareModel', 'udid', '"model"', '"user"', '"name":"MAC', '"udid"', '"applications"', '"siteId"']) {
    assert.ok(!text.includes(key), `${where}: ${key} must not be in the answer`);
  }
}

// ═════════════════════════════════════════════════════════════════════════════
describe('fleet.dashboardNumbers', () => {
  const names = { 1: 'North', 2: 'South', 3: 'East' };
  const settings = { patchPolicy: { mac: { mode: 'latest' }, ios: { mode: 'latest' } }, staleDays: 30, trackedApps: TRACKED_APPS };
  const D = (o = {}) => fleet.dashboardNumbers({ computers: COMPUTERS, mobile: MOBILE, history: [], names, ...settings, now: Date.now(), ...o });

  test('the headline numbers agree with what the Overview works out', () => {
    const d = D();
    const L = fleet.fleetTargets(COMPUTERS, MOBILE, settings.patchPolicy);
    assert.equal(d.now.devices, 10);
    assert.equal(d.now.computers, 6);
    assert.equal(d.now.mobile, 4);
    assert.equal(d.now.computersManaged, COMPUTERS.filter(c => c.mdmManaged).length);
    assert.equal(d.now.managed, 8);
    assert.equal(d.now.macOnTarget, COMPUTERS.filter(c => fleet.meetsMacTarget(c, L)).length);
    assert.equal(d.now.macOnTarget, 4);
    assert.equal(d.now.macAble, COMPUTERS.filter(c => fleet.macCanMeetTarget(c, L)).length);
    assert.equal(d.now.macAble, 5, 'the 2017 MacBook Pro cannot run macOS 26');
    assert.equal(d.now.iosOnTarget, 3);
    assert.equal(d.now.replaceComputers, fleet.replacementList(COMPUTERS, [], L).length);
    assert.equal(d.now.replace, fleet.replacementList(COMPUTERS, MOBILE, L).length);
    assert.equal(d.now.fvKnown, 5);
    assert.equal(d.now.fvOn, 4);
    assert.equal(d.now.tokenEscrowed, 4);
    assert.equal(d.now.tokenNotEscrowed, 1);
    assert.equal(d.now.staleComputers, 1);
    assert.equal(d.now.stale, 1);
    // Tracked apps: as the trend counts them — installs on managed devices, older ones off target.
    assert.equal(d.now.appsInstalled, 3);
    assert.equal(d.now.appsOnTarget, 2);
    assert.equal(d.trackedApps, 1);
    assert.deepEqual(d.targets.mac, { label: 'macOS 26', isDefault: true, latest: 'macOS 26' });
  });

  test('one site: the headline numbers cover it, the targets and By site still cover everything', () => {
    const d = D({ site: '1' });
    assert.equal(d.site, '1');
    assert.equal(d.now.devices, 3);
    assert.equal(d.now.macOnTarget, 1);
    assert.equal(d.now.replace, 1);
    assert.deepEqual(d.bySite.map(r => [r.key, r.name, r.devices]), [['3', 'East', 2], ['1', 'North', 3], ['2', 'South', 3], ['-1', 'Unassigned', 2]]);
    const north = d.bySite.find(r => r.key === '1');
    assert.deepEqual({ ...north, key: undefined, name: undefined }, { ...d.now, key: undefined, name: undefined });
    assert.equal(D({ site: '99' }).now.devices, 0);
  });

  test('OS versions: one row per major version, newest first, with a word for each', () => {
    const d = D();
    assert.deepEqual(d.versions.mac, [
      { label: 'macOS 26', count: 4, onTarget: 4, word: 'Latest major', tone: 'ok' },
      { label: 'macOS 15', count: 1, onTarget: 0, word: 'One behind', tone: 'warn' },
      { label: 'macOS 14', count: 1, onTarget: 0, word: 'Two behind', tone: 'bad' },
    ]);
    assert.deepEqual(d.versions.ios.map(r => [r.label, r.count, r.word]), [['iOS/iPadOS 26', 3, 'Latest major'], ['iOS/iPadOS 17', 1, 'Two behind']]);
    // With a minimum version the words follow the target instead.
    const m = D({ patchPolicy: { mac: { mode: 'minimum', version: '15.6' } } });
    assert.deepEqual(m.versions.mac.map(r => [r.label, r.word, r.tone]), [['macOS 26', 'Meets target', 'ok'], ['macOS 15', 'Meets target', 'ok'], ['macOS 14', 'Below target', 'bad']]);
    assert.equal(m.targets.mac.isDefault, false);
    const unknown = fleet.dashboardNumbers({ computers: [computer(1, 'X', '1', { operatingSystemVersion: '' })], mobile: [] });
    assert.deepEqual(unknown.versions.mac, [{ label: 'Unknown', count: 1, onTarget: 0, word: 'Version not reported', tone: 'neutral' }]);
  });

  test('trends: one number a day per measure for the chosen site, over the last year at most', () => {
    const now = Date.parse('2026-11-27T12:00:00Z');
    const day = (date, n) => ({ date, sites: { 1: { c: 10, cT: n, cC: 10, m: 4, mT: 2, mC: 4, cM: 10, mM: 4, fvOn: 5, fvK: 10, cS: 1, mS: 0, aI: 0, aT: 0 }, 2: { c: 10, cT: 10, cC: 10, m: 0 } } });
    const history = [day('2025-10-01', 1), day('2026-11-25', 5), day('2026-11-26', 8)];
    const d = D({ history, now });
    assert.deepEqual(d.trends.days, ['2026-11-25', '2026-11-26'], 'older than a year is left out');
    const mac = d.trends.metrics.find(m => m.id === 'mac');
    assert.deepEqual(mac.values, [75, 90]);
    assert.deepEqual(mac.able, [75, 90]);
    assert.deepEqual(D({ history, now, site: '1' }).trends.metrics.find(m => m.id === 'mac').values, [50, 80]);
    const stale = d.trends.metrics.find(m => m.id === 'stale');
    assert.equal(stale.count, true);
    assert.equal(stale.lowerIsBetter, true);
    assert.deepEqual(stale.values, [1, 1]);
    assert.equal(d.trends.metrics.find(m => m.id === 'apps').values[0], null, 'nothing to divide by');
    assert.deepEqual(d.trends.metrics.map(m => m.id), fleet.TREND_METRICS.map(m => m.id));
  });

  test('nothing in the answer names a device', () => {
    assertNoDeviceData(D(), 'all sites');
    assertNoDeviceData(D({ site: '2' }), 'one site');
  });
});

describe('fleet.cleanDashboardLayout', () => {
  test('the default layout is valid and fills in every option', () => {
    const d = fleet.cleanDashboardLayout(fleet.DEFAULT_DASHBOARD);
    assert.equal(d.title, 'Fleet dashboard');
    assert.equal(d.tiles.length, fleet.DEFAULT_DASHBOARD.tiles.length);
    assert.deepEqual(d.tiles[0], { tile: 'devices', size: 'normal', options: {} });
    assert.deepEqual(d.tiles[4], { tile: 'trend', size: 'normal', options: { metric: 'mac', days: 90 } });
    assert.ok(d.tiles.every(t => fleet.DASHBOARD_TILES.some(x => x.id === t.tile)));
  });

  test('a layout from a page is checked, with a message for the person', () => {
    const ok = fleet.cleanDashboardLayout({ title: '  Board   report ', tiles: [{ tile: 'trend', size: 'wide', options: { metric: 'fv', days: '365' } }, { tile: 'sites' }] });
    assert.deepEqual(ok, { title: 'Board report', tiles: [{ tile: 'trend', size: 'wide', options: { metric: 'fv', days: 365 } }, { tile: 'sites', size: 'normal', options: { measure: 'os' } }] });
    assert.equal(fleet.cleanDashboardLayout({ title: '', tiles: [] }).title, 'Fleet dashboard');
    const refused = [
      [null, /title, tiles/], [[], /title, tiles/], [{ title: 'x', tiles: 'devices' }, /list/],
      [{ title: 'x'.repeat(81), tiles: [] }, /80 characters/],
      [{ tiles: [{ tile: 'serials' }] }, /no tile called "serials"/],
      [{ tiles: [{ tile: 'devices', size: 'huge' }] }, /normal or wide/],
      [{ tiles: [{ tile: 'trend', options: { metric: 'secret' } }] }, /not one of the choices for measure/],
      [{ tiles: [{ tile: 'trend', options: { days: 7 } }] }, /period/],
      [{ tiles: Array.from({ length: 31 }, () => ({ tile: 'devices' })) }, /at most 30 tiles/],
    ];
    for (const [raw, msg] of refused) assert.throws(() => fleet.cleanDashboardLayout(raw), msg, JSON.stringify(raw));
  });

  test('a stored layout is read leniently: what is not known is left out', () => {
    const d = fleet.cleanDashboardLayout({ title: 'Mine', tiles: [{ tile: 'gone' }, { tile: 'versions', size: 'huge', options: { platform: 'tv' } }] }, { lenient: true });
    assert.deepEqual(d, { title: 'Mine', tiles: [{ tile: 'versions', size: 'normal', options: { platform: 'mac' } }] });
    assert.deepEqual(fleet.cleanDashboardLayout(undefined, { lenient: true }), fleet.cleanDashboardLayout(fleet.DEFAULT_DASHBOARD));
  });
});

describe('accounts: the Executive role', () => {
  test('can be limited to sites, and a site-limited administrator can make one for their own sites', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mdmlens-exec-'));
    try {
      const store = accountsLib.create({ dataDir: dir });
      store.createFirstAdmin({ username: 'root', name: 'Root', password: 'correct-horse-battery-staple' });
      const exec = store.createUser({ username: 'boss', name: 'Boss', role: 'executive', sites: ['1'] }, 'root').user;
      assert.deepEqual(exec.sites, ['1']);
      assert.deepEqual([...store.siteFilter(exec)], ['1']);
      assert.equal(store.createUser({ username: 'ceo', name: 'Ceo', role: 'executive' }, 'root').user.sites, null);
      const siteAdmin = { username: 'sa', role: 'admin', sites: ['1', '2'], status: 'active' };
      assert.deepEqual(accountsLib.canManage(siteAdmin, null, { role: 'executive', sites: ['2'] }), { ok: true });
      assert.equal(accountsLib.canManage(siteAdmin, null, { role: 'executive', sites: ['3'] }).ok, false);
      assert.equal(accountsLib.canManage(siteAdmin, null, { role: 'executive', sites: null }).ok, false);
      assert.equal(accountsLib.canManage({ ...exec, status: 'active' }, null, { role: 'executive', sites: ['1'] }).ok, false);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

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

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mdmlens-dashboard-test-'));
let dirCount = 0;
function newDataDir({ jamfUrl, config = {} } = {}) {
  const dir = path.join(scratch, `data-${++dirCount}`);
  fs.mkdirSync(path.join(dir, 'cache'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    jamf: { baseUrl: jamfUrl, clientId: 'client', clientSecret: 'secret', allowSelfSigned: false },
    display: { orgName: 'Example Org', trackedApps: TRACKED_APPS }, access: { mode: 'accounts' }, ...config,
  }));
  const ts = Date.now();
  fs.writeFileSync(path.join(dir, 'cache', 'computers.json'), JSON.stringify({ v: CACHE_VERSION, data: COMPUTERS, ts }));
  fs.writeFileSync(path.join(dir, 'cache', 'mobile.json'), JSON.stringify({ v: CACHE_VERSION, data: MOBILE, ts }));
  // Three days of history, the last one today, so no snapshot is taken during the run.
  const counts = n => ({ c: n, cM: n, cT: n, cC: n, cS: 0, fvOn: n, fvK: n, tok: n, m: n, mM: n, mT: n, mC: n, mS: 0, aI: n, aT: n, cv: { 26: n }, mv: { 26: n } });
  const history = {};
  for (let i = 2; i >= 0; i--) {
    history[new Date(ts - i * DAY).toISOString().slice(0, 10)] = { ts: ts - i * DAY, sites: { 1: counts(10 - i), 2: counts(20 + i), 3: counts(30), '-1': counts(40) } };
  }
  fs.writeFileSync(path.join(dir, 'history.json'), JSON.stringify(history));
  return dir;
}

async function startServer(dataDir, env = {}) {
  const port = await freePort();
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { PATH: process.env.PATH, TMPDIR: os.tmpdir(), PASSWORD_HASH_COST: '10', PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dataDir, PYTHON_BIN: '/bin/false', APPLE_SECURITY_FEED: 'off', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const server = { base: `http://127.0.0.1:${port}`, port, dataDir, output: '', child };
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
    const headers = { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15' };
    if (payload !== null) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(payload); }
    if (who.cookies?.size) headers.Cookie = [...who.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    const req = http.request({ host: '127.0.0.1', port: server.port, method, path: urlPath, headers, localAddress: who.from }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        for (const line of res.headers['set-cookie'] || []) {
          const [pair] = line.split(';');
          const i = pair.indexOf('=');
          const name = pair.slice(0, i), value = pair.slice(i + 1);
          who.cookies ||= new Map();
          if (!value || /Max-Age=0\b/.test(line)) who.cookies.delete(name); else who.cookies.set(name, value);
        }
        let json = null;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}
const actor = from => ({ cookies: new Map(), from });
const logLines = server => {
  try { return fs.readFileSync(path.join(server.dataDir, 'access-log.jsonl'), 'utf8').split('\n').filter(Boolean).map(x => JSON.parse(x)); } catch { return []; }
};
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

// Owner, administrator, viewer, auditor and three executives: every site, North only, North and South.
async function setUpAccounts(server, who) {
  const call = (name, method, p, body) => request(server, who[name], method, p, body);
  const pw = name => `${name}-plum-kettle-1`;
  assert.equal((await call('owner', 'POST', '/api/auth/setup', { username: 'owner', name: 'Olive Owner', password: pw('owner') })).status, 200);
  for (const [username, role, sites] of [['admin', 'admin', null], ['viewer', 'viewer', null], ['auditor', 'auditor', null],
    ['exec', 'executive', null], ['nexec', 'executive', ['1']], ['nsexec', 'executive', ['1', '2']]]) {
    const made = await call('owner', 'POST', '/api/admin/users', { username, name: `${username} person`, role, sites });
    assert.equal(made.status, 200, username);
    assert.equal((await call(username, 'POST', '/api/auth/login', { username, password: made.json.temporaryPassword })).status, 200);
    assert.equal((await call(username, 'POST', '/api/auth/password', { current: made.json.temporaryPassword, password: pw(username) })).status, 200);
  }
}

// Every route under /api that is not the executive's, with a body where one is needed.
const NOT_FOR_EXECUTIVES = [
  ['GET', '/api/sites'], ['GET', '/api/computers'], ['GET', '/api/computers?refresh=1'], ['GET', '/api/computers/11'],
  ['GET', '/api/mobile-devices'], ['GET', '/api/mobile-devices/21'], ['GET', '/api/products'], ['GET', '/api/history'],
  ['GET', '/api/alerts'], ['POST', '/api/reports', { type: 'computers' }], ['POST', '/api/reports/estimate', { type: 'computers' }],
  ['POST', '/api/log/download', { kind: 'computers-csv', rows: 1 }],
  ['GET', '/api/debug/mobile-detail'],
  ['GET', '/api/admin/config'], ['PUT', '/api/admin/config', { baseUrl: 'https://example.org', clientId: 'x', clientSecret: 'y' }],
  ['DELETE', '/api/admin/config'], ['PUT', '/api/admin/display', { orgName: 'Changed' }], ['GET', '/api/admin/mobile-attributes'],
  ['POST', '/api/admin/alerts', { id: 'stale', action: 'ack', site: '1', count: 1 }],
  ['PUT', '/api/admin/two-step-policy', { required: true }],
  ['GET', '/api/admin/users'], ['POST', '/api/admin/users', { username: 'sneaky', name: 'Sneaky', role: 'owner' }],
  ['PUT', '/api/admin/users/owner', { status: 'disabled' }], ['POST', '/api/admin/users/owner/reset-password'],
  ['POST', '/api/admin/users/owner/reset-two-step'], ['DELETE', '/api/admin/users/owner', { confirm: 'owner' }],
  ['GET', '/api/admin/access-history'], ['GET', '/api/admin/access-history?format=csv'],
  ['GET', '/api/admin/notifications'], ['PUT', '/api/admin/notifications', { timeZone: 'UTC' }],
  ['POST', '/api/admin/notifications/test-email', { to: 'a@example.org' }], ['POST', '/api/admin/notifications/test-webhook'],
  ['POST', '/api/admin/notifications/schedules', {}], ['PUT', '/api/admin/notifications/schedules/x', {}],
  ['DELETE', '/api/admin/notifications/schedules/x'], ['POST', '/api/admin/notifications/schedules/x/send'],
  ['PUT', '/api/dashboard/layout', { title: 'Mine', tiles: [] }],
  ['GET', '/api/admin/share-links'], ['POST', '/api/admin/share-links', { name: 'Lobby' }], ['DELETE', '/api/admin/share-links/x'],
  ['GET', '/api/a-route-added-later'], ['POST', '/api/computers'],
];

// ═════════════════════════════════════════════════════════════════════════════
describe('server: the dashboard and the Executive role', () => {
  let server;
  const who = Object.fromEntries(['owner', 'admin', 'viewer', 'auditor', 'exec', 'nexec', 'nsexec', 'anyone'].map(n => [n, actor()]));
  const call = (name, method, p, body) => request(server, who[name], method, p, body);

  before(async () => {
    server = await startServer(newDataDir({ jamfUrl }));
    await setUpAccounts(server, who);
  });
  after(() => server.stop());

  test('an executive is told what it may do, and may do only the dashboard', async () => {
    const status = (await call('exec', 'GET', '/api/status')).json;
    assert.equal(status.role, 'executive');
    assert.deepEqual(Object.entries(status.can).filter(([, v]) => v).map(([k]) => k), ['viewDashboard']);
    assert.equal(status.isAdmin, false);
    const me = (await call('exec', 'GET', '/api/auth/me')).json;
    assert.deepEqual(me.can, status.can);
  });

  test('an executive gets 403 from every other route, and each refusal is in the access history', async () => {
    for (const [method, p, body] of NOT_FOR_EXECUTIVES) {
      const r = await call('exec', method, p, body);
      assert.equal(r.status, 403, `${method} ${p}`);
      assert.equal(r.json.forbidden, true, `${method} ${p}`);
      assertNoDeviceData(r.json, `${method} ${p}`);
      const path0 = p.split('?')[0];
      assert.ok(await waitForLog(server, e => e.user === 'exec' && e.type === 'denied' && e.what === `Not allowed for the Executive role: ${method} ${path0}`), `${method} ${p} in the history`);
    }
    // Nothing was changed by any of it.
    assert.equal((await call('owner', 'GET', '/api/admin/config')).json.orgName, 'Example Org');
    assert.equal((await call('owner', 'GET', '/api/admin/users')).json.users.find(u => u.username === 'owner').status, 'active');
  });

  test('an executive keeps its own account: profile, password, own access history, two-step sign-in, sign-out', async () => {
    assert.equal((await call('exec', 'GET', '/api/me/access-history')).status, 200);
    assert.ok((await call('exec', 'GET', '/api/me/access-history')).json.entries.every(e => e.user === 'exec'));
    const wrong = await call('exec', 'POST', '/api/auth/password', { current: 'not-the-password', password: 'another-plum-kettle-2' });
    assert.equal(wrong.status, 401);
    assert.equal((await call('exec', 'POST', '/api/auth/two-step/setup')).status, 200);
  });

  test('GET /api/dashboard: counts and percentages, the layout and the sites, never a device', async () => {
    for (const name of ['owner', 'admin', 'viewer', 'auditor', 'exec']) {
      const r = await call(name, 'GET', '/api/dashboard');
      assert.equal(r.status, 200, name);
      assert.equal(r.headers['cache-control'], 'no-store');
      assertNoDeviceData(r.json, name);
      assert.equal(r.json.now.devices, 10, name);
      assert.equal(r.json.title, 'Fleet dashboard');
      assert.deepEqual(r.json.layout, fleet.cleanDashboardLayout(fleet.DEFAULT_DASHBOARD).tiles);
      assert.equal(r.json.orgName, 'Example Org');
      assert.deepEqual(r.json.sites, [{ key: '3', name: 'East' }, { key: '1', name: 'North' }, { key: '2', name: 'South' }, { key: '-1', name: 'Unassigned' }]);
      assert.equal(r.json.trends.days.length, 3);
    }
    const north = await call('exec', 'GET', '/api/dashboard?site=1');
    assert.equal(north.json.site, '1');
    assert.equal(north.json.now.devices, 3);
    assert.equal(north.json.sites.length, 4, 'the picker still lists every site');
    assert.ok(await waitForLog(server, e => e.user === 'exec' && e.type === 'viewed' && e.what === 'Dashboard' && e.site === 'North'));
    assert.equal((await call('exec', 'GET', '/api/dashboard?site=north')).status, 400);
    assert.equal((await call('anyone', 'GET', '/api/dashboard')).status, 401);
  });

  test('site limits: an executive sees only its sites, and asking for another is refused', async () => {
    const n = await call('nexec', 'GET', '/api/dashboard');
    assert.equal(n.status, 200);
    assert.equal(n.json.now.devices, 3);
    assert.deepEqual(n.json.sites, [{ key: '1', name: 'North' }]);
    assert.deepEqual(n.json.bySite.map(r => r.key), ['1']);
    assert.ok(n.json.trends.metrics.find(m => m.id === 'mgd').values.every(v => v === 100));
    assert.deepEqual(n.json.trends.metrics.find(m => m.id === 'stale').values, [0, 0, 0]);
    const ns = await call('nsexec', 'GET', '/api/dashboard');
    assert.equal(ns.json.now.devices, 6);
    assert.deepEqual(ns.json.sites.map(s => s.name), ['North', 'South']);
    assert.equal((await call('nsexec', 'GET', '/api/dashboard?site=2')).json.now.devices, 3);
    const other = await call('nexec', 'GET', '/api/dashboard?site=2');
    assert.equal(other.status, 403);
    assert.ok(await waitForLog(server, e => e.user === 'nexec' && e.type === 'denied' && /outside this account's sites/.test(e.what)));
    assert.equal((await call('nexec', 'GET', '/api/dashboard?site=all')).json.now.devices, 3);
  });

  test('the layout: owners and administrators set it for everyone, others are refused, bad layouts are refused', async () => {
    const layout = { title: 'Board pack', tiles: [{ tile: 'devices' }, { tile: 'trend', size: 'wide', options: { metric: 'fv', days: 365 } }] };
    for (const name of ['viewer', 'auditor', 'exec', 'nexec']) {
      const r = await call(name, 'PUT', '/api/dashboard/layout', layout);
      assert.equal(r.status, 403, name);
    }
    assert.equal((await call('anyone', 'PUT', '/api/dashboard/layout', layout)).status, 401);
    const bad = await call('admin', 'PUT', '/api/dashboard/layout', { title: 'x', tiles: [{ tile: 'serial-numbers' }] });
    assert.equal(bad.status, 400);
    assert.match(bad.json.error, /no tile called/);
    const saved = await call('admin', 'PUT', '/api/dashboard/layout', layout);
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.json.layout, [{ tile: 'devices', size: 'normal', options: {} }, { tile: 'trend', size: 'wide', options: { metric: 'fv', days: 365 } }]);
    const seen = await call('exec', 'GET', '/api/dashboard');
    assert.equal(seen.json.title, 'Board pack');
    assert.deepEqual(seen.json.layout, saved.json.layout);
    assert.ok(await waitForLog(server, e => e.user === 'admin' && e.type === 'changed' && e.what === 'Changed the dashboard layout and its title to "Board pack": 2 tiles (Devices, Trend)'));
    const stored = JSON.parse(fs.readFileSync(path.join(server.dataDir, 'config.json'), 'utf8'));
    assert.deepEqual(stored.dashboard, { title: 'Board pack', tiles: saved.json.layout });
    // A display setting saved afterwards leaves the layout alone.
    assert.equal((await call('owner', 'PUT', '/api/admin/display', { orgName: 'Example Org' })).status, 200);
    assert.equal((await call('exec', 'GET', '/api/dashboard')).json.title, 'Board pack');
    assert.equal((await call('owner', 'PUT', '/api/dashboard/layout', fleet.DEFAULT_DASHBOARD)).status, 200);
  });

  test('the executive role is offered to account managers like the others', async () => {
    const made = await call('admin', 'POST', '/api/admin/users', { username: 'cfo', name: 'Cee Effo', role: 'executive', sites: ['3'] });
    assert.equal(made.status, 200);
    assert.deepEqual(made.json.user.sites, ['3']);
    assert.ok(await waitForLog(server, e => e.user === 'admin' && e.what === 'Created the account "cfo" for Cee Effo (Executive)' && e.site === 'East'));
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe('share-links store', () => {
  test('a link is kept by the hash of its token, can expire, and one answer covers unknown, revoked and expired', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mdmlens-share-'));
    try {
      let t = Date.parse('2026-11-27T12:00:00Z');
      const store = require('../lib/share-links').create({ dataDir: dir, now: () => t });
      const week = store.make({ name: ' Lobby   screen ', sites: ['1', '1', ' 2'], days: 7, createdBy: 'owner' });
      assert.match(week.token, /^[A-Za-z0-9_-]{43}$/);
      assert.deepEqual(week.link.sites, ['1', '2']);
      assert.equal(week.link.name, 'Lobby screen');
      assert.equal(week.link.expiresAt, t + 7 * DAY);
      const never = store.make({ name: 'Board', sites: null, days: null });
      assert.equal(never.link.expiresAt, null);
      const text = fs.readFileSync(path.join(dir, 'share-links.json'), 'utf8');
      assert.ok(!text.includes(week.token) && !text.includes(never.token), 'no token on disk');
      assert.ok(text.includes(crypto.createHash('sha256').update(week.token).digest('hex')));
      assert.equal(fs.statSync(path.join(dir, 'share-links.json')).mode & 0o777, 0o600);
      assert.ok(store.list().every(l => !('hash' in l) && !('token' in l)));
      assert.equal(store.find(week.token).id, week.link.id);
      for (const bad of ['', 'x', week.token.slice(1), `${week.token}x`, week.token.replace(/^./, c => (c === 'A' ? 'B' : 'A')), null, 42]) assert.equal(store.find(bad), null);
      store.noteOpen(week.link.id, { page: true });
      store.noteOpen(week.link.id, {});
      assert.equal(store.list().find(l => l.id === week.link.id).opens, 1);
      t += 7 * DAY;
      assert.equal(store.find(week.token), null, 'expired');
      assert.equal(store.list().find(l => l.id === week.link.id).expired, true);
      assert.ok(store.find(never.token));
      assert.equal(store.revoke(never.link.id).name, 'Board');
      assert.equal(store.find(never.token), null, 'revoked');
      assert.equal(store.revoke(never.link.id), null);
      const again = require('../lib/share-links').create({ dataDir: dir, now: () => t - DAY });
      assert.equal(again.find(week.token).name, 'Lobby screen');
      for (const [args, msg] of [[{ name: '' }, /name/], [{ name: 'x'.repeat(81) }, /80/], [{ name: 'lobby screen', days: 7 }, /already a link/],
        [{ name: 'A', sites: [] }, /at least one site/], [{ name: 'A', sites: ['north'] }, /isn't valid/], [{ name: 'A', days: 14 }, /7, 30, 90 or 365/]]) {
        assert.throws(() => again.make({ days: 90, ...args }), err => err.userError && msg.test(err.message), JSON.stringify(args));
      }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('server: dashboard share links', () => {
  let server;
  const who = Object.fromEntries(['owner', 'admin', 'viewer', 'auditor', 'exec', 'nexec', 'nsexec', 'anyone'].map(n => [n, actor()]));
  const call = (name, method, p, body) => request(server, typeof name === 'string' ? who[name] : name, method, p, body);
  let lobby, north;

  before(async () => {
    server = await startServer(newDataDir({ jamfUrl }));
    await setUpAccounts(server, who);
  });
  after(() => server.stop());

  test('only an owner can list, make and revoke links', async () => {
    for (const name of ['admin', 'viewer', 'auditor', 'exec']) {
      assert.equal((await call(name, 'GET', '/api/admin/share-links')).status, 403, name);
      assert.equal((await call(name, 'POST', '/api/admin/share-links', { name: 'Sneaky' })).status, 403, name);
      assert.equal((await call(name, 'DELETE', '/api/admin/share-links/x')).status, 403, name);
    }
    assert.equal((await call('anyone', 'GET', '/api/admin/share-links')).status, 401);
    assert.deepEqual((await call('owner', 'GET', '/api/admin/share-links')).json.links, []);
  });

  test('making a link: the path with the token comes back once; the list never shows it', async () => {
    const bad = await call('owner', 'POST', '/api/admin/share-links', { name: 'X', days: 3 });
    assert.equal(bad.status, 400);
    assert.match(bad.json.error, /7, 30, 90 or 365/);
    const made = await call('owner', 'POST', '/api/admin/share-links', { name: 'Lobby screen' });
    assert.equal(made.status, 200);
    assert.match(made.json.path, /^\/share\/[A-Za-z0-9_-]{43}$/);
    assert.ok(made.json.link.expiresAt - Date.now() > 89 * DAY && made.json.link.expiresAt - Date.now() <= 90 * DAY, 'default: 90 days');
    lobby = { ...made.json.link, path: made.json.path, token: made.json.path.slice(7) };
    const n = await call('owner', 'POST', '/api/admin/share-links', { name: 'North office', sites: ['1'], days: null });
    north = { ...n.json.link, path: n.json.path, token: n.json.path.slice(7) };
    assert.equal(north.expiresAt, null);
    const list = await call('owner', 'GET', '/api/admin/share-links');
    assert.deepEqual(list.json.links.map(l => l.name), ['North office', 'Lobby screen']);
    assert.ok(!list.text.includes(lobby.token) && !list.text.includes(north.token));
    assert.ok(await waitForLog(server, e => e.user === 'owner' && e.what === 'Made the dashboard share link "North office", working with no end date' && e.site === 'North'));
    const stored = fs.readFileSync(path.join(server.dataDir, 'share-links.json'), 'utf8');
    assert.ok(!stored.includes(lobby.token) && !stored.includes(north.token), 'hashed at rest');
    assert.equal(fs.statSync(path.join(server.dataDir, 'share-links.json')).mode & 0o777, 0o600);
  });

  test('the shared page and its numbers answer without signing in, with strict headers', async () => {
    const page = await call(actor(), 'GET', lobby.path);
    assert.equal(page.status, 200);
    assert.match(page.headers['content-type'], /text\/html/);
    assert.match(page.text, /\/v2\/share\.js/);
    assert.equal(page.headers['referrer-policy'], 'no-referrer');
    assert.match(page.headers['x-robots-tag'], /noindex/);
    assert.equal(page.headers['cache-control'], 'no-store');
    assert.match(page.headers['content-security-policy'], /script-src 'self'; style-src 'self' 'unsafe-inline'/);
    assert.equal(page.headers['x-frame-options'], 'DENY');
    assert.equal(page.headers['set-cookie'], undefined);
    const nums = await call(actor(), 'GET', `/api/share/${lobby.token}/dashboard`);
    assert.equal(nums.status, 200);
    assert.equal(nums.headers['referrer-policy'], 'no-referrer');
    assert.equal(nums.headers['cache-control'], 'no-store');
    assert.equal(nums.json.now.devices, 10);
    assert.equal(nums.json.orgName, 'Example Org');
    assertNoDeviceData(nums.json, 'share link');
    assert.equal((await call(actor(), 'GET', `/api/share/${lobby.token}/dashboard?site=2`)).json.now.devices, 3);
  });

  test('a link limited to a site shows only that site', async () => {
    const nums = await call(actor(), 'GET', `/api/share/${north.token}/dashboard`);
    assert.equal(nums.json.now.devices, 3);
    assert.deepEqual(nums.json.sites, [{ key: '1', name: 'North' }]);
    assert.deepEqual(nums.json.bySite.map(r => r.key), ['1']);
    assert.equal((await call(actor(), 'GET', `/api/share/${north.token}/dashboard?site=2`)).status, 400);
    assertNoDeviceData(nums.json, 'north link');
  });

  test('opens go to the access history once an hour per link and address, with the link name and never the token', async () => {
    const from2 = actor('127.0.0.2');
    for (let i = 0; i < 3; i++) {
      await call(from2, 'GET', north.path);
      await call(from2, 'GET', `/api/share/${north.token}/dashboard`);
    }
    await call(actor('127.0.0.4'), 'GET', north.path);
    await waitForLog(server, e => e.name === 'Share link "North office"' && e.ip === '127.0.0.4');
    const entries = logLines(server).filter(e => e.name === 'Share link "North office"');
    assert.deepEqual(entries.map(e => [e.type, e.ip, e.site, e.user]), [['viewed', '127.0.0.1', 'North', ''], ['viewed', '127.0.0.2', 'North', ''], ['viewed', '127.0.0.4', 'North', '']]);
    assert.equal(entries[1].what, 'Dashboard opened through the share link "North office" from 127.0.0.2');
    const listed = (await call('owner', 'GET', '/api/admin/share-links')).json.links.find(l => l.name === 'North office');
    assert.equal(listed.opens, 4);
    assert.ok(Date.now() - listed.lastOpenedAt < 60000);
    const all = fs.readFileSync(path.join(server.dataDir, 'access-log.jsonl'), 'utf8');
    for (const token of [lobby.token, north.token]) {
      assert.ok(!all.includes(token), 'no token in the access history');
      assert.ok(!server.output.includes(token), 'no token in the server log');
    }
  });

  test('unknown, revoked and malformed tokens get the same plain 404', async () => {
    const unknown = crypto.randomBytes(32).toString('base64url');
    const a = await call(actor('127.0.0.5'), 'GET', `/share/${unknown}`);
    const b = await call(actor('127.0.0.5'), 'GET', `/api/share/${unknown}/dashboard`);
    assert.equal(a.status, 404);
    assert.equal(b.status, 404);
    assert.deepEqual(b.json, { error: 'Not found.' });
    assert.equal(a.headers['x-robots-tag'], 'noindex, nofollow');
    assert.equal((await call('owner', 'DELETE', `/api/admin/share-links/${lobby.id}`)).status, 200);
    const c = await call(actor('127.0.0.5'), 'GET', lobby.path);
    const d = await call(actor('127.0.0.5'), 'GET', `/api/share/${lobby.token}/dashboard`);
    assert.equal(c.status, 404);
    assert.equal(c.text, a.text, 'a revoked link looks like an unknown one');
    assert.deepEqual(d.json, b.json);
    assert.equal((await call('owner', 'DELETE', `/api/admin/share-links/${lobby.id}`)).status, 404);
    for (const p of ['/share/short', '/api/share/x/dashboard']) assert.equal((await call(actor('127.0.0.6'), 'GET', p)).status, 404, p);
    assert.ok(await waitForLog(server, e => e.user === 'owner' && e.what === 'Revoked the dashboard share link "Lobby screen"'));
  });

  test('an address that keeps guessing is paused, and others are not', async () => {
    const guesser = actor('127.0.0.7');
    for (let i = 0; i < 20; i++) assert.equal((await call(guesser, 'GET', `/api/share/${crypto.randomBytes(32).toString('base64url')}/dashboard`)).status, 404);
    assert.equal((await call(guesser, 'GET', `/api/share/${crypto.randomBytes(32).toString('base64url')}/dashboard`)).status, 429);
    // A right link is far too long to guess, so it is served even to a paused
    // address (which may be the reverse proxy everyone arrives through).
    assert.equal((await call(guesser, 'GET', `/api/share/${north.token}/dashboard`)).status, 200, 'a good token, even while paused');
    assert.equal((await call(guesser, 'GET', north.path)).status, 200);
    assert.equal((await call(guesser, 'GET', '/share/another-wrong-link')).status, 429);
    assert.equal((await call(actor('127.0.0.8'), 'GET', `/api/share/${north.token}/dashboard`)).status, 200);
  });

  test('nothing else near the share routes answers without signing in', async () => {
    const anyone = actor('127.0.0.9');
    for (const p of ['/api/dashboard', '/api/share', `/api/share/${north.token}`, `/api/share/${north.token}/other`, '/api/computers']) {
      const r = await call(anyone, 'GET', p);
      assert.equal(r.status, 401, `${p}: ${r.status}`);
      assertNoDeviceData(r.json || {}, p);
    }
  });
});
