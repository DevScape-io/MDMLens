'use strict';
process.env.PASSWORD_HASH_COST ??= '10';     // quick hashes for tests (ignored in production)
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const accountsLib = require('../lib/accounts');
const twoStep = require('../lib/two-step');
const { AccountError, publicUser, USERNAME_RE, MIN_PASSWORD } = accountsLib;

const HOUR = 60 * 60 * 1000;
const GOOD_PASSWORD = 'correct horse battery';
const LONG_PASSWORD = Array.from({ length: 200 }, (_, i) => 'kzqvmxwpjh'[(i * 7 + (i >> 3)) % 10]).join('');
const TEMP_RE = /^[a-z]{3,9}-[a-z]{3,9}-\d{2}-[a-z]{3,9}$/;

// A store in its own temp dir with a clock the test can move. reopen() gives a
// second store on the same files, as after a restart.
function setup(t, opts = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mdmlens-accounts-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const clock = { t: 1_800_000_000_000 };
  const open = () => accountsLib.create({ dataDir, now: () => clock.t, ...opts });
  return { dataDir, clock, accounts: open(), reopen: open };
}

// As setup(), with a first administrator "root" already in place.
function setupWithAdmin(t, opts) {
  const ctx = setup(t, opts);
  ctx.accounts.createFirstAdmin({ username: 'root', name: 'Root Admin', password: GOOD_PASSWORD });
  return ctx;
}

function refuses(fn, code, status) {
  assert.throws(fn, err => {
    assert.ok(err instanceof AccountError, `expected AccountError, got ${err}`);
    assert.strictEqual(err.code, code);
    assert.strictEqual(err.status, status);
    assert.ok(err.message && !/undefined|\[object/.test(err.message));
    return true;
  });
}

const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));

test('module exports', async () => {
  assert.strictEqual(typeof accountsLib.create, 'function');
  assert.strictEqual(MIN_PASSWORD, 12);
  assert.ok(USERNAME_RE instanceof RegExp);
  const err = new AccountError('x', 400, 'Nope.');
  assert.ok(err instanceof Error);
  assert.deepStrictEqual([err.code, err.status, err.message], ['x', 400, 'Nope.']);
});

test('create() returns the whole contract', async t => {
  const { accounts } = setup(t);
  for (const fn of ['hasAnyOwner', 'can', 'capabilitiesOf', 'canManage', 'hasAnyAdmin', 'createFirstAdmin', 'createUser', 'updateUser',
    'resetPassword', 'deleteUser', 'listUsers', 'getUser', 'verifyLogin', 'startSession', 'getSession',
    'endSession', 'endSessionsFor', 'changeOwnPassword', 'canSeeSite', 'siteFilter', 'pruneSessions',
    'beginTwoStep', 'confirmTwoStep', 'checkTwoStep', 'turnOffTwoStep', 'newRecoveryCodes', 'resetTwoStep', 'twoStepInfo',
    'publicUser']) {
    assert.strictEqual(typeof accounts[fn], 'function', fn);
  }
  assert.strictEqual(accounts.AccountError, AccountError);
  assert.strictEqual(accounts.USERNAME_RE, USERNAME_RE);
  assert.strictEqual(accounts.MIN_PASSWORD, MIN_PASSWORD);
  assert.deepStrictEqual(accounts.corruptFiles, []);
});

test('first-time setup: createFirstAdmin', async t => {
  const { accounts, clock } = setup(t);
  assert.strictEqual(accounts.hasAnyAdmin(), false);
  assert.deepStrictEqual(accounts.listUsers(), []);

  const user = accounts.createFirstAdmin({ username: 'pat', name: '  Pat Example ', password: GOOD_PASSWORD });
  assert.deepStrictEqual(user, {
    username: 'pat', name: 'Pat Example', role: 'owner', sites: null, status: 'active',
    mustChangePassword: false, createdAt: clock.t, createdBy: null, lastSignInAt: null,
    passwordChangedAt: clock.t, mustChangeBy: null, twoStep: false, twoStepSince: null,
  });
  assert.strictEqual(accounts.hasAnyAdmin(), true);
  assert.strictEqual((await accounts.verifyLogin('pat', GOOD_PASSWORD)).ok, true);

  refuses(() => accounts.createFirstAdmin({ username: 'other', name: 'Other', password: GOOD_PASSWORD }),
    'already-set-up', 409);
});

test('createFirstAdmin validates its input', async t => {
  const { accounts } = setup(t);
  refuses(() => accounts.createFirstAdmin({ username: 'Pat', name: 'Pat', password: GOOD_PASSWORD }), 'invalid-username', 400);
  refuses(() => accounts.createFirstAdmin({ username: 'pat', name: ' ', password: GOOD_PASSWORD }), 'invalid-name', 400);
  refuses(() => accounts.createFirstAdmin({ username: 'pat', name: 'Pat', password: 'short' }), 'invalid-password', 400);
  refuses(() => accounts.createFirstAdmin({ username: 'pat', name: 'Pat', password: 'x'.repeat(201) }), 'invalid-password', 400);
  refuses(() => accounts.createFirstAdmin(), 'invalid-username', 400);
  assert.strictEqual(accounts.hasAnyAdmin(), false);
});

test('username rules', async t => {
  const { accounts } = setupWithAdmin(t);
  const bad = ['', 'a', 'A', 'Sam', 'sam smith', '.sam', 'sam.', 'sam..smith', 'sam.-smith', '-sam', 'sam@smith', '1sam', 'sám',
    'a.' + 'b'.repeat(31),
    'a'.repeat(33), null, undefined, 42, {}];
  for (const username of bad) {
    refuses(() => accounts.createUser({ username, name: 'Sam', role: 'viewer' }, 'root'), 'invalid-username', 400);
  }
  for (const username of ['ab', 'sam', 'sam2', 'a1', 'a'.repeat(32), 'sam.smith', 'sam-smith', 'sam_smith', 'a.b', 'sam.j.smith2', 'a.' + 'b'.repeat(30)]) {
    assert.strictEqual(accounts.createUser({ username, name: 'Sam', role: 'viewer' }, 'root').user.username, username);
  }
  refuses(() => accounts.createUser({ username: 'sam', name: 'Another Sam', role: 'viewer' }, 'root'), 'username-taken', 409);
  refuses(() => accounts.createUser({ username: 'root', name: 'Another Root', role: 'admin' }, 'root'), 'username-taken', 409);
});

test('usernames are immutable', async t => {
  const { accounts } = setupWithAdmin(t);
  accounts.createUser({ username: 'sam', name: 'Sam', role: 'viewer' }, 'root');
  refuses(() => accounts.updateUser('sam', { username: 'samuel' }, 'root'), 'username-immutable', 400);
  assert.strictEqual(accounts.updateUser('sam', { username: 'sam', name: 'Samuel' }, 'root').name, 'Samuel');
  assert.strictEqual(accounts.getUser('samuel'), null);
});

test('a deleted username is retired for good, also after a restart', async t => {
  const { accounts, reopen } = setupWithAdmin(t);
  accounts.createUser({ username: 'sam', name: 'Sam', role: 'viewer' }, 'root');
  const removed = accounts.deleteUser('sam', 'root');
  assert.strictEqual(removed.username, 'sam');
  assert.strictEqual(removed.hash, undefined);
  assert.strictEqual(accounts.getUser('sam'), null);
  assert.deepStrictEqual((await accounts.verifyLogin('sam', GOOD_PASSWORD)), { ok: false, reason: 'unknown' });

  refuses(() => accounts.createUser({ username: 'sam', name: 'New Sam', role: 'viewer' }, 'root'), 'username-retired', 409);
  refuses(() => reopen().createUser({ username: 'sam', name: 'New Sam', role: 'viewer' }, 'root'), 'username-retired', 409);
  refuses(() => accounts.deleteUser('sam', 'root'), 'not-found', 404);
});

test('name, role and status validation', async t => {
  const { accounts } = setupWithAdmin(t);
  refuses(() => accounts.createUser({ username: 'sam', name: '   ', role: 'viewer' }, 'root'), 'invalid-name', 400);
  refuses(() => accounts.createUser({ username: 'sam', name: 'x'.repeat(81), role: 'viewer' }, 'root'), 'invalid-name', 400);
  refuses(() => accounts.createUser({ username: 'sam', name: 7, role: 'viewer' }, 'root'), 'invalid-name', 400);
  refuses(() => accounts.createUser({ username: 'sam', name: 'Sam', role: 'superuser' }, 'root'), 'invalid-role', 400);
  refuses(() => accounts.createUser({ username: 'sam', name: 'Sam' }, 'root'), 'invalid-role', 400);
  assert.strictEqual(accounts.getUser('sam'), null);

  const { user } = accounts.createUser({ username: 'sam', name: `  ${'x'.repeat(80)}  `, role: 'viewer' }, 'root');
  assert.strictEqual(user.name.length, 80);
  refuses(() => accounts.updateUser('sam', { name: '' }, 'root'), 'invalid-name', 400);
  refuses(() => accounts.updateUser('sam', { role: 'superuser' }, 'root'), 'invalid-role', 400);
  refuses(() => accounts.updateUser('sam', { status: 'deleted' }, 'root'), 'invalid-status', 400);
  refuses(() => accounts.updateUser('nobody', { name: 'X' }, 'root'), 'not-found', 404);
  // A refused change leaves every field as it was.
  refuses(() => accounts.updateUser('sam', { name: 'Changed', role: 'bogus' }, 'root'), 'invalid-role', 400);
  assert.strictEqual(accounts.getUser('sam').name.length, 80);
});

test('createUser records who created the account', async t => {
  const { accounts, clock } = setupWithAdmin(t);
  clock.t += 5000;
  const { user } = accounts.createUser({ username: 'sam', name: 'Sam', role: 'viewer' }, 'root');
  assert.strictEqual(user.createdBy, 'root');
  assert.strictEqual(user.createdAt, clock.t);
  assert.strictEqual(user.status, 'active');
  assert.strictEqual(user.lastSignInAt, null);
});

test('viewer sites are normalised site ids', async t => {
  const { accounts } = setupWithAdmin(t);
  const mk = (username, sites) => accounts.createUser({ username, name: 'V', role: 'viewer', sites }, 'root').user;

  assert.strictEqual(mk('va', undefined).sites, null);
  assert.strictEqual(mk('vb', null).sites, null);
  assert.deepStrictEqual(mk('vc', [' 3 ', '12', '3', '-1', '12']).sites, ['3', '12', '-1']);
  assert.deepStrictEqual(mk('vd', Array.from({ length: 200 }, (_, i) => String(i))).sites.length, 200);

  let n = 0;
  const bad = [[], 'all', '3', 3, {}, ['Head Office'], ['3', ''], ['3', '  '], [3], ['1.5'], ['--1'], ['-'],
    ['12345678901'], ['3', null], Array.from({ length: 201 }, (_, i) => String(i))];
  for (const sites of bad) {
    refuses(() => accounts.createUser({ username: `bad${n++}`, name: 'V', role: 'viewer', sites }, 'root'), 'invalid-sites', 400);
  }
  refuses(() => accounts.updateUser('va', { sites: ['north'] }, 'root'), 'invalid-sites', 400);
  refuses(() => accounts.updateUser('va', { sites: [] }, 'root'), 'invalid-sites', 400);

  assert.deepStrictEqual(accounts.updateUser('va', { sites: ['7', ' 7', '8'] }, 'root').sites, ['7', '8']);
  assert.strictEqual(accounts.updateUser('va', { sites: null }, 'root').sites, null);
  // Changing something else leaves the site list alone.
  assert.deepStrictEqual(accounts.updateUser('vc', { name: 'Renamed' }, 'root').sites, ['3', '12', '-1']);
});

test('owners and auditors always have sites null; administrators and viewers can be limited', async t => {
  const { accounts } = setupWithAdmin(t);
  assert.strictEqual(accounts.getUser('root').role, 'owner');
  for (const role of ['owner', 'auditor']) {
    const { user } = accounts.createUser({ username: `x${role}`, name: 'Second', role, sites: ['3'] }, 'root');
    assert.strictEqual(user.role, role);
    assert.strictEqual(user.sites, null, role);
    assert.strictEqual(accounts.updateUser(`x${role}`, { sites: ['3', '4'] }, 'root').sites, null, role);
    // Even a site list nobody could use is ignored, not refused.
    assert.strictEqual(accounts.createUser({ username: `y${role}`, name: 'Third', role, sites: [] }, 'root').user.sites, null);
  }
  const adm = accounts.createUser({ username: 'adm', name: 'Site Admin', role: 'admin', sites: ['3', ' 4'] }, 'root').user;
  assert.deepStrictEqual(adm.sites, ['3', '4']);
  assert.strictEqual(accounts.createUser({ username: 'adm2', name: 'All Admin', role: 'admin' }, 'root').user.sites, null);
  refuses(() => accounts.createUser({ username: 'adm3', name: 'X', role: 'admin', sites: [] }, 'root'), 'invalid-sites', 400);
  refuses(() => accounts.createUser({ username: 'adm3', name: 'X', role: 'superuser' }, 'root'), 'invalid-role', 400);
  refuses(() => accounts.createUser({ username: 'adm3', name: 'X', role: ['owner'] }, 'root'), 'invalid-role', 400);

  accounts.createUser({ username: 'sam', name: 'Sam', role: 'viewer', sites: ['3'] }, 'root');
  // Between the two roles that can be limited, the list is kept.
  assert.deepStrictEqual(accounts.updateUser('sam', { role: 'admin' }, 'root').sites, ['3']);
  assert.deepStrictEqual(accounts.updateUser('sam', { role: 'viewer', sites: ['9'] }, 'root').sites, ['9']);
  // To a role that sees everything, it goes — and does not come back by itself.
  assert.strictEqual(accounts.updateUser('sam', { role: 'auditor' }, 'root').sites, null);
  assert.strictEqual(accounts.updateUser('sam', { role: 'auditor', sites: ['9'] }, 'root').sites, null);
  assert.strictEqual(accounts.updateUser('sam', { role: 'viewer' }, 'root').sites, null);
  accounts.updateUser('sam', { role: 'owner' }, 'root');
  assert.deepStrictEqual(accounts.updateUser('sam', { role: 'viewer', sites: ['5'] }, 'root').sites, ['5']);
});

test('can and capabilitiesOf: one table says what each role may do', async () => {
  const { can, capabilitiesOf, CAPABILITIES, ROLES, ROLE_NAMES } = accountsLib;
  assert.deepStrictEqual(ROLES, ['owner', 'admin', 'viewer', 'auditor', 'executive']);
  assert.deepStrictEqual(ROLE_NAMES, { owner: 'Owner', admin: 'Administrator', viewer: 'Viewer', auditor: 'Auditor', executive: 'Executive' });
  const who = role => ({ username: role, role, sites: null, status: 'active' });
  //                    owner  admin  viewer auditor executive
  const matrix = {
    viewDevices:       [true,  true,  true,  true,  false],
    viewDashboard:     [true,  true,  true,  true,  true],
    editDashboard:     [true,  true,  false, false, false],
    configure:         [true,  false, false, false, false],
    readSettings:      [true,  true,  false, true,  false],
    viewUsers:         [true,  true,  false, true,  false],
    manageUsers:       [true,  true,  false, false, false],
    seeAlerts:         [true,  true,  false, true,  false],
    actOnAlerts:       [true,  true,  false, false, false],
    viewAccessHistory: [true,  true,  false, true,  false],
    exportLogs:        [true,  false, false, true,  false],
    fileVaultDetail:   [true,  true,  false, true,  false],
  };
  assert.deepStrictEqual(Object.keys(CAPABILITIES).sort(), Object.keys(matrix).sort());
  for (const [capability, row] of Object.entries(matrix)) {
    ROLES.forEach((role, i) => assert.strictEqual(can(who(role), capability), row[i], `${role} ${capability}`));
  }
  assert.deepStrictEqual(capabilitiesOf(who('viewer')), Object.fromEntries(Object.keys(matrix).map(k => [k, k === 'viewDevices' || k === 'viewDashboard'])));
  // An executive may see the dashboard and nothing else.
  assert.deepStrictEqual(capabilitiesOf(who('executive')), Object.fromEntries(Object.keys(matrix).map(k => [k, k === 'viewDashboard'])));
  assert.strictEqual(capabilitiesOf(who('owner')).configure, true);
  // Nobody, a disabled account, an unknown role or an unknown capability: no.
  for (const capability of Object.keys(matrix)) {
    assert.strictEqual(can(null, capability), false);
    assert.strictEqual(can({ ...who('owner'), status: 'disabled' }, capability), false);
    assert.strictEqual(can(who('root'), capability), false);
    assert.strictEqual(can(who('Owner'), capability), false);
  }
  for (const capability of ['everything', 'constructor', 'toString', '', undefined]) assert.strictEqual(can(who('owner'), capability), false);
  // A site limit doesn't change what a role may do, only where.
  assert.strictEqual(can({ ...who('admin'), sites: ['3'] }, 'manageUsers'), true);
});

test('canManage: who may create, change, reset or delete which account', async () => {
  const { canManage } = accountsLib;
  const u = (role, sites = null, status = 'active') => ({ username: `${role}x`, role, sites, status });
  const yes = (actor, target, patch) => assert.deepStrictEqual(canManage(actor, target, patch), { ok: true }, JSON.stringify([actor, target, patch]));
  const no = (actor, target, patch) => {
    const r = canManage(actor, target, patch);
    assert.strictEqual(r.ok, false, JSON.stringify([actor, target, patch]));
    assert.ok(r.message && !/undefined/.test(r.message));
  };
  const owner = u('owner'), admin = u('admin'), siteAdmin = u('admin', ['1', '2']), viewer = u('viewer'), auditor = u('auditor');

  // Viewers, auditors, nobody and disabled accounts manage no one.
  for (const actor of [viewer, auditor, null, undefined, u('owner', null, 'disabled'), u('admin', null, 'disabled'), u('boss')]) {
    no(actor, null, { role: 'viewer' });
    no(actor, u('viewer', ['1']), { name: 'X' });
    no(actor, u('viewer', ['1']));
  }

  // An owner: anything, owners included.
  for (const role of ['owner', 'admin', 'viewer', 'auditor']) {
    yes(owner, null, { role });
    yes(owner, u(role), { role: 'owner' });
    yes(owner, u('owner'), { role });
    yes(owner, u(role, role === 'admin' || role === 'viewer' ? ['9'] : null), {});
  }

  // An administrator for all sites: administrators and viewers, any sites, but never to or
  // from owner or auditor (auditors watch what administrators do).
  for (const role of ['admin', 'viewer', 'auditor']) {
    no(admin, null, { role: 'auditor' });
    no(admin, u('auditor'), { name: 'X' });
    no(admin, u('auditor'), {});                   // reset or delete
    no(admin, u(role), { role: 'auditor' });
    no(admin, admin, { role: 'auditor' });         // not even themself
  }
  for (const role of ['admin', 'viewer']) {
    yes(admin, null, { role });
    yes(admin, null, { role, sites: ['7'] });
    yes(admin, u(role), { name: 'X' });
    yes(admin, u(role), {});
    yes(admin, u(role), { role: 'viewer', sites: null });
    no(admin, u(role), { role: 'owner' });
  }
  no(admin, null, { role: 'owner' });
  no(admin, u('owner'), { name: 'X' });
  no(admin, u('owner'), { status: 'disabled' });
  no(admin, u('owner'), { role: 'viewer' });
  no(admin, u('owner'), {});                       // reset or delete
  no(admin, u('owner'));
  no(admin, admin, { role: 'owner' });             // not even themself

  // A site-limited administrator: only accounts inside their sites, only sites inside their own.
  yes(siteAdmin, null, { role: 'viewer', sites: ['1'] });
  yes(siteAdmin, null, { role: 'admin', sites: ['2', '1'] });
  yes(siteAdmin, null, { role: 'viewer', sites: [' 1 '] });      // the store trims the same way
  no(siteAdmin, null, { role: 'viewer' });                        // no list = all sites
  no(siteAdmin, null, { role: 'viewer', sites: null });
  no(siteAdmin, null, { role: 'viewer', sites: [] });
  no(siteAdmin, null, { role: 'viewer', sites: ['1', '3'] });
  no(siteAdmin, null, { role: 'viewer', sites: ['-1'] });
  no(siteAdmin, null, { role: 'viewer', sites: '1' });
  no(siteAdmin, null, { role: 'viewer', sites: [1] });
  no(siteAdmin, null, { role: 'viewer', sites: { length: 1, 0: '1', every: () => true } });
  no(siteAdmin, null, { role: 'auditor' });
  no(siteAdmin, null, { role: 'auditor', sites: ['1'] });         // auditors ignore the list
  no(siteAdmin, null, { role: 'owner', sites: ['1'] });
  yes(siteAdmin, u('viewer', ['1']), { name: 'X' });
  yes(siteAdmin, u('viewer', ['1']), {});
  yes(siteAdmin, u('viewer', ['1']), { sites: ['2'] });
  yes(siteAdmin, u('viewer', ['1', '2']), { role: 'admin' });
  yes(siteAdmin, u('admin', ['2']), { status: 'disabled' });
  no(siteAdmin, u('viewer', ['1']), { sites: ['3'] });
  no(siteAdmin, u('viewer', ['1']), { sites: null });
  no(siteAdmin, u('viewer', ['1']), { role: 'auditor' });
  no(siteAdmin, u('viewer', ['1']), { role: 'owner' });
  no(siteAdmin, u('viewer', ['1', '3']), { name: 'X' });          // reaches outside
  no(siteAdmin, u('viewer', ['1', '3']), { sites: ['1'] });       // even to narrow it
  no(siteAdmin, u('viewer', ['3']), {});
  no(siteAdmin, u('viewer'), { name: 'X' });                      // all sites
  no(siteAdmin, u('admin'), {});
  no(siteAdmin, u('auditor'), { name: 'X' });
  no(siteAdmin, u('auditor', ['1']), { name: 'X' });              // a stray list on an auditor means nothing
  no(siteAdmin, u('owner'), {});
  // Themself: nothing wider.
  yes(siteAdmin, siteAdmin, { name: 'X' });
  yes(siteAdmin, siteAdmin, { sites: ['1'] });
  no(siteAdmin, siteAdmin, { sites: null });
  no(siteAdmin, siteAdmin, { sites: ['1', '2', '3'] });
  no(siteAdmin, siteAdmin, { role: 'owner' });
  no(siteAdmin, siteAdmin, { role: 'auditor' });
  // An unknown role is left for the store to refuse as invalid; it is never read as owner.
  no(admin, u('viewer'), { role: 'owner' });
  yes(admin, u('viewer'), { role: 'OWNER' });
});

test('canManage agrees with what the store then does to sites', async t => {
  const { accounts } = setupWithAdmin(t);
  const siteAdmin = accounts.createUser({ username: 'sadm', name: 'Site Admin', role: 'admin', sites: ['1', '2'] }, 'root').user;
  const target = accounts.createUser({ username: 'aud', name: 'Aud', role: 'auditor' }, 'root').user;
  // Changing an auditor into a viewer without a list would leave an all-sites viewer.
  assert.strictEqual(accounts.canManage(siteAdmin, target, { role: 'viewer' }).ok, false);
  assert.strictEqual(accounts.updateUser('aud', { role: 'viewer' }, 'root').sites, null);
  // Changing a limited viewer into an admin keeps the list, which is inside.
  const v = accounts.createUser({ username: 'vv', name: 'V', role: 'viewer', sites: ['2'] }, 'root').user;
  assert.strictEqual(accounts.canManage(siteAdmin, v, { role: 'admin' }).ok, true);
  assert.deepStrictEqual(accounts.updateUser('vv', { role: 'admin' }, 'sadm').sites, ['2']);
});

test('canSeeSite and siteFilter', async t => {
  const { accounts } = setupWithAdmin(t);
  const admin = accounts.getUser('root');
  const auditor = accounts.createUser({ username: 'aud', name: 'Aud', role: 'auditor' }, 'root').user;
  const siteAdmin = accounts.createUser({ username: 'sadm', name: 'Site Admin', role: 'admin', sites: ['3'] }, 'root').user;
  assert.strictEqual(accounts.siteFilter(auditor), null);
  assert.strictEqual(accounts.canSeeSite(auditor, '99'), true);
  assert.deepStrictEqual(accounts.siteFilter(siteAdmin), new Set(['3']));
  assert.strictEqual(accounts.canSeeSite(siteAdmin, '4'), false);
  // A record with a stray list on a role that sees everything, or a role nobody knows.
  assert.strictEqual(accounts.siteFilter({ ...admin, sites: ['3'] }), null);
  assert.deepStrictEqual(accounts.siteFilter({ ...siteAdmin, role: 'superuser', sites: null }), new Set());
  assert.strictEqual(accounts.canSeeSite({ ...siteAdmin, role: 'superuser', sites: null }, '3'), false);
  const all = accounts.createUser({ username: 'all', name: 'All', role: 'viewer' }, 'root').user;
  const some = accounts.createUser({ username: 'some', name: 'Some', role: 'viewer', sites: ['3', '-1'] }, 'root').user;

  assert.strictEqual(accounts.siteFilter(admin), null);
  assert.strictEqual(accounts.siteFilter(all), null);
  assert.deepStrictEqual(accounts.siteFilter(some), new Set(['3', '-1']));
  assert.deepStrictEqual(accounts.siteFilter(null), new Set());

  assert.strictEqual(accounts.canSeeSite(admin, '99'), true);
  assert.strictEqual(accounts.canSeeSite(all, '99'), true);
  assert.strictEqual(accounts.canSeeSite(some, '3'), true);
  assert.strictEqual(accounts.canSeeSite(some, 3), true);
  assert.strictEqual(accounts.canSeeSite(some, -1), true);
  assert.strictEqual(accounts.canSeeSite(some, '4'), false);
  assert.strictEqual(accounts.canSeeSite(some, '33'), false);
  assert.strictEqual(accounts.canSeeSite(null, '3'), false);
  assert.strictEqual(accounts.canSeeSite(undefined, '3'), false);

  const disabled = accounts.updateUser('all', { status: 'disabled' }, 'root');
  assert.strictEqual(accounts.canSeeSite(disabled, '3'), false);
  assert.deepStrictEqual(accounts.siteFilter(disabled), new Set());
});

test('temporary passwords: format, variety and the must-change flow', async t => {
  const { accounts, clock } = setupWithAdmin(t);
  const { user, temporaryPassword } = accounts.createUser({ username: 'sam', name: 'Sam', role: 'viewer' }, 'root');
  assert.match(temporaryPassword, TEMP_RE);
  assert.strictEqual(user.mustChangePassword, true);

  const login = (await accounts.verifyLogin('sam', temporaryPassword));
  assert.strictEqual(login.ok, true);
  assert.strictEqual(login.user.mustChangePassword, true);
  const { token } = accounts.startSession('sam', {});
  assert.strictEqual(accounts.getSession(token).user.mustChangePassword, true);

  clock.t += 1000;
  const changed = accounts.changeOwnPassword('sam', { current: temporaryPassword, password: GOOD_PASSWORD }, { keepToken: token });
  assert.strictEqual(changed.mustChangePassword, false);
  assert.strictEqual(changed.passwordChangedAt, clock.t);
  assert.strictEqual(accounts.getSession(token).user.mustChangePassword, false);
  assert.deepStrictEqual((await accounts.verifyLogin('sam', temporaryPassword)), { ok: false, reason: 'bad-password' });
  assert.strictEqual((await accounts.verifyLogin('sam', GOOD_PASSWORD)).ok, true);

  // Every reset hands out a fresh one.
  const seen = new Set([temporaryPassword]);
  for (let i = 0; i < 8; i++) {
    const r = accounts.resetPassword('sam', 'root');
    assert.match(r.temporaryPassword, TEMP_RE);
    seen.add(r.temporaryPassword);
  }
  assert.ok(seen.size >= 8);
});

test('the temporary-password word list is big enough and clean', async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'accounts.js'), 'utf8');
  const block = src.match(/const WORDS = \(([\s\S]*?)\)\.split\(' '\);/)[1];
  const words = block.replace(/['+\n]/g, ' ').trim().split(/\s+/);
  assert.ok(words.length >= 256, `only ${words.length} words`);
  assert.strictEqual(new Set(words).size, words.length);
  for (const w of words) assert.match(w, /^[a-z]{3,9}$/);
});

test('changeOwnPassword rules', async t => {
  const { accounts } = setupWithAdmin(t);
  const { temporaryPassword } = accounts.createUser({ username: 'sam', name: 'Sam', role: 'viewer' }, 'root');

  refuses(() => accounts.changeOwnPassword('sam', { current: 'not the password', password: GOOD_PASSWORD }), 'wrong-password', 401);
  refuses(() => accounts.changeOwnPassword('sam', { password: GOOD_PASSWORD }), 'wrong-password', 401);
  refuses(() => accounts.changeOwnPassword('sam', { current: temporaryPassword, password: 'elevenchars' }), 'invalid-password', 400);
  refuses(() => accounts.changeOwnPassword('sam', { current: temporaryPassword, password: 'y'.repeat(201) }), 'invalid-password', 400);
  refuses(() => accounts.changeOwnPassword('sam', { current: temporaryPassword, password: temporaryPassword }), 'same-password', 409);
  refuses(() => accounts.changeOwnPassword('nobody', { current: 'x', password: GOOD_PASSWORD }), 'not-found', 404);
  // Still on the temporary password after all those refusals.
  assert.strictEqual(accounts.getUser('sam').mustChangePassword, true);
  assert.strictEqual((await accounts.verifyLogin('sam', temporaryPassword)).ok, true);

  assert.strictEqual(accounts.changeOwnPassword('sam', { current: temporaryPassword, password: 'twelve chars' }).mustChangePassword, false);
  assert.strictEqual(accounts.changeOwnPassword('sam', { current: 'twelve chars', password: LONG_PASSWORD }).username, 'sam');
  refuses(() => accounts.changeOwnPassword('sam', { current: LONG_PASSWORD, password: LONG_PASSWORD }), 'same-password', 409);

  accounts.updateUser('sam', { status: 'disabled' }, 'root');
  refuses(() => accounts.changeOwnPassword('sam', { current: LONG_PASSWORD, password: GOOD_PASSWORD }), 'account-disabled', 403);
});

test('changing your own password ends your other sessions only', async t => {
  const { accounts } = setupWithAdmin(t);
  const here = accounts.startSession('root', {}).token;
  const laptop = accounts.startSession('root', {}).token;
  const phone = accounts.startSession('root', {}).token;
  accounts.createUser({ username: 'sam', name: 'Sam', role: 'viewer' }, 'root');
  const sams = accounts.startSession('sam', {}).token;

  accounts.changeOwnPassword('root', { current: GOOD_PASSWORD, password: 'a brand new password' }, { keepToken: here });
  assert.ok(accounts.getSession(here));
  assert.strictEqual(accounts.getSession(laptop), null);
  assert.strictEqual(accounts.getSession(phone), null);
  assert.ok(accounts.getSession(sams));

  // Without a token to keep, every session goes.
  accounts.changeOwnPassword('root', { current: 'a brand new password', password: GOOD_PASSWORD });
  assert.strictEqual(accounts.getSession(here), null);
});

test('verifyLogin outcomes', async t => {
  const { accounts } = setupWithAdmin(t);
  assert.deepStrictEqual((await accounts.verifyLogin('nobody', GOOD_PASSWORD)), { ok: false, reason: 'unknown' });
  assert.deepStrictEqual((await accounts.verifyLogin(undefined, undefined)), { ok: false, reason: 'unknown' });
  assert.deepStrictEqual((await accounts.verifyLogin('root', 'wrong password!')), { ok: false, reason: 'bad-password' });
  assert.deepStrictEqual((await accounts.verifyLogin('root', '')), { ok: false, reason: 'bad-password' });
  assert.deepStrictEqual((await accounts.verifyLogin('root', null)), { ok: false, reason: 'bad-password' });
  assert.deepStrictEqual((await accounts.verifyLogin('root', 'x'.repeat(5000))), { ok: false, reason: 'bad-password' });

  const ok = (await accounts.verifyLogin('root', GOOD_PASSWORD));
  assert.strictEqual(ok.ok, true);
  assert.strictEqual(ok.user.username, 'root');
  assert.strictEqual(ok.user.hash, undefined);
  assert.strictEqual(ok.user.salt, undefined);
  // People type their username with capitals and stray spaces.
  assert.strictEqual((await accounts.verifyLogin(' Root ', GOOD_PASSWORD)).ok, true);

  // Checking a password is not signing in.
  assert.strictEqual(accounts.getUser('root').lastSignInAt, null);

  const { temporaryPassword } = accounts.createUser({ username: 'sam', name: 'Sam', role: 'viewer' }, 'root');
  accounts.updateUser('sam', { status: 'disabled' }, 'root');
  assert.deepStrictEqual((await accounts.verifyLogin('sam', temporaryPassword)), { ok: false, reason: 'disabled' });
  // The wrong password doesn't reveal that the account is disabled.
  assert.deepStrictEqual((await accounts.verifyLogin('sam', 'wrong password!')), { ok: false, reason: 'bad-password' });
  accounts.updateUser('sam', { status: 'active' }, 'root');
  assert.strictEqual((await accounts.verifyLogin('sam', temporaryPassword)).ok, true);
});

test('verifyLogin does one scrypt whatever the outcome, off the main thread', async t => {
  const { accounts } = setupWithAdmin(t);
  const real = crypto.scrypt, realSync = crypto.scryptSync;
  let calls = 0, syncCalls = 0;
  crypto.scrypt = (...args) => { calls++; return real(...args); };
  crypto.scryptSync = (...args) => { syncCalls++; return realSync(...args); };
  t.after(() => { crypto.scrypt = real; crypto.scryptSync = realSync; });

  for (const [username, password] of [['root', GOOD_PASSWORD], ['root', 'wrong password!'],
    ['nobody', GOOD_PASSWORD], ['root', ''], ['', ''], ['root', 'x'.repeat(5000)]]) {
    calls = 0; syncCalls = 0;
    await accounts.verifyLogin(username, password);
    assert.strictEqual(calls, 1, `${username}/${password.slice(0, 12)}`);
    assert.strictEqual(syncCalls, 0);
  }
});

test('a password hashed with the old, lighter parameters is re-hashed at the next sign-in', async t => {
  const { accounts, dataDir } = setupWithAdmin(t);
  const file = path.join(dataDir, 'users.json');
  // Make root's hash the way versions before 2026-12 did: Node's default scrypt, no kdf.
  const data = readJson(file);
  const salt = crypto.randomBytes(16).toString('hex');
  data.users.root = { ...data.users.root, salt, hash: crypto.scryptSync(GOOD_PASSWORD, salt, 64).toString('hex') };
  delete data.users.root.kdf;
  fs.writeFileSync(file, JSON.stringify(data));
  const again = accountsLib.create({ dataDir });
  assert.deepStrictEqual(await again.verifyLogin('root', 'wrong password!'), { ok: false, reason: 'bad-password' });
  assert.strictEqual(readJson(file).users.root.kdf, undefined, 'a wrong password changes nothing');
  assert.strictEqual((await again.verifyLogin('root', GOOD_PASSWORD)).ok, true);
  const upgraded = readJson(file).users.root;
  assert.match(upgraded.kdf, /^scrypt:\d+:8:3$/);
  assert.notStrictEqual(upgraded.salt, salt);
  assert.strictEqual((await accountsLib.create({ dataDir }).verifyLogin('root', GOOD_PASSWORD)).ok, true);
});

test('last active owner cannot be deleted, disabled or demoted', async t => {
  const { accounts } = setupWithAdmin(t);
  accounts.createUser({ username: 'sam', name: 'Sam', role: 'viewer' }, 'root');

  refuses(() => accounts.deleteUser('root', 'sam'), 'last-owner', 409);
  refuses(() => accounts.updateUser('root', { status: 'disabled' }, 'sam'), 'last-owner', 409);
  refuses(() => accounts.updateUser('root', { role: 'viewer' }, 'sam'), 'last-owner', 409);
  refuses(() => accounts.updateUser('root', { role: 'viewer' }, 'root'), 'last-owner', 409);
  assert.deepStrictEqual([accounts.getUser('root').role, accounts.getUser('root').status], ['owner', 'active']);
  // Other edits to the last owner are fine.
  assert.strictEqual(accounts.updateUser('root', { name: 'Renamed Root', role: 'owner', status: 'active' }, 'root').name, 'Renamed Root');

  // A disabled second owner doesn't count as cover...
  accounts.createUser({ username: 'adm', name: 'Second Owner', role: 'owner' }, 'root');
  accounts.updateUser('adm', { status: 'disabled' }, 'root');
  refuses(() => accounts.deleteUser('root', 'adm'), 'last-owner', 409);
  refuses(() => accounts.updateUser('root', { role: 'viewer' }, 'adm'), 'last-owner', 409);
  // ...and can itself be demoted or deleted, since it isn't an active owner.
  assert.strictEqual(accounts.updateUser('adm', { role: 'viewer' }, 'root').role, 'viewer');
  assert.strictEqual(accounts.deleteUser('adm', 'root').username, 'adm');

  // With a second active owner, the first can go.
  accounts.createUser({ username: 'adm2', name: 'Third Owner', role: 'owner' }, 'root');
  assert.strictEqual(accounts.updateUser('root', { role: 'viewer' }, 'adm2').role, 'viewer');
  refuses(() => accounts.updateUser('adm2', { status: 'disabled' }, 'root'), 'last-owner', 409);
  assert.strictEqual(accounts.hasAnyAdmin(), true);
  assert.strictEqual(accounts.hasAnyOwner(), true);

  // Administrators are no cover for the last owner, however many there are.
  accounts.createUser({ username: 'plain', name: 'Plain Admin', role: 'admin' }, 'adm2');
  refuses(() => accounts.updateUser('adm2', { role: 'admin' }, 'adm2'), 'last-owner', 409);
  refuses(() => accounts.updateUser('adm2', { role: 'auditor' }, 'plain'), 'last-owner', 409);
  refuses(() => accounts.deleteUser('adm2', 'plain'), 'last-owner', 409);
  assert.strictEqual(accounts.deleteUser('plain', 'adm2').username, 'plain');
});

test('you cannot delete or disable yourself', async t => {
  const { accounts } = setupWithAdmin(t);
  accounts.createUser({ username: 'adm', name: 'Second Owner', role: 'owner' }, 'root');

  refuses(() => accounts.deleteUser('root', 'root'), 'self', 403);
  refuses(() => accounts.updateUser('root', { status: 'disabled' }, 'root'), 'self', 403);
  refuses(() => accounts.deleteUser('root', ' Root '), 'self', 403);
  assert.strictEqual(accounts.getUser('root').status, 'active');

  // Someone else may do both.
  assert.strictEqual(accounts.updateUser('root', { status: 'disabled' }, 'adm').status, 'disabled');
  assert.strictEqual(accounts.deleteUser('root', 'adm').username, 'root');
});

test('listUsers sorts by name; getUser returns one or null', async t => {
  const { accounts } = setupWithAdmin(t);
  accounts.createUser({ username: 'u1', name: 'zoe', role: 'viewer' }, 'root');
  accounts.createUser({ username: 'u2', name: 'Adam', role: 'viewer' }, 'root');
  accounts.createUser({ username: 'u4', name: 'Mia', role: 'viewer' }, 'root');
  accounts.createUser({ username: 'u3', name: 'mia', role: 'viewer' }, 'root');
  assert.deepStrictEqual(accounts.listUsers().map(u => u.username), ['u2', 'u3', 'u4', 'root', 'u1']);
  assert.strictEqual(accounts.getUser('u2').name, 'Adam');
  assert.strictEqual(accounts.getUser('nobody'), null);
  assert.strictEqual(accounts.getUser(undefined), null);
});

test('nothing returned to callers carries the hash or salt', async t => {
  const { accounts, dataDir } = setupWithAdmin(t);
  const created = accounts.createUser({ username: 'sam', name: 'Sam', role: 'viewer', sites: ['3'] }, 'root');
  const { token } = accounts.startSession('sam', {});
  const outputs = [
    created, accounts.getUser('sam'), accounts.listUsers(), (await accounts.verifyLogin('sam', created.temporaryPassword)),
    accounts.getSession(token), accounts.updateUser('sam', { name: 'Sammy' }, 'root'),
    accounts.changeOwnPassword('sam', { current: created.temporaryPassword, password: GOOD_PASSWORD }),
    accounts.resetPassword('sam', 'root'), accounts.deleteUser('sam', 'root'),
  ];
  const stored = readJson(path.join(dataDir, 'users.json')).users.root;
  assert.ok(stored.hash && stored.salt);
  const text = JSON.stringify(outputs);
  assert.ok(!/"hash"|"salt"/.test(text));
  assert.ok(!text.includes(stored.hash) && !text.includes(stored.salt));

  assert.deepStrictEqual(Object.keys(publicUser({ ...stored, extra: 1 })).sort(), ['createdAt', 'createdBy',
    'lastSignInAt', 'mustChangeBy', 'mustChangePassword', 'name', 'passwordChangedAt', 'role', 'sites', 'status', 'twoStep', 'twoStepSince', 'username']);
  assert.strictEqual(publicUser(null), null);
  assert.strictEqual(publicUser(undefined), null);

  // Returned objects are copies: changing one doesn't change the account.
  const copy = accounts.getUser('root');
  copy.role = 'viewer';
  assert.strictEqual(accounts.getUser('root').role, 'owner');
});

test('sessions have a fixed lifetime from sign-in', async t => {
  const { accounts, clock } = setupWithAdmin(t);
  const start = clock.t;
  const { token, expiresAt } = accounts.startSession('root', { ip: '10.0.0.5', userAgent: 'TestBrowser/1.0' });
  assert.match(token, /^[0-9a-f]{64}$/);
  assert.strictEqual(expiresAt, start + 8 * HOUR);
  assert.strictEqual(accounts.getUser('root').lastSignInAt, start);

  const s = accounts.getSession(token);
  assert.deepStrictEqual(Object.keys(s).sort(), ['createdAt', 'endsBy', 'expiresAt', 'mustSetUpTwoStep', 'user']);
  assert.strictEqual(s.endsBy, 'limit');
  assert.strictEqual(s.mustSetUpTwoStep, false);
  assert.strictEqual(s.user.username, 'root');
  assert.strictEqual(s.createdAt, start);
  assert.strictEqual(s.expiresAt, expiresAt);

  // Being used doesn't push the expiry back.
  for (const h of [1, 4, 7]) {
    clock.t = start + h * HOUR;
    assert.strictEqual(accounts.getSession(token).expiresAt, expiresAt);
  }
  clock.t = start + 8 * HOUR - 1;
  assert.ok(accounts.getSession(token));
  clock.t = start + 8 * HOUR;
  assert.strictEqual(accounts.getSession(token), null);
  clock.t = start;
  assert.strictEqual(accounts.getSession(token), null, 'an expired session stays gone');
});

test('a session also ends after the idle limit without activity; activity starts it again', async t => {
  let idle = 15 * 60 * 1000;
  const { accounts, clock, dataDir } = setupWithAdmin(t, { idleMs: () => idle });
  const start = clock.t;
  const { token, expiresAt, until } = accounts.startSession('root', {});
  assert.strictEqual(expiresAt, start + idle);
  assert.strictEqual(until, start + 8 * HOUR);
  // Used every 10 minutes, it lasts until the 8-hour limit.
  for (let m = 10; m < 8 * 60; m += 10) {
    clock.t = start + m * 60 * 1000;
    const s = accounts.getSession(token);
    assert.ok(s, `at ${m} minutes`);
    assert.strictEqual(s.expiresAt, Math.min(clock.t + idle, start + 8 * HOUR));
  }
  clock.t = start + 8 * HOUR;
  assert.strictEqual(accounts.getSession(token), null, 'the 8-hour limit still holds');

  // The page's own background check doesn't count as activity.
  const second = accounts.startSession('root', {});
  const t0 = clock.t;
  clock.t = t0 + 10 * 60 * 1000;
  assert.strictEqual(accounts.getSession(second.token, { touch: false }).endsBy, 'idle');
  clock.t = t0 + idle;
  assert.strictEqual(accounts.getSession(second.token, { touch: false }), null);

  // The Owner's change applies to sessions already running; activity survives a restart (to the minute).
  const third = accounts.startSession('root', {});
  const t1 = clock.t;
  clock.t = t1 + 2 * 60 * 1000;
  accounts.getSession(third.token);
  const again = accountsLib.create({ dataDir, now: () => clock.t, idleMs: () => idle });
  clock.t = t1 + 2 * 60 * 1000 + idle - 1;
  assert.ok(again.getSession(third.token, { touch: false }));
  idle = 5 * 60 * 1000;
  assert.strictEqual(again.getSession(third.token, { touch: false }), null);
});

test('sessions from before the idle limit existed count as active from start-up', async t => {
  const { accounts, clock, dataDir } = setupWithAdmin(t);
  const { token } = accounts.startSession('root', {});
  const file = path.join(dataDir, 'sessions.json');
  const data = readJson(file);
  for (const s of Object.values(data.sessions)) delete s.lastSeenAt;
  fs.writeFileSync(file, JSON.stringify(data));
  clock.t += 2 * HOUR;
  const again = accountsLib.create({ dataDir, now: () => clock.t, idleMs: () => 15 * 60 * 1000 });
  assert.ok(again.getSession(token, { touch: false }));
});

test('sessionMs is configurable', async t => {
  const { accounts, clock } = setupWithAdmin(t, { sessionMs: 1000 });
  const { token, expiresAt } = accounts.startSession('root', {});
  assert.strictEqual(expiresAt, clock.t + 1000);
  clock.t += 999;
  assert.ok(accounts.getSession(token));
  clock.t += 1;
  assert.strictEqual(accounts.getSession(token), null);
});

test('getSession and startSession edge cases', async t => {
  const { accounts } = setupWithAdmin(t);
  for (const bad of [undefined, null, '', 'nope', 42, {}]) assert.strictEqual(accounts.getSession(bad), null);
  refuses(() => accounts.startSession('nobody', {}), 'not-found', 404);
  accounts.createUser({ username: 'sam', name: 'Sam', role: 'viewer' }, 'root');
  accounts.updateUser('sam', { status: 'disabled' }, 'root');
  refuses(() => accounts.startSession('sam', {}), 'account-disabled', 403);
  // The second argument is optional.
  assert.ok(accounts.getSession(accounts.startSession('root').token));
});

test('endSession and endSessionsFor', async t => {
  const { accounts } = setupWithAdmin(t);
  accounts.createUser({ username: 'sam', name: 'Sam', role: 'viewer' }, 'root');
  const a = accounts.startSession('root', {}).token;
  const b = accounts.startSession('root', {}).token;
  const c = accounts.startSession('root', {}).token;
  const s = accounts.startSession('sam', {}).token;

  accounts.endSession(a);
  assert.strictEqual(accounts.getSession(a), null);
  assert.ok(accounts.getSession(b));
  accounts.endSession(a);
  accounts.endSession('never issued');
  accounts.endSession(undefined);

  assert.strictEqual(accounts.endSessionsFor('root', { exceptToken: c }), 1);
  assert.strictEqual(accounts.getSession(b), null);
  assert.ok(accounts.getSession(c));
  assert.ok(accounts.getSession(s));
  assert.strictEqual(accounts.endSessionsFor('root'), 1);
  assert.strictEqual(accounts.endSessionsFor('root'), 0);
  assert.strictEqual(accounts.endSessionsFor('nobody'), 0);
  assert.ok(accounts.getSession(s));
});

test('disabling, deleting or resetting a password ends that account\'s sessions at once', async t => {
  const { accounts, reopen } = setupWithAdmin(t);
  const mine = accounts.startSession('root', {}).token;
  const signIn = username => {
    accounts.createUser({ username, name: username, role: 'viewer' }, 'root');
    return [accounts.startSession(username, {}).token, accounts.startSession(username, {}).token];
  };

  const disabled = signIn('dis');
  accounts.updateUser('dis', { status: 'disabled' }, 'root');
  const deleted = signIn('del');
  accounts.deleteUser('del', 'root');
  const reset = signIn('res');
  accounts.resetPassword('res', 'root');
  assert.strictEqual(accounts.getUser('res').mustChangePassword, true);

  for (const store of [accounts, reopen()]) {
    for (const token of [...disabled, ...deleted, ...reset]) assert.strictEqual(store.getSession(token), null);
    assert.ok(store.getSession(mine));
  }
  // Re-enabling doesn't bring the old sessions back.
  accounts.updateUser('dis', { status: 'active' }, 'root');
  for (const token of disabled) assert.strictEqual(accounts.getSession(token), null);

  // Edits that aren't a disable leave sessions alone, and show up in them.
  const kept = signIn('keep')[0];
  accounts.updateUser('keep', { name: 'Kept', sites: ['4'] }, 'root');
  assert.deepStrictEqual(accounts.getSession(kept).user.sites, ['4']);
});

test('accounts and sessions survive a restart', async t => {
  const { accounts, reopen, clock } = setupWithAdmin(t);
  const { temporaryPassword } = accounts.createUser({ username: 'sam', name: 'Sam', role: 'viewer', sites: ['3', '-1'] }, 'root');
  const { token, expiresAt } = accounts.startSession('sam', { ip: '10.0.0.5', userAgent: 'TestBrowser/1.0' });
  const ended = accounts.startSession('sam', {}).token;
  accounts.endSession(ended);

  const again = reopen();
  assert.strictEqual(again.hasAnyAdmin(), true);
  assert.deepStrictEqual(again.listUsers(), accounts.listUsers());
  assert.strictEqual((await again.verifyLogin('sam', temporaryPassword)).ok, true);
  assert.strictEqual((await again.verifyLogin('root', GOOD_PASSWORD)).ok, true);

  const s = again.getSession(token);
  assert.strictEqual(s.user.username, 'sam');
  assert.deepStrictEqual(s.user.sites, ['3', '-1']);
  assert.strictEqual(s.expiresAt, expiresAt);
  assert.strictEqual(again.getSession(ended), null);

  // The lifetime still runs from the original sign-in.
  clock.t = expiresAt;
  assert.strictEqual(reopen().getSession(token), null);
});

test('files on disk: no plaintext tokens or passwords, mode 0600, no temp files left', async t => {
  const { accounts, dataDir } = setupWithAdmin(t);
  const { temporaryPassword } = accounts.createUser({ username: 'sam', name: 'Sam', role: 'viewer' }, 'root');
  const { token } = accounts.startSession('root', { ip: '10.0.0.5', userAgent: 'TestBrowser/1.0' });

  const usersFile = path.join(dataDir, 'users.json');
  const sessionsFile = path.join(dataDir, 'sessions.json');
  const usersText = fs.readFileSync(usersFile, 'utf8');
  const sessionsText = fs.readFileSync(sessionsFile, 'utf8');

  assert.ok(!sessionsText.includes(token));
  assert.ok(!usersText.includes(token));
  const key = crypto.createHash('sha256').update(token).digest('hex');
  assert.deepStrictEqual(Object.keys(JSON.parse(sessionsText).sessions), [key]);
  assert.strictEqual(JSON.parse(sessionsText).sessions[key].username, 'root');

  for (const text of [usersText, sessionsText]) {
    assert.ok(!text.includes(GOOD_PASSWORD));
    assert.ok(!text.includes(temporaryPassword));
  }
  const stored = JSON.parse(usersText);
  assert.notStrictEqual(stored.users.root.salt, stored.users.sam.salt, 'salt is per user');
  assert.match(stored.users.root.hash, /^[0-9a-f]{128}$/);
  assert.deepStrictEqual(stored.retired, []);

  assert.strictEqual(fs.statSync(usersFile).mode & 0o777, 0o600);
  assert.strictEqual(fs.statSync(sessionsFile).mode & 0o777, 0o600);
  assert.deepStrictEqual(fs.readdirSync(dataDir).sort(), ['sessions.json', 'users.json']);
});

test('a data directory that does not exist yet is created on first write', async t => {
  const { dataDir } = setup(t);
  const nested = path.join(dataDir, 'not', 'yet');
  const accounts = accountsLib.create({ dataDir: nested });
  assert.strictEqual(accounts.hasAnyAdmin(), false);
  assert.strictEqual(fs.existsSync(nested), false, 'reading alone writes nothing');
  accounts.createFirstAdmin({ username: 'pat', name: 'Pat', password: GOOD_PASSWORD });
  assert.ok(fs.existsSync(path.join(nested, 'users.json')));
  assert.throws(() => accountsLib.create({}), /dataDir/);
});

test('pruneSessions removes expired sessions and reports how many', async t => {
  const { accounts, clock, dataDir } = setupWithAdmin(t);
  const sessionCount = () => Object.keys(readJson(path.join(dataDir, 'sessions.json')).sessions).length;
  const start = clock.t;
  accounts.startSession('root', {});
  accounts.startSession('root', {});
  clock.t = start + 5 * HOUR;
  const late = accounts.startSession('root', {}).token;
  assert.strictEqual(accounts.pruneSessions(), 0);
  assert.strictEqual(sessionCount(), 3);

  clock.t = start + 9 * HOUR;
  assert.strictEqual(accounts.pruneSessions(), 2);
  assert.strictEqual(sessionCount(), 1);
  assert.strictEqual(accounts.pruneSessions(), 0);
  assert.ok(accounts.getSession(late));

  // Writing a session clears out expired ones along the way.
  clock.t = start + 14 * HOUR;
  accounts.startSession('root', {});
  assert.strictEqual(sessionCount(), 1);
});

test('a corrupt users.json is set aside, not overwritten', async t => {
  const { dataDir, reopen } = setup(t);
  const garbage = '{"v":1,"users":{"root":{"usern';
  fs.writeFileSync(path.join(dataDir, 'users.json'), garbage);
  const warn = t.mock.method(console, 'warn', () => {});

  const accounts = reopen();
  assert.strictEqual(warn.mock.callCount(), 1);
  assert.strictEqual(accounts.hasAnyAdmin(), false);
  assert.deepStrictEqual(accounts.listUsers(), []);
  assert.strictEqual(accounts.corruptFiles.length, 1);
  assert.strictEqual(fs.existsSync(path.join(dataDir, 'users.json')), false);

  const aside = fs.readdirSync(dataDir).filter(f => f.startsWith('users.json.corrupt-'));
  assert.strictEqual(aside.length, 1);
  assert.strictEqual(accounts.corruptFiles[0], path.join(dataDir, aside[0]));
  assert.strictEqual(fs.readFileSync(path.join(dataDir, aside[0]), 'utf8'), garbage);

  // Carrying on writes a fresh file and still leaves the bad one alone.
  accounts.createFirstAdmin({ username: 'pat', name: 'Pat', password: GOOD_PASSWORD });
  assert.strictEqual(readJson(path.join(dataDir, 'users.json')).users.pat.username, 'pat');
  assert.strictEqual(fs.readFileSync(path.join(dataDir, aside[0]), 'utf8'), garbage);
  assert.deepStrictEqual(reopen().corruptFiles, []);
});

test('valid JSON of the wrong shape counts as corrupt', async t => {
  const { dataDir, reopen } = setup(t);
  t.mock.method(console, 'warn', () => {});
  for (const body of ['[]', 'null', '"users"', '{"users":[],"retired":[]}', '{"users":{}}', '{"users":{"a":5},"retired":[]}']) {
    fs.writeFileSync(path.join(dataDir, 'users.json'), body);
    const accounts = reopen();
    assert.strictEqual(accounts.hasAnyAdmin(), false, body);
    assert.strictEqual(accounts.corruptFiles.length, 1, body);
    assert.strictEqual(fs.readFileSync(accounts.corruptFiles[0], 'utf8'), body);
    fs.rmSync(accounts.corruptFiles[0]);
  }
});

test('a corrupt sessions.json signs everyone out but keeps the accounts', async t => {
  const { accounts, dataDir, reopen } = setupWithAdmin(t);
  const { token } = accounts.startSession('root', {});
  fs.writeFileSync(path.join(dataDir, 'sessions.json'), 'not json at all');
  t.mock.method(console, 'warn', () => {});

  const again = reopen();
  assert.strictEqual(again.getSession(token), null);
  assert.strictEqual((await again.verifyLogin('root', GOOD_PASSWORD)).ok, true);
  assert.strictEqual(again.corruptFiles.length, 1);
  assert.match(path.basename(again.corruptFiles[0]), /^sessions\.json\.corrupt-\d+$/);
  assert.strictEqual(fs.readFileSync(again.corruptFiles[0], 'utf8'), 'not json at all');

  const fresh = again.startSession('root', {}).token;
  assert.ok(reopen().getSession(fresh));
});

test('missing files are simply an empty store', async t => {
  const { accounts, dataDir } = setup(t);
  assert.strictEqual(accounts.hasAnyAdmin(), false);
  assert.deepStrictEqual(accounts.listUsers(), []);
  assert.strictEqual(accounts.getSession('anything'), null);
  assert.strictEqual(accounts.pruneSessions(), 0);
  assert.deepStrictEqual(accounts.corruptFiles, []);
  assert.deepStrictEqual(fs.readdirSync(dataDir), []);
});

test('passwords that are easy to guess are refused, whatever their length', async t => {
  const { accounts } = setupWithAdmin(t);
  const { temporaryPassword } = accounts.createUser({ username: 'sam.smith', name: 'Sam Smith', role: 'viewer' }, 'root');
  const tryIt = password => accounts.changeOwnPassword('sam.smith', { current: temporaryPassword, password });
  const weak = ['password1234', 'Password1234!', 'P@ssw0rd2026!', 'passwordpassword', 'welcome12345', 'letmein123456', 'adminadmin12',
    'qwertyuiopas', 'qwerty123456', '123456789012', '1q2w3e4r5t6y', 'abcdefghijkl', 'zyxwvutsrqpo', 'aaaaaaaaaaaa', 'abcabcabcabc',
    '121212121212', 'mdmlens-2026!', 'summer2026summer', 'sam.smith-2026', 'samsmith12345', 'SmithSmith123', 'sam.smith-password'];
  for (const password of weak) refuses(() => tryIt(password), 'weak-password', 400);
  // Refusals leave the temporary password in place.
  assert.strictEqual((await accounts.verifyLogin('sam.smith', temporaryPassword)).ok, true);
  // The first owner is held to the same rule.
  const fresh = setup(t);
  refuses(() => fresh.accounts.createFirstAdmin({ username: 'pat', name: 'Pat', password: 'password12345' }), 'weak-password', 400);
  // Ordinary long passwords pass, including ones that merely contain a common word.
  let current = temporaryPassword;
  for (const password of ['correct horse battery', 'river-copper-84-lantern', 'my password is long', 'Tr0ub4dor&3xyz', 'smith-likes-green-tea', 'opal-fig-thumb-22']) {
    assert.strictEqual(accounts.changeOwnPassword('sam.smith', { current, password }).username, 'sam.smith', password);
    current = password;
  }
});

test('a temporary password stops working 7 days after it was issued', async t => {
  const { accounts, clock } = setupWithAdmin(t);
  const DAY = 24 * 60 * 60 * 1000;
  const made = accounts.createUser({ username: 'sam', name: 'Sam', role: 'viewer' }, 'root');
  assert.strictEqual(made.user.mustChangeBy, clock.t + 7 * DAY);
  clock.t += 7 * DAY;
  assert.strictEqual((await accounts.verifyLogin('sam', made.temporaryPassword)).ok, true);
  clock.t += 1;
  assert.deepStrictEqual((await accounts.verifyLogin('sam', made.temporaryPassword)), { ok: false, reason: 'expired' });
  // Only the right password learns that; a guess is still just wrong.
  assert.deepStrictEqual((await accounts.verifyLogin('sam', 'not-the-password')), { ok: false, reason: 'bad-password' });
  // A reset issues a new one, good for another 7 days.
  const again = accounts.resetPassword('sam', 'root');
  assert.strictEqual(again.user.mustChangeBy, clock.t + 7 * DAY);
  assert.strictEqual((await accounts.verifyLogin('sam', again.temporaryPassword)).ok, true);
  // A password the person chose never expires.
  accounts.changeOwnPassword('sam', { current: again.temporaryPassword, password: GOOD_PASSWORD });
  assert.strictEqual(accounts.getUser('sam').mustChangeBy, null);
  clock.t += 400 * DAY;
  assert.strictEqual((await accounts.verifyLogin('sam', GOOD_PASSWORD)).ok, true);
});

// ── Two-step sign-in ─────────────────────────────────────────────────────────
const STEP = 30 * 1000;
const RECOVERY_RE = /^[a-hjkmnp-z2-9]{5}-[a-hjkmnp-z2-9]{5}$/;
const keyOf = begun => begun.key.replace(/ /g, '');
// Turns two-step sign-in on for `username`; answers with the key and the recovery codes.
function enrol(ctx, username) {
  const begun = ctx.accounts.beginTwoStep(username);
  const secret = keyOf(begun);
  const done = ctx.accounts.confirmTwoStep(username, twoStep.codeAt(secret, ctx.clock.t));
  return { secret, recoveryCodes: done.recoveryCodes, user: done.user };
}

test('two-step: off until a code from the app confirms the key', async t => {
  const ctx = setupWithAdmin(t), { accounts, clock, dataDir } = ctx;
  assert.deepStrictEqual(accounts.twoStepInfo('root'), { on: false, since: null, recoveryLeft: 0 });
  assert.deepStrictEqual(accounts.checkTwoStep('root', '123456'), { ok: false, reason: 'off' });
  refuses(() => accounts.confirmTwoStep('root', '123456'), 'two-step-not-started', 409);

  const begun = accounts.beginTwoStep('root');
  assert.match(begun.key, /^([A-Z2-7]{4} ){7}[A-Z2-7]{4}$/);
  assert.strictEqual(begun.uri, `otpauth://totp/MDMLens:root?secret=${keyOf(begun)}&issuer=MDMLens`);
  assert.strictEqual(begun.expiresAt, clock.t + 15 * 60 * 1000);
  // Nothing is on, and nothing is on disk, until the code is confirmed.
  assert.strictEqual(accounts.getUser('root').twoStep, false);
  assert.ok(!fs.readFileSync(path.join(dataDir, 'users.json'), 'utf8').includes(keyOf(begun)));
  assert.strictEqual(ctx.reopen().getUser('root').twoStep, false);

  const wrong = twoStep.codeAt(keyOf(begun), clock.t + 10 * STEP);
  refuses(() => accounts.confirmTwoStep('root', wrong), 'wrong-code', 401);
  refuses(() => accounts.confirmTwoStep('root', ''), 'wrong-code', 401);
  refuses(() => accounts.confirmTwoStep('root', null), 'wrong-code', 401);
  assert.strictEqual(accounts.getUser('root').twoStep, false);

  // Starting again replaces the key: a code from the first one no longer confirms.
  const again = accounts.beginTwoStep('root');
  assert.notStrictEqual(again.key, begun.key);
  refuses(() => accounts.confirmTwoStep('root', twoStep.codeAt(keyOf(begun), clock.t)), 'wrong-code', 401);

  const done = accounts.confirmTwoStep('root', twoStep.codeAt(keyOf(again), clock.t));
  assert.strictEqual(done.user.twoStep, true);
  assert.strictEqual(done.user.twoStepSince, clock.t);
  assert.strictEqual(done.recoveryCodes.length, 10);
  assert.strictEqual(new Set(done.recoveryCodes).size, 10);
  for (const c of done.recoveryCodes) assert.match(c, RECOVERY_RE);
  assert.deepStrictEqual(accounts.twoStepInfo('root'), { on: true, since: clock.t, recoveryLeft: 10 });
  refuses(() => accounts.beginTwoStep('root'), 'two-step-on', 409);
  refuses(() => accounts.confirmTwoStep('root', twoStep.codeAt(keyOf(again), clock.t + STEP)), 'two-step-on', 409);
  refuses(() => accounts.beginTwoStep('nobody'), 'not-found', 404);
});

test('two-step: a key that waits longer than 15 minutes has to be started again', async t => {
  const { accounts, clock } = setupWithAdmin(t);
  const begun = accounts.beginTwoStep('root');
  clock.t += 15 * 60 * 1000;
  refuses(() => accounts.confirmTwoStep('root', twoStep.codeAt(keyOf(begun), clock.t)), 'two-step-not-started', 409);
  assert.strictEqual(accounts.getUser('root').twoStep, false);
  const again = accounts.beginTwoStep('root');
  clock.t += 15 * 60 * 1000 - 1;
  assert.strictEqual(accounts.confirmTwoStep('root', twoStep.codeAt(keyOf(again), clock.t)).user.twoStep, true);
});

test('two-step: what is stored — the key in the 0600 account file, recovery codes only as hashes', async t => {
  const ctx = setupWithAdmin(t), { accounts, dataDir } = ctx;
  const { secret, recoveryCodes } = enrol(ctx, 'root');
  const file = path.join(dataDir, 'users.json');
  if (process.platform !== 'win32') assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
  const text = fs.readFileSync(file, 'utf8'), stored = JSON.parse(text).users.root.twoStep;
  assert.strictEqual(stored.secret, secret);
  assert.strictEqual(stored.recovery.hashes.length, 10);
  for (const hash of stored.recovery.hashes) assert.match(hash, /^[0-9a-f]{128}$/);
  for (const c of recoveryCodes) assert.ok(!text.includes(c) && !text.includes(c.replace('-', '')), 'a recovery code is readable on disk');

  // Nothing handed to callers afterwards carries the key, the hashes or a recovery code.
  const { token } = accounts.startSession('root', {});
  const outputs = JSON.stringify([accounts.getUser('root'), accounts.listUsers(), accounts.getSession(token), accounts.twoStepInfo('root'),
    (await accounts.verifyLogin('root', GOOD_PASSWORD)), accounts.updateUser('root', { name: 'Root' }, 'root'),
    accounts.checkTwoStep('root', '000000'), accounts.checkTwoStep('root', recoveryCodes[0])]);
  assert.ok(!outputs.includes(secret) && !/"secret"|"hashes"|"lastStep"/.test(outputs));
  for (const c of recoveryCodes) assert.ok(!outputs.includes(c));
  assert.deepStrictEqual(Object.keys(publicUser(readJson(file).users.root)).filter(k => /two/i.test(k)), ['twoStep', 'twoStepSince']);
  assert.strictEqual(publicUser(readJson(file).users.root).twoStep, true);
});

test('two-step: a code works once, with the previous and next ones accepted', async t => {
  const ctx = setupWithAdmin(t), { accounts, clock } = ctx;
  const { secret } = enrol(ctx, 'root');
  const at = n => twoStep.codeAt(secret, clock.t + n * STEP);
  // The code that confirmed the key can't also sign in.
  assert.deepStrictEqual(accounts.checkTwoStep('root', at(0)), { ok: false, reason: 'used-code' });
  assert.deepStrictEqual(accounts.checkTwoStep('root', at(-1)), { ok: false, reason: 'used-code' });
  assert.deepStrictEqual(accounts.checkTwoStep('root', at(5)), { ok: false, reason: 'wrong-code' });
  assert.deepStrictEqual(accounts.checkTwoStep('root', 'abcdef'), { ok: false, reason: 'wrong-code' });
  assert.deepStrictEqual(accounts.checkTwoStep('root', undefined), { ok: false, reason: 'wrong-code' });

  clock.t += STEP;
  const code = at(0);
  assert.deepStrictEqual(accounts.checkTwoStep('root', `${code.slice(0, 3)} ${code.slice(3)}`), { ok: true, method: 'code' });
  assert.deepStrictEqual(accounts.checkTwoStep('root', code), { ok: false, reason: 'used-code' });
  // The next step's code (a phone whose clock runs ahead) is fine; after it, the current one is spent too.
  clock.t += STEP;
  assert.deepStrictEqual(accounts.checkTwoStep('root', at(1)), { ok: true, method: 'code' });
  assert.deepStrictEqual(accounts.checkTwoStep('root', at(0)), { ok: false, reason: 'used-code' });
  clock.t += 3 * STEP;
  assert.deepStrictEqual(accounts.checkTwoStep('root', at(-1)), { ok: true, method: 'code' });
  assert.deepStrictEqual(accounts.checkTwoStep('root', at(-2)), { ok: false, reason: 'wrong-code' });

  // The used step survives a restart.
  const reopened = ctx.reopen();
  assert.deepStrictEqual(reopened.checkTwoStep('root', at(-1)), { ok: false, reason: 'used-code' });
  assert.deepStrictEqual(reopened.checkTwoStep('root', at(0)), { ok: true, method: 'code' });
});

test('two-step: each recovery code works once', async t => {
  const ctx = setupWithAdmin(t), { accounts } = ctx;
  const { recoveryCodes } = enrol(ctx, 'root');
  assert.deepStrictEqual(accounts.checkTwoStep('root', recoveryCodes[3]), { ok: true, method: 'recovery', recoveryLeft: 9 });
  assert.deepStrictEqual(accounts.checkTwoStep('root', recoveryCodes[3]), { ok: false, reason: 'wrong-recovery' });
  assert.deepStrictEqual(accounts.checkTwoStep('root', ` ${recoveryCodes[0].toUpperCase().replace('-', ' ')} `), { ok: true, method: 'recovery', recoveryLeft: 8 });
  assert.deepStrictEqual(accounts.checkTwoStep('root', 'abcde-fghjk'), { ok: false, reason: 'wrong-recovery' });
  assert.deepStrictEqual(accounts.checkTwoStep('root', 'not a code at all'), { ok: false, reason: 'wrong-code' });
  assert.deepStrictEqual(accounts.twoStepInfo('root').recoveryLeft, 8);
  // Used codes stay used after a restart, and the rest keep working until none are left.
  const reopened = ctx.reopen();
  assert.deepStrictEqual(reopened.checkTwoStep('root', recoveryCodes[0]), { ok: false, reason: 'wrong-recovery' });
  const rest = recoveryCodes.filter((_, i) => i !== 0 && i !== 3);
  rest.forEach((c, i) => assert.deepStrictEqual(reopened.checkTwoStep('root', c), { ok: true, method: 'recovery', recoveryLeft: 7 - i }));
  assert.deepStrictEqual(reopened.checkTwoStep('root', recoveryCodes[1]), { ok: false, reason: 'wrong-recovery' });
  assert.strictEqual(reopened.twoStepInfo('root').recoveryLeft, 0);
  // Somebody else's codes are no use.
  ctx.accounts.createUser({ username: 'sam', name: 'Sam', role: 'viewer' }, 'root');
  assert.deepStrictEqual(ctx.accounts.checkTwoStep('sam', recoveryCodes[5]), { ok: false, reason: 'off' });
});

test('two-step: new recovery codes and turning it off need the current password', async t => {
  const ctx = setupWithAdmin(t), { accounts, clock, dataDir } = ctx;
  refuses(() => accounts.turnOffTwoStep('root', { password: GOOD_PASSWORD }), 'two-step-off', 409);
  refuses(() => accounts.newRecoveryCodes('root', { password: GOOD_PASSWORD }), 'two-step-off', 409);
  const { secret, recoveryCodes } = enrol(ctx, 'root');

  for (const password of ['not-the-password', '', undefined, null, 'x'.repeat(2000)]) {
    refuses(() => accounts.newRecoveryCodes('root', { password }), 'wrong-password', 401);
    refuses(() => accounts.turnOffTwoStep('root', { password }), 'wrong-password', 401);
  }
  refuses(() => accounts.turnOffTwoStep('root'), 'wrong-password', 401);
  assert.strictEqual(accounts.twoStepInfo('root').recoveryLeft, 10);

  const fresh = accounts.newRecoveryCodes('root', { password: GOOD_PASSWORD });
  assert.strictEqual(fresh.recoveryCodes.length, 10);
  assert.strictEqual(fresh.user.twoStep, true);
  assert.ok(fresh.recoveryCodes.every(c => !recoveryCodes.includes(c)));
  assert.deepStrictEqual(accounts.checkTwoStep('root', recoveryCodes[0]), { ok: false, reason: 'wrong-recovery' });
  assert.strictEqual(accounts.checkTwoStep('root', fresh.recoveryCodes[0]).ok, true);
  // The authenticator key is unchanged by new recovery codes.
  clock.t += STEP;
  assert.strictEqual(accounts.checkTwoStep('root', twoStep.codeAt(secret, clock.t)).ok, true);

  const off = accounts.turnOffTwoStep('root', { password: GOOD_PASSWORD });
  assert.strictEqual(off.twoStep, false);
  assert.strictEqual(off.twoStepSince, null);
  assert.ok(!fs.readFileSync(path.join(dataDir, 'users.json'), 'utf8').includes(secret));
  assert.strictEqual(readJson(path.join(dataDir, 'users.json')).users.root.twoStep, undefined);
  clock.t += STEP;
  assert.deepStrictEqual(accounts.checkTwoStep('root', twoStep.codeAt(secret, clock.t)), { ok: false, reason: 'off' });
  assert.deepStrictEqual(accounts.checkTwoStep('root', fresh.recoveryCodes[1]), { ok: false, reason: 'off' });
  // Turning it on again gives a different key.
  assert.notStrictEqual(enrol(ctx, 'root').secret, secret);
});

test('two-step: a reset removes the key and the recovery codes, and a key that was being set up', async t => {
  const ctx = setupWithAdmin(t), { accounts, clock, dataDir } = ctx;
  accounts.createUser({ username: 'sam', name: 'Sam', role: 'admin' }, 'root');
  assert.deepStrictEqual(accounts.resetTwoStep('sam').wasOn, false);
  refuses(() => accounts.resetTwoStep('nobody'), 'not-found', 404);

  const { secret, recoveryCodes } = enrol(ctx, 'sam');
  assert.strictEqual(accounts.listUsers().find(u => u.username === 'sam').twoStep, true);
  assert.strictEqual(accounts.listUsers().find(u => u.username === 'root').twoStep, false);
  const reset = accounts.resetTwoStep('sam');
  assert.strictEqual(reset.wasOn, true);
  assert.strictEqual(reset.user.twoStep, false);
  assert.ok(!fs.readFileSync(path.join(dataDir, 'users.json'), 'utf8').includes(secret));
  clock.t += STEP;
  assert.deepStrictEqual(accounts.checkTwoStep('sam', twoStep.codeAt(secret, clock.t)), { ok: false, reason: 'off' });
  assert.deepStrictEqual(accounts.checkTwoStep('sam', recoveryCodes[0]), { ok: false, reason: 'off' });
  assert.strictEqual(ctx.reopen().getUser('sam').twoStep, false);

  const begun = accounts.beginTwoStep('sam');
  accounts.resetTwoStep('sam');
  refuses(() => accounts.confirmTwoStep('sam', twoStep.codeAt(keyOf(begun), clock.t)), 'two-step-not-started', 409);
});

test('two-step: stays with the account through a password reset, and goes with a disabled or deleted one', async t => {
  const ctx = setupWithAdmin(t), { accounts, clock } = ctx;
  accounts.createUser({ username: 'sam', name: 'Sam', role: 'viewer' }, 'root');
  const { secret } = enrol(ctx, 'sam');
  accounts.resetPassword('sam', 'root');
  assert.strictEqual(accounts.getUser('sam').twoStep, true);
  clock.t += STEP;
  assert.strictEqual(accounts.checkTwoStep('sam', twoStep.codeAt(secret, clock.t)).ok, true);

  accounts.updateUser('sam', { status: 'disabled' }, 'root');
  refuses(() => accounts.turnOffTwoStep('sam', { password: 'x' }), 'account-disabled', 403);
  refuses(() => accounts.newRecoveryCodes('sam', { password: 'x' }), 'account-disabled', 403);
  accounts.createUser({ username: 'kim', name: 'Kim', role: 'viewer' }, 'root');
  accounts.updateUser('kim', { status: 'disabled' }, 'root');
  refuses(() => accounts.beginTwoStep('kim'), 'account-disabled', 403);

  accounts.deleteUser('sam', 'root');
  assert.deepStrictEqual(accounts.checkTwoStep('sam', twoStep.codeAt(secret, clock.t + STEP)), { ok: false, reason: 'off' });
  assert.deepStrictEqual(accounts.twoStepInfo('sam'), { on: false, since: null, recoveryLeft: 0 });
});

test('two-step: starting accounts over leaves no two-step behind', async t => {
  const ctx = setup(t), { accounts, dataDir } = ctx;
  accounts.createFirstAdmin({ username: 'admin', name: 'Owner', password: GOOD_PASSWORD });
  enrol(ctx, 'admin');
  assert.strictEqual(accounts.getUser('admin').twoStep, true);
  // SETUP.md "Locked out": remove users.json and sessions.json, then create the first owner again.
  fs.rmSync(path.join(dataDir, 'users.json'));
  fs.rmSync(path.join(dataDir, 'sessions.json'), { force: true });
  const fresh = ctx.reopen();
  const again = fresh.createFirstAdmin({ username: 'admin', name: 'Owner', password: GOOD_PASSWORD });
  assert.strictEqual(again.twoStep, false);
  assert.deepStrictEqual(fresh.twoStepInfo('admin'), { on: false, since: null, recoveryLeft: 0 });
  assert.strictEqual((await fresh.verifyLogin('admin', GOOD_PASSWORD)).ok, true);
});

test('two-step: who it can be required of', async () => {
  const { twoStepExpected } = accountsLib;
  const as = (role, status = 'active') => ({ username: 'x', role, status });
  assert.deepStrictEqual(['owner', 'admin', 'viewer', 'auditor'].map(r => twoStepExpected(as(r))), [true, true, false, false]);
  assert.strictEqual(twoStepExpected(as('owner', 'disabled')), false);
  assert.strictEqual(twoStepExpected(as('nonsense')), false);
  assert.strictEqual(twoStepExpected(null), false);
  // An obligation, not a permission: it is not handed to the page among the capabilities.
  assert.ok(!Object.keys(accountsLib.capabilitiesOf(as('owner'))).some(k => /two/i.test(k)));
});

test('two-step: a session marked at sign-in owes the set-up until the key is confirmed', async t => {
  const ctx = setupWithAdmin(t), { accounts, clock, dataDir } = ctx;
  const earlier = accounts.startSession('root', {});
  const marked = accounts.startSession('root', { setUpTwoStep: true });
  const other = accounts.startSession('root', { setUpTwoStep: true });
  assert.strictEqual(accounts.getSession(earlier.token).mustSetUpTwoStep, false);
  assert.strictEqual(accounts.getSession(marked.token).mustSetUpTwoStep, true);
  // The mark survives a restart.
  assert.strictEqual(ctx.reopen().getSession(marked.token).mustSetUpTwoStep, true);

  const { secret } = enrol(ctx, 'root');
  for (const s of [earlier, marked, other]) assert.strictEqual(accounts.getSession(s.token).mustSetUpTwoStep, false);
  assert.ok(!fs.readFileSync(path.join(dataDir, 'sessions.json'), 'utf8').includes('setUpTwoStep'));
  // Turned off later, the sessions that were let through stay through…
  accounts.turnOffTwoStep('root', { password: GOOD_PASSWORD });
  assert.strictEqual(accounts.getSession(marked.token).mustSetUpTwoStep, false);
  // …and an account that already has it on is never marked.
  enrol(ctx, 'root');
  clock.t += STEP;
  assert.strictEqual(accounts.getSession(accounts.startSession('root', { setUpTwoStep: true }).token).mustSetUpTwoStep, false);
  assert.ok(secret);
});
