'use strict';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs     = require('fs');
const os     = require('os');
const path   = require('path');

const accessLog = require('../lib/access-log');

const MINUTE = 60 * 1000;
const DAY    = 24 * 60 * MINUTE;
const START  = Date.UTC(2026, 0, 15, 9, 0, 0);

const UA = {
  chromeMac:     'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
  safariMac:     'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
  safariIphone:  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
  safariIpad:    'Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
  chromeIphone:  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/130.0.6723.90 Mobile/15E148 Safari/604.1',
  firefoxWin:    'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:132.0) Gecko/20100101 Firefox/132.0',
  edgeWin:       'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0',
  chromeWin:     'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
  chromeAndroid: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36',
  chromeLinux:   'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
  firefoxLinux:  'Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0',
};

let dir;
let clock;
let errors;
let realConsoleError;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mdmlens-access-log-'));
  clock = START;
  errors = [];
  realConsoleError = console.error;
  console.error = (...args) => { errors.push(args.join(' ')); };
});

afterEach(() => {
  console.error = realConsoleError;
  try { fs.chmodSync(dir, 0o700); } catch { /* already gone */ }
  fs.rmSync(dir, { recursive: true, force: true });
});

const now = () => clock;
const make = (opts = {}) => accessLog.create({ dataDir: dir, now, ...opts });
const logFile = () => path.join(dir, 'access-log.jsonl');
const fileLines = () => fs.readFileSync(logFile(), 'utf8').split('\n').filter(Boolean);

// A small, varied history: one entry a minute, oldest first.
function seed(log) {
  const rows = [
    { user: 'pat',   name: 'Pat Rivera',  type: 'sign-in',        what: 'Signed in',                        site: '',          userAgent: UA.chromeMac,    ip: '10.0.0.5' },
    { user: 'pat',   name: 'Pat Rivera',  type: 'viewed',         what: 'Computers list',                   site: 'All sites', userAgent: UA.chromeMac,    ip: '10.0.0.5' },
    { user: 'pat',   name: 'Pat Rivera',  type: 'viewed',         what: 'Computer HQ-MBP-0167',             site: 'HQ',        userAgent: UA.chromeMac,    ip: '10.0.0.5' },
    { user: 'dsingh', name: 'Dev Singh',  type: 'sign-in',        what: 'Signed in',                        site: '',          userAgent: UA.firefoxWin,   ip: '10.0.0.9' },
    { user: 'dsingh', name: 'Dev Singh',  type: 'downloaded',     what: 'Computer report (PDF)',            site: 'Warehouse', userAgent: UA.firefoxWin,   ip: '10.0.0.9' },
    { user: 'pat',   name: 'Pat Rivera',  type: 'changed',        what: 'Created account dsingh (Viewer)',  site: '',          userAgent: UA.chromeMac,    ip: '10.0.0.5' },
    { user: 'ghost', name: '',            type: 'failed-sign-in', what: 'Account is disabled',              site: '',          userAgent: UA.safariIphone, ip: '203.0.113.7' },
    { user: 'dsingh', name: 'Dev Singh',  type: 'denied',         what: 'Mobile devices list',              site: 'HQ',        userAgent: UA.firefoxWin,   ip: '10.0.0.9' },
    { user: 'dsingh', name: 'Dev Singh',  type: 'sign-out',       what: 'Signed out',                       site: '',          userAgent: UA.firefoxWin,   ip: '10.0.0.9' },
  ];
  return rows.map((row) => {
    const entry = log.record(row);
    clock += MINUTE;
    return entry;
  });
}

// Minimal RFC 4180 reader, so the CSV tests check what a spreadsheet would see.
function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\r' && text[i + 1] === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; i++; }
    else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

test('module and instance exports', () => {
  assert.deepEqual(Object.keys(accessLog).sort(), ['TYPES', 'create', 'describeClient']);
  assert.deepEqual([...accessLog.TYPES], ['sign-in', 'failed-sign-in', 'sign-out', 'viewed', 'downloaded', 'changed', 'denied']);
  const log = make();
  assert.deepEqual(Object.keys(log).sort(), ['TYPES', 'describeClient', 'exportCsv', 'prune', 'query', 'record', 'summary']);
  assert.equal(log.describeClient, accessLog.describeClient);
  assert.equal(log.TYPES, accessLog.TYPES);
  assert.throws(() => accessLog.create({}), TypeError);
});

test('record stores the documented shape and query returns it', () => {
  const log = make();
  const entry = log.record({
    user: 'pat', name: 'Pat Rivera', type: 'viewed', what: 'Computers list',
    site: 'All sites', userAgent: UA.chromeMac, ip: '10.0.0.5',
  });
  assert.deepEqual(Object.keys(entry), ['id', 'at', 'user', 'name', 'type', 'what', 'site', 'client', 'ip']);
  assert.equal(typeof entry.id, 'string');
  assert.equal(entry.at, START);
  assert.equal(entry.user, 'pat');
  assert.equal(entry.name, 'Pat Rivera');
  assert.equal(entry.type, 'viewed');
  assert.equal(entry.what, 'Computers list');
  assert.equal(entry.site, 'All sites');
  assert.equal(entry.client, 'Chrome on macOS');
  assert.equal(entry.ip, '10.0.0.5');

  const { total, entries } = log.query();
  assert.equal(total, 1);
  assert.deepEqual(entries, [entry]);
  assert.deepEqual(JSON.parse(fileLines()[0]), entry);
});

test('defaults: site, client and ip are empty, a missing name is Unknown', () => {
  const log = make();
  const entry = log.record({ user: 'ghost', type: 'failed-sign-in', what: 'Wrong password' });
  assert.equal(entry.site, '');
  assert.equal(entry.client, '');
  assert.equal(entry.ip, '');
  assert.equal(entry.name, 'Unknown');
});

test('an unknown type is a TypeError and nothing is stored', () => {
  const log = make();
  assert.throws(() => log.record({ user: 'pat', name: 'Pat', type: 'peeked', what: 'x' }), TypeError);
  assert.throws(() => log.record({ user: 'pat', name: 'Pat', what: 'x' }), TypeError);
  assert.throws(() => log.record(), TypeError);
  assert.equal(log.query().total, 0);
  assert.equal(fs.existsSync(logFile()), false);
});

test('every listed type is accepted', () => {
  const log = make();
  for (const type of accessLog.TYPES) log.record({ user: 'pat', name: 'Pat', type, what: `did ${type}` });
  assert.equal(log.query().total, accessLog.TYPES.length);
});

test('query is newest first and ids are unique and increasing', () => {
  const log = make();
  const stored = seed(log);
  const { total, entries } = log.query();
  assert.equal(total, stored.length);
  assert.deepEqual(entries.map((e) => e.id), stored.map((e) => e.id).reverse());
  for (let i = 1; i < stored.length; i++) assert.ok(stored[i].id > stored[i - 1].id);

  // Same millisecond: still unique, still increasing.
  const a = log.record({ user: 'pat', name: 'Pat', type: 'changed', what: 'One' });
  const b = log.record({ user: 'pat', name: 'Pat', type: 'changed', what: 'Two' });
  assert.equal(a.at, b.at);
  assert.ok(b.id > a.id);
  assert.equal(log.query().entries[0].id, b.id);

  // Clock stepping backwards does not produce a smaller id.
  clock -= 10 * MINUTE;
  const c = log.record({ user: 'pat', name: 'Pat', type: 'changed', what: 'Three' });
  assert.ok(c.id > b.id);
});

test('file is created with mode 0600', () => {
  const log = make();
  log.record({ user: 'pat', name: 'Pat', type: 'sign-in', what: 'Signed in' });
  assert.equal(fs.statSync(logFile()).mode & 0o777, 0o600);
});

test('filter: user is an exact match', () => {
  const log = make();
  seed(log);
  const res = log.query({ user: 'dsingh' });
  assert.equal(res.total, 4);
  assert.ok(res.entries.every((e) => e.user === 'dsingh'));
  assert.equal(log.query({ user: 'dsing' }).total, 0);
  assert.equal(log.query({ user: 'DSINGH' }).total, 0);
});

test('filter: type as a string or an array', () => {
  const log = make();
  seed(log);
  assert.equal(log.query({ type: 'viewed' }).total, 2);
  const res = log.query({ type: ['sign-in', 'sign-out'] });
  assert.equal(res.total, 3);
  assert.deepEqual(res.entries.map((e) => e.type), ['sign-out', 'sign-in', 'sign-in']);
  assert.equal(log.query({ type: 'nonsense' }).total, 0);
  assert.equal(log.query({ type: [] }).total, 9);
});

test('filter: since and until are inclusive', () => {
  const log = make();
  const stored = seed(log);
  assert.equal(log.query({ since: stored[6].at }).total, 3);
  assert.equal(log.query({ until: stored[1].at }).total, 2);
  const res = log.query({ since: stored[2].at, until: stored[4].at });
  assert.deepEqual(res.entries.map((e) => e.id), [stored[4].id, stored[3].id, stored[2].id]);
  // Dates and date strings work too, as a query string would deliver them.
  assert.equal(log.query({ since: new Date(stored[6].at) }).total, 3);
  assert.equal(log.query({ since: new Date(stored[6].at).toISOString() }).total, 3);
  assert.equal(log.query({ since: String(stored[6].at) }).total, 3);
  assert.equal(log.query({ since: 'not a date' }).total, 9);
});

test('filter: search is a case-insensitive substring over every text field', () => {
  const log = make();
  seed(log);
  assert.equal(log.query({ search: 'hq-mbp' }).total, 1);            // what
  assert.equal(log.query({ search: 'GHOST' }).total, 1);             // user
  assert.equal(log.query({ search: 'dev sin' }).total, 4);           // name
  assert.equal(log.query({ search: 'warehouse' }).total, 1);         // site
  assert.equal(log.query({ search: 'firefox on windows' }).total, 4); // client
  assert.equal(log.query({ search: '203.0.113' }).total, 1);         // ip
  assert.equal(log.query({ search: 'no such thing' }).total, 0);
  assert.equal(log.query({ search: '   ' }).total, 9);
});

test('filter: site is an exact match', () => {
  const log = make();
  seed(log);
  assert.equal(log.query({ site: 'HQ' }).total, 2);
  assert.equal(log.query({ site: 'All sites' }).total, 1);
  assert.equal(log.query({ site: 'hq' }).total, 0);
});

test('filters combine', () => {
  const log = make();
  const stored = seed(log);
  assert.equal(log.query({ user: 'dsingh', site: 'HQ' }).total, 1);
  assert.equal(log.query({ user: 'pat', type: 'viewed', search: 'computer' }).total, 2);
  assert.equal(log.query({ user: 'pat', type: ['viewed', 'changed'], since: stored[2].at }).total, 2);
  assert.equal(log.query({ user: 'pat', type: 'viewed', site: 'HQ', search: '0167', until: stored[2].at }).total, 1);
  assert.equal(log.query({ user: 'pat', type: 'denied' }).total, 0);
});

test('paging: total is the full match count and pages do not overlap', () => {
  const log = make({ dedupeMs: 0 });
  for (let i = 0; i < 25; i++) {
    log.record({ user: i % 2 ? 'pat' : 'dsingh', name: 'x', type: 'viewed', what: `Computer ${i}` });
    clock += 1000;
  }
  const first = log.query({ limit: 10 });
  const second = log.query({ limit: 10, offset: 10 });
  const third = log.query({ limit: 10, offset: 20 });
  assert.equal(first.total, 25);
  assert.equal(second.total, 25);
  assert.equal(first.entries.length, 10);
  assert.equal(second.entries.length, 10);
  assert.equal(third.entries.length, 5);
  assert.equal(first.entries[0].what, 'Computer 24');
  assert.equal(third.entries[4].what, 'Computer 0');
  const ids = [...first.entries, ...second.entries, ...third.entries].map((e) => e.id);
  assert.equal(new Set(ids).size, 25);

  assert.equal(log.query({ offset: 25 }).entries.length, 0);
  assert.equal(log.query({ offset: 25 }).total, 25);

  const filtered = log.query({ user: 'pat', limit: 5, offset: 10 });
  assert.equal(filtered.total, 12);
  assert.equal(filtered.entries.length, 2);
});

test('paging: limit defaults to 50 and is clamped to 1–500', () => {
  const log = make({ dedupeMs: 0 });
  for (let i = 0; i < 520; i++) log.record({ user: 'pat', name: 'x', type: 'viewed', what: `Row ${i}` });
  assert.equal(log.query().entries.length, 50);
  assert.equal(log.query({ limit: 0 }).entries.length, 1);
  assert.equal(log.query({ limit: -3 }).entries.length, 1);
  assert.equal(log.query({ limit: 9999 }).entries.length, 500);
  assert.equal(log.query({ limit: 'abc' }).entries.length, 50);
  assert.equal(log.query({ limit: '20' }).entries.length, 20);
  assert.equal(log.query({ offset: -5, limit: 1 }).entries[0].what, 'Row 519');
  assert.equal(log.query({ limit: 9999 }).total, 520);
});

test('view dedupe: an identical view inside the window returns the earlier entry', () => {
  const log = make();
  const view = { user: 'pat', name: 'Pat Rivera', type: 'viewed', what: 'Computers list', site: 'All sites' };
  const first = log.record(view);
  clock += 2 * MINUTE;
  const second = log.record(view);
  clock += 5 * MINUTE - 2 * MINUTE - 1;   // one ms short of the window, measured from the stored entry
  const third = log.record(view);
  assert.equal(second, first);
  assert.equal(third, first);
  assert.equal(log.query().total, 1);
  assert.equal(fileLines().length, 1);
});

test('view dedupe: outside the window a new entry is stored', () => {
  const log = make();
  const view = { user: 'pat', name: 'Pat Rivera', type: 'viewed', what: 'Computers list', site: 'All sites' };
  const first = log.record(view);
  clock += 5 * MINUTE;
  const second = log.record(view);
  assert.notEqual(second.id, first.id);
  assert.equal(log.query().total, 2);
  // The window restarts from the newest stored entry.
  clock += MINUTE;
  assert.equal(log.record(view), second);
});

test('view dedupe: a different user, what or site is not collapsed', () => {
  const log = make();
  const view = { user: 'pat', name: 'Pat Rivera', type: 'viewed', what: 'Computers list', site: 'HQ' };
  log.record(view);
  log.record({ ...view, user: 'dsingh' });
  log.record({ ...view, what: 'Mobile devices list' });
  log.record({ ...view, site: 'Warehouse' });
  assert.equal(log.query().total, 4);
  // Name, device and address are not part of the identity.
  log.record({ ...view, name: 'Patricia', userAgent: UA.firefoxWin, ip: '10.9.9.9' });
  assert.equal(log.query().total, 4);
});

test('view dedupe: other types are never collapsed', () => {
  const log = make();
  for (const type of accessLog.TYPES.filter((t) => t !== 'viewed')) {
    const a = log.record({ user: 'pat', name: 'Pat', type, what: 'Same thing', site: 'HQ' });
    const b = log.record({ user: 'pat', name: 'Pat', type, what: 'Same thing', site: 'HQ' });
    assert.notEqual(a.id, b.id, type);
  }
  assert.equal(log.query().total, 12);
  // A download of the thing just viewed is its own entry as well.
  log.record({ user: 'pat', name: 'Pat', type: 'viewed', what: 'Same thing', site: 'HQ' });
  assert.equal(log.query().total, 13);
});

test('view dedupe: dedupeMs option sets the window, 0 turns it off', () => {
  const short = make({ dedupeMs: 1000 });
  const view = { user: 'pat', name: 'Pat', type: 'viewed', what: 'Computers list' };
  const first = short.record(view);
  clock += 999;
  assert.equal(short.record(view), first);
  clock += 1;
  assert.notEqual(short.record(view).id, first.id);

  const off = accessLog.create({ dataDir: fs.mkdtempSync(path.join(dir, 'off-')), now, dedupeMs: 0 });
  off.record(view);
  off.record(view);
  assert.equal(off.query().total, 2);
});

test('view dedupe survives a restart', () => {
  const view = { user: 'pat', name: 'Pat', type: 'viewed', what: 'Computers list', site: 'HQ' };
  const first = make().record(view);
  clock += MINUTE;
  const again = make().record(view);
  assert.equal(again.id, first.id);
  assert.equal(fileLines().length, 1);
});

test('control characters and newlines are stripped from every string field', () => {
  const log = make();
  const entry = log.record({
    user: 'pat\r\n{"forged":true}',
    name: 'Pat\tRivera\u0000',
    type: 'changed',
    what: 'Renamed\nsite\u2028to\u0007HQ\u009f',
    site: 'H\u001bQ',
    userAgent: UA.chromeMac + '\r\nX-Injected: 1',
    ip: '10.0.0.5\n',
  });
  for (const key of ['user', 'name', 'what', 'site', 'client', 'ip']) {
    assert.doesNotMatch(entry[key], /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/, key);
  }
  assert.equal(entry.user, 'pat {"forged":true}');
  assert.equal(entry.name, 'Pat Rivera');
  assert.equal(entry.what, 'Renamed site to HQ');
  assert.equal(entry.ip, '10.0.0.5');
  assert.equal(entry.client, 'Chrome on macOS');
  // Still exactly one line on disk.
  assert.equal(fs.readFileSync(logFile(), 'utf8').split('\n').length, 2);
  assert.equal(fileLines().length, 1);
});

test('non-string fields are stored as strings', () => {
  const log = make();
  const entry = log.record({ user: 42, name: null, type: 'viewed', what: undefined, site: null, userAgent: null, ip: undefined });
  assert.equal(entry.user, '42');
  assert.equal(entry.name, 'Unknown');
  assert.equal(entry.what, '');
  assert.equal(entry.site, '');
  assert.equal(entry.client, '');
  assert.equal(entry.ip, '');
});

test('what is truncated to 300 characters', () => {
  const log = make();
  assert.equal(log.record({ user: 'pat', name: 'Pat', type: 'changed', what: 'x'.repeat(1000) }).what.length, 300);
  assert.equal(log.record({ user: 'pat', name: 'Pat', type: 'changed', what: 'y'.repeat(300) }).what.length, 300);
  // A cut through an emoji does not leave half a character behind.
  const cut = log.record({ user: 'pat', name: 'Pat', type: 'changed', what: 'z'.repeat(299) + '\u{1F600}' }).what;
  assert.equal(cut, 'z'.repeat(299));
  assert.ok(log.record({ user: 'u'.repeat(5000), name: 'Pat', type: 'changed', what: 'x' }).user.length <= 300);
});

test('corrupt lines are skipped on read', () => {
  const good = (id, at, what) => JSON.stringify({ id, at, user: 'pat', name: 'Pat', type: 'viewed', what, site: '', client: '', ip: '' });
  fs.writeFileSync(logFile(), [
    good('0000000000001-0000', START - 3000, 'First'),
    '{"id":"broken","at":',
    'not json at all',
    '',
    '[1,2,3]',
    'null',
    '"a string"',
    '{"id":"no-time","type":"viewed"}',
    good('0000000000002-0000', START - 2000, 'Second'),
    '\u0000\u0000\u0000',
    good('0000000000003-0000', START - 1000, 'Third'),
  ].join('\n') + '\n');

  const log = make();
  const res = log.query();
  assert.equal(res.total, 3);
  assert.deepEqual(res.entries.map((e) => e.what), ['Third', 'Second', 'First']);
  // And the log still takes new entries afterwards.
  log.record({ user: 'pat', name: 'Pat', type: 'sign-out', what: 'Signed out' });
  assert.equal(make().query().total, 4);
});

test('a line cut short by a crash does not swallow the next entry', () => {
  const log = make();
  log.record({ user: 'pat', name: 'Pat', type: 'sign-in', what: 'Signed in' });
  fs.appendFileSync(logFile(), '{"id":"17', 'utf8');   // no trailing newline

  const reopened = make();
  const added = reopened.record({ user: 'pat', name: 'Pat', type: 'sign-out', what: 'Signed out' });
  const fresh = make().query();
  assert.equal(fresh.total, 2);
  assert.equal(fresh.entries[0].id, added.id);
});

test('entries persist across a fresh create() on the same directory', () => {
  const stored = seed(make());
  const reopened = make();
  const res = reopened.query({ limit: 500 });
  assert.equal(res.total, stored.length);
  assert.deepEqual(res.entries, stored.slice().reverse());
  assert.equal(reopened.query({ user: 'dsingh', type: 'downloaded' }).entries[0].what, 'Computer report (PDF)');

  // Ids carry on from the file, even if the clock has not moved on.
  clock = stored[stored.length - 1].at;
  const next = reopened.record({ user: 'pat', name: 'Pat', type: 'sign-out', what: 'Signed out' });
  assert.ok(next.id > stored[stored.length - 1].id);
  assert.equal(make().query().total, stored.length + 1);
});

test('queries use the cache rather than re-reading the file', () => {
  const log = make();
  seed(log);
  assert.equal(log.query().total, 9);
  fs.writeFileSync(logFile(), '');
  assert.equal(log.query().total, 9);
  assert.equal(log.summary('pat').count, 4);
});

test('returned entries cannot be altered by the caller', () => {
  const log = make();
  const entry = log.record({ user: 'pat', name: 'Pat', type: 'sign-in', what: 'Signed in' });
  assert.ok(Object.isFrozen(entry));
  assert.throws(() => { entry.user = 'someone-else'; }, TypeError);
  assert.equal(log.query().entries[0].user, 'pat');
});

test('prune drops entries older than keepDays and rewrites the file', () => {
  const log = make({ keepDays: 30 });
  log.record({ user: 'pat', name: 'Pat', type: 'sign-in', what: 'Old one' });
  clock += 10 * DAY;
  log.record({ user: 'pat', name: 'Pat', type: 'sign-in', what: 'Old two' });
  clock += 10 * DAY;
  const kept = log.record({ user: 'pat', name: 'Pat', type: 'sign-in', what: 'Recent' });
  assert.equal(log.prune(), 0);
  assert.equal(log.query().total, 3);

  clock += 25 * DAY;   // the first two are now 45 and 35 days old, the last 25
  assert.equal(log.prune(), 2);
  assert.deepEqual(log.query().entries, [kept]);
  assert.deepEqual(fileLines().map((l) => JSON.parse(l)), [kept]);
  assert.equal(fs.statSync(logFile()).mode & 0o777, 0o600);
  assert.equal(fs.existsSync(logFile() + '.tmp'), false);
  assert.equal(log.prune(), 0);

  // Appends still land after the rewrite, and a fresh reader agrees.
  log.record({ user: 'pat', name: 'Pat', type: 'sign-out', what: 'Signed out' });
  assert.deepEqual(make({ keepDays: 30 }).query().entries.map((e) => e.what), ['Signed out', 'Recent']);
});

test('prune keeps an entry exactly keepDays old and defaults to 400 days', () => {
  const log = make();
  log.record({ user: 'pat', name: 'Pat', type: 'sign-in', what: 'Edge of the window' });
  clock += 400 * DAY;
  assert.equal(log.prune(), 0);
  clock += 1;
  assert.equal(log.prune(), 1);
  assert.equal(log.query().total, 0);
  assert.equal(fs.readFileSync(logFile(), 'utf8'), '');
});

test('prune also drops corrupt lines when it rewrites', () => {
  const log = make({ keepDays: 30 });
  log.record({ user: 'pat', name: 'Pat', type: 'sign-in', what: 'Old' });
  fs.appendFileSync(logFile(), 'garbage\n');
  clock += 31 * DAY;
  const reopened = make({ keepDays: 30 });
  reopened.record({ user: 'pat', name: 'Pat', type: 'sign-in', what: 'New' });   // prunes by itself
  assert.deepEqual(fileLines().map((l) => JSON.parse(l).what), ['New']);
});

test('record prunes by itself, at most once a day', () => {
  const log = make({ keepDays: 30 });
  log.record({ user: 'pat', name: 'Pat', type: 'sign-in', what: 'Day 0' });      // first record: prune ran, nothing to drop
  clock += 12 * 60 * MINUTE;
  log.record({ user: 'pat', name: 'Pat', type: 'sign-in', what: 'Day 0.5' });

  // Same day as the last automatic prune: an expired entry is left alone.
  const shortLived = accessLog.create({ dataDir: dir, now, keepDays: 30 });
  shortLived.record({ user: 'pat', name: 'Pat', type: 'sign-in', what: 'Warm-up' });
  clock += 23 * 60 * MINUTE;
  assert.equal(shortLived.query().total, 3);

  clock = START + 30 * DAY + 60 * MINUTE;   // "Day 0" has expired, "Day 0.5" has not
  log.record({ user: 'pat', name: 'Pat', type: 'sign-in', what: 'Day 30' });
  assert.deepEqual(log.query().entries.map((e) => e.what), ['Day 30', 'Day 0.5']);

  // Twelve hours on "Day 0.5" expires too, but the daily prune has already run.
  clock += 12 * 60 * MINUTE;
  log.record({ user: 'pat', name: 'Pat', type: 'sign-in', what: 'Day 30.5' });
  assert.equal(log.query().total, 3);
  clock += 12 * 60 * MINUTE;
  log.record({ user: 'pat', name: 'Pat', type: 'sign-in', what: 'Day 31' });
  assert.deepEqual(log.query().entries.map((e) => e.what), ['Day 31', 'Day 30.5', 'Day 30']);
});

test('summary counts the window and reports the newest entry', () => {
  const log = make();
  assert.deepEqual(log.summary('pat'), { count: 0, last: null });

  log.record({ user: 'pat', name: 'Pat', type: 'sign-in', what: 'Long ago' });
  clock += 40 * DAY;
  log.record({ user: 'pat', name: 'Pat', type: 'viewed', what: 'Mobile devices list' });
  clock += 5 * DAY;
  log.record({ user: 'dsingh', name: 'Dev', type: 'viewed', what: 'Computers list' });
  const last = log.record({ user: 'pat', name: 'Pat', type: 'viewed', what: 'Computers list' });
  clock += MINUTE;
  log.record({ user: 'dsingh', name: 'Dev', type: 'sign-out', what: 'Signed out' });

  const s = log.summary('pat');
  assert.equal(s.count, 2);            // the 45-day-old sign-in is outside 30 days
  assert.equal(s.last, last);
  assert.equal(log.summary('pat', { days: 60 }).count, 3);
  assert.equal(log.summary('pat', { days: 1 }).count, 1);
  assert.equal(log.summary('dsingh').count, 2);
  assert.equal(log.summary('dsingh').last.what, 'Signed out');
  assert.deepEqual(log.summary('nobody'), { count: 0, last: null });

  // Quiet for longer than the window: nothing counted, but the last entry is still known.
  clock += 90 * DAY;
  const quiet = log.summary('pat');
  assert.equal(quiet.count, 0);
  assert.equal(quiet.last, last);
});

test('describeClient names the browser and device', () => {
  const d = accessLog.describeClient;
  assert.equal(d(UA.chromeMac), 'Chrome on macOS');
  assert.equal(d(UA.safariMac), 'Safari on macOS');
  assert.equal(d(UA.safariIphone), 'Safari on iPhone');
  assert.equal(d(UA.safariIpad), 'Safari on iPad');
  assert.equal(d(UA.firefoxWin), 'Firefox on Windows');
  assert.equal(d(UA.edgeWin), 'Edge on Windows');
  assert.equal(d(UA.chromeWin), 'Chrome on Windows');
  assert.equal(d(UA.chromeAndroid), 'Chrome on Android');
  assert.equal(d(UA.chromeLinux), 'Chrome on Linux');
  assert.equal(d(UA.firefoxLinux), 'Firefox on Linux');
  assert.equal(d(UA.chromeIphone), 'Chrome on iPhone');
});

test('describeClient: unknown and empty', () => {
  const d = accessLog.describeClient;
  assert.equal(d('curl/8.5.0'), 'Unknown browser');
  assert.equal(d('python-requests/2.32.3'), 'Unknown browser');
  assert.equal(d('something entirely made up'), 'Unknown browser');
  assert.equal(d(''), '');
  assert.equal(d(undefined), '');
  assert.equal(d(null), '');
  assert.equal(d('   '), '');
  assert.equal(d('Mozilla/5.0 (PlayStation 5) AppleWebKit/605.1.15 (KHTML, like Gecko) Chrome/130.0.0.0'), 'Chrome');
  assert.equal(d('x'.repeat(100000)), 'Unknown browser');
});

test('exportCsv: header, ISO timestamps, newest first', () => {
  const log = make();
  const stored = seed(log);
  const csv = log.exportCsv();
  assert.ok(csv.startsWith('When,Account,Name,Type,What,Site,Device,IP address\r\n'));
  assert.ok(csv.endsWith('\r\n'));
  const rows = parseCsv(csv);
  assert.equal(rows.length, stored.length + 1);
  assert.deepEqual(rows[1], [
    new Date(stored[8].at).toISOString(), 'dsingh', 'Dev Singh', 'sign-out', 'Signed out', '', 'Firefox on Windows', '10.0.0.9',
  ]);
  assert.match(rows[1][0], /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.equal(rows[rows.length - 1][4], 'Signed in');
});

test('exportCsv applies the query filters and ignores paging', () => {
  const log = make({ dedupeMs: 0 });
  for (let i = 0; i < 600; i++) log.record({ user: i % 3 ? 'pat' : 'dsingh', name: 'x', type: 'viewed', what: `Row ${i}` });
  assert.equal(parseCsv(log.exportCsv()).length, 601);
  assert.equal(parseCsv(log.exportCsv({ limit: 10, offset: 5 })).length, 601);
  assert.equal(parseCsv(log.exportCsv({ user: 'dsingh' })).length, 201);
  assert.equal(parseCsv(log.exportCsv({ user: 'dsingh', search: 'row 3' })).length, 1 + log.query({ user: 'dsingh', search: 'row 3' }).total);
  assert.equal(log.exportCsv({ user: 'nobody' }), 'When,Account,Name,Type,What,Site,Device,IP address\r\n');
});

test('exportCsv escapes commas and quotes', () => {
  const log = make();
  log.record({ user: 'pat', name: 'Rivera, Pat', type: 'changed', what: 'Renamed site "HQ" to "Head Office", effective now', site: 'Head Office, North' });
  const csv = log.exportCsv();
  assert.ok(csv.includes('"Rivera, Pat"'));
  assert.ok(csv.includes('"Renamed site ""HQ"" to ""Head Office"", effective now"'));
  assert.ok(csv.includes('"Head Office, North"'));
  const rows = parseCsv(csv);
  assert.equal(rows.length, 2);
  assert.equal(rows[1].length, 8);
  assert.equal(rows[1][2], 'Rivera, Pat');
  assert.equal(rows[1][4], 'Renamed site "HQ" to "Head Office", effective now');
  assert.equal(rows[1][5], 'Head Office, North');
});

test('exportCsv quotes newlines and guards tab/CR cells from older or hand-edited lines', () => {
  // record() strips these, so they can only arrive from the file itself.
  const line = (id, fields) => JSON.stringify({ id, at: START, user: 'pat', name: 'Pat', type: 'changed', what: 'x', site: '', client: '', ip: '', ...fields });
  fs.writeFileSync(logFile(), [
    line('0000000000001-0000', { what: 'Line one\nLine two' }),
    line('0000000000002-0000', { what: 'Windows\r\nending' }),
    line('0000000000003-0000', { what: '\tTabbed' }),
    line('0000000000004-0000', { what: '\rReturned' }),
  ].join('\n') + '\n');
  const rows = parseCsv(make().exportCsv());
  assert.equal(rows.length, 5);
  assert.ok(rows.every((r) => r.length === 8));
  assert.equal(rows[4][4], 'Line one\nLine two');
  assert.equal(rows[3][4], 'Windows\r\nending');
  assert.equal(rows[2][4], "'\tTabbed");
  assert.equal(rows[1][4], "'\rReturned");
});

test('exportCsv guards against spreadsheet formulas', () => {
  const log = make();
  log.record({ user: '=cmd|\' /C calc\'!A0', name: '+1 (555) 0100', type: 'failed-sign-in', what: '=HYPERLINK("http://evil.example","Click")', site: '-2+3', ip: '@SUM(A1:A9)' });
  log.record({ user: 'pat', name: 'Pat', type: 'changed', what: 'Set threshold to =5 (not a formula start)', site: 'A-B' });
  const rows = parseCsv(log.exportCsv());
  const safe = rows[1];
  assert.equal(safe[1], 'pat');
  assert.equal(safe[4], 'Set threshold to =5 (not a formula start)');
  assert.equal(safe[5], 'A-B');
  const risky = rows[2];
  assert.equal(risky[1], '\'=cmd|\' /C calc\'!A0');
  assert.equal(risky[2], "'+1 (555) 0100");
  assert.equal(risky[4], '\'=HYPERLINK("http://evil.example","Click")');
  assert.equal(risky[5], "'-2+3");
  assert.equal(risky[7], "'@SUM(A1:A9)");
  // No data cell in the raw text starts a formula, quoted or not.
  for (const raw of log.exportCsv().split('\r\n').slice(1)) {
    assert.doesNotMatch(raw, /(^|,)"?[=+\-@]/);
  }
});

test('write errors: dataDir pointing at a file does not throw', () => {
  const notADir = path.join(dir, 'plain-file');
  fs.writeFileSync(notADir, 'hello');
  const log = accessLog.create({ dataDir: notADir, now });
  let entry;
  assert.doesNotThrow(() => {
    entry = log.record({ user: 'pat', name: 'Pat', type: 'sign-in', what: 'Signed in', userAgent: UA.chromeMac });
  });
  assert.equal(entry.user, 'pat');
  assert.equal(entry.client, 'Chrome on macOS');
  assert.ok(errors.some((line) => line.includes('[access-log]')));
  assert.doesNotThrow(() => log.record({ user: 'pat', name: 'Pat', type: 'viewed', what: 'Computers list' }));
  // Still answerable from memory for the life of the process.
  assert.equal(log.query().total, 2);
  assert.doesNotThrow(() => log.summary('pat'));
  assert.doesNotThrow(() => log.exportCsv());
  assert.doesNotThrow(() => log.prune());
  assert.equal(fs.readFileSync(notADir, 'utf8'), 'hello');
});

test('write errors: a read-only directory does not throw', { skip: process.getuid && process.getuid() === 0 ? 'root ignores directory permissions' : false }, () => {
  fs.chmodSync(dir, 0o500);
  const log = make();
  assert.doesNotThrow(() => log.record({ user: 'pat', name: 'Pat', type: 'sign-in', what: 'Signed in' }));
  assert.equal(fs.existsSync(logFile()), false);
  assert.ok(errors.some((line) => line.includes('[access-log] write failed')));
  assert.equal(log.query().total, 1);

  // Once the directory is writable again, new entries reach the disk.
  fs.chmodSync(dir, 0o700);
  log.record({ user: 'pat', name: 'Pat', type: 'sign-out', what: 'Signed out' });
  assert.equal(fileLines().length, 1);
});

test('write errors: an unreadable log is not overwritten by prune', { skip: process.getuid && process.getuid() === 0 ? 'root ignores file permissions' : false }, () => {
  const old = JSON.stringify({ id: '0000000000001-0000', at: START - 900 * DAY, user: 'pat', name: 'Pat', type: 'sign-in', what: 'Ancient', site: '', client: '', ip: '' });
  fs.writeFileSync(logFile(), old + '\n', { mode: 0o600 });
  fs.chmodSync(logFile(), 0o000);
  const log = make();
  assert.doesNotThrow(() => log.record({ user: 'pat', name: 'Pat', type: 'sign-in', what: 'Signed in' }));
  assert.equal(log.prune(), 0);
  fs.chmodSync(logFile(), 0o600);
  assert.equal(fileLines()[0], old);
});

test('a missing data directory is created', () => {
  const nested = path.join(dir, 'not', 'yet', 'there');
  const log = accessLog.create({ dataDir: nested, now });
  log.record({ user: 'pat', name: 'Pat', type: 'sign-in', what: 'Signed in' });
  assert.equal(fs.existsSync(path.join(nested, 'access-log.jsonl')), true);
  assert.equal(errors.length, 0);
});

test('a large log loads and queries without trouble', (t) => {
  const COUNT = 100000;   // ~18 MB; kept modest because the temp directory may be small
  const lines = [];
  for (let i = 0; i < COUNT; i++) {
    lines.push(JSON.stringify({
      id: `${String(START + i).padStart(13, '0')}-0000`, at: START + i, user: i % 7 ? 'pat' : 'dsingh', name: 'x',
      type: i % 5 ? 'viewed' : 'downloaded', what: `Computer HQ-MBP-${i}`, site: 'HQ', client: 'Chrome on macOS', ip: '10.0.0.5',
    }));
  }
  try {
    fs.writeFileSync(logFile(), lines.join('\n') + '\n');
  } catch (err) {
    // A full or quota-limited temp directory says nothing about the module.
    if (err.code === 'ENOSPC' || err.code === 'EDQUOT' || err.errno === -122) {
      fs.rmSync(dir, { recursive: true, force: true });   // the hook does not run for a skipped test; don't leave the partial file behind
      return t.skip('temp directory is too small for the large file');
    }
    throw err;
  }
  clock = START + COUNT;
  const log = make();
  const started = Date.now();
  assert.equal(log.query().total, COUNT);
  assert.equal(log.query({ user: 'dsingh', type: 'downloaded', search: 'mbp-1' }).entries.length, 50);
  assert.equal(log.summary('pat').count, COUNT - Math.ceil(COUNT / 7));
  log.record({ user: 'pat', name: 'x', type: 'viewed', what: 'Computers list' });
  assert.equal(log.query({ limit: 1 }).entries[0].what, 'Computers list');
  assert.ok(Date.now() - started < 10000, 'took too long');
});
