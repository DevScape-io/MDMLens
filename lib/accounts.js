'use strict';
// ── Local user accounts and sign-in sessions ─────────────────────────────────
// The account + session store behind sign-in. Administrators create accounts;
// nobody registers themselves. Node built-ins only, one process at a time (the
// files are read once at create() and rewritten whole on every change).
//
//   const accounts = require('./lib/accounts').create({ dataDir, now, sessionMs });
//
// Files, both written atomically (temp file + rename) with mode 0600:
//   <dataDir>/users.json     { v, users: { <username>: record + hash/salt + twoStep }, retired: [username] }
//   <dataDir>/sessions.json  { v, sessions: { <sha256 of token>: { username, createdAt, expiresAt, ip, userAgent } } }
// A file that can't be read is renamed aside (<file>.corrupt-<time>) and the
// store starts empty; the paths set aside are listed in `corruptFiles`.
//
// Account record as callers see it (publicUser — never the hash or salt):
//   { username, name, role: 'owner'|'admin'|'viewer'|'auditor'|'executive', sites: null | string[],
//     status: 'active'|'disabled', mustChangePassword, createdAt, createdBy,
//     lastSignInAt, passwordChangedAt, twoStep, twoStepSince }
//   twoStep is true when two-step sign-in is on for the account. What is behind
//   it stays in the record and is never handed out: the authenticator key (kept
//   readable, as the Jamf client secret is, because codes are worked out from
//   it), the last time-step used, and the recovery codes as scrypt hashes.
//   sites null = every site; owners and auditors are always null. Otherwise
//   (administrators, viewers and executives) a list of Jamf site ids as strings
//   ('-1' = devices with no site).
//
// Roles and what each may do live in ONE place, the CAPABILITIES table below:
//   can(user, capability)            → bool
//   capabilitiesOf(user)             → { <capability>: bool, … } for a page to act on
//   canManage(actor, target, patch)  → { ok: true } | { ok: false, message }
//       May `actor` (a publicUser) create (`target` null), change, reset or
//       delete the account `target`, ending up with patch.role / patch.sites?
//       An owner may do anything. An administrator may not touch or make an
//       owner, and only handles accounts whose sites lie within their own.
//   The store's own create/update/reset/delete do NOT check the actor's role —
//   the caller asks canManage first. They do keep the rules that hold for
//   everyone: nobody deletes or disables themself, and the last active owner
//   stays an active owner.
//
// Everything is synchronous. A refused request throws AccountError, which has
// .code (see below), .status (HTTP 400/401/403/404/409) and a .message that can
// be shown to the person as-is.
//
// Returned by create():
//   hasAnyOwner()                      → bool; false means first-time setup is needed
//                                        (hasAnyAdmin is the same function under its old name)
//   createFirstAdmin({ username, name, password })
//                                      → publicUser of the first OWNER; only while no
//                                        accounts exist (409 after)
//   createUser({ username, name, role, sites }, actor)
//                                      → { user, temporaryPassword }
//   updateUser(username, { name?, role?, sites?, status? }, actor) → publicUser
//   resetPassword(username, actor)     → { user, temporaryPassword }; ends their sessions
//   deleteUser(username, actor)        → publicUser of the removed account; retires the username
//   listUsers()                        → publicUser[] sorted by name
//   getUser(username)                  → publicUser | null
//   verifyLogin(username, password)    → Promise of { ok: true, user } |
//                                        { ok: false, reason: 'unknown'|'disabled'|'expired'|'bad-password' }
//                                        One scrypt whatever the outcome. 'disabled' is only
//                                        reported when the password was right. Starts no
//                                        session and leaves lastSignInAt alone.
//   startSession(username, { ip, userAgent, setUpTwoStep }) → { token, expiresAt }; sets lastSignInAt.
//                                        setUpTwoStep marks a session that began while two-step
//                                        sign-in was required of the account and not yet set up.
//   getSession(token, { touch })       → { user, expiresAt, endsBy, createdAt, mustSetUpTwoStep } | null.
//                                        Ends sessionMs after sign-in, or idleMs() after the last
//                                        touch, whichever is sooner; endsBy says which ('idle'|'limit').
//                                        touch (default true) marks the request as activity.
//                                        mustSetUpTwoStep: the session carries that mark and the
//                                        account still has two-step sign-in off.
//   endSession(token)                  → bool (whether a session was ended)
//   endSessionsFor(username, { exceptToken }) → number ended
//   changeOwnPassword(username, { current, password }, { keepToken })
//                                      → publicUser; clears mustChangePassword and ends the
//                                        account's other sessions
//   beginTwoStep(username)             → { key, uri, expiresAt }: a new authenticator key
//                                        (grouped for typing, and as an otpauth:// address),
//                                        held in memory for 15 minutes; nothing is on yet
//   confirmTwoStep(username, code)     → { user, recoveryCodes }: a right code from the app
//                                        turns two-step sign-in on; the ten recovery codes
//                                        are returned this once
//   checkTwoStep(username, typed)      → { ok: true, method: 'code' } |
//                                        { ok: true, method: 'recovery', recoveryLeft } |
//                                        { ok: false, reason: 'off'|'wrong-code'|'used-code'|'wrong-recovery' }
//                                        A code works once (its time-step is remembered); so
//                                        does a recovery code.
//   turnOffTwoStep(username, { password })   → publicUser; needs the current password
//   newRecoveryCodes(username, { password }) → { user, recoveryCodes }; the old ones stop working
//   resetTwoStep(username)             → { user, wasOn }: removes the key and recovery codes
//                                        (for a lost phone; the caller asks canManage first)
//   twoStepInfo(username)              → { on, since, recoveryLeft }
//   canSeeSite(user, siteId)           → bool (compares String(siteId))
//   siteFilter(user)                   → null (all sites) | Set of site id strings
//   pruneSessions()                    → number of expired or orphaned sessions removed
//   corruptFiles                       → paths of unreadable files set aside at load
//
//   twoStepExpected(user)            → bool: is this one of the accounts (owners and
//       administrators) an owner can require two-step sign-in of?
//
// Module exports: create, AccountError, publicUser, USERNAME_RE, MIN_PASSWORD,
// ROLES, ROLE_NAMES, CAPABILITIES, can, capabilitiesOf, canManage, twoStepExpected,
// canSeeSite, siteFilter.
//
// Error codes: invalid-username, invalid-name, invalid-role, invalid-sites,
// invalid-status, invalid-password, weak-password, username-immutable (400); wrong-password
// (401), wrong-code (401); self, account-disabled (403); not-found (404); username-taken,
// username-retired, last-owner, already-set-up, same-password, two-step-on,
// two-step-off, two-step-not-started (409).

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const twoStepLib = require('./two-step');

// Letters and digits, with single . - _ allowed between them (first.last).
const USERNAME_RE = /^(?=.{2,32}$)[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/;
const MIN_PASSWORD = 12;
const TEMP_PASSWORD_MS = 7 * 24 * 60 * 60 * 1000;   // a temporary password not used within 7 days must be reset
const MAX_PASSWORD = 200;
const MAX_NAME = 80;
const MAX_SITES = 200;
const SITE_ID_RE = /^-?\d{1,10}$/;      // a Jamf site id; '-1' = devices with no site
const FILE_VERSION = 1;
const TWO_STEP_SETUP_MS = 15 * 60 * 1000;           // how long a new authenticator key waits for its first code

// ── Roles ────────────────────────────────────────────────────────────────────
const ROLES = ['owner', 'admin', 'viewer', 'auditor', 'executive'];
const ROLE_NAMES = { owner: 'Owner', admin: 'Administrator', viewer: 'Viewer', auditor: 'Auditor', executive: 'Executive' };
// Roles that can be limited to some sites; the others always see every site.
const SITE_LIMITED_ROLES = ['admin', 'viewer', 'executive'];
// Who may do what. Every signed-in account may change its own password and
// read its own access history. Everything else is a capability below; an
// account without `viewDevices` (the Executive role) reaches nothing but the
// dashboard (server.js refuses every other route for it, by default).
const CAPABILITIES = {
  viewDevices:       ['owner', 'admin', 'viewer', 'auditor'],  // device lists and pages, search, trends, alerts, reports: anything that names a device
  viewDashboard:     ['owner', 'admin', 'viewer', 'auditor', 'executive'],  // the stats dashboard: counts and percentages only, for their sites
  editDashboard:     ['owner', 'admin'],             // choose the dashboard's tiles, for everyone who views it
  configure:         ['owner'],                      // Jamf connection, access mode, display and report defaults, debug dumps, turning an alert off or on for everyone
  readSettings:      ['owner', 'admin', 'auditor'],  // read those settings (never the secrets)
  viewUsers:         ['owner', 'admin', 'auditor'],  // the list of accounts
  manageUsers:       ['owner', 'admin'],             // create, change, reset, delete accounts — within canManage
  seeAlerts:         ['owner', 'admin', 'auditor'],  // "Needs attention" and the decisions made about it
  actOnAlerts:       ['owner', 'admin'],             // acknowledge, dismiss, reopen an alert
  viewAccessHistory: ['owner', 'admin', 'auditor'],  // everyone's access history
  exportLogs:        ['owner', 'auditor'],           // …and its CSV export
  fileVaultDetail:   ['owner', 'admin', 'auditor'],  // the detailed FileVault report (names and email addresses)
};

// The roles "Require two-step sign-in for Owners and Administrators" applies to.
const TWO_STEP_ROLES = ['owner', 'admin'];

const isActive = user => !!user && user.status !== 'disabled';
const twoStepExpected = user => isActive(user) && TWO_STEP_ROLES.includes(user.role);

function can(user, capability) {
  return isActive(user) && Object.hasOwn(CAPABILITIES, capability) && CAPABILITIES[capability].includes(user.role);
}

function capabilitiesOf(user) {
  const out = {};
  for (const k of Object.keys(CAPABILITIES)) out[k] = can(user, k);
  return out;
}

// Is every site in `sites` (null = all) inside what `actor` may see?
function sitesWithin(actor, sites) {
  if (actor.sites === null || actor.sites === undefined) return true;
  return Array.isArray(sites) && sites.length > 0 && Array.isArray(actor.sites)
    && sites.every(s => typeof s === 'string' && actor.sites.includes(s.trim()));
}

function canManage(actor, target, patch = {}) {
  const no = message => ({ ok: false, message });
  if (!can(actor, 'manageUsers')) return no("Your role can't manage accounts.");
  if (actor.role === 'owner') return { ok: true };

  // An administrator from here on.
  const limited = Array.isArray(actor.sites);
  if (target) {
    if (target.role === 'owner') return no('Only an owner can change an owner account.');
    // Auditors watch what administrators do, so administrators can't reset,
    // change or delete them (or sign in as one with a password they reset).
    if (target.role === 'auditor') return no('Only an owner can change an auditor account.');
    if (!sitesWithin(actor, SITE_LIMITED_ROLES.includes(target.role) ? target.sites : null)) {
      return no("This account can see sites outside your own, so you can't change it.");
    }
  }
  const role = patch.role !== undefined ? patch.role : target?.role;
  if (role === 'owner') return no('Only an owner can make an account an owner.');
  if (role === 'auditor') return no('Only an owner can make an account an auditor.');
  // The sites the account would end up with (the store applies the same rule).
  let sites = null;
  if (SITE_LIMITED_ROLES.includes(role)) {
    sites = patch.sites !== undefined ? patch.sites : (target && SITE_LIMITED_ROLES.includes(target.role) ? target.sites : null);
  }
  if (limited && !sitesWithin(actor, sites)) return no('You can only give an account sites that you can see yourself.');
  return { ok: true };
}

const PUBLIC_FIELDS = ['username', 'name', 'role', 'sites', 'status', 'mustChangePassword',
  'createdAt', 'createdBy', 'lastSignInAt', 'passwordChangedAt'];

// Words for temporary passwords: short, easy to read aloud and to type.
const WORDS = (
  'acorn alpine amber anchor anvil apple apron arrow aspen atlas autumn badge badger bagel baker ' +
  'bamboo banjo barley barrel basil basket beacon beaver bench berry birch biscuit blanket blossom ' +
  'bonnet border bottle branch brass bridge bronze brook bucket butter button cabin cactus camel ' +
  'candle canoe canvas canyon carpet carrot castle cedar cellar chalk cherry chimney cider cinder ' +
  'circle citrus clover cobalt comet compass copper coral cottage cotton cradle crayon cricket ' +
  'crystal cushion dairy daisy dancer delta denim desert dinner dolphin domino donkey dragon drawer ' +
  'drummer eagle easel echo elbow ember engine fabric falcon feather fennel ferry fiddle finch ' +
  'flannel flower forest fossil fountain garden garlic gazebo ginger glacier goblet gopher granite ' +
  'gravel guitar hammer hamlet harbor harvest hazel hedge helmet heron hickory hollow honey horizon ' +
  'hornet island ivory jacket jasmine jersey jigsaw journal jungle juniper kayak kennel kettle ' +
  'kitten ladder lagoon lantern laurel lemon lentil lilac linen lizard locket lumber magnet mango ' +
  'maple marble market marsh meadow melon mitten monkey morning mosaic muffin museum mustard napkin ' +
  'nectar needle noodle nutmeg oatmeal ocean olive onion orange orchard orchid otter oyster paddle ' +
  'pancake panda parcel parrot pasture peach pebble pelican pencil pepper pickle pigeon pillow ' +
  'planet plaster plume pocket pollen pony poplar postcard potato prairie pretzel puddle pumpkin ' +
  'puzzle quarry quartz quilt rabbit raccoon radish raft rainbow raven reef ribbon river robin ' +
  'rocket saddle saffron sage sailor salmon sandal satchel saucer scarf shadow shelter shovel ' +
  'silver sketch slipper sparrow spindle spruce squirrel stable starling statue stream summit ' +
  'sunset sweater table tailor teapot temple thimble thistle thunder ticket timber toaster tractor ' +
  'trellis trumpet tulip tundra tunnel turnip turtle twig umbrella valley velvet violet violin ' +
  'wagon walnut walrus weaver whistle willow window winter wizard woodland yarn zebra zipper'
).split(' ');

class AccountError extends Error {
  constructor(code, status, message) {
    super(message);
    this.name = 'AccountError';
    this.code = code;
    this.status = status;
  }
}

function fail(code, status, message) {
  throw new AccountError(code, status, message);
}

// Passwords are hashed with scrypt. New hashes use N=2^15, r=8, p=3 (OWASP's
// recommended strength, at 32 MB each); an account's `kdf` names its parameters.
// Hashes made before 2026-12 have no `kdf` and used Node's defaults (N=2^14,
// r=8, p=1, like the old single admin password); they are re-hashed with the
// current ones at the next successful sign-in. Recovery codes keep the light
// parameters: they are long random codes, not something a person chose.
// PASSWORD_HASH_COST (log2 of N) is a test knob; it is ignored in production.
const LEGACY_KDF = { N: 2 ** 14, r: 8, p: 1 };
function currentKdf() {
  const cost = Number(process.env.PASSWORD_HASH_COST);
  const n = process.env.NODE_ENV !== 'production' && Number.isInteger(cost) && cost >= 10 && cost <= 20 ? cost : 15;
  return { N: 2 ** n, r: 8, p: 3 };
}
const kdfName = k => `scrypt:${Math.log2(k.N)}:${k.r}:${k.p}`;
function kdfOf(u) {
  const m = /^scrypt:(\d{1,2}):(\d{1,2}):(\d{1,2})$/.exec(u && u.kdf || '');
  return m ? { N: 2 ** Number(m[1]), r: Number(m[2]), p: Number(m[3]) } : LEGACY_KDF;
}
const scryptOptions = k => ({ ...k, maxmem: 128 * k.N * k.r * 2 });
function hashPassword(password, salt = crypto.randomBytes(16).toString('hex'), kdf = currentKdf()) {
  const hash = crypto.scryptSync(password, salt, 64, scryptOptions(kdf)).toString('hex');
  return { salt, hash, kdf: kdfName(kdf) };
}
// The same, off the main thread: for sign-in, which anyone can ask for.
function hashPasswordAsync(password, salt, kdf) {
  return new Promise((resolve, reject) => crypto.scrypt(password, salt, 64, scryptOptions(kdf),
    (err, key) => (err ? reject(err) : resolve(key.toString('hex')))));
}

function safeEqual(a, b) {
  const ba = Buffer.from(a), bb = Buffer.from(b);
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function tokenKey(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

// e.g. river-copper-84-lantern
function temporaryPassword() {
  const word = () => WORDS[crypto.randomInt(WORDS.length)];
  return `${word()}-${word()}-${crypto.randomInt(10, 100)}-${word()}`;
}

function publicUser(u) {
  if (!u) return null;
  const out = {};
  for (const k of PUBLIC_FIELDS) out[k] = u[k] ?? null;
  if (Array.isArray(out.sites)) out.sites = [...out.sites];
  out.mustChangePassword = !!u.mustChangePassword;
  // A temporary password stops working this long after it was issued.
  out.mustChangeBy = u.mustChangePassword && Number.isFinite(u.passwordChangedAt) ? u.passwordChangedAt + TEMP_PASSWORD_MS : null;
  // Whether two-step sign-in is on, never what is behind it.
  out.twoStep = !!u.twoStep;
  out.twoStepSince = u.twoStep ? (u.twoStep.since ?? null) : null;
  return out;
}

function cleanUsername(raw) {
  const username = typeof raw === 'string' ? raw.trim() : '';
  if (!USERNAME_RE.test(username)) {
    fail('invalid-username', 400,
      'Usernames are 2 to 32 lowercase letters and digits, starting with a letter. A period, hyphen or underscore may go between them (first.last).');
  }
  return username;
}

function cleanName(raw) {
  const name = typeof raw === 'string' ? raw.trim() : '';
  if (!name) fail('invalid-name', 400, 'Enter a name for this person.');
  if (name.length > MAX_NAME) fail('invalid-name', 400, `Names can be at most ${MAX_NAME} characters.`);
  return name;
}

function cleanRole(raw) {
  if (typeof raw !== 'string' || !ROLES.includes(raw)) fail('invalid-role', 400, 'Choose a role: owner, administrator, viewer, auditor or executive.');
  return raw;
}

// null/undefined = every site. An empty list is refused rather than read as
// "all" or "none": either guess would be a surprise for somebody.
function cleanSites(raw) {
  if (raw === null || raw === undefined) return null;
  if (!Array.isArray(raw)) fail('invalid-sites', 400, 'Sites must be a list of site ids.');
  const sites = [...new Set(raw.map(s => (typeof s === 'string' ? s.trim() : s)))];
  if (sites.some(s => typeof s !== 'string' || !SITE_ID_RE.test(s))) {
    fail('invalid-sites', 400, "One of the chosen sites isn't valid.");
  }
  if (!sites.length) fail('invalid-sites', 400, 'Choose at least one site, or allow all sites.');
  if (sites.length > MAX_SITES) fail('invalid-sites', 400, `Choose at most ${MAX_SITES} sites.`);
  return sites;
}

// Passwords people reach for first once a length is demanded: a well-known
// word padded with digits or repeated, one character over and over, a run along
// the keyboard or the alphabet, or the person's own username or name. `about`
// is whatever is known of the person ({ username, name }).
const COMMON_WORDS = ('password passw0rd p@ssword p@ssw0rd pa55word passwort passcode passphrase qwerty qwertz azerty asdf asdfgh zxcvbn ' +
  'welcome letmein changeme admin administrator root login secret default guest master dragon monkey shadow sunshine ' +
  'princess football baseball soccer superman batman trustno iloveyou starwars summer winter spring autumn ' +
  'mdmlens jamf jamfpro apple macbook iphone ipad computer internet test testing temp temporary abc abcd').split(' ');
const RUNS = ['abcdefghijklmnopqrstuvwxyz', 'qwertyuiop', 'asdfghjkl', 'zxcvbnm', 'qwertzuiop', '0123456789', '1q2w3e4r5t6y7u8i9o0p', '1qaz2wsx3edc4rfv5tgb6yhn'];
const RUN_TEXT = RUNS.map(r => r + r).concat(RUNS.map(r => { const b = [...r].reverse().join(''); return b + b; }));
// Made only of runs along the keyboard, the alphabet or the digits (each three
// or more long), give or take two stray characters: qwertyuiopas, 123456789012.
function isRun(t) {
  if (t.length < 3) return false;
  let stray = 0;
  for (let i = 0; i < t.length;) {
    let n = 0;
    for (const r of RUN_TEXT) { let k = 0; while (i + k < t.length && r.includes(t.slice(i, i + k + 1))) k++; if (k > n) n = k; }
    if (n >= 3) i += n; else { stray++; i++; }
  }
  return stray <= 2;
}

function weakPassword(raw, about = {}) {
  const text = raw.toLowerCase();
  const letters = text.replace(/[^a-z0-9@]/g, '');
  if (new Set(text).size <= 3) return 'it repeats the same few characters';
  // The same short piece over and over (abcabcabcabc, 121212121212).
  for (let n = 1; n <= text.length / 3; n++) {
    if (text.length % n === 0 && text.slice(0, n).repeat(text.length / n) === text) return 'it repeats the same few characters';
  }
  if (isRun(letters)) return 'it is a run of neighbouring keys or letters';
  // What is left once digits, punctuation and runs are taken off both ends and
  // repeats are folded: "Password1234!" → "password", "welcomewelcome" → "welcome".
  let core = text.replace(/^[^a-z@]+|[^a-z]+$/g, '');
  for (const w of COMMON_WORDS) {
    if (!core.includes(w)) continue;
    const rest = core.split(w).join('').replace(/[^a-z]/g, '');
    if (!rest || isRun(rest) || COMMON_WORDS.includes(rest) || rest.length <= 2) return 'it is built on a very common password';
  }
  const own = [about.username, ...(typeof about.name === 'string' ? about.name.split(/\s+/) : []), typeof about.name === 'string' ? about.name.replace(/\s+/g, '') : '']
    .filter(x => typeof x === 'string' && x.length >= 3).map(x => x.toLowerCase());
  for (const w of own) {
    if (!text.includes(w)) continue;
    const rest = text.split(w).join('').replace(/[^a-z]/g, '');
    if (rest.length <= 3 || isRun(rest) || COMMON_WORDS.includes(rest) || own.includes(rest)) return 'it is built on your username or name';
  }
  return null;
}

function cleanPassword(raw, about) {
  if (typeof raw !== 'string' || raw.length < MIN_PASSWORD) {
    fail('invalid-password', 400, `Passwords must be at least ${MIN_PASSWORD} characters.`);
  }
  if (raw.length > MAX_PASSWORD) fail('invalid-password', 400, `Passwords can be at most ${MAX_PASSWORD} characters.`);
  const weak = weakPassword(raw, about);
  if (weak) fail('weak-password', 400, `That password is too easy to guess: ${weak}. A few unrelated words work well.`);
  return raw;
}

// Owners and auditors see every site whatever the record says; an unknown role sees none.
const seesEverySite = user => !SITE_LIMITED_ROLES.includes(user.role) || user.sites === null || user.sites === undefined;

function canSeeSite(user, siteId) {
  if (!isActive(user) || !ROLES.includes(user.role)) return false;
  if (seesEverySite(user)) return true;
  return Array.isArray(user.sites) && user.sites.includes(String(siteId));
}

// No user sees nothing (an empty Set), not everything.
function siteFilter(user) {
  if (!isActive(user) || !ROLES.includes(user.role)) return new Set();
  if (seesEverySite(user)) return null;
  return new Set(Array.isArray(user.sites) ? user.sites : []);
}

// A session ends 8 hours (sessionMs) after sign-in, or sooner after `idleMs()`
// without activity (a function, as the Owner can change it while running;
// null = no idle limit). Activity is any request that isn't marked as the
// page's own background check; it is written to sessions.json at most once a
// minute per session, so a restart forgets at most that minute.
const SEEN_SAVE_MS = 60 * 1000;
function create({ dataDir, now = Date.now, sessionMs = 8 * 60 * 60 * 1000, idleMs = () => null } = {}) {
  if (!dataDir) throw new Error('accounts: dataDir is required');
  const usersFile = path.join(dataDir, 'users.json');
  const sessionsFile = path.join(dataDir, 'sessions.json');
  const corruptFiles = [];
  // Stands in for a real salt when the username is unknown, so that answer
  // takes as long as a wrong password does.
  const dummySalt = crypto.randomBytes(16).toString('hex');

  const isObject = x => !!x && typeof x === 'object' && !Array.isArray(x);

  // Returns the parsed file, or null when it is missing or unusable. An
  // unusable file is moved aside first so the next save can't destroy it; if
  // even that fails we throw rather than carry on and overwrite it.
  function load(file, valid) {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
    try {
      const data = JSON.parse(text);
      if (valid(data)) return data;
    } catch { /* fall through */ }
    const aside = `${file}.corrupt-${now()}`;
    fs.renameSync(file, aside);
    corruptFiles.push(aside);
    console.warn(`[accounts] ${path.basename(file)} could not be read; kept as ${path.basename(aside)} and starting empty`);
    return null;
  }

  function save(file, data) {
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    const fd = fs.openSync(tmp, 'w', 0o600);
    try {
      fs.writeSync(fd, JSON.stringify(data));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  }

  const userData = load(usersFile, d => isObject(d) && isObject(d.users) && Array.isArray(d.retired)
    && Object.values(d.users).every(u => isObject(u) && typeof u.username === 'string'));
  const users = new Map(Object.entries(userData?.users || {}));
  const retired = new Set(userData?.retired || []);

  const sessionData = load(sessionsFile, d => isObject(d) && isObject(d.sessions)
    && Object.values(d.sessions).every(s => isObject(s) && typeof s.username === 'string'));
  const sessions = new Map(Object.entries(sessionData?.sessions || {}));
  // Sessions from before the idle limit existed count as active from now.
  for (const s of sessions.values()) if (!Number.isFinite(s.lastSeenAt)) s.lastSeenAt = now();
  const lastSeenSaved = new Map();             // session key → when its lastSeenAt was last written
  // When a session ends: 8 hours after sign-in, or the idle limit after its last activity.
  function endsAt(s) {
    const idle = idleMs();
    return Number.isFinite(idle) && idle > 0 ? Math.min(s.expiresAt, s.lastSeenAt + idle) : s.expiresAt;
  }

  const saveUsers = () => save(usersFile, {
    v: FILE_VERSION, users: Object.fromEntries(users), retired: [...retired],
  });

  function dropStale() {
    const t = now();
    let n = 0;
    for (const [key, s] of sessions) {
      const u = users.get(s.username);
      if (!(endsAt(s) > t) || !u || u.status !== 'active') { sessions.delete(key); lastSeenSaved.delete(key); n++; }
    }
    return n;
  }

  const saveSessions = () => {
    dropStale();
    save(sessionsFile, { v: FILE_VERSION, sessions: Object.fromEntries(sessions) });
  };

  const find = username => (typeof username === 'string' ? users.get(username.trim().toLowerCase()) : undefined);

  function mustFind(username) {
    const u = find(username);
    if (!u) fail('not-found', 404, 'That account no longer exists.');
    return u;
  }

  const activeOwners = () => [...users.values()].filter(u => u.role === 'owner' && u.status === 'active');
  const isLastActiveOwner = u => u.role === 'owner' && u.status === 'active' && activeOwners().length === 1;
  const limitable = role => SITE_LIMITED_ROLES.includes(role);
  const isSelf = (u, actor) => typeof actor === 'string' && actor.trim().toLowerCase() === u.username;
  // An authenticator key that is being set up waits here, in memory, until a
  // code from the app proves it arrived; only then is it written to the account.
  const twoStepSetups = new Map();        // username → { secret, expiresAt }

  function assertFree(username) {
    if (users.has(username)) fail('username-taken', 409, `The username "${username}" is already in use.`);
    if (retired.has(username)) {
      fail('username-retired', 409,
        `The username "${username}" belonged to a deleted account and can't be used again.`);
    }
  }

  function addUser({ username, name, role, sites, salt, hash, kdf, mustChangePassword, createdBy }) {
    const t = now();
    const u = {
      username, name, role, sites: limitable(role) ? sites : null, status: 'active',
      mustChangePassword, createdAt: t, createdBy: createdBy || null, lastSignInAt: null,
      passwordChangedAt: t, salt, hash, kdf,
    };
    users.set(username, u);
    saveUsers();
    return u;
  }

  function endSessionsFor(username, { exceptToken } = {}) {
    const u = find(username);
    const name = u ? u.username : String(username || '').trim().toLowerCase();
    const keep = exceptToken ? tokenKey(exceptToken) : null;
    let n = 0;
    for (const [key, s] of sessions) {
      if (s.username === name && key !== keep) { sessions.delete(key); n++; }
    }
    if (n) saveSessions();
    return n;
  }

  function hasAnyOwner() {
    return activeOwners().length > 0;
  }

  function createFirstAdmin({ username, name, password } = {}) {
    if (users.size) fail('already-set-up', 409, 'MDMLens has already been set up. Sign in instead.');
    const clean = { username: cleanUsername(username), name: cleanName(name) };
    cleanPassword(password, clean);
    assertFree(clean.username);
    return publicUser(addUser({
      ...clean, role: 'owner', sites: null, ...hashPassword(password),
      mustChangePassword: false, createdBy: null,
    }));
  }

  function createUser({ username, name, role, sites } = {}, actor) {
    const clean = { username: cleanUsername(username), name: cleanName(name), role: cleanRole(role) };
    clean.sites = limitable(clean.role) ? cleanSites(sites) : null;
    assertFree(clean.username);
    const password = temporaryPassword();
    const u = addUser({ ...clean, ...hashPassword(password), mustChangePassword: true, createdBy: actor });
    return { user: publicUser(u), temporaryPassword: password };
  }

  function updateUser(username, patch = {}, actor) {
    const u = mustFind(username);
    if (patch.username !== undefined && patch.username !== u.username) {
      fail('username-immutable', 400, "Usernames can't be changed.");
    }
    // Work everything out first so a refused change leaves the account untouched.
    const name = patch.name !== undefined ? cleanName(patch.name) : u.name;
    const role = patch.role !== undefined ? cleanRole(patch.role) : u.role;
    let status = u.status;
    if (patch.status !== undefined) {
      if (patch.status !== 'active' && patch.status !== 'disabled') {
        fail('invalid-status', 400, 'An account is either active or disabled.');
      }
      status = patch.status;
    }
    let sites = null;
    if (limitable(role)) sites = patch.sites !== undefined ? cleanSites(patch.sites) : (limitable(u.role) ? u.sites : null);

    const disabling = u.status === 'active' && status === 'disabled';
    if (disabling && isSelf(u, actor)) fail('self', 403, "You can't disable your own account.");
    if (isLastActiveOwner(u) && (disabling || role !== 'owner')) {
      fail('last-owner', 409, disabling
        ? "This is the only active owner, so it can't be disabled."
        : 'This is the only active owner, so it has to stay an owner.');
    }

    Object.assign(u, { name, role, sites, status });
    saveUsers();
    if (disabling) endSessionsFor(u.username);
    return publicUser(u);
  }

  function resetPassword(username, _actor) {
    const u = mustFind(username);
    const password = temporaryPassword();
    Object.assign(u, hashPassword(password), { mustChangePassword: true, passwordChangedAt: now() });
    saveUsers();
    endSessionsFor(u.username);
    return { user: publicUser(u), temporaryPassword: password };
  }

  function deleteUser(username, actor) {
    const u = mustFind(username);
    if (isSelf(u, actor)) fail('self', 403, "You can't delete your own account.");
    if (isLastActiveOwner(u)) {
      fail('last-owner', 409, "This is the only active owner, so it can't be deleted.");
    }
    users.delete(u.username);
    twoStepSetups.delete(u.username);
    retired.add(u.username);
    saveUsers();
    endSessionsFor(u.username);
    return publicUser(u);
  }

  function listUsers() {
    return [...users.values()]
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
        || a.username.localeCompare(b.username))
      .map(publicUser);
  }

  function getUser(username) {
    return publicUser(find(username));
  }

  async function verifyLogin(username, password) {
    const u = find(username);
    // Over-long input can't be a real password; hash a stand-in so the reply
    // still costs one scrypt without hashing whatever was sent.
    const typed = typeof password === 'string' && password && password.length <= 1024 ? password : null;
    const stored = u ? u.hash : null;
    const hash = await hashPasswordAsync(typed ?? 'x', u ? u.salt : dummySalt, u ? kdfOf(u) : currentKdf());
    if (!u) return { ok: false, reason: 'unknown' };
    // The account may have changed while the hash was being worked out.
    if (typed === null || users.get(u.username) !== u || u.hash !== stored || !safeEqual(hash, u.hash)) return { ok: false, reason: 'bad-password' };
    // A hash made with older, lighter parameters is replaced now that the password is known.
    const want = currentKdf();
    if (u.kdf !== kdfName(want)) {
      const salt = crypto.randomBytes(16).toString('hex');
      const fresh = await hashPasswordAsync(typed, salt, want);
      if (users.get(u.username) === u && u.hash === stored) {
        Object.assign(u, { salt, hash: fresh, kdf: kdfName(want) });
        saveUsers();
      }
    }
    // Only someone who knows the password learns the account is disabled.
    if (u.status !== 'active') return { ok: false, reason: 'disabled' };
    // Likewise a temporary password that was left unused for too long.
    if (u.mustChangePassword && Number.isFinite(u.passwordChangedAt) && now() - u.passwordChangedAt > TEMP_PASSWORD_MS) return { ok: false, reason: 'expired' };
    return { ok: true, user: publicUser(u) };
  }

  function startSession(username, { ip, userAgent, setUpTwoStep } = {}) {
    const u = mustFind(username);
    if (u.status !== 'active') fail('account-disabled', 403, 'This account has been disabled.');
    const token = crypto.randomBytes(32).toString('hex');
    const createdAt = now();
    const expiresAt = createdAt + sessionMs;
    const session = {
      username: u.username, createdAt, expiresAt, lastSeenAt: createdAt,
      ip: ip ? String(ip).slice(0, 64) : null,
      userAgent: userAgent ? String(userAgent).slice(0, 300) : null,
      ...(setUpTwoStep && !u.twoStep ? { setUpTwoStep: true } : {}),
    };
    sessions.set(tokenKey(token), session);
    lastSeenSaved.set(tokenKey(token), createdAt);
    u.lastSignInAt = createdAt;
    saveUsers();
    saveSessions();
    // expiresAt: when it ends if nothing more happens; until: the 8-hour limit.
    return { token, expiresAt: endsAt(session), until: session.expiresAt };
  }

  // touch: this request is activity (not the page's background check).
  function getSession(token, { touch = true } = {}) {
    if (typeof token !== 'string' || !token) return null;
    const key = tokenKey(token);
    const s = sessions.get(key);
    if (!s) return null;
    const u = users.get(s.username);
    const t = now();
    // Dropped from memory only; the file catches up on the next write.
    if (!(endsAt(s) > t) || !u || u.status !== 'active') { sessions.delete(key); lastSeenSaved.delete(key); return null; }
    if (touch) {
      s.lastSeenAt = t;
      if (!(t - (lastSeenSaved.get(key) || 0) < SEEN_SAVE_MS)) { lastSeenSaved.set(key, t); saveSessions(); }
    }
    const expiresAt = endsAt(s);
    return { user: publicUser(u), expiresAt, endsBy: expiresAt < s.expiresAt ? 'idle' : 'limit', createdAt: s.createdAt, mustSetUpTwoStep: !!s.setUpTwoStep && !u.twoStep };
  }

  function endSession(token) {
    if (typeof token !== 'string' || !token) return false;
    const ended = sessions.delete(tokenKey(token));
    if (ended) saveSessions();
    return ended;
  }

  const passwordMatches = (u, typed) => typeof typed === 'string' && !!typed && typed.length <= 1024
    && safeEqual(hashPassword(typed, u.salt, kdfOf(u)).hash, u.hash);

  function changeOwnPassword(username, { current, password } = {}, { keepToken } = {}) {
    const u = mustFind(username);
    if (u.status !== 'active') fail('account-disabled', 403, 'This account has been disabled.');
    if (!passwordMatches(u, current)) fail('wrong-password', 401, "The current password isn't right.");
    cleanPassword(password, u);
    if (password === current) fail('same-password', 409, 'Choose a password different from the current one.');
    Object.assign(u, hashPassword(password), { mustChangePassword: false, passwordChangedAt: now() });
    saveUsers();
    endSessionsFor(u.username, { exceptToken: keepToken });
    return publicUser(u);
  }

  // ── Two-step sign-in ───────────────────────────────────────────────────────
  function mustBeActive(username) {
    const u = mustFind(username);
    if (u.status !== 'active') fail('account-disabled', 403, 'This account has been disabled.');
    return u;
  }

  // Ten new recovery codes for `u`; only their hashes are kept (one salt for the set).
  function issueRecoveryCodes(u) {
    const codes = twoStepLib.newRecoveryCodes(10);
    const salt = crypto.randomBytes(16).toString('hex');
    u.twoStep.recovery = { salt, hashes: codes.map(c => hashPassword(twoStepLib.cleanRecoveryCode(c), salt, LEGACY_KDF).hash) };
    return codes;
  }

  function beginTwoStep(username) {
    const u = mustBeActive(username);
    if (u.twoStep) fail('two-step-on', 409, 'Two-step sign-in is already on for this account.');
    const secret = twoStepLib.newSecret(), expiresAt = now() + TWO_STEP_SETUP_MS;
    twoStepSetups.set(u.username, { secret, expiresAt });
    return { key: twoStepLib.groupKey(secret), uri: twoStepLib.otpauthUri({ secret, account: u.username }), expiresAt };
  }

  function confirmTwoStep(username, code) {
    const u = mustBeActive(username);
    if (u.twoStep) fail('two-step-on', 409, 'Two-step sign-in is already on for this account.');
    const setup = twoStepSetups.get(u.username);
    if (!setup || !(setup.expiresAt > now())) {
      twoStepSetups.delete(u.username);
      fail('two-step-not-started', 409, 'That key is no longer valid. Start again to get a new one.');
    }
    const step = twoStepLib.verify(setup.secret, code, { now: now() });
    if (step === null) {
      fail('wrong-code', 401, "That code isn't right. Enter the 6-digit code your authenticator app shows for MDMLens now.");
    }
    twoStepSetups.delete(u.username);
    u.twoStep = { secret: setup.secret, since: now(), lastStep: step, recovery: null };
    const recoveryCodes = issueRecoveryCodes(u);
    saveUsers();
    // Sessions that were waiting for this are free to go on.
    let marked = false;
    for (const s of sessions.values()) if (s.username === u.username && s.setUpTwoStep) { delete s.setUpTwoStep; marked = true; }
    if (marked) saveSessions();
    return { user: publicUser(u), recoveryCodes };
  }

  function checkTwoStep(username, typed) {
    const u = find(username);
    if (!u || !u.twoStep) return { ok: false, reason: 'off' };
    const t = u.twoStep;
    if (twoStepLib.looksLikeCode(typed)) {
      const step = twoStepLib.verify(t.secret, typed, { now: now() });
      if (step === null) return { ok: false, reason: 'wrong-code' };
      if (Number.isFinite(t.lastStep) && step <= t.lastStep) return { ok: false, reason: 'used-code' };
      t.lastStep = step;
      saveUsers();
      return { ok: true, method: 'code' };
    }
    const code = twoStepLib.cleanRecoveryCode(typed);
    const hashes = t.recovery?.hashes || [];
    if (!code) return { ok: false, reason: 'wrong-code' };
    if (!hashes.length) return { ok: false, reason: 'wrong-recovery' };
    const { hash } = hashPassword(code, t.recovery.salt, LEGACY_KDF);
    let at = -1;
    hashes.forEach((h, i) => { if (safeEqual(h, hash)) at = i; });
    if (at < 0) return { ok: false, reason: 'wrong-recovery' };
    hashes.splice(at, 1);
    saveUsers();
    return { ok: true, method: 'recovery', recoveryLeft: hashes.length };
  }

  function mustHaveTwoStep(u) {
    if (!u.twoStep) fail('two-step-off', 409, 'Two-step sign-in is not on for this account.');
  }

  function turnOffTwoStep(username, { password } = {}) {
    const u = mustBeActive(username);
    mustHaveTwoStep(u);
    if (!passwordMatches(u, password)) fail('wrong-password', 401, "The password isn't right.");
    delete u.twoStep;
    saveUsers();
    return publicUser(u);
  }

  function newRecoveryCodes(username, { password } = {}) {
    const u = mustBeActive(username);
    mustHaveTwoStep(u);
    if (!passwordMatches(u, password)) fail('wrong-password', 401, "The password isn't right.");
    const recoveryCodes = issueRecoveryCodes(u);
    saveUsers();
    return { user: publicUser(u), recoveryCodes };
  }

  function resetTwoStep(username) {
    const u = mustFind(username);
    const wasOn = !!u.twoStep;
    twoStepSetups.delete(u.username);
    if (wasOn) { delete u.twoStep; saveUsers(); }
    return { user: publicUser(u), wasOn };
  }

  function twoStepInfo(username) {
    const u = find(username);
    if (!u || !u.twoStep) return { on: false, since: null, recoveryLeft: 0 };
    return { on: true, since: u.twoStep.since ?? null, recoveryLeft: u.twoStep.recovery?.hashes?.length || 0 };
  }

  function pruneSessions() {
    const n = dropStale();
    if (n) save(sessionsFile, { v: FILE_VERSION, sessions: Object.fromEntries(sessions) });
    return n;
  }

  return {
    hasAnyOwner, hasAnyAdmin: hasAnyOwner, createFirstAdmin, createUser, updateUser, resetPassword,
    deleteUser, listUsers, getUser, verifyLogin, startSession, getSession, endSession,
    endSessionsFor, changeOwnPassword, canSeeSite, siteFilter, pruneSessions, corruptFiles,
    beginTwoStep, confirmTwoStep, checkTwoStep, turnOffTwoStep, newRecoveryCodes, resetTwoStep, twoStepInfo,
    can, capabilitiesOf, canManage, twoStepExpected,
    USERNAME_RE, MIN_PASSWORD, AccountError, publicUser, ROLES, ROLE_NAMES,
  };
}

module.exports = {
  create, AccountError, publicUser, USERNAME_RE, MIN_PASSWORD,
  ROLES, ROLE_NAMES, CAPABILITIES, can, capabilitiesOf, canManage, twoStepExpected, canSeeSite, siteFilter,
};
