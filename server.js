'use strict';

/**
 * MDMLens — Jamf Pro fleet dashboard
 * Local proxy server. Listens on 127.0.0.1 only.
 *
 * Jamf access uses a single, admin-managed OAuth API client (client
 * credentials grant). Every dashboard user shares it; the client secret never
 * leaves the server.
 *
 * Everything is behind sign-in with local accounts (lib/accounts.js) that each
 * have a role — owner, administrator, viewer or auditor; what a role may do is
 * the CAPABILITIES table there. Administrators and viewers can be limited to
 * sites, and access is recorded (lib/access-log.js). The notes in brackets
 * below say who may use a route.
 *
 * Endpoints:
 *   GET    /api/status          – configured? signed in? (signed out: sign-in screen fields only)
 *   GET    /api/admin/config    – current Jamf settings (secret redacted) [owner, administrator, auditor]
 *   PUT    /api/admin/config    – verify + save Jamf URL / client ID / secret [owner]
 *   DELETE /api/admin/config    – remove the Jamf settings [owner]
 *   GET    /api/history         – daily counts per site, for trends
 *   PUT    /api/admin/display   – org name, report author, patching policy, tracked apps (only the fields sent change) [owner]
 *   GET    /api/computers       – fetch all computers (paginated)
 *   GET    /api/computers/:id   – one computer's inventory detail
 *   GET    /api/mobile-devices  – fetch all mobile devices (paginated)
 *   GET    /api/mobile-devices/:id – one mobile device's inventory detail
 *   GET    /api/jamf-services – expiry dates of the ADE and VPP tokens and the built-in CA (?refresh=1)
 *   GET    /api/refresh-progress – how far a refresh from Jamf Pro has got (counts only)
 *   GET    /api/update-plans – managed software update plans per device, for the account's sites (?refresh=1)
 *   GET    /api/read/<summary|history|alerts|computers|mobile-devices> – read-only, with "Authorization: Bearer mdml_…" (no account) [API token]
 *   GET/POST /api/admin/api-tokens, DELETE /api/admin/api-tokens/:id – make, list and revoke API tokens [owner]
 *   POST   /api/reports         – build a PDF report from the cached inventory
 *   POST   /api/reports/estimate – page estimate for a report, and which reports cannot be made yet
 *   GET    /api/products        – the Apple product database in use
 *   GET    /api/alerts          – decisions about the "Needs attention" alerts [not viewers]
 *   POST   /api/admin/alerts    – acknowledge or dismiss an alert [owner, administrator]; turn one off or on [owner]
 *   GET    /api/admin/mobile-attributes – extension attribute names, for the roles setting [owner, administrator, auditor]
 *   GET    /api/debug/…         – raw dumps for troubleshooting, e.g. /api/debug/mobile-detail [owner]
 *   GET    /api/admin/notifications – email, webhook, time zone, dashboard address and scheduled reports (no password, no webhook address) [owner, administrator, auditor]
 *   PUT    /api/admin/notifications – change them, turn alert notices on or off and set the daily email time (only the parts sent change) [owner]
 *   POST   /api/admin/notifications/test-email   – send a test email { to } [owner]
 *   POST   /api/admin/notifications/test-webhook – send a test message to the webhook [owner]
 *   POST   /api/admin/notifications/schedules          – add a scheduled report email [owner]
 *   PUT    /api/admin/notifications/schedules/:id      – change one [owner]
 *   DELETE /api/admin/notifications/schedules/:id      – delete one [owner]
 *   POST   /api/admin/notifications/schedules/:id/send – build, print and email it now [owner]
 *
 * Accounts and sign-in:
 *   POST   /api/auth/setup      – first run only: create the first owner account
 *   POST   /api/auth/login      – sign in { username, password } (sets an HttpOnly cookie)
 *   POST   /api/auth/logout     – sign out
 *   GET    /api/auth/me         – the signed-in account
 *   POST   /api/auth/password   – change your own password { current, password }
 *   GET    /api/admin/users     – the accounts, with a summary of recent activity [owner, administrator, auditor]
 *   POST   /api/admin/users     – create an account (answers with a temporary password, once) [owner, administrator]
 *   PUT    /api/admin/users/:username – change name, role, sites or status [owner, administrator]
 *   POST   /api/admin/users/:username/reset-password – new temporary password, signs them out [owner, administrator]
 *   DELETE /api/admin/users/:username – delete an account { confirm: username } [owner, administrator]
 *        (an administrator: never an owner account, and only accounts within their own sites)
 *   GET    /api/admin/access-history – who signed in, viewed, downloaded or changed what (?format=csv) [owner, administrator, auditor; CSV: owner, auditor; a site-limited administrator: their accounts and their own only]
 *   GET    /api/me/access-history – the signed-in account's own entries
 *   POST   /api/log/download    – note a file made in the browser { kind, rows, site }
 */

const express = require('express');
const https   = require('https');
const http    = require('http');
const path    = require('path');
const fs      = require('fs');
const crypto  = require('crypto');
const osMod   = require('os');
const { spawn } = require('child_process');
const { URL } = require('url');

// Release stamp: `git archive` fills VERSION in (export-subst in .gitattributes)
// with the commit sha + date. A plain checkout still has the placeholder → "dev".
const APP_VERSION = (() => {
  try {
    const raw = fs.readFileSync(path.join(__dirname, 'VERSION'), 'utf8').trim();
    const [sha, date] = raw.split(/\s+/);
    if (!/^[0-9a-f]{12,40}$/.test(sha || '')) return { version: 'dev', date: null };
    return { version: sha.slice(0, 12), date: date || null };   // 12 chars = the deploy's release tag
  } catch {
    return { version: 'dev', date: null };
  }
})();
// The release number people see ("1.0.0"); VERSION above says which build of it.
const APP_RELEASE = (() => {
  try { return String(require('./package.json').version || ''); } catch { return ''; }
})();

const app = express();
const PRODUCTION = process.env.NODE_ENV === 'production';     // the Docker image sets it
// Timing knobs that only the tests turn (they would make a real install busy-loop
// or wait oddly): ignored in production, and never below 10 ms.
const testMs = (name, dflt) => {
  const n = Number(process.env[name]);
  return !PRODUCTION && Number.isFinite(n) && n >= 10 ? n : dflt;
};

// Behind a reverse proxy every request arrives from the proxy's address. Name the
// proxy in TRUST_PROXY (addresses or CIDRs, comma-separated) and the visitor's
// address is read from the X-Forwarded-For header it adds — for the sign-in brake
// and the access history. Only the named addresses are believed: anyone else who
// reaches the port directly cannot pass off a made-up address.
const TRUST_PROXY = (process.env.TRUST_PROXY || '').split(',').map(x => x.trim()).filter(Boolean);
if (TRUST_PROXY.length) {
  if (TRUST_PROXY.some(x => !/^[0-9a-fA-F:.]+(\/\d{1,3})?$/.test(x))) {
    console.error('[config] TRUST_PROXY must be a list of IP addresses or CIDR ranges, e.g. 10.0.0.5');
    process.exit(1);
  }
  app.set('trust proxy', TRUST_PROXY);
}
// Behind a reverse proxy without TRUST_PROXY every visitor shares the proxy's
// address, so the sign-in brakes count everyone together. Say so once.
let warnedForwarded = !!TRUST_PROXY.length;
app.use((req, res, next) => {
  if (!warnedForwarded && req.headers['x-forwarded-for']) {
    warnedForwarded = true;
    console.warn(`[config] Requests arrive through a proxy (X-Forwarded-For) from ${req.ip}, but TRUST_PROXY is not set: every visitor looks like ${req.ip}, so sign-in limits and the access history can't tell people apart. Set TRUST_PROXY to the proxy's address.`);
  }
  next();
});
// ── Security headers ─────────────────────────────────────────────────────────
// Sent with every response. The policy lets a page load scripts, styles,
// images and data from this server only, and refuses to be shown inside another
// site's frame. Inline style attributes stay allowed (the pages size bars and
// charts with them); inline scripts do not.
// Strict-Transport-Security is left to the reverse proxy that holds the certificate.
app.disable('x-powered-by');
const CSP_COMMON = "default-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'";
const CSP = `${CSP_COMMON}; script-src 'self'; style-src 'self' 'unsafe-inline'`;
app.use((req, res, next) => {
  res.setHeader('Content-Security-Policy', CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
  next();
});
// ── Jamf Pro webhooks: POST /in/jamf ─────────────────────────────────────────
// Outside /api: no session, no cookie, nothing a browser sends. Jamf Pro proves
// itself with the X-MDMLens-Key header (lib/relay/ingest.js). Mounted before the
// JSON parser so the body is stored exactly as sent, and only read once the key
// has been checked. Answers 404 while the relay is off.
//
// Through Cloudflare the caller's address arrives in CF-Connecting-IP. It is
// believed only when the request came straight from a proxy named in
// TRUST_PROXY; anything else could have written that header itself.
function relayCallerIp(req) {
  const peer = req.socket.remoteAddress;
  const cf = req.get('cf-connecting-ip');
  if (cf && TRUST_PROXY.length && app.get('trust proxy fn')(peer, 0) && require('net').isIP(cf.trim())) return cf.trim();
  return req.ip;
}
const relayIngest = require('./lib/relay/ingest').makeIngest({
  enabled: () => relayOn(),
  store: () => relayStore(),
  keys: () => config.relay?.keys || [],
  callerIp: relayCallerIp,
  ipCheck: () => relaySettings().ipCheck,
  isJamfIp: ip => relayJamfIps().check(ip),
  onStored: (stored, parsed) => { relayAfterStore(stored, parsed).catch(err => console.warn(`[relay] Routing ${stored.publicId} failed: ${err.message}`)); },
});
app.post('/in/jamf', relayIngest.gate, express.raw({ type: () => true, limit: '1mb' }), relayIngest.accept);

app.use(express.json({ limit: '1mb' }));
// Serve the static dashboard, but tell the browser to revalidate every load:
// caching it across deploys silently leaves users on stale code until they
// force-refresh.
// The page lives in public/v2/ (and is still reachable as /v2/): hand it out at
// / by pointing the request at that folder, so the static handler below serves
// it with the same headers. Bookmarks of the earlier page's files land at /.
app.get('/', (req, _res, next) => {
  req.url = '/v2/' + req.url.slice(req.path.length);
  next();
});
app.get(['/index.html', '/index-dark.html'], (_req, res) => res.redirect(301, '/'));
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate'),
}));

// ── Persistent config ────────────────────────────────────────────────────────
// <DATA_DIR>/config.json (mode 0600, inside the Docker volume):
//   { jamf:    { baseUrl, clientId, clientSecret, updatedAt },
//     display: { orgName, reportedBy, fiscalYearStartMonth,
//                patchPolicy: { mac: { mode, version? }, ios: { mode, version? } },
//                trackedApps: [{ name, bundleId, platform?: 'mac', sites?, targetVersion? }],
//                requirements: [{ id, name, platform, kind, … }] },   — see lib/requirements.js
//     access:  { requireTwoStep, idleMinutes },
//     notify:  { … } }      — see "Notifications" below
// users.json, sessions.json and access-log.jsonl are kept beside it.
const DATA_DIR    = process.env.DATA_DIR || '/data';
const CONFIG_FILE = process.env.CONFIG_FILE || path.join(DATA_DIR, 'config.json');
const LEGACY_SESSION_FILE = process.env.SESSION_FILE || path.join(DATA_DIR, 'session.json');
const CACHE_DIR = process.env.CACHE_DIR || path.join(DATA_DIR, 'cache');
const COMPUTERS_CACHE = path.join(CACHE_DIR, 'computers.json');
const MOBILE_CACHE = path.join(CACHE_DIR, 'mobile.json');
const SERVICES_CACHE = path.join(CACHE_DIR, 'jamf-services.json');
const PLANS_CACHE = path.join(CACHE_DIR, 'update-plans.json');

let config = {};

// The key that encrypts secrets kept in /data (lib/secret-box.js). Read once;
// null when none is set up, and then secrets stay as they were, in plain text.
let SECRET_KEY = null;
let secretKeyProblem = '';
try { SECRET_KEY = require('./lib/secret-box').loadKey(); } catch (err) { secretKeyProblem = err.message; }

function loadConfig() {
  let secrets = null;
  try {
    if (fs.existsSync(CONFIG_FILE)) config = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) || {};
    secrets = require('./lib/config-secrets').openSecrets(config, SECRET_KEY);
  } catch (err) {
    console.warn('[config] load failed:', err.message);
    config = {};
  }
  if (secrets) {
    const said = require('./lib/config-secrets').describe(secrets);
    if (said) (secrets.unreadable.length ? console.error : console.log)(`[secrets] Stored secrets: ${said}`);
    if (secrets.unreadable.length) console.error('[secrets] Put back the encryption key they were saved with, or enter those secrets again in Settings');
    // Encrypt what an earlier version (or a server without a key) saved in plain text.
    if (SECRET_KEY && secrets.plain.length) {
      try { saveConfig(); console.log(`[secrets] Encrypted ${secrets.plain.length} stored secret${secrets.plain.length === 1 ? '' : 's'} in config.json`); }
      catch (err) { console.error('[secrets] Could not encrypt the stored secrets:', err.message); }
    }
  }
  // The old per-user login stored a plaintext Jamf password here. It is no
  // longer used — remove it so the credential doesn't linger on disk.
  try {
    if (fs.existsSync(LEGACY_SESSION_FILE)) {
      fs.rmSync(LEGACY_SESSION_FILE, { force: true });
      console.log('[config] Removed legacy session file (per-user login is gone)');
    }
  } catch { /* ignore */ }
  // Earlier versions had an open mode with one admin password: config.access.mode
  // and config.admin. Neither means anything now; they go at the next save.
  if (config.admin || config.access?.mode !== undefined || config.display?.attentionView !== undefined) {
    delete config.admin;
    if (config.access) delete config.access.mode;
    if (config.display) delete config.display.attentionView;
    console.log('[config] The access mode and admin password from earlier versions are ignored (everyone signs in with an account); they are dropped at the next save');
  }
  if (isConfigured()) console.log(`[config] Jamf client ${config.jamf.clientId} @ ${config.jamf.baseUrl}`);
  else console.log('[config] Jamf not configured yet — an admin must sign in and add API client credentials');
}

function saveConfig() {
  fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
  const tmp = `${CONFIG_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(require('./lib/config-secrets').forDisk(config, SECRET_KEY), null, 2), { mode: 0o600 });
  fs.renameSync(tmp, CONFIG_FILE);
}

function isConfigured() {
  return !!(config.jamf?.baseUrl && config.jamf?.clientId && config.jamf?.clientSecret);
}

// Display settings (not secret — /api/status hands them to every viewer).
// reportedBy used to live under jamf; read it from there as a fallback.
const REFRESH_HOURS = [0, 1, 2, 4, 8, 12, 24];
function displaySettings() {
  const d = config.display || {};
  return {
    orgName:     typeof d.orgName === 'string' ? d.orgName : '',
    reportedBy:  typeof d.reportedBy === 'string' ? d.reportedBy : (config.jamf?.reportedBy || ''),
    // 1–12; the life-cycle report's fiscal years start in this month. Default July.
    fiscalYearStartMonth: Number.isInteger(d.fiscalYearStartMonth) && d.fiscalYearStartMonth >= 1 && d.fiscalYearStartMonth <= 12 ? d.fiscalYearStartMonth : 7,
    trackedApps: Array.isArray(d.trackedApps) ? d.trackedApps : [],
    // Compliance requirements (lib/requirements.js): what every device at their sites must have.
    requirements: Array.isArray(d.requirements) ? d.requirements : [],
    patchPolicy: { mac: policyRule(d.patchPolicy?.mac), ios: policyRule(d.patchPolicy?.ios) },
    // A device not seen (check-in / inventory) for this many days is flagged as stale.
    staleDays: Number.isInteger(d.staleDays) && d.staleDays >= 7 && d.staleDays <= 365 ? d.staleDays : 30,
    // Needs attention counts only devices seen in the last this many days (null: every device).
    attentionSeenDays: fleet.seenLimit(d.attentionSeenDays),
    // The inventory is fetched from Jamf Pro again once it is this many hours old (0 = never on its own).
    refreshHours: REFRESH_HOURS.includes(d.refreshHours) ? d.refreshHours : 4,
    // Jamf Setup, or an in-house tool like it: the user picks a role on the
    // device and the choice lands in a mobile device extension attribute.
    // `name` is what this organization calls the tool; `attribute` is the
    // extension attribute's name in Jamf Pro.
    roleTool: {
      enabled:   d.roleTool?.enabled === true,
      name:      typeof d.roleTool?.name === 'string' && d.roleTool.name.trim() ? d.roleTool.name.trim() : 'Jamf Setup',
      attribute: typeof d.roleTool?.attribute === 'string' ? d.roleTool.attribute.trim() : '',
    },
  };
}

// Patching policy: what counts as an up-to-date OS, per platform. See osTarget
// in public/shared/fleet.js. Anything unrecognised falls back to "latest".
const VERSION_RE = /^\d{1,5}(\.\d{1,5}){0,3}$/;
const requirementsLib = require('./lib/requirements');
function policyRule(raw) {
  if (raw?.mode === 'previous') return { mode: 'previous' };
  const version = String(raw?.version ?? '').trim();
  if (raw?.mode === 'minimum' && VERSION_RE.test(version)) return { mode: 'minimum', version };
  return { mode: 'latest' };
}
// Validates what an admin sent; throws with a message for them.
function parsePolicyRule(raw, what, example) {
  if (!['latest', 'previous', 'minimum'].includes(raw?.mode)) throw new Error(`Choose a patching target for ${what}.`);
  if (raw.mode === 'minimum' && !VERSION_RE.test(String(raw.version ?? '').trim())) {
    throw new Error(`Enter the minimum ${what} version as numbers and dots, e.g. ${example}.`);
  }
  return policyRule(raw);
}

// Accepts [{name, bundleId, sites}] (sites: the Jamf site ids the app applies
// to, '-1' = unassigned; none = every site) and returns a cleaned, de-duplicated list, or
// throws with a message suitable for the admin.
function normalizeTrackedApps(list) {
  if (!Array.isArray(list)) throw new Error('trackedApps must be a list');
  if (list.length > 50) throw new Error('Track at most 50 apps');
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    // Kept as typed (com.splashtop.Splashtop-Streamer); matched ignoring case.
    const bundleId = String(raw?.bundleId || '').trim();
    const name = String(raw?.name || '').trim().slice(0, 80) || bundleId;
    if (!bundleId) continue;
    if (!/^[a-z0-9][a-z0-9._-]{1,200}$/i.test(bundleId)) throw new Error(`"${bundleId}" doesn't look like a bundle ID (e.g. com.example.app)`);
    if (seen.has(bundleId.toLowerCase())) continue;
    seen.add(bundleId.toLowerCase());
    const sites = [...new Set((Array.isArray(raw?.sites) ? raw.sites : []).map(x => String(x).trim()))];
    if (sites.length > 500 || sites.some(x => !/^-?\d{1,10}$/.test(x))) throw new Error(`The site list for "${name}" isn't valid`);
    const targetVersion = String(raw?.targetVersion ?? '').trim();
    if (targetVersion && !VERSION_RE.test(targetVersion)) throw new Error(`The target version for "${name}" should be numbers and dots, e.g. 2.4.1`);
    // A Mac app says so; an app without a platform is a mobile app, as every app was before.
    const platform = raw?.platform === 'mac' ? { platform: 'mac' } : {};
    out.push({ name, bundleId, ...platform, ...(sites.length ? { sites } : {}), ...(targetVersion ? { targetVersion } : {}) });
  }
  return out;
}

// ── Sign-in ──────────────────────────────────────────────────────────────────
// The first owner account (POST /api/auth/setup) needs a proof, so nobody who
// merely reaches the port can claim a new install: ADMIN_PASSWORD when it is set,
// otherwise — when the server listens beyond loopback, as the Docker image always
// does — a one-time setup code printed in the log at start-up. A plain
// `node server.js` listens on loopback only and asks for nothing.
const LISTEN_HOST = process.env.HOST || '127.0.0.1';
const LOOPBACK_ONLY = /^(127\.\d+\.\d+\.\d+|::1|localhost)$/i.test(LISTEN_HOST);
const SETUP_CODE_FROM = process.env.ADMIN_PASSWORD ? 'env' : LOOPBACK_ONLY ? '' : 'log';
const ENV_ADMIN_PASSWORD = process.env.ADMIN_PASSWORD
  || (SETUP_CODE_FROM === 'log'
    ? Array.from({ length: 12 }, () => 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'[crypto.randomInt(31)]).join('').replace(/(.{4})(?!$)/g, '$1-')
    : '');

function safeEqual(a, b) {
  const ba = Buffer.from(a), bb = Buffer.from(b);
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function checkSetupPassword(password) {
  if (typeof password !== 'string' || !password || !ENV_ADMIN_PASSWORD) return false;
  // Hash both sides so the comparison is constant-time regardless of length.
  const h = x => crypto.createHash('sha256').update(x).digest('hex');
  return safeEqual(h(password), h(ENV_ADMIN_PASSWORD));
}

function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) {
      try { out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); } catch { /* skip */ }
    }
  }
  return out;
}

// May the caller do this? `capability` is a key of CAPABILITIES in
// lib/accounts.js, the one place that says what each role may do.
function allowed(req, capability) {
  const u = currentUser(req);
  return !!u && !u.mustChangePassword && !mustSetUpTwoStep(req) && roleCan(u, capability);
}

// Kept for the page's sake: "can manage things" — an owner or administrator account.
function isAdmin(req) {
  return allowed(req, 'manageUsers');
}

function cookieText(req, name, token, maxAgeMs) {
  // Always Secure: browsers keep it only over https (and on localhost), so a
  // session never travels over plain http, even to the server's own port.
  return `${name}=${token}; HttpOnly; SameSite=Strict; Secure; Path=/; Max-Age=${Math.floor(maxAgeMs / 1000)}`;
}

// A refusal because of the caller's role or sites: answered 403 and noted in
// the access history.
function refuse(req, res, what, message = "Your role doesn't allow this.") {
  logAccess(req, 'denied', what);
  return res.status(403).json({ error: message, forbidden: true });
}

// Guards a route by capability.
const requireCan = capability => (req, res, next) => {
  requireUser(req, res, () => {
    if (allowed(req, capability)) return next();
    refuse(req, res, `Not allowed for the ${ROLE_NAMES[currentUser(req).role] || 'unknown'} role: ${req.method} ${req.originalUrl.split('?')[0]}`);
  });
};

function requireConfigured(_req, res, next) {
  if (!isConfigured()) {
    return res.status(503).json({
      error: 'Jamf is not configured yet — an admin needs to add API client credentials.',
      notConfigured: true,
    });
  }
  next();
}

// Brute-force brakes on sign-in, each over 15 minutes (lib/brake.js):
//  - one address and one username: 5 failures. A completed sign-in clears it.
//  - one address, any usernames: 20 failures. A completed sign-in does NOT
//    clear it, so signing in to your own account between guesses at others
//    buys nothing.
//  - one username, from anywhere: 10 failures, so an account can't be worked on
//    from many addresses. A browser that has completed a sign-in to that
//    account before (the signed `mdmlens_device` cookie) is not held by this
//    one, so a stranger who knows a username can't lock its owner out.
// Wrong current passwords on signed-in routes count per session (10).
const { Brake } = require('./lib/brake');
const addressBrake = new Brake(20);
const pairBrake    = new Brake(5);
const userBrake    = new Brake(10);
const sessionBrake = new Brake(10);
const SETUP_BRAKE = '(setup)';                 // not a possible username
const brakeName = raw => String(raw ?? '').trim().toLowerCase().slice(0, 64);
const pairKey = (req, name) => `${req.ip}\n${name}`;
const sessionKey = req => crypto.createHash('sha256').update(String(currentSession(req)?.token)).digest('hex');
function signInPaused(req, username) {
  const name = brakeName(username);
  return addressBrake.blocked(req.ip) || pairBrake.blocked(pairKey(req, name))
    || (name !== SETUP_BRAKE && userBrake.blocked(name) && !trustedDevice(req, name));
}
function noteSignInFailure(req, username) {
  const name = brakeName(username);
  addressBrake.note(req.ip);
  if (!name) return;
  pairBrake.note(pairKey(req, name));
  // Not for setup: a per-name count over all addresses would let anyone keep
  // the real installer out of a new install.
  if (name !== SETUP_BRAKE) userBrake.note(name);
}
// A completed sign-in clears that name's counts; the address's count stays.
function clearSignInFailures(req, username) {
  const name = brakeName(username);
  pairBrake.clear(pairKey(req, name));
  userBrake.clear(name);
}
// An Owner or Administrator resetting or enabling an account lifts its pause.
const clearUserBrake = username => userBrake.clear(brakeName(username));
const ownPasswordPaused = req => sessionBrake.blocked(sessionKey(req));
function noteOwnPasswordFailure(req) {
  sessionBrake.note(sessionKey(req));
  userBrake.note(brakeName(currentUser(req)?.username));
}

// "This browser has signed in to this account before": a cookie holding the
// username and when it was given, signed with a key kept in the data folder.
// It only spares its holder the per-username brake; it signs nobody in.
const DEVICE_COOKIE = 'mdmlens_device';
const DEVICE_MS = 90 * 24 * 60 * 60 * 1000;
let deviceKeyMemo = null;
function deviceKey() {
  if (deviceKeyMemo) return deviceKeyMemo;
  const file = path.join(DATA_DIR, 'device-key');
  try {
    fs.writeFileSync(file, crypto.randomBytes(32), { mode: 0o600, flag: 'wx' });
  } catch (err) { if (err.code !== 'EEXIST') throw err; }
  const key = fs.readFileSync(file);
  if (key.length < 32) throw new Error('device-key is too short');
  return (deviceKeyMemo = key);
}
const deviceSignature = (name, issued) => crypto.createHmac('sha256', deviceKey()).update(`${name}\n${issued}`).digest('base64url');
function trustedDevice(req, name) {
  try {
    const value = parseCookies(req)[DEVICE_COOKIE];
    if (!value || !name) return false;
    const parts = value.split('.');
    if (parts.length < 3) return false;
    const sig = parts.pop(), issued = Number(parts.pop()), who = parts.join('.');
    if (who !== name || !Number.isFinite(issued) || issued + DEVICE_MS < Date.now()) return false;
    const want = Buffer.from(deviceSignature(who, issued)), got = Buffer.from(sig);
    return want.length === got.length && crypto.timingSafeEqual(want, got);
  } catch (err) {
    console.warn('[accounts] device cookie:', err.message);
    return false;
  }
}
function rememberDevice(req, res, username) {
  try {
    const name = brakeName(username), issued = Date.now();
    res.append('Set-Cookie', `${DEVICE_COOKIE}=${name}.${issued}.${deviceSignature(name, issued)}; HttpOnly; SameSite=Strict; Secure; Path=/api/auth; Max-Age=${DEVICE_MS / 1000}`);
  } catch (err) { console.warn('[accounts] device cookie not given:', err.message); }
}

// ── Local accounts ───────────────────────────────────────────────────────────
// Every data route needs a signed-in account with one of four roles (owner,
// administrator, viewer, auditor — see CAPABILITIES in lib/accounts.js),
// administrators and viewers can be limited to some sites, and sign-ins,
// views, downloads and changes go to the access history.
// Both stores read their files on first use.
const { AccountError, ROLE_NAMES, can: roleCan, capabilitiesOf, canManage, twoStepExpected } = require('./lib/accounts');
let accountStoreMemo = null, accessLogMemo = null;
function accountStore() {
  return (accountStoreMemo ||= require('./lib/accounts').create({ dataDir: DATA_DIR, idleMs: () => idleMinutes() * 60 * 1000 }));
}
function accessLog() {
  return (accessLogMemo ||= require('./lib/access-log').create({ dataDir: DATA_DIR }));
}

// users.json was unreadable at some point and set aside. Until someone has
// looked at it (restored it, or removed the .corrupt-* copy), an empty account
// list must not be read as "nobody has set this up yet".
function accountsFileDamaged() {
  const damaged = f => path.basename(f).startsWith('users.json.corrupt-');
  if (accountStore().corruptFiles.some(damaged)) return true;
  try { return fs.readdirSync(DATA_DIR).some(damaged); } catch { return false; }
}

const accountSetupRequired = () => !accountStore().hasAnyOwner();

const SESSION_COOKIE = 'mdmlens_session';
function setSessionCookie(req, res, token, maxAgeMs) {
  res.append('Set-Cookie', cookieText(req, SESSION_COOKIE, token, maxAgeMs));
}

// The caller's session: { user, expiresAt, createdAt, token } or null.
function currentSession(req) {
  if (req.accountSession !== undefined) return req.accountSession;
  const token = parseCookies(req)[SESSION_COOKIE];
  // The page marks its own background checks, which don't count as activity.
  const s = token ? accountStore().getSession(token, { touch: req.headers['x-mdmlens-background'] !== '1' }) : null;
  req.accountSession = s ? { ...s, token } : null;
  return req.accountSession;
}
const currentUser = req => currentSession(req)?.user ?? null;

// An owner can require two-step sign-in of owners and administrators
// (config.access.requireTwoStep). It is asked for at sign-in: an account it
// applies to that has not set it up gets a session that can do nothing else
// until it has (as with a temporary password). Sessions that were already
// running when the requirement was turned on carry on as they are.
const twoStepPolicy = () => config.access?.requireTwoStep === true;
// Signed out after this many minutes without activity (config.access.idleMinutes,
// an Owner's to set; 15 unless set). Sessions also end 8 hours after sign-in.
const IDLE_CHOICES = [5, 10, 15, 30, 60, 120, 240, 480];
const idleMinutes = () => (IDLE_CHOICES.includes(config.access?.idleMinutes) ? config.access.idleMinutes : 15);
const twoStepRequiredOf = user => twoStepPolicy() && twoStepExpected(user);
function mustSetUpTwoStep(req) {
  const s = currentSession(req);
  return !!s && s.mustSetUpTwoStep && twoStepRequiredOf(s.user);
}

function startAccountSession(req, res, username, { setUpTwoStep = false } = {}) {
  const s = accountStore().startSession(username, { ip: req.ip, userAgent: req.headers['user-agent'] || '', setUpTwoStep });
  // The cookie lasts the whole 8 hours; the server ends the session sooner when it goes idle.
  setSessionCookie(req, res, s.token, s.until - Date.now());
  req.accountSession = undefined;
  return s;
}

// A signed-in account that is not still on a temporary password, and not
// still owing a two-step set-up (`settingUpTwoStep` lets the two routes that do
// the setting up through).
function requireUser(req, res, next, { settingUpTwoStep = false } = {}) {
  const u = currentUser(req);
  if (!u) return res.status(401).json({ error: 'Sign in to continue.', signInRequired: true });
  if (u.mustChangePassword) {
    return res.status(403).json({ error: 'Choose your own password before you continue.', mustChangePassword: true });
  }
  if (!settingUpTwoStep && mustSetUpTwoStep(req)) {
    return res.status(403).json({ error: 'Set up two-step sign-in before you continue.', mustSetUpTwoStep: true });
  }
  next();
}

// A refusal from the account store carries a status and a message that can be
// shown as it is; anything else is a fault and says nothing.
function sendAccountError(res, err, where) {
  if (err instanceof AccountError) return res.status(err.status).json({ error: err.message, code: err.code });
  console.error(`[accounts] ${where}:`, err.message);
  return res.status(500).json({ error: 'Something went wrong. Nothing was changed.' });
}

// ── Access history ───────────────────────────────────────────────────────────
// Never throws — recording must not break the request it describes.
function recordAccess(req, who, type, what, site = '') {
  try {
    accessLog().record({
      user: who?.username ?? '', name: who?.name ?? '', type, what, site,
      userAgent: req.headers['user-agent'] || '', ip: req.ip,
    });
  } catch (err) {
    console.warn('[access-log] could not record:', err.message);
  }
}
function logAccess(req, type, what, site = '') {
  recordAccess(req, currentUser(req), type, what, site);
}

// ── Site limits ──────────────────────────────────────────────────────────────
// An administrator or viewer account can be limited to some Jamf sites; `scope`
// is then the Set of site keys (fleet.siteKey, '-1' = no site) it may see, and
// null means every site. Owners and auditors are always null. A request with
// no account gets an empty Set: nothing, not everything.
function siteScope(req) {
  return accountStore().siteFilter(currentUser(req));
}
const inScope = (scope, device) => !scope || scope.has(fleet.siteKey(device));
const scopeDevices = (scope, list) => (scope ? list.filter(d => scope.has(fleet.siteKey(d))) : list);
// History days with only the allowed sites' counts left in.
const scopeHistory = (scope, days) => (scope
  ? days.map(d => ({ ...d, sites: Object.fromEntries(Object.entries(d.sites || {}).filter(([k]) => scope.has(k))) }))
  : days);
// A tracked app limited to some sites: keep the allowed ones, and drop the app
// when none is left (an empty list would mean "every site").
function scopeTrackedApps(scope, apps) {
  if (!scope) return apps;
  const out = [];
  for (const a of apps) {
    if (!Array.isArray(a.sites) || !a.sites.length) { out.push(a); continue; }
    const sites = a.sites.filter(k => scope.has(String(k)));
    if (sites.length) out.push({ ...a, sites });
  }
  return out;
}
// Alert decisions are kept per "<alert id>|<site>". A limited viewer gets the
// ones for their sites; a mark on the whole fleet carries a fleet-wide count.
function scopeAlerts(scope, st) {
  if (!scope) return st;
  const marks = {};
  for (const [key, mark] of Object.entries(st.marks)) {
    if (scope.has(key.slice(key.lastIndexOf('|') + 1))) marks[key] = mark;
  }
  return { marks, disabled: st.disabled };
}

// Site names from Jamf, remembered for a minute: { '<site id>': name }.
let siteNamesMemo = { ts: 0, names: {} };
async function siteNames() {
  if (Date.now() - siteNamesMemo.ts > 60000) {
    const names = {};
    try {
      const sr = await jamfRequest('GET', '/api/v1/sites');
      for (const x of (sr.status === 200 ? (sr.data?.results ?? sr.data ?? []) : [])) names[String(x.id)] = x.name;
    } catch { /* site names fall back to "Site <id>" */ }
    siteNamesMemo = { ts: Date.now(), names };
  }
  return siteNamesMemo.names;
}
const siteLabel = (names, key) => (key === '-1' ? 'Unassigned' : (names[key] || `Site ${key}`));
// What a scope covers, for the access history: "All sites", "North, South" or "5 sites".
function scopeLabel(names, scope) {
  if (!scope) return 'All sites';
  const list = [...scope].map(k => siteLabel(names, k)).sort((a, b) => a.localeCompare(b));
  return list.length > 3 ? `${list.length} sites` : list.join(', ');
}
// Notes a view of a whole list once the response has gone out.
function noteListView(req, what, scope) {
  siteNames().then(names => logAccess(req, 'viewed', what, scopeLabel(names, scope))).catch(() => {});
}

// ── Persistent cache (survives container restarts) ───────────────────────────
// Bump when the shape of a cached device record changes: older cache files are
// then ignored and rebuilt from Jamf on the next request.
const CACHE_VERSION = 6;

function saveCache(cacheFile, data) {
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    fs.writeFileSync(cacheFile, JSON.stringify({ v: CACHE_VERSION, data, ts: Date.now() }), { mode: 0o600 });
  } catch (err) {
    console.warn('[cache] save failed:', err.message);
  }
}

function loadCache(cacheFile) {
  try {
    if (!fs.existsSync(cacheFile)) return null;
    const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    if (!cached?.data || cached.v !== CACHE_VERSION) return null;
    return cached;
  } catch (err) {
    console.warn('[cache] load failed:', err.message);
    return null;
  }
}

function clearCache() {
  try {
    fs.rmSync(COMPUTERS_CACHE, { force: true });
    fs.rmSync(MOBILE_CACHE, { force: true });
    fs.rmSync(SERVICES_CACHE, { force: true });
    fs.rmSync(PLANS_CACHE, { force: true });
    console.log('[cache] Cleared all cache files');
  } catch (err) {
    console.warn('[cache] clear failed:', err.message);
  }
}

// ── Low-level HTTP/S helper ──────────────────────────────────────────────────
// Jamf Pro's certificate is checked like any website's. An on-premise server
// with a self-signed certificate needs the check turned off: per connection
// (jamf.allowSelfSigned, a tick box in Settings → Jamf Pro) or for the whole server
// with JAMF_ALLOW_SELF_SIGNED=true. A connection saved before this setting
// existed has no choice recorded and is checked like any other; at start-up
// settleJamfCertificate() records the choice and, when the certificate can't
// be verified, says what to do (an Owner allows it in Settings → Jamf Pro — it is
// never allowed on its own, since a failing check is also what an
// interception looks like).
// Jamf Pro is reached over https; plain http only on this machine (tests).
const ENV_ALLOW_SELF_SIGNED = /^(1|true|yes)$/i.test(process.env.JAMF_ALLOW_SELF_SIGNED || '');
const isCertError = err => /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ALTNAME/.test(String((err && err.code) || ''));
const certHelp = err => `Jamf Pro's certificate could not be verified (${err.message}). If your Jamf Pro server uses a self-signed certificate, allow it in the Jamf Pro connection settings.`;
function jamfTlsRelaxed(j = config.jamf) {
  return ENV_ALLOW_SELF_SIGNED || !!(j && j.allowSelfSigned === true);
}
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
function jamfUrlRefusal(url) {
  if (url.protocol === 'https:') return null;
  // Plain http only to this machine, and only outside production (the tests' stand-in Jamf).
  if (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname) && !PRODUCTION) return null;
  return 'Jamf Pro must be reached over https:// (the API client secret is sent to it).';
}
async function settleJamfCertificate() {
  const j = config.jamf;
  if (!j || !j.baseUrl || typeof j.allowSelfSigned === 'boolean') return;
  let verified = true;
  if (/^https:/i.test(j.baseUrl)) {
    try { await rawRequest('GET', j.baseUrl + '/', {}, null, { insecure: false }); }
    catch (err) {
      if (!isCertError(err)) { console.warn(`[jamf] Could not check the certificate yet (${err.message}); it will be checked at the next start`); return; }
      verified = false;
      console.warn(`[jamf] ${j.baseUrl} has a certificate that cannot be verified (${err.message}). Requests to Jamf Pro will fail until an Owner allows a self-signed certificate in Settings → Jamf Pro connection (or sets JAMF_ALLOW_SELF_SIGNED=true)`);
    }
  }
  if (config.jamf !== j) return;                       // the connection was changed meanwhile
  j.allowSelfSigned = false;
  saveConfig();
  if (verified) console.log('[jamf] Certificate verified; it is checked on every request');
}

function rawRequest(method, fullUrl, headers = {}, body = null, { insecure = jamfTlsRelaxed() } = {}) {
  return new Promise((resolve, reject) => {
    const parsed  = new URL(fullUrl);
    const refusal = jamfUrlRefusal(parsed);
    if (refusal) return reject(new Error(refusal));
    const isHttps = parsed.protocol === 'https:';
    const lib     = isHttps ? https : http;

    const options = {
      hostname: parsed.hostname,
      port: parsed.port || (isHttps ? 443 : 80),
      path: parsed.pathname + parsed.search,
      method,
      headers: { 'Accept': 'application/json', 'Content-Type': 'application/json', ...headers },
      rejectUnauthorized: !insecure,
    };

    const payload = body == null ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    if (payload != null) options.headers['Content-Length'] = Buffer.byteLength(payload);

    const req = lib.request(options, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', c => {
        size += c.length;
        if (size > JAMF_MAX_BYTES) req.destroy(new Error(`Jamf Pro's answer was larger than ${JAMF_MAX_BYTES / 1048576} MB`));
        else chunks.push(c);
      });
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString();
        let data;
        try { data = JSON.parse(raw); } catch { data = raw; }
        resolve({ status: res.statusCode, data });
      });
    });

    req.setTimeout(JAMF_TIMEOUT_MS, () => req.destroy(new Error(`Jamf Pro did not answer within ${JAMF_TIMEOUT_MS / 1000} seconds`)));
    req.on('error', reject);
    if (payload != null) req.write(payload);
    req.end();
  });
}
// Limits on one request to Jamf Pro: a stalled or endless answer must not hang
// a refresh or fill the server's memory. (Idle time, not total time.)
const JAMF_TIMEOUT_MS = 120 * 1000;
const JAMF_MAX_BYTES = 256 * 1048576;

// ── Jamf OAuth token (client credentials) ────────────────────────────────────
// One access token is shared by every request. It is re-issued shortly before
// it expires, and once more on any 401.
let jamfToken = null;                     // { token, expiresAt, baseUrl, clientId }
let tokenInflight = null;

async function requestClientToken({ baseUrl, clientId, clientSecret, allowSelfSigned }) {
  const form = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: clientId,
    client_secret: clientSecret,
  }).toString();
  const res = await rawRequest('POST', `${baseUrl}/api/oauth/token`,
    { 'Content-Type': 'application/x-www-form-urlencoded' }, form,
    allowSelfSigned === undefined ? undefined : { insecure: ENV_ALLOW_SELF_SIGNED || allowSelfSigned });
  if (res.status === 200 && res.data?.access_token) {
    const ttl = Number(res.data.expires_in) || 60;
    return { token: res.data.access_token, expiresAt: Date.now() + ttl * 1000, baseUrl, clientId };
  }
  const detail = res.data && typeof res.data === 'object' ? (res.data.error_description || res.data.error || '') : '';
  const err = new Error(`Jamf rejected the API client credentials (HTTP ${res.status}${detail ? `: ${detail}` : ''})`);
  err.status = res.status;
  throw err;
}

async function getToken(force = false) {
  if (!isConfigured()) throw new Error('Jamf is not configured');
  const { baseUrl, clientId } = config.jamf;
  const valid = jamfToken && jamfToken.baseUrl === baseUrl && jamfToken.clientId === clientId &&
                jamfToken.expiresAt - Date.now() > 30 * 1000;
  if (valid && !force) return jamfToken.token;
  if (!tokenInflight) {
    tokenInflight = requestClientToken(config.jamf)
      .then(t => { jamfToken = t; console.log('[auth] Jamf access token issued'); return t.token; })
      .finally(() => { tokenInflight = null; });
  }
  return tokenInflight;
}

async function invalidateToken() {
  const t = jamfToken;
  jamfToken = null;
  if (!t) return;
  try {
    await rawRequest('POST', `${t.baseUrl}/api/v1/auth/invalidate-token`, { Authorization: `Bearer ${t.token}` });
  } catch { /* best-effort */ }
}

// Authenticated request; re-issues the token once on 401
async function jamfRequest(method, endpoint, attempt = 1) {
  const token = await getToken(attempt > 1);
  const res = await rawRequest(method, config.jamf.baseUrl + endpoint, {
    Authorization: `Bearer ${token}`,
  });
  if (res.status === 401 && attempt === 1) {
    console.log('[auth] 401 from Jamf, re-issuing token…');
    return jamfRequest(method, endpoint, 2);
  }
  return res;
}

// ── Concurrent map helper ────────────────────────────────────────────────────
// Runs asyncFn over every item with at most `limit` in-flight at once.
async function mapConcurrent(items, asyncFn, limit, onDone) {
  const out = new Array(items.length);
  let next  = 0, done = 0;
  async function worker() {
    while (next < items.length) {
      const idx = next++;
      out[idx] = await asyncFn(items[idx]).catch(() => null);
      if (onDone) onDone(++done, items.length);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

// ── Pagination helper ────────────────────────────────────────────────────────
// `strict`: throw if the very first page fails, instead of returning [] (which a
// caller could mistake for an empty fleet and cache).
async function fetchAllPages(endpoint, { strict = false, onPage } = {}) {
  const results  = [];
  let page       = 0;
  const pageSize = 500;

  while (true) {
    const sep = endpoint.includes('?') ? '&' : '?';
    const res = await jamfRequest('GET', `${endpoint}${sep}page-size=${pageSize}&page=${page}`);

    if (res.status !== 200) {
      console.warn(`[fetch] Non-200 on page ${page}:`, res.status, JSON.stringify(res.data).slice(0, 200));
      if (strict && page === 0) {
        const err = new Error(`Jamf API returned ${res.status}`);
        err.status = res.status;
        throw err;
      }
      break;
    }

    const batch      = res.data.results ?? res.data.devices ?? res.data.data ?? [];
    const totalCount = res.data.totalCount ?? res.data.total_count ?? res.data.count ?? 0;

    results.push(...batch);
    console.log(`[fetch] ${endpoint} page=${page} got=${batch.length} total=${results.length}/${totalCount}`);
    if (onPage) onPage(results.length, totalCount || null);

    // Only stop on totalCount when the API actually returned one; otherwise rely on partial page
    if (batch.length < pageSize || (totalCount > 0 && results.length >= totalCount)) break;
    page++;
  }

  return results;
}

// ── Routes ───────────────────────────────────────────────────────────────────

// Dashboard share links: the ONLY routes that answer without signing in apart
// from the sign-in screens. They are registered here, ahead of the sign-in gate
// below, on purpose and narrowly: exactly two paths, each needing a token that
// matches a link an Owner made (and has not revoked, and that has not run out).
// What they hand out is the stats dashboard for that link's sites — counts and
// shares, never a device. See "Dashboard share links" further down.
app.get('/share/:token', (req, res) => shareRequest(req, res, 'page'));
app.get('/api/share/:token/dashboard', (req, res) => shareRequest(req, res, 'numbers'));
// Read-only API tokens (lib/api-tokens.js): GET /api/read/<what> with
// "Authorization: Bearer mdml_…", for tools such as Power BI. Registered ahead
// of the sign-in gate on purpose, like the share links; only GET, and only the
// routes readApi lists.
app.get('/api/read/:what', (req, res) => readApi(req, res));

// Nothing under /api answers without a signed-in account except the status
// call and the sign-in routes themselves. Routes added later are covered
// without having to remember to.
const SIGNED_OUT_ROUTES = new Set(['/status', '/auth/setup', '/auth/login', '/auth/two-step', '/auth/logout', '/auth/me', '/auth/password']);
const TWO_STEP_SETUP_ROUTES = new Set(['/auth/two-step/setup', '/auth/two-step/confirm']);
// A change (anything but GET/HEAD) is taken only from this site's own pages.
// The session cookie is SameSite=Strict and bodies are JSON only, which already
// keeps other websites out; this also keeps out a page on a neighbouring
// subdomain (which counts as the "same site"). Browsers say where a request
// comes from in Sec-Fetch-Site; tools that send none (curl, tests) are not browsers.
const CROSS_SITE = new Set(['cross-site', 'same-site']);
app.use('/api', (req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD' || !CROSS_SITE.has(String(req.headers['sec-fetch-site'] || '').toLowerCase())) return next();
  console.warn(`[security] Refused ${req.method} ${req.path} from another site (${req.headers.origin || 'no origin'})`);
  res.status(403).json({ error: 'This request came from another website and was refused.' });
});
app.use('/api', (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  const route = req.path.toLowerCase().replace(/\/+$/, '');
  if (SIGNED_OUT_ROUTES.has(route)) return next();
  requireUser(req, res, next, { settingUpTwoStep: TWO_STEP_SETUP_ROUTES.has(route) });
});

// Accounts without the `viewDevices` capability (the Executive role) see fleet
// statistics and nothing that names a device. Default deny: such an account
// reaches the routes above that need no sign-in, its own account (profile,
// two-step sign-in, its own access history) and the dashboard — every other
// route under /api, including any added later, is refused here and the
// refusal goes to the access history.
const DASHBOARD_ONLY_ROUTES = new Set(['/me/access-history', '/dashboard', '/dashboard/layout',
  '/auth/two-step/setup', '/auth/two-step/confirm', '/auth/two-step/off', '/auth/two-step/recovery-codes']);
app.use('/api', (req, res, next) => {
  const route = req.path.toLowerCase().replace(/\/+$/, '');
  if (SIGNED_OUT_ROUTES.has(route) || DASHBOARD_ONLY_ROUTES.has(route) || allowed(req, 'viewDevices')) return next();
  refuse(req, res, `Not allowed for the ${ROLE_NAMES[currentUser(req)?.role] || 'unknown'} role: ${req.method} ${req.originalUrl.split('?')[0]}`);
});

// Status — what the browser needs to decide which screen to show
app.get('/api/status', (req, res) => {
  const session = currentSession(req), user = session?.user ?? null;
  // Signed out (or still on a temporary password): the sign-in screens' needs only.
  const out = {
    accessMode: 'accounts', signedIn: !!user, setupRequired: accountSetupRequired(),
    version: APP_VERSION.version, release: APP_RELEASE, orgName: displaySettings().orgName,
  };
  if (out.setupRequired) {
    out.setupNeedsAdminPassword = !!ENV_ADMIN_PASSWORD;
    out.setupCodeFrom = SETUP_CODE_FROM;
    out.setupBlocked = accountsFileDamaged();
  }
  if (user) Object.assign(out, { user, mustChangePassword: user.mustChangePassword, sessionExpires: session.expiresAt, sessionEndsBy: session.endsBy, idleMinutes: idleMinutes() });
  if (!user || user.mustChangePassword) return res.json(out);
  // Two-step sign-in is required of this account and not set up yet: that screen's needs only.
  if (mustSetUpTwoStep(req)) return res.json({ ...out, mustSetUpTwoStep: true });
  const d = displaySettings();
  return res.json({
    configured:         isConfigured(),
    baseUrl:            config.jamf?.baseUrl ?? null,
    isAdmin:            isAdmin(req),
    role:               user.role,
    can:                capabilitiesOf(user),
    versionDate:        APP_VERSION.date,
    reportedBy:         d.reportedBy,
    fiscalYearStartMonth: d.fiscalYearStartMonth,
    trackedApps:        scopeTrackedApps(siteScope(req), d.trackedApps),
    requirements:       scopeTrackedApps(siteScope(req), d.requirements),
    patchPolicy:        d.patchPolicy,
    staleDays:          d.staleDays,
    attentionSeenDays:  d.attentionSeenDays,
    refreshHours:       d.refreshHours,
    roleTool:           d.roleTool,
    twoStep:            twoStepStatus(user),
    ...out,
  });
});

// ── Sign-in ──────────────────────────────────────────────────────────────────
const TOO_MANY_ATTEMPTS = 'Too many failed attempts. Sign-in is paused for 15 minutes.';

// Two-step sign-in. An account that has it on is not signed in by its password
// alone: the password earns a pending token, good for five minutes and for
// nothing but POST /api/auth/two-step, where a code from the authenticator app
// (or a recovery code) completes the sign-in. Kept in memory, by hash.
const TWO_STEP_PENDING_MS = 5 * 60 * 1000;
const TWO_STEP_PENDING_TRIES = 5;          // wrong codes before the password has to be typed again
const pendingSignIns = new Map();         // sha256 of the token → { username, expiresAt }
const pendingKey = token => crypto.createHash('sha256').update(String(token)).digest('hex');
function startPendingSignIn(username) {
  const now = Date.now();
  if (pendingSignIns.size >= 1000) for (const [k, v] of pendingSignIns) if (v.expiresAt <= now) pendingSignIns.delete(k);
  if (pendingSignIns.size >= 10000) pendingSignIns.clear();      // nobody waits on that many; each simply signs in again
  const token = crypto.randomBytes(32).toString('hex');
  pendingSignIns.set(pendingKey(token), { username, expiresAt: now + TWO_STEP_PENDING_MS, wrong: 0 });
  return { token, expiresAt: now + TWO_STEP_PENDING_MS };
}
function pendingSignIn(token) {
  if (typeof token !== 'string' || !token || token.length > 200) return null;
  const key = pendingKey(token), p = pendingSignIns.get(key);
  if (!p) return null;
  if (p.expiresAt <= Date.now()) { pendingSignIns.delete(key); return null; }
  return { ...p, key };
}
// What the page needs to know about the caller's own two-step sign-in.
function twoStepStatus(user) {
  const info = accountStore().twoStepInfo(user.username);
  return { on: info.on, since: info.since, recoveryLeft: info.recoveryLeft, required: twoStepRequiredOf(user) };
}
const TWO_STEP_REFUSALS = {
  'wrong-code':     ["That code isn't right. Enter the 6-digit code your authenticator app shows for MDMLens now.", 'Wrong two-step sign-in code'],
  'used-code':      ['That code has already been used. Wait for your authenticator app to show the next one.', 'Two-step sign-in code used a second time'],
  'wrong-recovery': ["That recovery code isn't right, or it has already been used.", 'Wrong recovery code'],
};

// First run: create the first owner. Open to whoever gets there first
// only when there is truly nothing to protect yet — with ADMIN_PASSWORD set it
// asks for that password as proof, and it refuses outright when the account
// file was found damaged (an empty list then doesn't mean a fresh install).
app.post('/api/auth/setup', (req, res) => {
  const ip = req.ip;
  const { username, name, password, adminPassword } = req.body ?? {};
  try {
    const store = accountStore();
    if (store.listUsers().length) return res.status(409).json({ error: 'MDMLens has already been set up. Sign in instead.', code: 'already-set-up' });
    if (accountsFileDamaged()) {
      return res.status(409).json({
        error: 'The account file could not be read and was set aside, so setup is switched off. Restore users.json in the data folder, or remove the users.json.corrupt-* copy to start again.',
        setupBlocked: true,
      });
    }
    if (ENV_ADMIN_PASSWORD) {
      if (signInPaused(req, SETUP_BRAKE)) return res.status(429).json({ error: TOO_MANY_ATTEMPTS });
      if (!checkSetupPassword(adminPassword)) {
        noteSignInFailure(req, SETUP_BRAKE);
        console.warn(`[accounts] Setup refused from ${ip}: wrong ${SETUP_CODE_FROM === 'log' ? 'setup code' : 'admin password'}`);
        return res.status(401).json({ error: SETUP_CODE_FROM === 'log'
          ? 'Enter the setup code from the server log to create the first owner account.'
          : 'Enter the current admin password (the ADMIN_PASSWORD setting) to create the first owner account.', adminPasswordRequired: true });
      }
    }
    const user = store.createFirstAdmin({ username, name, password });
    const session = startAccountSession(req, res, user.username);
    rememberDevice(req, res, user.username);
    console.log(`[accounts] First owner "${user.username}" created from ${ip}`);
    recordAccess(req, user, 'changed', `Created the first owner account "${user.username}"`);
    recordAccess(req, user, 'sign-in', 'Signed in');
    res.json({ success: true, user: store.getUser(user.username), sessionExpires: session.expiresAt });
  } catch (err) { sendAccountError(res, err, 'setup'); }
});

app.post('/api/auth/login', async (req, res) => {
  const ip = req.ip;
  const username = typeof req.body?.username === 'string' ? req.body.username : '';
  if (signInPaused(req, username)) return res.status(429).json({ error: TOO_MANY_ATTEMPTS });
  try {
    const store = accountStore();
    if (accountSetupRequired()) return res.status(409).json({ error: 'No owner account has been created yet.', setupRequired: true });
    const result = await store.verifyLogin(username, req.body?.password);
    if (!result.ok) {
      const known = store.getUser(username);
      // What was typed is kept only when it names an account: an unknown
      // "username" is often a password typed into the wrong box.
      const attempted = known ? { username: known.username, name: known.name } : { username: '', name: '' };
      if (result.reason === 'disabled') {
        // The password was right, so this is not a guess: say so, don't count it.
        recordAccess(req, attempted, 'failed-sign-in', 'Account disabled');
        return res.status(403).json({ error: 'This account has been disabled. Ask an MDMLens administrator if you still need access.', code: 'account-disabled' });
      }
      if (result.reason === 'expired') {
        recordAccess(req, attempted, 'failed-sign-in', 'Temporary password expired');
        return res.status(403).json({ error: 'Your temporary password has expired because it was not used within 7 days. Ask an MDMLens administrator to reset it.', code: 'temporary-password-expired' });
      }
      noteSignInFailure(req, username);
      console.warn(`[accounts] Failed sign-in from ${ip}`);
      recordAccess(req, attempted, 'failed-sign-in', result.reason === 'unknown' ? 'Unknown username' : 'Wrong password');
      return res.status(401).json({ error: 'Incorrect username or password.' });
    }
    if (result.user.twoStep) {
      // Not signed in yet, and the failure counts stay until the code is right too.
      const pending = startPendingSignIn(result.user.username);
      return res.json({ twoStepRequired: true, pendingToken: pending.token, pendingExpires: pending.expiresAt });
    }
    clearSignInFailures(req, username);
    // Required of this account and not set up: signed in, but only as far as setting it up.
    const setUpTwoStep = twoStepRequiredOf(result.user);
    const session = startAccountSession(req, res, result.user.username, { setUpTwoStep });
    rememberDevice(req, res, result.user.username);
    console.log(`[accounts] ${result.user.username} signed in from ${ip}`);
    recordAccess(req, result.user, 'sign-in', 'Signed in');
    const user = store.getUser(result.user.username);
    const out = { success: true, user, mustChangePassword: user.mustChangePassword, sessionExpires: session.expiresAt };
    if (setUpTwoStep) out.mustSetUpTwoStep = true;
    res.json(out);
  } catch (err) { sendAccountError(res, err, 'sign-in'); }
});

// The second step: { pendingToken, code } where code is the six digits from the
// authenticator app or one of the recovery codes. A wrong one counts toward
// the same pauses as a wrong password; the token stays good until its time is up.
app.post('/api/auth/two-step', (req, res) => {
  const ip = req.ip;
  const startAgain = () => res.status(401).json({
    error: 'That took too long. Enter your username and password again.', code: 'two-step-expired', startAgain: true,
  });
  try {
    const pending = pendingSignIn(req.body?.pendingToken);
    if (!pending) return startAgain();
    const { username } = pending;
    if (signInPaused(req, username)) return res.status(429).json({ error: TOO_MANY_ATTEMPTS });
    const store = accountStore();
    const account = store.getUser(username);
    // Disabled, deleted, or two-step was reset since the password was typed.
    if (!account || account.status !== 'active' || !account.twoStep) { pendingSignIns.delete(pending.key); return startAgain(); }
    const check = store.checkTwoStep(username, req.body?.code);
    if (!check.ok) {
      const [error, what] = TWO_STEP_REFUSALS[check.reason] || TWO_STEP_REFUSALS['wrong-code'];
      noteSignInFailure(req, username);
      console.warn(`[accounts] Failed two-step sign-in from ${ip}`);
      recordAccess(req, account, 'failed-sign-in', what);
      // A few wrong codes and this password entry is used up: start again.
      const entry = pendingSignIns.get(pending.key);
      if (entry && ++entry.wrong >= TWO_STEP_PENDING_TRIES) {
        pendingSignIns.delete(pending.key);
        return res.status(401).json({ error: `${error} Too many wrong codes: enter your username and password again.`, code: check.reason, startAgain: true });
      }
      return res.status(401).json({ error, code: check.reason });
    }
    pendingSignIns.delete(pending.key);
    clearSignInFailures(req, username);
    const session = startAccountSession(req, res, username);
    rememberDevice(req, res, username);
    const byRecovery = check.method === 'recovery';
    console.log(`[accounts] ${username} signed in from ${ip}${byRecovery ? ' with a recovery code' : ''}`);
    recordAccess(req, account, 'sign-in', byRecovery
      ? `Signed in with a recovery code (${check.recoveryLeft} left)` : 'Signed in with two-step sign-in');
    const user = store.getUser(username);
    const out = { success: true, user, mustChangePassword: user.mustChangePassword, sessionExpires: session.expiresAt };
    if (byRecovery) out.recoveryLeft = check.recoveryLeft;
    res.json(out);
  } catch (err) { sendAccountError(res, err, 'two-step sign-in'); }
});

app.post('/api/auth/logout', (req, res) => {
  const session = currentSession(req);
  if (session) {
    recordAccess(req, session.user, 'sign-out', 'Signed out');
    try { accountStore().endSession(session.token); } catch (err) { console.warn('[accounts] sign-out:', err.message); }
  }
  setSessionCookie(req, res, '', 0);
  res.json({ success: true });
});

app.get('/api/auth/me', (req, res) => {
  const session = currentSession(req);
  if (!session) return res.status(401).json({ error: 'Sign in to continue.', signInRequired: true });
  const owesTwoStep = mustSetUpTwoStep(req);
  const settled = !session.user.mustChangePassword && !owesTwoStep;
  res.json({
    user: session.user, mustChangePassword: session.user.mustChangePassword, role: session.user.role,
    // On a temporary password, or before a required two-step set-up, nothing is allowed yet.
    can: settled ? capabilitiesOf(session.user) : capabilitiesOf(null),
    isAdmin: isAdmin(req), sessionExpires: session.expiresAt,
    ...(owesTwoStep ? { mustSetUpTwoStep: true } : {}),
  });
});

// Change your own password; this is also how a temporary password is replaced.
// The session making the change stays signed in, the account's others end.
// Signed out answers 401 with signInRequired; a 401 without it means the
// current password was wrong.
app.post('/api/auth/password', (req, res) => {
  const session = currentSession(req);
  if (!session) return res.status(401).json({ error: 'Sign in to continue.', signInRequired: true });
  const { username } = session.user;
  if (ownPasswordPaused(req)) return res.status(429).json({ error: 'Too many failed attempts. Try again in 15 minutes.' });
  try {
    const user = accountStore().changeOwnPassword(username,
      { current: req.body?.current, password: req.body?.password }, { keepToken: session.token });
    sessionBrake.clear(sessionKey(req));
    recordAccess(req, user, 'changed', 'Changed their own password');
    res.json({ success: true, user, mustChangePassword: false });
  } catch (err) {
    if (err instanceof AccountError && err.code === 'wrong-password') noteOwnPasswordFailure(req);
    sendAccountError(res, err, 'password');
  }
});

// Two-step sign-in for your own account. Setting it up: `setup` hands out a new
// authenticator key (and nothing is on yet), `confirm` turns it on once a code
// from the app shows the key arrived, and answers with the recovery codes —
// the only time they are sent. Turning it off and making new recovery codes
// ask for the password again. The key is never sent after `setup`.
const ownAccount = req => currentSession(req).user;
// The set-up address as a QR code for the authenticator app's camera: one string
// of 0s and 1s per row. Drawn by the page; null if it cannot be made, and the
// key can still be typed.
function qrRows(text) {
  try {
    const qr = require('qrcode-generator')(0, 'M');
    qr.addData(text);
    qr.make();
    const n = qr.getModuleCount();
    return Array.from({ length: n }, (_, r) => Array.from({ length: n }, (_, c) => (qr.isDark(r, c) ? '1' : '0')).join(''));
  } catch (err) { console.warn('[accounts] QR code not made:', err.message); return null; }
}
app.post('/api/auth/two-step/setup', (req, res) => {
  try {
    const begun = accountStore().beginTwoStep(ownAccount(req).username);
    res.json({ success: true, ...begun, qr: qrRows(begun.uri) });
  } catch (err) { sendAccountError(res, err, 'two-step setup'); }
});

app.post('/api/auth/two-step/confirm', (req, res) => {
  try {
    const done = accountStore().confirmTwoStep(ownAccount(req).username, req.body?.code);
    req.accountSession = undefined;
    console.log(`[accounts] ${done.user.username} turned on two-step sign-in`);
    recordAccess(req, done.user, 'changed', 'Turned on two-step sign-in');
    res.json({ success: true, user: done.user, recoveryCodes: done.recoveryCodes });
  } catch (err) { sendAccountError(res, err, 'two-step confirm'); }
});

// Both need the password; a wrong one counts as a wrong password does elsewhere.
function withOwnPassword(req, res, where, act) {
  const { username } = ownAccount(req);
  if (ownPasswordPaused(req)) return res.status(429).json({ error: 'Too many failed attempts. Try again in 15 minutes.' });
  try {
    act(username);
    sessionBrake.clear(sessionKey(req));
  } catch (err) {
    if (err instanceof AccountError && err.code === 'wrong-password') noteOwnPasswordFailure(req);
    sendAccountError(res, err, where);
  }
}

app.post('/api/auth/two-step/off', (req, res) => {
  if (twoStepRequiredOf(ownAccount(req))) {
    return res.status(409).json({
      error: 'Two-step sign-in is required for Owners and Administrators, so it cannot be turned off. With a new phone, ask an Owner to reset it for you.',
      code: 'two-step-required',
    });
  }
  withOwnPassword(req, res, 'two-step off', username => {
    const user = accountStore().turnOffTwoStep(username, { password: req.body?.password });
    console.log(`[accounts] ${username} turned off two-step sign-in`);
    recordAccess(req, user, 'changed', 'Turned off two-step sign-in');
    res.json({ success: true, user });
  });
});

app.post('/api/auth/two-step/recovery-codes', (req, res) => {
  withOwnPassword(req, res, 'recovery codes', username => {
    const made = accountStore().newRecoveryCodes(username, { password: req.body?.password });
    recordAccess(req, made.user, 'changed', 'Made new recovery codes for two-step sign-in');
    res.json({ success: true, user: made.user, recoveryCodes: made.recoveryCodes });
  });
});

// The requirement itself: { required: true | false }, an owner's to set. Turning
// it on signs nobody out, the owner included: each owner and administrator
// without two-step sign-in is taken through setting it up at their next sign-in.
// { minutes }: one of IDLE_CHOICES. Applies to every session at once, the
// Owner's own included (each one's last activity counts from when it happened).
app.put('/api/admin/idle-timeout', requireCan('configure'), (req, res) => {
  const minutes = req.body?.minutes;
  if (!IDLE_CHOICES.includes(minutes)) return res.status(400).json({ error: `Choose one of: ${IDLE_CHOICES.join(', ')} minutes.` });
  if (minutes !== idleMinutes()) {
    config.access = { ...(config.access || {}), idleMinutes: minutes };
    saveConfig();
    console.log(`[admin] Sign-out after inactivity: ${minutes} minutes`);
    logAccess(req, 'changed', `Set the sign-out after inactivity to ${minutes} minutes`);
  }
  res.json({ success: true, minutes: idleMinutes(), choices: IDLE_CHOICES });
});

app.put('/api/admin/two-step-policy', requireCan('configure'), (req, res) => {
  const required = req.body?.required;
  if (typeof required !== 'boolean') return res.status(400).json({ error: 'Send required as true or false.' });
  if (required !== twoStepPolicy()) {
    config.access = { ...(config.access || {}), requireTwoStep: required };
    saveConfig();
    console.log(`[admin] Two-step sign-in for owners and administrators: ${required ? 'required' : 'not required'}`);
    logAccess(req, 'changed', `${required ? 'Turned on' : 'Turned off'} the two-step sign-in requirement for Owners and Administrators`);
  }
  res.json({ success: true, required: twoStepPolicy() });
});

// ── User accounts ────────────────────────────────────────────────────────────
// Owners and administrators manage accounts, auditors may read the list. Who
// may do what to whom is canManage() in lib/accounts.js: an administrator
// never touches or makes an owner, and one limited to some sites only handles
// accounts inside those sites.
async function sitesText(sites) {
  return sites ? scopeLabel(await siteNames(), new Set(sites)) : 'All sites';
}
// Answers the refusal and returns true when the caller may not do this to `target`.
function manageRefused(req, res, target, patch, what) {
  const verdict = canManage(currentUser(req), target, patch);
  if (verdict.ok) return false;
  refuse(req, res, what, verdict.message);
  return true;
}

app.get('/api/admin/users', requireCan('viewUsers'), (req, res) => {
  try {
    const log = accessLog(), me = currentUser(req);
    const rows = accountStore().listUsers().map(u => ({ ...u, manageable: canManage(me, u).ok }));
    // A site-limited administrator sees the accounts in their care, and their own.
    const mine = siteScope(req) ? rows.filter(u => u.manageable || u.username === me.username) : rows;
    res.json({ users: mine.map(u => ({ ...u, summary: log.summary(u.username) })) });
  } catch (err) { sendAccountError(res, err, 'list'); }
});

// The temporary password goes back once, in this response, and nowhere else.
app.post('/api/admin/users', requireCan('manageUsers'), async (req, res) => {
  const { username, name, role, sites } = req.body ?? {};
  if (manageRefused(req, res, null, { role, sites }, `Creating ${ROLE_NAMES[role] ? `the ${ROLE_NAMES[role]} account` : 'an account'} "${brakeName(username)}"`)) return;
  try {
    const made = accountStore().createUser({ username, name, role, sites }, currentUser(req).username);
    console.log(`[accounts] ${currentUser(req).username} created the account "${made.user.username}"`);
    logAccess(req, 'changed', `Created the account "${made.user.username}" for ${made.user.name} (${ROLE_NAMES[made.user.role]})`, await sitesText(made.user.sites));
    res.json({ success: true, user: made.user, temporaryPassword: made.temporaryPassword });
  } catch (err) { sendAccountError(res, err, 'create'); }
});

app.put('/api/admin/users/:username', requireCan('manageUsers'), async (req, res) => {
  const body = req.body ?? {};
  const patch = {};
  for (const k of ['username', 'name', 'role', 'sites', 'status']) if (body[k] !== undefined) patch[k] = body[k];
  try {
    const store = accountStore();
    const before = store.getUser(req.params.username);
    if (!before) return res.status(404).json({ error: 'That account no longer exists.', code: 'not-found' });
    if (manageRefused(req, res, before, patch, `Changing the account "${before.username}"`)) return;
    const user = store.updateUser(before.username, patch, currentUser(req).username);
    const changes = [];
    if (before.name !== user.name) changes.push(`name to "${user.name}"`);
    if (JSON.stringify(before.sites) !== JSON.stringify(user.sites)) changes.push(`sites to ${await sitesText(user.sites)}`);
    if (before.status !== user.status) changes.push(user.status === 'disabled' ? 'disabled it' : 'enabled it');
    if (before.status !== user.status && user.status === 'active') clearUserBrake(user.username);
    if (before.role !== user.role || changes.length) console.log(`[accounts] ${currentUser(req).username} changed the account "${user.username}"`);
    if (before.role !== user.role) logAccess(req, 'changed', `Changed ${user.username} from ${ROLE_NAMES[before.role]} to ${ROLE_NAMES[user.role]}`);
    if (changes.length) logAccess(req, 'changed', `Changed the account "${user.username}": ${changes.join('; ')}`);
    res.json({ success: true, user });
  } catch (err) { sendAccountError(res, err, 'update'); }
});

app.post('/api/admin/users/:username/reset-password', requireCan('manageUsers'), (req, res) => {
  try {
    const store = accountStore();
    const target = store.getUser(req.params.username);
    if (!target) return res.status(404).json({ error: 'That account no longer exists.', code: 'not-found' });
    if (manageRefused(req, res, target, {}, `Resetting the password of the account "${target.username}"`)) return;
    const made = store.resetPassword(target.username, currentUser(req).username);
    clearUserBrake(made.user.username);
    console.log(`[accounts] ${currentUser(req).username} reset the password of "${made.user.username}"`);
    logAccess(req, 'changed', `Reset the password of the account "${made.user.username}"`);
    res.json({ success: true, user: made.user, temporaryPassword: made.temporaryPassword });
  } catch (err) { sendAccountError(res, err, 'reset'); }
});

// For a lost or replaced phone: removes the account's authenticator key and
// recovery codes, so its password alone signs in until it is set up again.
// Your own is turned off on the Profile page, with your password.
app.post('/api/admin/users/:username/reset-two-step', requireCan('manageUsers'), (req, res) => {
  try {
    const store = accountStore();
    const target = store.getUser(req.params.username);
    if (!target) return res.status(404).json({ error: 'That account no longer exists.', code: 'not-found' });
    if (manageRefused(req, res, target, {}, `Resetting two-step sign-in for the account "${target.username}"`)) return;
    if (target.username === currentUser(req).username) {
      return res.status(400).json({ error: 'To turn two-step sign-in off for your own account, use your Profile page.', code: 'self' });
    }
    if (!target.twoStep) return res.status(409).json({ error: 'Two-step sign-in is not on for this account.', code: 'two-step-off' });
    const { user } = store.resetTwoStep(target.username);
    console.log(`[accounts] ${currentUser(req).username} reset two-step sign-in for "${user.username}"`);
    logAccess(req, 'changed', `Reset two-step sign-in for the account "${user.username}"`);
    res.json({ success: true, user });
  } catch (err) { sendAccountError(res, err, 'two-step reset'); }
});

// The page makes the person type the username; the same proof is asked for here.
app.delete('/api/admin/users/:username', requireCan('manageUsers'), (req, res) => {
  try {
    const store = accountStore();
    const target = store.getUser(req.params.username);
    if (!target) return res.status(404).json({ error: 'That account no longer exists.', code: 'not-found' });
    if (manageRefused(req, res, target, {}, `Deleting the account "${target.username}"`)) return;
    if (req.body?.confirm !== target.username) {
      return res.status(400).json({ error: `Type the username "${target.username}" to confirm.`, code: 'confirm-required' });
    }
    const gone = store.deleteUser(target.username, currentUser(req).username);
    console.log(`[accounts] ${currentUser(req).username} deleted the account "${gone.username}"`);
    logAccess(req, 'changed', `Deleted the account "${gone.username}" (${gone.name})`);
    res.json({ success: true, user: gone });
  } catch (err) { sendAccountError(res, err, 'delete'); }
});

// ── Access history ───────────────────────────────────────────────────────────
// Filters from the query string. `type` is one type or several, comma-separated.
function historyFilters(q) {
  const text = v => (typeof v === 'string' ? v.trim().slice(0, 200) : '');
  const types = text(q.type) ? text(q.type).split(',').map(x => x.trim()).filter(Boolean) : [];
  const bad = types.find(t => !accessLog().TYPES.includes(t));
  if (bad) { const err = new Error(`Unknown entry type "${bad}".`); err.userError = true; throw err; }
  return {
    user: text(q.user), type: types.length ? types : null, since: text(q.since), until: text(q.until),
    search: text(q.search), site: text(q.site),
    limit: text(q.limit) ? text(q.limit) : undefined, offset: text(q.offset) ? text(q.offset) : undefined,
  };
}

// A site-limited administrator reads the history of the accounts in their care
// and their own (the same accounts GET /api/admin/users lists for them), never
// anyone else's. null = no limit.
function historyAccounts(req) {
  if (!siteScope(req)) return null;
  const me = currentUser(req);
  return accountStore().listUsers().filter(u => u.username === me.username || canManage(me, u).ok).map(u => u.username);
}

app.get('/api/admin/access-history', requireCan('viewAccessHistory'), (req, res) => {
  let filters;
  try { filters = { ...historyFilters(req.query), users: historyAccounts(req) }; } catch (err) { return res.status(400).json({ error: err.message }); }
  if (req.query.format === 'csv') {
    if (!allowed(req, 'exportLogs')) return refuse(req, res, 'Exporting the access history');
    const csv = accessLog().exportCsv(filters);
    logAccess(req, 'downloaded', `Access history (CSV, ${csv.split('\r\n').length - 2} entries)`);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="MDMLens-access-history-${new Date().toISOString().slice(0, 10)}.csv"`);
    return res.send(csv);
  }
  res.json(accessLog().query(filters));
});

app.get('/api/me/access-history', (req, res) => {
  let filters;
  try { filters = historyFilters(req.query); } catch (err) { return res.status(400).json({ error: err.message }); }
  res.json(accessLog().query({ ...filters, user: currentUser(req).username }));
});

// Lists are turned into CSV files in the browser, so the page says when it has
// made one. Only the kinds below, a site the account may see, and a row count.
const DOWNLOAD_KINDS = {
  'computers-csv': 'Computers list (CSV)',
  'mobile-csv':    'Mobile devices list (CSV)',
  'apps-csv':      'Tracked apps (CSV)',
  'roles-csv':     'Device roles (CSV)',
  'trends-csv':    'Trends (CSV)',
  'replacement-csv': 'Replacement planning (CSV)',
  'compliance-csv': 'Compliance (CSV)',
};
app.post('/api/log/download', async (req, res) => {
  const { kind, rows } = req.body ?? {};
  const site = String(req.body?.site ?? 'all');
  if (typeof kind !== 'string' || !Object.hasOwn(DOWNLOAD_KINDS, kind)) return res.status(400).json({ error: 'Unknown kind of download.' });
  if (!/^(all|-?\d{1,10})$/.test(site)) return res.status(400).json({ error: 'Unknown site' });
  const scope = siteScope(req);
  if (scope && site !== 'all' && !scope.has(site)) {
    logAccess(req, 'denied', `${DOWNLOAD_KINDS[kind]} for a site outside this account's sites`);
    return res.status(403).json({ error: "Your account doesn't include that site." });
  }
  const n = Number(rows);
  const count = Number.isInteger(n) && n >= 0 && n <= 10000000 ? `, ${n} ${n === 1 ? 'row' : 'rows'}` : '';
  const names = await siteNames();
  logAccess(req, 'downloaded', `${DOWNLOAD_KINDS[kind].replace(')', `${count})`)}`, site === 'all' ? scopeLabel(names, scope) : siteLabel(names, site));
  res.json({ success: true });
});

app.get('/api/admin/config', requireCan('readSettings'), (req, res) => {
  const j = config.jamf || {};
  res.json({
    baseUrl:         j.baseUrl ?? '',
    clientId:        j.clientId ?? '',
    hasSecret:       !!j.clientSecret,
    allowSelfSigned: !!j.baseUrl && jamfTlsRelaxed(j),
    selfSignedFromEnv: ENV_ALLOW_SELF_SIGNED,
    orgName:         displaySettings().orgName,
    reportedBy:      displaySettings().reportedBy,
    fiscalYearStartMonth: displaySettings().fiscalYearStartMonth,
    trackedApps:     scopeTrackedApps(siteScope(req), displaySettings().trackedApps),
    requirements:    scopeTrackedApps(siteScope(req), displaySettings().requirements),
    patchPolicy:     displaySettings().patchPolicy,
    staleDays:       displaySettings().staleDays,
    attentionSeenDays: displaySettings().attentionSeenDays,
    refreshHours:    displaySettings().refreshHours,
    roleTool:        displaySettings().roleTool,
    updatedAt:       j.updatedAt ?? null,
    tokenExpiresAt:  (jamfToken && jamfToken.baseUrl === j.baseUrl && jamfToken.clientId === j.clientId) ? jamfToken.expiresAt : null,
    requireTwoStep:  twoStepPolicy(),
    idleMinutes:     idleMinutes(),
    idleChoices:     IDLE_CHOICES,
    mobileSource:    mobileSource.via ? mobileSource : null,
  });
});

// Save Jamf settings. The credentials are verified against Jamf before they
// are stored. Leave clientSecret blank to keep the stored one.
app.put('/api/admin/config', requireCan('configure'), async (req, res) => {
  const { baseUrl: rawUrl, clientId, clientSecret, allowSelfSigned: rawAllow } = req.body ?? {};
  let baseUrl;
  try {
    const u = new URL(String(rawUrl || '').trim());
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('bad protocol');
    baseUrl = (u.origin + u.pathname).replace(/\/+$/, '');
  } catch {
    return res.status(400).json({ error: 'Enter a valid Jamf Pro URL, e.g. https://yourorg.jamfcloud.com' });
  }
  const refusal = jamfUrlRefusal(new URL(baseUrl));
  if (refusal) return res.status(400).json({ error: refusal });
  const id = String(clientId || '').trim();
  if (!id) return res.status(400).json({ error: 'Client ID is required.' });

  const prev = config.jamf || {};
  const sameClient = prev.baseUrl === baseUrl && prev.clientId === id;
  const secret = (typeof clientSecret === 'string' && clientSecret) ? clientSecret : (sameClient ? prev.clientSecret : '');
  if (!secret) return res.status(400).json({ error: 'Client secret is required.' });

  // The certificate choice: what was sent; else what this instance already had; else checked.
  const allow = typeof rawAllow === 'boolean' ? rawAllow : (prev.baseUrl === baseUrl && prev.allowSelfSigned === true);
  let token;
  try {
    token = await requestClientToken({ baseUrl, clientId: id, clientSecret: secret, allowSelfSigned: allow });
  } catch (err) {
    console.warn('[admin] Credential check failed:', err.message);
    return res.status(err.status ? 400 : 502).json({
      error: err.status ? err.message : (isCertError(err) ? certHelp(err) : `Could not reach Jamf Pro: ${err.message}`),
    });
  }

  const instanceChanged = prev.baseUrl !== baseUrl;
  await invalidateToken();
  // Carry a legacy jamf.reportedBy over into display settings once.
  if (prev.reportedBy && !config.display?.reportedBy) {
    config.display = { ...(config.display || {}), reportedBy: prev.reportedBy };
  }
  config.jamf = {
    baseUrl,
    clientId: id,
    clientSecret: secret,
    allowSelfSigned: allow,
    updatedAt: new Date().toISOString(),
  };
  saveConfig();
  jamfToken = token;
  if (instanceChanged) clearCache();      // cached devices belong to the old instance
  console.log(`[admin] Jamf settings saved: client ${id} @ ${baseUrl}${allow === true ? ' (certificate not checked)' : ''}`);
  logAccess(req, 'changed', `Saved the Jamf Pro connection (${baseUrl}, client ${id}${allow === true ? ', self-signed certificate allowed' : ''})`);
  res.json({ success: true, baseUrl });
});

app.delete('/api/admin/config', requireCan('configure'), async (req, res) => {
  await invalidateToken();
  delete config.jamf;
  saveConfig();
  clearCache();
  console.log('[admin] Jamf settings removed');
  logAccess(req, 'changed', 'Removed the Jamf Pro connection');
  res.json({ success: true });
});

// What a save of the display settings changed, as one line for the access
// history; null when nothing did.
function describeDisplayChange(a, b) {
  const out = [], rule = r => (r.mode === 'minimum' ? `${r.version} or newer` : r.mode);
  if (a.orgName !== b.orgName) out.push(`organization name to "${b.orgName}"`);
  if (a.reportedBy !== b.reportedBy) out.push(`report author to "${b.reportedBy}"`);
  if (a.fiscalYearStartMonth !== b.fiscalYearStartMonth) out.push(`fiscal year start to month ${b.fiscalYearStartMonth}`);
  if (a.staleDays !== b.staleDays) out.push(`stale devices to ${b.staleDays} days`);
  if (a.attentionSeenDays !== b.attentionSeenDays) out.push(`Needs attention to ${b.attentionSeenDays ? `devices seen in the last ${b.attentionSeenDays} days` : 'every device'}`);
  if (a.refreshHours !== b.refreshHours) out.push(`automatic refresh to ${b.refreshHours ? `every ${b.refreshHours} ${b.refreshHours === 1 ? 'hour' : 'hours'}` : 'off'}`);
  if (JSON.stringify(a.patchPolicy) !== JSON.stringify(b.patchPolicy)) out.push(`patching target to macOS ${rule(b.patchPolicy.mac)}, iOS ${rule(b.patchPolicy.ios)}`);
  if (JSON.stringify(a.roleTool) !== JSON.stringify(b.roleTool)) {
    out.push(`device roles to ${b.roleTool.enabled ? `on ("${b.roleTool.name}", attribute "${b.roleTool.attribute}")` : 'off'}`);
  }
  const key = x => x.bundleId.toLowerCase();
  const was = new Map(a.trackedApps.map(x => [key(x), x])), now = new Map(b.trackedApps.map(x => [key(x), x]));
  const added = b.trackedApps.filter(x => !was.has(key(x))).map(x => x.name);
  const removed = a.trackedApps.filter(x => !now.has(key(x))).map(x => x.name);
  const edited = b.trackedApps.filter(x => was.has(key(x)) && JSON.stringify(was.get(key(x))) !== JSON.stringify(x)).map(x => x.name);
  if (added.length) out.push(`tracked apps added: ${added.join(', ')}`);
  if (removed.length) out.push(`tracked apps removed: ${removed.join(', ')}`);
  if (edited.length) out.push(`tracked apps changed: ${edited.join(', ')}`);
  const rWas = new Map(a.requirements.map(x => [x.id, x])), rNow = new Map(b.requirements.map(x => [x.id, x]));
  const rAdded = b.requirements.filter(x => !rWas.has(x.id)).map(x => x.name);
  const rRemoved = a.requirements.filter(x => !rNow.has(x.id)).map(x => x.name);
  const rEdited = b.requirements.filter(x => rWas.has(x.id) && JSON.stringify(rWas.get(x.id)) !== JSON.stringify(x)).map(x => x.name);
  if (rAdded.length) out.push(`compliance requirements added: ${rAdded.join(', ')}`);
  if (rRemoved.length) out.push(`compliance requirements removed: ${rRemoved.join(', ')}`);
  if (rEdited.length) out.push(`compliance requirements changed: ${rEdited.join(', ')}`);
  return out.length ? `Changed settings: ${out.join('; ')}` : null;
}

// Display settings: organization name, PDF "Reported by", fiscal year, tracked
// apps. The page saves each one as it changes, so only the fields present in
// the request are touched.
app.put('/api/admin/display', requireCan('configure'), (req, res) => {
  const { orgName, reportedBy, trackedApps, requirements, fiscalYearStartMonth, patchPolicy, staleDays, attentionSeenDays, refreshHours, roleTool } = req.body ?? {};
  const current = displaySettings();
  const next = { ...current };
  if (orgName !== undefined) next.orgName = String(orgName ?? '').trim().slice(0, 80);
  if (reportedBy !== undefined) next.reportedBy = String(reportedBy ?? '').trim().slice(0, 120);
  if (fiscalYearStartMonth !== undefined) {
    const fyMonth = Number(fiscalYearStartMonth);
    if (!Number.isInteger(fyMonth) || fyMonth < 1 || fyMonth > 12) {
      return res.status(400).json({ error: 'Fiscal year start must be a month from 1 to 12.' });
    }
    next.fiscalYearStartMonth = fyMonth;
  }
  if (staleDays !== undefined) {
    const n = Number(staleDays);
    if (!Number.isInteger(n) || n < 7 || n > 365) return res.status(400).json({ error: 'Stale devices: choose between 7 and 365 days.' });
    next.staleDays = n;
  }
  if (attentionSeenDays !== undefined) {
    // null, '' or 0: every device.
    const off = attentionSeenDays === null || attentionSeenDays === '' || attentionSeenDays === 0;
    if (!off && fleet.seenLimit(attentionSeenDays) === null) return res.status(400).json({ error: 'Needs attention: choose between 1 and 3650 days, or leave it empty for every device.' });
    next.attentionSeenDays = off ? null : fleet.seenLimit(attentionSeenDays);
  }
  if (refreshHours !== undefined) {
    if (!REFRESH_HOURS.includes(refreshHours)) return res.status(400).json({ error: `Automatic refresh: choose ${REFRESH_HOURS.filter(Boolean).join(', ')} hours, or 0 for off.` });
    next.refreshHours = refreshHours;
  }
  if (patchPolicy !== undefined) {
    try {
      next.patchPolicy = {
        mac: patchPolicy?.mac === undefined ? current.patchPolicy.mac : parsePolicyRule(patchPolicy.mac, 'macOS', '15.6'),
        ios: patchPolicy?.ios === undefined ? current.patchPolicy.ios : parsePolicyRule(patchPolicy.ios, 'iOS / iPadOS', '18.5'),
      };
    } catch (err) { return res.status(400).json({ error: err.message }); }
  }
  if (roleTool !== undefined) {
    const r = { ...current.roleTool };
    if (roleTool?.enabled !== undefined) r.enabled = roleTool.enabled === true;
    if (roleTool?.name !== undefined) r.name = String(roleTool.name ?? '').replace(/\s+/g, ' ').trim().slice(0, 40) || 'Jamf Setup';
    if (roleTool?.attribute !== undefined) r.attribute = String(roleTool.attribute ?? '').trim().slice(0, 200);
    next.roleTool = r;
  }
  if (trackedApps !== undefined) {
    try { next.trackedApps = normalizeTrackedApps(trackedApps); }
    catch (err) { return res.status(400).json({ error: err.message }); }
  }
  if (requirements !== undefined) {
    try { next.requirements = requirementsLib.normalizeRequirements(requirements); }
    catch (err) { return res.status(400).json({ error: err.message }); }
  }

  config.display = next;
  if (config.jamf) delete config.jamf.reportedBy;
  saveConfig();
  // Each device cache only holds the apps of its platform that were tracked
  // when it was built (which sites an app applies to doesn't matter to it).
  const ids = (list, mac) => list.filter(a => (a.platform === 'mac') === mac).map(a => a.bundleId.toLowerCase()).sort().join('\n');
  // …and only what the compliance requirements of its platform checked then.
  const needsChanged = p => requirementsLib.needsKey(next.requirements, p) !== requirementsLib.needsKey(current.requirements, p);
  const macAppsChanged = ids(next.trackedApps, true) !== ids(current.trackedApps, true) || needsChanged('mac');
  const mobileNeedsChanged = needsChanged('mobile');
  const appsChanged = macAppsChanged || mobileNeedsChanged || ids(next.trackedApps, false) !== ids(current.trackedApps, false);
  // The computer cache likewise holds only the Mac apps tracked then.
  if (macAppsChanged) {
    try { fs.rmSync(COMPUTERS_CACHE, { force: true }); } catch { /* ignore */ }
  }
  // …and the role read from the extension attribute that was chosen then.
  const roleKey = r => (r.enabled && r.attribute ? r.attribute.toLowerCase() : '');
  const rolesChanged = roleKey(next.roleTool) !== roleKey(current.roleTool);
  if (ids(next.trackedApps, false) !== ids(current.trackedApps, false) || rolesChanged || mobileNeedsChanged) {
    try { fs.rmSync(MOBILE_CACHE, { force: true }); } catch { /* ignore */ }
  }
  console.log(`[admin] Display settings saved (${Object.keys(req.body ?? {}).join(', ') || 'no changes'})`);
  const changed = describeDisplayChange(current, next);
  if (changed) logAccess(req, 'changed', changed);
  res.json({ success: true, appsChanged, rolesChanged, ...displaySettings() });
});

// Names of the mobile device extension attributes in Jamf Pro, so the admin
// can pick the one that holds the role instead of typing it.
app.get('/api/admin/mobile-attributes', requireCan('readSettings'), async (_req, res) => {
  if (!isConfigured()) return res.json({ attributes: [] });
  try {
    const r = await jamfRequest('GET', '/JSSResource/mobiledeviceextensionattributes');
    if (r.status !== 200) {
      return res.json({ attributes: [], error: r.status === 401 || r.status === 403
        ? 'The API role cannot list extension attributes. Add the "Read Mobile Device Extension Attributes" privilege, or type the name.'
        : `Jamf Pro returned ${r.status} for the list of extension attributes. Type the name instead.` });
    }
    let list = r.data?.mobile_device_extension_attributes?.mobile_device_extension_attribute ?? r.data?.mobile_device_extension_attributes ?? [];
    if (!Array.isArray(list)) list = list ? [list] : [];
    const names = [...new Set(list.map(x => String(x?.name ?? '').trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));
    res.json({ attributes: names });
  } catch (err) {
    res.json({ attributes: [], error: `Could not reach Jamf Pro (${err.message}). Type the name instead.` });
  }
});

// Names to choose from when writing a compliance requirement: the extension
// attributes and configuration profiles of one platform in Jamf Pro. Each list
// is read on its own; one the API role may not read comes back empty with why.
const REQUIREMENT_LOOKUPS = {
  mac: {
    attributes: { path: '/JSSResource/computerextensionattributes', list: d => d?.computer_extension_attributes?.computer_extension_attribute ?? d?.computer_extension_attributes, privilege: 'Read Computer Extension Attributes' },
    profiles: { path: '/JSSResource/osxconfigurationprofiles', list: d => d?.os_x_configuration_profiles?.os_x_configuration_profile ?? d?.os_x_configuration_profiles, privilege: 'Read macOS Configuration Profiles' },
  },
  mobile: {
    attributes: { path: '/JSSResource/mobiledeviceextensionattributes', list: d => d?.mobile_device_extension_attributes?.mobile_device_extension_attribute ?? d?.mobile_device_extension_attributes, privilege: 'Read Mobile Device Extension Attributes' },
    profiles: { path: '/JSSResource/mobiledeviceconfigurationprofiles', list: d => d?.configuration_profiles?.configuration_profile ?? d?.configuration_profiles, privilege: 'Read iOS Configuration Profiles' },
  },
};
app.get('/api/admin/requirement-lookups', requireCan('readSettings'), async (req, res) => {
  const platform = req.query.platform === 'mac' ? 'mac' : 'mobile';
  if (!isConfigured()) return res.json({ attributes: [], profiles: [], notes: [] });
  const notes = [], out = {};
  await Promise.all(Object.entries(REQUIREMENT_LOOKUPS[platform]).map(async ([key, l]) => {
    out[key] = [];
    try {
      const r = await jamfRequest('GET', l.path);
      if (r.status !== 200) {
        notes.push(r.status === 401 || r.status === 403 ? `To list ${key === 'profiles' ? 'profiles' : 'extension attributes'}, add the "${l.privilege}" privilege to the API role, or type the name.`
          : `Jamf Pro returned ${r.status} for the list of ${key === 'profiles' ? 'profiles' : 'extension attributes'}. Type the name instead.`);
        return;
      }
      out[key] = [...new Set(asList(l.list(r.data)).map(x => String(x?.name ?? '').trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));
    } catch (err) {
      notes.push(`Could not reach Jamf Pro (${err.message}). Type the name instead.`);
    }
  }));
  res.json({ attributes: out.attributes, profiles: out.profiles, notes: [...new Set(notes)] });
});

// The raw debug dumps are for an owner only.
app.use('/api/debug', requireCan('configure'));

// Everything below talks to Jamf and needs the shared credentials.
app.use(['/api/sites', '/api/computers', '/api/mobile-devices', '/api/debug'], requireConfigured);

// Sites — fetch all sites from Jamf Pro
app.get('/api/sites', async (req, res) => {
  try {
    const sitesRes = await jamfRequest('GET', '/api/v1/sites');
    if (sitesRes.status !== 200) throw new Error(`Jamf API returned ${sitesRes.status}`);
    const every = sitesRes.data?.results ?? sitesRes.data ?? [];
    const scope = siteScope(req);
    const sites = scope ? every.filter(x => scope.has(String(x?.id))) : every;
    res.json({ sites, total: sites.length });
  } catch (err) {
    console.error('[sites]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Managed status of a computers-inventory record. Tries every known field path
// across Jamf Pro versions; the list and the detail page must agree.
function computerManaged(c) {
  return !!(
    c.managed ??
    c.general?.managed ??
    c.general?.mdmCapable?.capable ??
    (c.general?.managementId ? true : undefined) ??
    false
  );
}

// ── Device loaders ───────────────────────────────────────────────────────────
// Both return { data, ts } from the on-disk cache, or fetch from Jamf when the
// cache is missing/outdated or `force` is set. Shared by the list endpoints and
// the PDF reports.

const COMPUTER_SECTIONS_BASE = ['GENERAL', 'HARDWARE', 'OPERATING_SYSTEM', 'SECURITY'];
// Needed by the FileVault and life-cycle reports.
const COMPUTER_SECTIONS_FULL = [...COMPUTER_SECTIONS_BASE, 'DISK_ENCRYPTION', 'USER_AND_LOCATION', 'PURCHASING'];
// Disk sizes, for the hardware inventory report. Asked for on top of the rest and
// dropped first if Jamf refuses, so the reports above never lose their data to it.
const COMPUTER_SECTIONS_STORAGE = [...COMPUTER_SECTIONS_FULL, 'STORAGE'];
// Size of the startup volume in megabytes, or null when Jamf did not report it.
function bootDiskMb(c) {
  let boot = null;
  for (const disk of (Array.isArray(c.storage?.disks) ? c.storage.disks : [])) {
    for (const part of (Array.isArray(disk?.partitions) ? disk.partitions : [])) {
      if (part?.partitionType === 'BOOT') boot = part;
    }
  }
  const n = Number(boot?.sizeMegabytes);
  return Number.isFinite(n) && n > 0 ? n : null;
}
// Free space on the startup volume in megabytes, or null when Jamf did not report it.
function bootFreeMb(c) {
  const n = Number(c.storage?.bootDriveAvailableSpaceMegabytes);
  if (Number.isFinite(n) && n >= 0 && c.storage?.bootDriveAvailableSpaceMegabytes !== null) return n;
  for (const disk of (Array.isArray(c.storage?.disks) ? c.storage.disks : [])) {
    for (const part of (Array.isArray(disk?.partitions) ? disk.partitions : [])) {
      const free = Number(part?.availableMegabytes);
      if (part?.partitionType === 'BOOT' && part.availableMegabytes !== null && Number.isFinite(free) && free >= 0) return free;
    }
  }
  return null;
}

// The assigned user's name and username go to the UI (the device lists can show
// them as columns, and the device pages always did). Email addresses stay in
// the server-side cache for the admin-only FileVault report and are never sent
// to the (unauthenticated) UI.
const COMPUTER_PRIVATE_FIELDS = ['email'];
function publicComputer(c) {
  const out = { ...c };
  for (const k of COMPUTER_PRIVATE_FIELDS) delete out[k];
  return out;
}

// How far a refresh from Jamf has got, for the page's "Refreshing: 3,200 of
// 6,935 mobile devices" (GET /api/refresh-progress). Per list: null when idle,
// else { done, total (null until Jamf says), startedAt }.
const refreshProgress = { computers: null, mobile: null };
const progressStart = kind => { refreshProgress[kind] = { done: 0, total: null, startedAt: Date.now() }; };
const progressTo = (kind, done, total) => { if (refreshProgress[kind]) Object.assign(refreshProgress[kind], { done, total: total ?? refreshProgress[kind].total }); };

let computersInflight = null;
async function getComputers(force = false) {
  if (!force) {
    const cached = loadCache(COMPUTERS_CACHE);
    if (cached?.data) return cached;
  }
  if (computersInflight) return computersInflight;
  computersInflight = (async () => {
    console.log(`[computers] Fetching from Jamf API${force ? ' (refresh requested)' : ''}…`);
    progressStart('computers');
    const onPage = (done, total) => progressTo('computers', done, total);
    const url = sections => '/api/v1/computers-inventory?' + sections.map(x => `section=${x}`).join('&');
    // Installed apps only when a Mac app is tracked or required: the section is
    // large. Profiles and extension attributes only when a requirement checks them.
    const needs = requirementsLib.needsOf(displaySettings().requirements, 'mac');
    const macApps = new Set([...displaySettings().trackedApps.filter(a => a.platform === 'mac').map(a => a.bundleId.toLowerCase()), ...needs.apps]);
    const extras = [...(macApps.size ? ['APPLICATIONS'] : []), ...(needs.profiles.size ? ['CONFIGURATION_PROFILES'] : []), ...(needs.attributes.size ? ['EXTENSION_ATTRIBUTES'] : [])];
    let raw, gotExtras = extras.length > 0;
    try {
      try {
        try {
          raw = await fetchAllPages(url([...COMPUTER_SECTIONS_STORAGE, ...extras]), { strict: true, onPage });
        } catch (err) {
          if (!extras.length) throw err;
          gotExtras = false;
          console.warn(`[computers] Inventory with the ${extras.join(', ').toLowerCase()} section${extras.length > 1 ? 's' : ''} failed (${err.message}); retrying without; tracked Mac apps and compliance requirements on Macs can't be judged until it works`);
          raw = await fetchAllPages(url(COMPUTER_SECTIONS_STORAGE), { strict: true, onPage });
        }
      } catch (err) {
        console.warn(`[computers] Inventory with the storage section failed (${err.message}); retrying without it`);
        raw = await fetchAllPages(url(COMPUTER_SECTIONS_FULL), { strict: true, onPage });
      }
    } catch (err) {
      // An older Jamf Pro (or a narrower API role) may refuse the extra
      // sections; the dashboard itself only needs the base four.
      console.warn(`[computers] Full inventory sections failed (${err.message}); retrying with base sections`);
      raw = await fetchAllPages(url(COMPUTER_SECTIONS_BASE), { strict: true, onPage });
    }
    const computers = raw.map(c => {
      const de = c.diskEncryption ?? {}, ul = c.userAndLocation ?? {}, pu = c.purchasing ?? {};
      return {
        id:                         c.id,
        udid:                       c.udid,
        name:                       c.general?.name ?? c.name ?? '',
        serialNumber:               c.hardware?.serialNumber ?? '',
        mdmManaged:                 computerManaged(c),
        operatingSystemVersion:     c.operatingSystem?.version ?? c.operatingSystemVersion ?? '',
        hardwareModel:              c.hardware?.model ?? c.hardware?.modelIdentifier ?? c.hardwareModel ?? '',
        siteId:                     c.site?.id ?? c.general?.site?.id ?? '-1',
        bootstrapTokenAllowed:      c.security?.bootstrapTokenAllowed ?? null,
        bootstrapTokenEscrowedStatus: c.security?.bootstrapTokenEscrowedStatus ?? null,
        lastContactTime:            c.general?.lastContactTime ?? null,
        enrolledDate:               c.general?.initialEntryDate ?? c.general?.lastEnrolledDate ?? null,
        purchaseDate:               pu.poDate ?? null,
        warrantyDate:               pu.warrantyDate ?? null,
        fileVault2Status:           c.operatingSystem?.fileVault2Status ?? null,
        fvPartitionState:           de.bootPartitionEncryptionDetails?.partitionFileVault2State ?? null,
        fvEnabled:                  typeof de.fileVault2Enabled === 'boolean' ? de.fileVault2Enabled : null,
        recoveryKeyStatus:          de.individualRecoveryKeyValidityStatus ?? null,
        user:                       ul.realname ?? ul.realName ?? '',
        username:                   ul.username ?? '',
        email:                      ul.email ?? '',
        storageMb:                  bootDiskMb(c),
        freeMb:                     bootFreeMb(c),
        // Security settings of the Mac, for the fleet-wide posture (null = not reported).
        sipStatus:                  c.security?.sipStatus ?? null,
        gatekeeperStatus:           c.security?.gatekeeperStatus ?? null,
        firewallEnabled:            typeof c.security?.firewallEnabled === 'boolean' ? c.security.firewallEnabled : null,
        xprotectVersion:            c.security?.xprotectVersion ? String(c.security.xprotectVersion).slice(0, 20) : null,
        activationLockEnabled:      typeof c.security?.activationLockEnabled === 'boolean' ? c.security.activationLockEnabled : null,
        recoveryLockEnabled:        typeof c.security?.recoveryLockEnabled === 'boolean' ? c.security.recoveryLockEnabled : null,
        mdmProfileExpires:          c.general?.mdmProfileExpiration ?? null,
        // The tracked and required Mac apps installed, matched by bundle ID like
        // the mobile ones; null when they were wanted but could not be read.
        applications:               macApps.size && !gotExtras ? null : asList(c.applications)
          .map(a => ({ name: a?.name ?? '', version: String(a?.version ?? a?.shortVersion ?? ''), bundleId: String(a?.bundleId ?? a?.identifier ?? '').trim().toLowerCase() }))
          .filter(a => macApps.has(a.bundleId)),
        // What the compliance requirements check; left out when not read.
        ...(needs.profiles.size && gotExtras ? { profiles: requirementsLib.pickProfiles(c.configurationProfiles, needs.profiles) } : {}),
        ...(needs.attributes.size && gotExtras ? { attributes: requirementsLib.pickAttributes([c.extensionAttributes, c.general?.extensionAttributes,
          c.hardware?.extensionAttributes, c.operatingSystem?.extensionAttributes, c.userAndLocation?.extensionAttributes, c.purchasing?.extensionAttributes], needs.attributes) } : {}),
      };
    });
    saveCache(COMPUTERS_CACHE, computers);
    // The Jamf Pro services' expiry dates go with every computer refresh, so the
    // alert check that follows the snapshot sees fresh ones.
    await Promise.all([
      getJamfServices(true).catch(err => console.warn('[services]', err.message)),
      getUpdatePlans(true).catch(err => console.warn('[update-plans]', err.message)),
    ]);
    recordSnapshot();
    console.log(`[computers] Cached ${computers.length} computers to disk`);
    return { data: computers, ts: Date.now() };
  })().finally(() => { computersInflight = null; refreshProgress.computers = null; });
  return computersInflight;
}

// Jamf Pro services that stop device management when they lapse: the
// Automated Device Enrollment (ADE) tokens, the Volume Purchasing (VPP)
// tokens and Jamf Pro's built-in certificate authority. Each is read on its
// own; one the API client may not read is listed as not checked, with why.
// Cached as { checks: [{ kind, label, status: 'ok' | 'refused' | 'error', note,
// items: [{ name, expires }] }] }.
const SERVICE_CHECKS = [
  { kind: 'ade', label: 'Automated Device Enrollment token', path: '/api/v1/device-enrollments?page-size=200', privilege: 'Read Automated Device Enrollment (Read Device Enrollment Program Instances on older Jamf Pro)',
    items: d => asList(d?.results).map(x => ({ name: x.name || x.serverName || `Instance ${x.id}`, expires: x.tokenExpirationDate ?? null })) },
  { kind: 'vpp', label: 'Volume Purchasing token', path: '/api/v1/volume-purchasing-locations?page-size=200', privilege: 'Read Volume Purchasing Locations',
    items: d => asList(d?.results).map(x => ({ name: x.name || x.appleId || `Location ${x.id}`, expires: x.expirationDate ?? x.tokenExpiration ?? null })) },
  { kind: 'ca', label: 'Built-in certificate authority', path: '/api/v1/pki/certificate-authority/active', privilege: 'Read PKI',
    items: d => (d && (d.notAfter ?? d.expirationDate) != null ? [{ name: 'Jamf Pro built-in CA', expires: d.notAfter ?? d.expirationDate }] : []) },
];
// A date Jamf gave as ISO text, epoch seconds or epoch milliseconds → ISO text, or null.
function jamfDate(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  const t = Number.isFinite(n) ? (n < 1e12 ? n * 1000 : n) : Date.parse(v);
  return Number.isFinite(t) && t > 0 ? new Date(t).toISOString() : null;
}
let servicesInflight = null;
async function getJamfServices(force = false) {
  if (!force) {
    const cached = loadCache(SERVICES_CACHE);
    if (cached?.data) return cached;
  }
  if (servicesInflight) return servicesInflight;
  servicesInflight = (async () => {
    const checks = await Promise.all(SERVICE_CHECKS.map(async c => {
      const base = { kind: c.kind, label: c.label, items: [] };
      try {
        const r = await jamfRequest('GET', c.path);
        if (r.status === 401 || r.status === 403) return { ...base, status: 'refused', note: `Jamf Pro refused (${r.status}). Give the API role ${c.privilege}.` };
        if (r.status === 404) return { ...base, status: 'refused', note: 'This Jamf Pro does not offer it (404).' };
        if (r.status !== 200) return { ...base, status: 'error', note: `Jamf Pro answered ${r.status}.` };
        const items = c.items(r.data).map(x => ({ name: String(x.name).slice(0, 120), expires: jamfDate(x.expires) }));
        return { ...base, status: 'ok', note: '', items };
      } catch (err) {
        return { ...base, status: 'error', note: err.message };
      }
    }));
    saveCache(SERVICES_CACHE, { checks });
    return { data: { checks }, ts: Date.now() };
  })().finally(() => { servicesInflight = null; });
  return servicesInflight;
}

// Managed software update plans (Jamf Pro → Software updates): which devices
// were sent an OS update and how far it got. Read with every computer refresh;
// cached as { status: 'ok' | 'refused' | 'error', note, plans: [{ type:
// 'computer' | 'mobile', id, state: 'pending' | 'failed' | 'done' | 'canceled',
// stateText, version, forceBy, reasons }] }, one plan per device (an active
// one before a failed one before a finished one).
const PLAN_RANK = { pending: 0, failed: 1, done: 2, canceled: 3 };
function planState(raw) {
  const t = String(raw || '').toLowerCase();
  if (/complete/.test(t)) return 'done';
  if (/fail|exception|reject/.test(t)) return 'failed';
  if (/cancel/.test(t)) return 'canceled';
  return 'pending';
}
let plansInflight = null;
async function getUpdatePlans(force = false) {
  if (!force) {
    const cached = loadCache(PLANS_CACHE);
    if (cached?.data) return cached;
  }
  if (plansInflight) return plansInflight;
  plansInflight = (async () => {
    let data;
    try {
      const raw = await fetchAllPages('/api/v1/managed-software-updates/plans', { strict: true });
      const best = new Map();
      for (const p of raw) {
        const kind = String(p?.device?.objectType || '').toUpperCase();
        const type = kind === 'COMPUTER' ? 'computer' : kind === 'MOBILE_DEVICE' ? 'mobile' : null;
        const id = p?.device?.deviceId ?? p?.device?.id;
        if (!type || id === undefined || id === null) continue;
        const stateText = String(p?.status?.state || '');
        const plan = {
          type, id: String(id), state: planState(stateText), stateText: stateText.slice(0, 80),
          version: String(p?.specificVersion || '').slice(0, 30) || null,
          versionType: String(p?.versionType || '').slice(0, 40) || null,
          forceBy: p?.forceInstallLocalDateTime || null,
          reasons: asList(p?.status?.errorReasons).map(x => String(x).slice(0, 160)).slice(0, 5),
        };
        const key = `${type}:${plan.id}`, was = best.get(key);
        if (!was || PLAN_RANK[plan.state] < PLAN_RANK[was.state]) best.set(key, plan);
      }
      data = { status: 'ok', note: '', plans: [...best.values()] };
    } catch (err) {
      const refused = err.status === 401 || err.status === 403;
      data = { status: refused || err.status === 404 ? 'refused' : 'error', plans: [],
        note: refused ? `Jamf Pro refused (${err.status}). Give the API role Read Managed Software Updates.`
          : err.status === 404 ? 'This Jamf Pro does not offer managed software updates (404).' : err.message };
    }
    saveCache(PLANS_CACHE, data);
    return { data, ts: Date.now() };
  })().finally(() => { plansInflight = null; });
  return plansInflight;
}

// Mobile devices, read one of two ways:
//
//  - Jamf Pro API (preferred): /api/v2/mobile-devices/detail hands out whole
//    pages of devices with the sections asked for, so the fleet takes a few
//    dozen requests.
//  - Classic API (fallback): the device list, then one request per device
//    (20 at a time) for OS version, site, purchasing dates and apps. This is
//    what MDMLens always did; Jamf is retiring these endpoints, and it costs one
//    request per device on every refresh.
//
// The Jamf Pro API answer is checked before it is used: a few devices spread
// through it are also read from the Classic API, and if the two disagree on
// any field the dashboard relies on, this refresh uses the Classic API and the
// log says which field differed. Nothing is ever mixed: a refresh's devices
// all come from one source.
const { mobileFromClassic, mobileFromDetail, firstDifference } = require('./lib/jamf-mobile');
const MOBILE_SPOT_CHECKS = 5;
let mobileSource = { via: null, at: null, note: '' };   // how the last refresh read the fleet

function mobileFetchSettings() {
  const roleTool = displaySettings().roleTool;
  const needs = requirementsLib.needsOf(displaySettings().requirements, 'mobile');
  return {
    // Admin-configured apps to track or require, matched by bundle ID (exact,
    // case-insensitive) so unrelated apps with similar names are never counted.
    tracked: new Set([...displaySettings().trackedApps.filter(a => a.platform !== 'mac').map(a => a.bundleId.toLowerCase()), ...needs.apps]),
    // The role extension attribute, when the admin has turned that on.
    roleAttr: roleTool.enabled ? roleTool.attribute.toLowerCase() : '',
    // What the compliance requirements check: profiles and extension attributes.
    profiles: needs.profiles,
    attributes: needs.attributes,
    readProfiles: needs.profiles.size > 0,
  };
}
const classicSubset = opts => `General&Applications&Purchasing&Location${opts.roleAttr || opts.attributes?.size ? '&ExtensionAttributes' : ''}${opts.readProfiles ? '&ConfigurationProfiles' : ''}`;

// Compares a few Jamf Pro API devices with the same devices read from the
// Classic API. Answers null when they agree, else a short reason.
async function spotCheckMobile(devices, opts) {
  if (!devices.length) return null;
  const step = Math.max(1, Math.floor(devices.length / MOBILE_SPOT_CHECKS));
  const picks = [];
  for (let i = Math.floor(step / 2); i < devices.length && picks.length < MOBILE_SPOT_CHECKS; i += step) picks.push(devices[i]);
  for (const d of picks) {
    const r = await jamfRequest('GET', `/JSSResource/mobiledevices/id/${encodeURIComponent(d.id)}/subset/${classicSubset(opts)}`);
    if (r.status !== 200) return `the Classic API answered ${r.status} for device ${d.id}`;
    const md = r.data?.mobile_device ?? {}, g = md.general ?? {};
    // The subset's General block carries the list fields too.
    const classic = mobileFromClassic({ id: d.id, device_name: g.device_name ?? g.name, serial_number: g.serial_number,
      managed: g.managed, supervised: g.supervised, model_display: g.model_display ?? g.model }, md, opts);
    const f = firstDifference(d, classic, opts);
    if (f) return `device ${d.id}: ${f} is "${d[f] ?? ''}" from the Jamf Pro API but "${classic[f] ?? ''}" from the Classic API`;
  }
  return null;
}

async function fetchMobileModern(opts) {
  const sections = ['GENERAL', 'HARDWARE', 'USER_AND_LOCATION', 'PURCHASING', 'APPLICATIONS', ...(opts.roleAttr || opts.attributes?.size ? ['EXTENSION_ATTRIBUTES'] : [])];
  const url = list => '/api/v2/mobile-devices/detail?' + list.map(s => `section=${s}`).join('&');
  let raw;
  try {
    raw = await fetchAllPages(url(opts.readProfiles ? [...sections, 'PROFILES'] : sections), { strict: true, onPage: opts.onProgress });
  } catch (err) {
    // An older Jamf Pro, or an API role without the privilege, may refuse the
    // profiles section: read the rest, and leave profile requirements unjudged.
    if (!opts.readProfiles) throw err;
    console.warn(`[mobile] The profiles section failed (${err.message}); reading without it, so profile requirements on mobile devices can't be judged`);
    opts.readProfiles = false;
    raw = await fetchAllPages(url(sections), { strict: true, onPage: opts.onProgress });
  }
  const seen = new Set(), devices = [];
  for (const x of raw) {
    const d = mobileFromDetail(x, opts);
    if (d.id === undefined || d.id === null || seen.has(String(d.id))) continue;
    seen.add(String(d.id));
    devices.push(d);
  }
  if (raw.length && !devices.length) throw new Error('the answer had no device IDs');
  const problem = await spotCheckMobile(devices, opts);
  if (problem) throw new Error(`spot check failed (${problem})`);
  return devices;
}

async function fetchMobileClassic(opts) {
  const listRes = await jamfRequest('GET', '/JSSResource/mobiledevices');
  if (listRes.status !== 200) throw new Error(`Jamf API returned ${listRes.status}`);
  const list = asList(listRes.data?.mobile_devices, 'mobile_device');
  console.log(`[mobile] Fetching details for ${list.length} devices (20 concurrent)…`);
  const subset = classicSubset(opts);
  if (opts.onProgress) opts.onProgress(0, list.length);
  const details = await mapConcurrent(list, async (d) => {
    const r = await jamfRequest('GET', `/JSSResource/mobiledevices/id/${d.id}/subset/${subset}`);
    return r.status === 200 ? (r.data?.mobile_device ?? {}) : null;
  }, 20, opts.onProgress);
  return list.map((d, i) => mobileFromClassic(d, details[i], opts));
}

let mobileInflight = null;
async function getMobile(force = false) {
  if (!force) {
    const cached = loadCache(MOBILE_CACHE);
    if (cached?.data) return cached;
  }
  if (mobileInflight) return mobileInflight;
  mobileInflight = (async () => {
    progressStart('mobile');
    const opts = { ...mobileFetchSettings(), onProgress: (done, total) => progressTo('mobile', done, total) };
    let devices, via = 'jamf-pro-api', note = '';
    try {
      console.log('[mobile] Fetching from the Jamf Pro API…');
      devices = await fetchMobileModern(opts);
    } catch (err) {
      via = 'classic-api';
      note = err.message;
      console.warn(`[mobile] Jamf Pro API not used (${err.message}); using the Classic API`);
      devices = await fetchMobileClassic({ ...opts, readProfiles: opts.profiles.size > 0 });
    }
    mobileSource = { via, at: Date.now(), note };
    saveCache(MOBILE_CACHE, devices);
    recordSnapshot();
    console.log(`[mobile] Done — ${devices.length} devices loaded via the ${via === 'classic-api' ? 'Classic API' : 'Jamf Pro API'} and cached to disk.`);
    return { data: devices, ts: Date.now() };
  })().finally(() => { mobileInflight = null; refreshProgress.mobile = null; });
  return mobileInflight;
}

app.get('/api/computers', async (req, res) => {
  try {
    const { data: every, ts } = await getComputers(req.query.refresh === '1');
    const scope = siteScope(req), data = scopeDevices(scope, every);
    res.json({ computers: data.map(publicComputer), total: data.length, cachedAt: ts });
    noteListView(req, 'Computers list', scope);
  } catch (err) {
    console.error('[computers]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// How far a refresh from Jamf Pro has got: { computers, mobile }, each null
// when not running, else { done, total, startedAt }. Counts only, no devices.
app.get('/api/refresh-progress', (_req, res) => {
  res.json({ computers: refreshProgress.computers, mobile: refreshProgress.mobile });
});

// OS update plans for the devices this account may see.
app.get('/api/update-plans', requireConfigured, async (req, res) => {
  try {
    const { data, ts } = await getUpdatePlans(req.query.refresh === '1');
    const scope = siteScope(req);
    let plans = data.plans;
    if (scope) {
      const ids = type => new Set(scopeDevices(scope, loadCache(type === 'computer' ? COMPUTERS_CACHE : MOBILE_CACHE)?.data || []).map(d => String(d.id)));
      const allowed = { computer: ids('computer'), mobile: ids('mobile') };
      plans = plans.filter(p => allowed[p.type].has(p.id));
    }
    res.json({ ...data, plans, cachedAt: ts });
  } catch (err) {
    console.error('[update-plans]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Jamf Pro services' expiry dates (no device data; the same for every site).
app.get('/api/jamf-services', requireConfigured, async (req, res) => {
  try {
    const { data, ts } = await getJamfServices(req.query.refresh === '1');
    res.json({ ...data, cachedAt: ts });
  } catch (err) {
    console.error('[jamf-services]', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/mobile-devices', async (req, res) => {
  try {
    const { data: every, ts } = await getMobile(req.query.refresh === '1');
    const scope = siteScope(req), data = scopeDevices(scope, every);
    res.json({ devices: data, total: data.length, cachedAt: ts });
    noteListView(req, 'Mobile devices list', scope);
  } catch (err) {
    console.error('[mobile-devices]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Jamf returns a repeated element as an array, as { key: [...] }, or as a bare
// object when there is exactly one. This always gives an array.
function asList(x, key) {
  if (Array.isArray(x)) return x;
  if (!x || typeof x !== 'object') return [];
  if (key && key in x) return asList(x[key]);
  return Object.keys(x).length ? [x] : [];
}
const byNameAsc = (a, b) => String(a.name).localeCompare(String(b.name), undefined, { numeric: true, sensitivity: 'base' });

// Computer detail — one record from /api/v1/computers-inventory-detail, reduced
// to the fields the detail page shows. Fetched live (not cached).
app.get('/api/computers/:id', async (req, res) => {
  const id = String(req.params.id);
  if (!/^\d{1,12}$/.test(id)) return res.status(400).json({ error: 'Invalid computer id' });
  try {
    const r = await jamfRequest('GET', `/api/v1/computers-inventory-detail/${id}`);
    if (r.status === 404) return res.status(404).json({ error: 'Computer not found in Jamf Pro' });
    if (r.status !== 200) throw new Error(`Jamf API returned ${r.status}`);
    const c = r.data ?? {};
    const g = c.general ?? {}, h = c.hardware ?? {}, o = c.operatingSystem ?? {};
    const s = c.security ?? {}, u = c.userAndLocation ?? {};
    // A device at a site this account can't see doesn't exist as far as it can tell.
    if (!inScope(siteScope(req), { siteId: g.site?.id })) {
      logAccess(req, 'denied', `Computer ${id}: outside this account's sites`);
      return res.status(404).json({ error: 'Computer not found in Jamf Pro' });
    }
    logAccess(req, 'viewed', `Computer ${g.name || id}`, fleet.siteKey({ siteId: g.site?.id }) === '-1' ? 'Unassigned' : (g.site?.name || `Site ${g.site.id}`));

    let boot = null;
    for (const disk of (Array.isArray(c.storage?.disks) ? c.storage.disks : [])) {
      for (const part of (Array.isArray(disk?.partitions) ? disk.partitions : [])) {
        if (part?.partitionType === 'BOOT') boot = part;
      }
    }
    const num = v => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : null);

    res.json({
      id:               c.id ?? id,
      name:             g.name ?? '',
      serialNumber:     h.serialNumber ?? '',
      assetTag:         g.assetTag ?? '',
      siteId:           g.site?.id ?? '-1',
      siteName:         g.site?.name ?? '',
      managed:          computerManaged(c),
      username:         u.username ?? '',
      realName:         u.realname ?? u.realName ?? '',
      lastContactTime:  g.lastContactTime ?? null,
      reportDate:       g.reportDate ?? null,
      lastEnrolledDate: g.lastEnrolledDate ?? null,
      model:            h.model ?? '',
      modelIdentifier:  h.modelIdentifier ?? '',
      processor:        h.processorType ?? '',
      coreCount:        num(h.coreCount),
      ramMb:            num(h.totalRamMegabytes),
      batteryCapacityPercent: num(h.batteryCapacityPercent),
      osName:           o.name ?? '',
      osVersion:        o.version ?? '',
      osBuild:          o.build ?? '',
      rapidSecurityResponse: o.rapidSecurityResponse ?? '',
      fileVault:        o.fileVault2Status ?? c.diskEncryption?.bootPartitionEncryptionDetails?.partitionFileVault2State ?? null,
      sip:              s.sipStatus ?? null,
      gatekeeper:       s.gatekeeperStatus ?? null,
      firewallEnabled:  typeof s.firewallEnabled === 'boolean' ? s.firewallEnabled : null,
      secureBootLevel:  s.secureBootLevel ?? null,
      activationLockEnabled: typeof s.activationLockEnabled === 'boolean' ? s.activationLockEnabled : null,
      recoveryLockEnabled: typeof s.recoveryLockEnabled === 'boolean' ? s.recoveryLockEnabled : null,
      xprotectVersion:  s.xprotectVersion ? String(s.xprotectVersion).slice(0, 20) : null,
      bootstrapTokenEscrowedStatus: s.bootstrapTokenEscrowedStatus ?? null,
      storage: boot ? {
        totalMb:     num(boot.sizeMegabytes),
        availableMb: num(boot.availableMegabytes),
        percentUsed: num(boot.percentUsed),
      } : null,
      network: {
        ipAddress:      g.lastIpAddress ?? '',
        reportedIp:     g.lastReportedIp ?? '',
        macAddress:     h.macAddress ?? '',
        adapterType:    h.networkAdapterType ?? '',
        altMacAddress:  h.altMacAddress ?? '',
        altAdapterType: h.altNetworkAdapterType ?? '',
        nicSpeed:       h.nicSpeed ?? '',
      },
      groups: asList(c.groupMemberships).map(x => ({
        id: x.groupId ?? null, name: x.groupName ?? '', smart: typeof x.smartGroup === 'boolean' ? x.smartGroup : null,
      })).filter(x => x.name).sort(byNameAsc),
      profiles: asList(c.configurationProfiles).map(x => ({
        name: x.displayName ?? '', identifier: x.profileIdentifier ?? '', installed: x.lastInstalled ?? null, user: x.username ?? '',
      })).filter(x => x.name || x.identifier).sort(byNameAsc),
      certificates: asList(c.certificates).map(x => ({
        name: x.commonName ?? x.subjectName ?? '', expires: x.expirationDate ?? null, identity: x.identity === true,
      })).filter(x => x.name).sort(byNameAsc),
      // Extension attributes arrive per inventory section; gather them into one list.
      extensionAttributes: (() => {
        const seen = new Set(), out = [];
        for (const src of [c.extensionAttributes, g.extensionAttributes, h.extensionAttributes, o.extensionAttributes, u.extensionAttributes, c.purchasing?.extensionAttributes]) {
          for (const ea of asList(src)) {
            const key = String(ea?.definitionId ?? ea?.name ?? '');
            if (!key || seen.has(key) || ea.enabled === false) continue;
            seen.add(key);
            out.push({ name: ea.name ?? '', value: asList(ea.values).map(v => String(v ?? '').trim()).filter(Boolean).join(', ') });
          }
        }
        return out.filter(x => x.name).sort(byNameAsc);
      })(),
    });
  } catch (err) {
    console.error('[computer-detail]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Mobile device detail — one Classic API record, reduced to the fields the
// detail page shows. Fetched live (not cached). `applications` holds only the
// admin-tracked apps; `totalApps` is the full installed count.
app.get('/api/mobile-devices/:id', async (req, res) => {
  const id = String(req.params.id);
  if (!/^\d{1,12}$/.test(id)) return res.status(400).json({ error: 'Invalid device id' });
  try {
    // The Classic record lists a device's groups without saying which are smart;
    // the Jamf Pro API does, so ask it too. It is optional: without it the groups
    // are still listed, just not split into smart and static.
    const [r, v2] = await Promise.all([
      jamfRequest('GET', `/JSSResource/mobiledevices/id/${id}`),
      jamfRequest('GET', `/api/v2/mobile-devices/${id}/detail`).catch(() => null),
    ]);
    if (r.status === 404) return res.status(404).json({ error: 'Mobile device not found in Jamf Pro' });
    if (r.status !== 200) throw new Error(`Jamf API returned ${r.status}`);
    const md = r.data?.mobile_device ?? {};
    const g = md.general ?? {}, loc = md.location ?? {}, sec = md.security ?? {}, net = md.network ?? {};
    const siteId = g.site?.id ?? g.site_id;
    if (!inScope(siteScope(req), { siteId })) {
      logAccess(req, 'denied', `Mobile device ${id}: outside this account's sites`);
      return res.status(404).json({ error: 'Mobile device not found in Jamf Pro' });
    }
    logAccess(req, 'viewed', `Mobile device ${g.device_name ?? g.name ?? g.display_name ?? id}`, fleet.siteKey({ siteId }) === '-1' ? 'Unassigned' : (g.site?.name || `Site ${siteId}`));
    const smartById = new Map(), smartByName = new Map();
    for (const x of asList(v2?.status === 200 ? v2.data?.groups : null)) {
      if (typeof x?.smart !== 'boolean') continue;
      smartById.set(String(x.groupId), x.smart);
      smartByName.set(String(x.groupName ?? ''), x.smart);
    }
    let apps = md.applications?.application ?? md.applications ?? [];
    if (!Array.isArray(apps)) apps = apps ? [apps] : [];
    const tracked = new Set(displaySettings().trackedApps.map(a => a.bundleId.toLowerCase()));
    const bool = v => (v === true || v === 'true' ? true : (v === false || v === 'false' ? false : null));
    const num = v => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : null);

    res.json({
      id:              g.id ?? id,
      name:            g.device_name ?? g.name ?? g.display_name ?? '',
      serialNumber:    g.serial_number ?? '',
      assetTag:        g.asset_tag ?? '',
      siteId:          g.site?.id ?? '-1',
      siteName:        g.site?.name ?? '',
      managed:         bool(g.managed),
      supervised:      bool(g.supervised),
      shared:          bool(g.shared) ?? (typeof g.shared === 'string' ? g.shared : null),
      username:        loc.username ?? '',
      realName:        loc.real_name ?? loc.realname ?? '',
      lastInventoryUpdate: g.last_inventory_update_utc || g.last_inventory_update || null,
      lastEnrollment:  g.last_enrollment_utc || g.last_enrollment || null,
      osType:          g.os_type ?? '',
      osVersion:       g.os_version ?? '',
      osBuild:         g.os_build ?? '',
      model:           g.model_display ?? g.model ?? '',
      modelIdentifier: g.model_identifier ?? '',
      capacityMb:      num(g.capacity_mb ?? g.capacity),
      availableMb:     num(g.available_mb ?? g.available),
      percentUsed:     num(g.percentage_used),
      batteryLevel:    num(g.battery_level),
      passcodePresent:   bool(sec.passcode_present),
      passcodeCompliant: bool(sec.passcode_compliant),
      dataProtection:    bool(sec.data_protection),
      activationLockEnabled: bool(sec.activation_lock_enabled),
      lostModeEnabled:   bool(sec.lost_mode_enabled) ?? (typeof sec.lost_mode_enabled === 'string' ? sec.lost_mode_enabled : null),
      network: {
        ipAddress:          g.ip_address ?? '',
        wifiMac:            g.wifi_mac_address ?? '',
        bluetoothMac:       g.bluetooth_mac_address ?? '',
        phoneNumber:        g.phone_number || net.phone_number || '',
        carrier:            net.current_carrier_network ?? '',
        homeCarrier:        net.home_carrier_network ?? '',
        cellularTechnology: net.cellular_technology ?? '',
        imei:               net.imei ?? '',
        iccid:              net.iccid ?? '',
        meid:               net.meid ?? '',
        roaming:            bool(net.roaming),
        dataRoaming:        bool(net.data_roaming_enabled),
        voiceRoaming:       bool(net.voice_roaming_enabled),
        carrierSettingsVersion: net.carrier_settings_version ?? '',
      },
      groups: asList(md.mobile_device_groups, 'mobile_device_group').map(x => ({
        id: x.id ?? null, name: x.name ?? '',
        smart: smartById.get(String(x.id)) ?? smartByName.get(String(x.name ?? '')) ?? null,
      })).filter(x => x.name).sort(byNameAsc),
      profiles: asList(md.configuration_profiles, 'configuration_profile').map(x => ({
        name: x.display_name ?? '', identifier: x.identifier ?? '', version: String(x.version ?? ''),
      })).filter(x => x.name || x.identifier).sort(byNameAsc),
      certificates: asList(md.certificates, 'certificate').map(x => ({
        name: x.common_name ?? '', expires: x.expires_utc || (num(x.expires_epoch) || null), identity: bool(x.identity) === true,
      })).filter(x => x.name).sort(byNameAsc),
      extensionAttributes: asList(md.extension_attributes, 'extension_attribute').map(x => ({
        name: x.name ?? '', value: asList(Array.isArray(x.value) ? x.value : [x.value]).map(v => String(v ?? '').trim()).filter(Boolean).join(', '),
      })).filter(x => x.name).sort(byNameAsc),
      totalApps:       apps.length,
      applications:    apps.map(a => ({
        name:     a?.application_name ?? a?.name ?? '',
        version:  a?.application_short_version ?? a?.application_version ?? a?.version ?? '',
        bundleId: String(a?.application_identifier ?? a?.applicationIdentifier ?? a?.identifier ?? a?.bundle_id ?? a?.bundleId ?? '').trim().toLowerCase(),
        status:   String(a?.application_status ?? a?.status ?? '').trim(),
      })).filter(a => tracked.has(a.bundleId)),
    });
  } catch (err) {
    console.error('[mobile-detail]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Debug — one raw /api/v2/mobile-devices/detail record, what MDMLens makes of
// it, and the spot check against the Classic API, to see why a refresh fell back.
app.get('/api/debug/mobile-detail', async (req, res) => {
  logAccess(req, 'viewed', 'Troubleshooting: one raw mobile device record from Jamf Pro');
  try {
    const opts = mobileFetchSettings();
    const raw = await jamfRequest('GET', '/api/v2/mobile-devices/detail?section=GENERAL&section=HARDWARE&section=USER_AND_LOCATION&section=PURCHASING&section=APPLICATIONS&page-size=1&page=0');
    const first = raw.data?.results?.[0] ?? null;
    const mapped = first ? mobileFromDetail(first, opts) : null;
    res.json({
      httpStatus: raw.status, totalCount: raw.data?.totalCount ?? null,
      lastRefresh: mobileSource,
      firstDevice: first, mapped,
      spotCheck: mapped ? (await spotCheckMobile([mapped], opts)) || 'agrees with the Classic API' : null,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Apple product database ───────────────────────────────────────────────────
// Release dates and OS support per product, used to estimate device age and to
// tell which hardware can't run the current OS. It is DATA, kept out of the
// code so it can be updated without a release:
//   1. <DATA_DIR>/apple-products.json   — drop a newer file here to override
//   2. public/shared/apple-products.json — the copy bundled with this build
// Either { products: [...] } or a bare array; see the bundled file for the row
// shape. The file is re-read when its modification time changes.
const fleet = require('./public/shared/fleet.js');
const PRODUCTS_OVERRIDE = process.env.PRODUCTS_FILE || path.join(DATA_DIR, 'apple-products.json');
const PRODUCTS_BUNDLED = path.join(__dirname, 'public', 'shared', 'apple-products.json');
let productState = { file: null, mtime: 0, source: 'none', products: [], importedAt: null };

function productDb() {
  securityFeed();                       // the security release feed rides along wherever products are loaded
  for (const [file, source] of [[PRODUCTS_OVERRIDE, 'data'], [PRODUCTS_BUNDLED, 'bundled']]) {
    try {
      const mtime = fs.statSync(file).mtimeMs;
      if (productState.file === file && productState.mtime === mtime) return productState;
      const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
      const products = Array.isArray(doc) ? doc : doc.products;
      if (!Array.isArray(products) || !products.length || !products.every(x => x && typeof x.product === 'string')) {
        throw new Error('expected a non-empty list of { product, … } rows');
      }
      productState = { file, mtime, source, products, importedAt: (!Array.isArray(doc) && doc.importedAt) || null };
      fleet.setProductDb(products);
      console.log(`[products] Loaded ${products.length} products (${source}: ${file})`);
      return productState;
    } catch (err) {
      if (err.code !== 'ENOENT') console.warn(`[products] Ignoring ${file}: ${err.message}`);
    }
  }
  return productState;
}

app.get('/api/products', (_req, res) => {
  const db = productDb();
  res.json({ source: db.source, importedAt: db.importedAt, count: db.products.length, products: db.products });
});

// ── Apple security releases (SOFA) ───────────────────────────────────────────
// lib/apple-security.js fetches the macOS and iOS feeds every 12 hours and keeps
// a small copy in <DATA_DIR>/apple-security.json, which fleet.js counts with
// (fleet.setSecurityFeed): devices missing a security update, and how many
// actively exploited CVEs those updates fixed. The stored copy is re-read when
// its modification time changes. GET /api/apple-security hands it to the page.
const SECURITY_FEED_FILE = path.join(DATA_DIR, 'apple-security.json');
const SECURITY_FEED_HOURS = 12, SECURITY_FEED_RETRY_MS = 60 * 60 * 1000;
const appleSecurityLib = () => require('./lib/apple-security');
let securityState = { mtime: 0, doc: null, lastTry: 0, error: null, fetching: null };
function securityFeed() {
  try {
    const mtime = fs.statSync(SECURITY_FEED_FILE).mtimeMs;
    if (mtime !== securityState.mtime) {
      const doc = appleSecurityLib().readStored(SECURITY_FEED_FILE);
      securityState.mtime = mtime;
      securityState.doc = doc;
      fleet.setSecurityFeed(doc);
      if (!doc) console.warn('[apple-security] Ignoring an unreadable apple-security.json');
    }
  } catch (err) {
    if (err.code !== 'ENOENT') console.warn('[apple-security]', err.message);
    else if (securityState.doc) { securityState = { ...securityState, mtime: 0, doc: null }; fleet.setSecurityFeed(null); }
  }
  return securityState.doc;
}
async function refreshSecurityFeed() {
  if (securityState.fetching) return securityState.fetching;
  securityState.lastTry = Date.now();
  securityState.fetching = (async () => {
    try {
      const doc = await appleSecurityLib().fetchFeed();
      const tmp = `${SECURITY_FEED_FILE}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(doc), { mode: 0o600 });
      fs.renameSync(tmp, SECURITY_FEED_FILE);
      securityState.error = null;
      securityFeed();
      console.log(`[apple-security] Fetched Apple security releases from ${doc.source}`);
      return true;
    } catch (err) {
      securityState.error = err.message;
      console.warn('[apple-security] Fetch failed:', err.message);
      return false;
    } finally { securityState.fetching = null; }
  })();
  return securityState.fetching;
}
async function securityFeedTick() {
  if (!appleSecurityLib().enabled()) return;
  const doc = securityFeed(), now = Date.now();
  const age = doc ? now - Date.parse(doc.fetchedAt) : Infinity;
  if (!(age >= SECURITY_FEED_HOURS * 60 * 60 * 1000) || now - securityState.lastTry < SECURITY_FEED_RETRY_MS) return;
  if (await refreshSecurityFeed()) queueAlertCheck();
}
app.get('/api/apple-security', requireCan('viewDevices'), (_req, res) => {
  const doc = securityFeed();
  res.json({
    enabled: appleSecurityLib().enabled(),
    feed: doc,
    error: securityState.error,
    source: doc?.source || appleSecurityLib().baseUrl(),
  });
});

// PDF reports. The server builds each report from its own cached inventory
// (report_download/build-report.js → one HTML document) and the bundled Python
// script prints it with headless Chromium. The browser only says which report
// it wants: { type, variant, site, appBundleIds, days }.
const { buildReport, REPORT_TYPES } = require('./report_download/build-report');

// Everything buildReport needs for one request, from the cached inventory.
// With a `scope` (a site-limited viewer) the builder is only ever handed that
// account's sites — devices, site names, history counts and tracked-app site
// lists — so "all sites", site comparisons and fleet-wide figures in a report
// mean "all of this account's sites" whatever the request asks for.
async function reportOptions(type, variant, body, scope = null) {
  const [computers, mobile] = await Promise.all([getComputers(false), getMobile(false)]);
  const names = await siteNames();
  const display = displaySettings();
  productDb();                          // make sure the shared logic has the current product database
  let site = typeof body.site === 'string' ? body.site : 'all';
  if (scope && site === 'all' && scope.size === 1) site = [...scope][0];   // name the one site rather than "All sites"
  return {
    type, variant,
    site,
    appBundleIds: Array.isArray(body.appBundleIds) ? body.appBundleIds.map(x => String(x).trim().toLowerCase()) : null,
    computers:    scopeDevices(scope, computers.data),
    mobile:       scopeDevices(scope, mobile.data),
    sites:        scope ? Object.fromEntries(Object.entries(names).filter(([k]) => scope.has(k))) : names,
    trackedApps:  scopeTrackedApps(scope, display.trackedApps),
    requirements: scopeTrackedApps(scope, display.requirements),
    // The compliance report: Macs, iPhones and iPads, or both together.
    compliancePlatform: ['mac', 'mobile'].includes(body.platform) ? body.platform : 'all',
    patchPolicy:  display.patchPolicy,
    orgName:      display.orgName.trim() || 'Your organization',
    reportedBy:   display.reportedBy.trim() || 'Endpoint Engineering',
    fiscalYearStartMonth: display.fiscalYearStartMonth,
    staleDays:    display.staleDays,
    roleTool:     display.roleTool,
    history:      scopeHistory(scope, historyDays()),
    trendDays:    Number(body.days),
    version:      APP_VERSION.version,
    dataAsOf:     Math.min(computers.ts, mobile.ts),
    now:          new Date(),
    timeZone:     typeof body.timeZone === 'string' ? body.timeZone.slice(0, 64) : undefined,
  };
}

// What the Reports page shows before anything is printed: about how many pages
// the chosen report will run to (or why it cannot be made), plus `blocked`,
// the reports that cannot be made at all yet with the reason for each. Nothing
// from the report itself is returned.
// A site-limited viewer may only ask for one of their own sites (or "all",
// which reportOptions narrows to them). Answers the refusal and returns true.
function reportSiteRefused(req, res, scope, body, what) {
  const site = typeof body.site === 'string' ? body.site : 'all';
  if (!scope || site === 'all' || scope.has(site)) return false;
  logAccess(req, 'denied', `${what} for a site outside this account's sites`);
  res.status(403).json({ error: "Your account doesn't include that site." });
  return true;
}

// Which sites a built report covers, in words. The builder falls back to every
// site it was given when the one asked for has no devices.
function reportWhere(options, scope) {
  return options.site !== 'all' && [...options.computers, ...options.mobile].some(d => fleet.siteKey(d) === options.site)
    ? siteLabel(options.sites, options.site) : scopeLabel(options.sites, scope);
}
// "Executive-Summary-Overview" → "Executive Summary"
const reportName = report => report.slug.replace(/-(Overview|Detailed)$/, '').replace(/-/g, ' ');

// Prints a built report ({ html, footer }) and answers with the PDF's bytes.
// This is the only way a PDF is made — a download and a scheduled email both
// come through here — and the printer itself is PYTHON_BIN + render-doc.py
// (headless Chromium via Python Playwright, which only the Docker image has),
// so a test stands in for it by pointing PYTHON_BIN at something else.
function printReportPdf(report) {
  return new Promise((resolve, reject) => {
    let tmpDir = null;
    const cleanup = () => { if (tmpDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ } } };
    const fail = message => { cleanup(); reject(Object.assign(new Error(message), { printFailed: true })); };
    try {
      tmpDir = fs.mkdtempSync(path.join(osMod.tmpdir(), 'mdmlens-report-'));
      const htmlPath = path.join(tmpDir, 'report.html'), outputPath = path.join(tmpDir, 'report.pdf');
      fs.writeFileSync(htmlPath, report.html);
      const child = spawn(process.env.PYTHON_BIN || 'python3',
        [path.join(__dirname, 'report_download', 'render-doc.py'), '--html', htmlPath, '--output', outputPath, '--footer', report.footer]);
      let stderr = '';
      child.stdout.on('data', d => process.stdout.write(`[report] ${d}`));
      child.stderr.on('data', d => { stderr += d.toString(); process.stderr.write(`[report:err] ${d}`); });
      child.on('error', err => {
        console.error('[report] spawn failed:', err.message);
        fail(`Failed to launch Python: ${err.code || 'error'}. The server log has the details.`);
      });
      child.on('close', code => {
        if (code !== 0 || !fs.existsSync(outputPath)) {
          console.error(`[report] Python exited ${code}`);
          // The printer's own output went to the server log above; it names
          // paths inside the server, so the person asking only hears where to look.
          if (!stderr) console.error('[report] (the printer wrote no error output)');
          return fail(`Report generation failed (exit ${code}). The server log has the details.`);
        }
        try { const pdf = fs.readFileSync(outputPath); cleanup(); resolve(pdf); } catch (err) {
          console.error('[report]', err.message);
          fail('Report generation failed. The server log has the details.');
        }
      });
    } catch (err) {
      console.error('[report]', err.message);
      fail('Report generation failed. The server log has the details.');
    }
  });
}

let blockedMemo = { key: '', blocked: {} };
app.post('/api/reports/estimate', requireConfigured, async (req, res) => {
  const body = req.body ?? {};
  const type = String(body.type || '').toLowerCase();
  const variant = body.variant === 'detailed' ? 'detailed' : 'overview';
  if (!REPORT_TYPES.includes(type)) return res.status(400).json({ error: 'Unknown report type' });
  const scope = siteScope(req);
  if (reportSiteRefused(req, res, scope, body, 'Report estimate')) return;
  try {
    const options = await reportOptions(type, variant, body, scope);
    // What can't be made depends on the data in view, so it is remembered per scope.
    const key = `${options.dataAsOf}|${options.history.length}|${JSON.stringify([options.trackedApps, options.requirements, options.roleTool])}|${scope ? [...scope].sort().join(',') : '*'}`;
    if (blockedMemo.key !== key) {
      const blocked = {};
      for (const t of REPORT_TYPES) {
        try { buildReport({ ...options, type: t, variant: 'overview', site: 'all', appBundleIds: null, trendDays: 365 }); }
        catch (err) { if (err.userError) blocked[t] = err.message; }
      }
      blockedMemo = { key, blocked };
    }
    const out = { blocked: blockedMemo.blocked };
    try { out.pages = buildReport(options).pages; }
    catch (err) { if (!err.userError) throw err; out.error = err.message; }
    res.json(out);
  } catch (err) {
    console.error('[report] estimate:', err.message);
    res.status(500).json({ error: 'Could not estimate this report.' });
  }
});

app.post('/api/reports', requireConfigured, async (req, res) => {
  const body = req.body ?? {};
  const type = String(body.type || '').toLowerCase();
  const variant = body.variant === 'detailed' ? 'detailed' : 'overview';
  if (!REPORT_TYPES.includes(type)) {
    return res.status(400).json({ error: `type must be one of: ${REPORT_TYPES.join(', ')}` });
  }
  // The detailed FileVault report lists people by name and email address.
  if (type === 'filevault' && variant === 'detailed' && !allowed(req, 'fileVaultDetail')) {
    return refuse(req, res, 'Detailed FileVault report', "Your role doesn't include the detailed FileVault report (it contains user names and email addresses).");
  }
  const scope = siteScope(req);
  if (reportSiteRefused(req, res, scope, body, 'Report')) return;

  try {
    const options = await reportOptions(type, variant, body, scope);
    const report = buildReport(options);
    const where = reportWhere(options, scope);
    console.log(`[report] Rendering ${report.slug} (${type}/${variant})…`);
    let pdf;
    try { pdf = await printReportPdf(report); } catch (err) { return res.status(500).json({ error: err.message }); }
    const stamp = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="MDMLens-${report.slug}-${stamp}.pdf"`);
    logAccess(req, 'downloaded', `${reportName(report)} (PDF, ${variant})`, where);
    res.send(pdf);
  } catch (err) {
    console.error('[report]', err.message);
    if (!res.headersSent) res.status(err.userError ? 400 : 500).json({ error: err.message });
  }
});

// ── History: one snapshot a day, for trends ──────────────────────────────────
// <DATA_DIR>/history.json = { "YYYY-MM-DD": { ts, sites: { siteKey: counts } } }.
// counts also carries cv / mv: devices per major OS version (absent in older days).
// Counts are per site so the page can show any site or the whole fleet. Each fetch from Jamf
// overwrites the day's entry; a timer makes sure every day gets one even when
// nobody opens the dashboard. Percentages are worked out by the page.
const HISTORY_FILE = path.join(DATA_DIR, 'history.json');
const HISTORY_KEEP_DAYS = 400;
const dayKey = (t = Date.now()) => new Date(t).toISOString().slice(0, 10);

function loadHistory() {
  try { return JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8')) || {}; } catch { return {}; }
}

// Every stored day, oldest first: [{ date, sites: { siteKey: counts } }].
function historyDays(want = HISTORY_KEEP_DAYS) {
  const history = loadHistory();
  return Object.keys(history).sort().slice(-want).map(date => ({ date, sites: history[date].sites || {} }));
}

function recordSnapshot() {
  try {
    const cc = loadCache(COMPUTERS_CACHE), mc = loadCache(MOBILE_CACHE);
    if (!cc?.data || !mc?.data) return false;          // need both halves of the fleet
    productDb();                       // hardware ceilings and the Apple security feed
    const display = displaySettings(), now = Date.now();
    const L = fleet.fleetTargets(cc.data, mc.data, display.patchPolicy);
    const sites = {};
    // xK marks a day counted with the Apple security feed (cX / mX: managed devices missing a fix
    // for an actively exploited flaw); rd: per release day, [patched, counted] managed devices
    // (fleet.patchedFor), for the patch speed.
    const feedOn = !!fleet.securityFeed(), rdays = fleet.releaseDays(now);
    const at = d => (sites[fleet.siteKey(d)] ||= { c: 0, cM: 0, cT: 0, cC: 0, mC: 0, cS: 0, fvOn: 0, fvK: 0, tok: 0, m: 0, mM: 0, mT: 0, mS: 0, aI: 0, aT: 0,
      fwOn: 0, fwK: 0, ...(feedOn ? { xK: 1, cX: 0, mX: 0, rd: { mac: {}, ios: {} } } : {}), cv: {}, mv: {} });
    const patchTally = (s, d) => {
      const p = fleet.exposurePlatform(d);
      if (!feedOn || !p) return;
      for (const day of rdays[p]) {
        const r = fleet.patchedFor(d, day);
        if (r === null) continue;
        const x = (s.rd[p][day] ||= [0, 0]);
        x[1]++;
        if (r) x[0]++;
      }
    };
    // Devices per major OS version (cv computers, mv mobile), for the OS adoption report.
    const major = (v, of) => { const n = fleet.normalizeVersion(String(v || '').trim()); return n ? of(n) : null; };
    const tally = (o, k) => { if (k && k !== 'Unknown') o[k] = (o[k] || 0) + 1; };
    for (const c of cc.data) {
      const s = at(c);
      s.c++;
      tally(s.cv, major(c.operatingSystemVersion, fleet.getMacMajor));
      if (fleet.meetsMacTarget(c, L)) s.cT++;
      if (fleet.macCanMeetTarget(c, L)) s.cC++;      // cC / mC: hardware able to run an OS that meets the target
      if (fleet.isStale(c, display.staleDays, now)) s.cS++;
      if (c.mdmManaged) {
        s.cM++;
        const fv = fleet.fvState(c);
        if (fv !== 'unknown') s.fvK++;
        if (fv === 'encrypted') s.fvOn++;
        if (fleet.tokenState(c) === 'ok') s.tok++;
        const fw = fleet.firewallState(c);
        if (fw !== 'unknown') s.fwK++;
        if (fw === 'on') s.fwOn++;
        if (feedOn && fleet.exploitedExposed(c)) s.cX++;
      }
      patchTally(s, c);
    }
    for (const d of mc.data) {
      const s = at(d);
      s.m++;
      tally(s.mv, major(d.osVersion, fleet.getIOSMajor));
      if (d.managed) s.mM++;
      if (feedOn && d.managed && fleet.exploitedExposed(d)) s.mX++;
      patchTally(s, d);
      if (fleet.meetsIOSTarget(d, L)) s.mT++;
      if (fleet.iosCanMeetTarget(d, L)) s.mC++;
      if (fleet.isStale(d, display.staleDays, now)) s.mS++;
    }
    for (const spec of display.trackedApps) {
      const a = fleet.appStats(spec, fleet.appDevices(spec, cc.data, mc.data));
      for (const r of a.devices) at(r.device).aI++;
      for (const r of a.devices) if (!a.outdated.includes(r)) at(r.device).aT++;
    }
    const history = loadHistory();
    history[dayKey(now)] = { ts: now, sites };
    const keep = Object.keys(history).sort().slice(-HISTORY_KEEP_DAYS);
    const out = {}; for (const k of keep) out[k] = history[k];
    const tmp = `${HISTORY_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(out), { mode: 0o600 });
    fs.renameSync(tmp, HISTORY_FILE);
    queueAlertCheck();                 // alert notices, when they are turned on
    return true;
  } catch (err) {
    console.warn('[history] snapshot failed:', err.message);
    return false;
  }
}

// Every half hour: if today has no snapshot yet, take one — from the cache when
// it is under a day old, otherwise by refreshing from Jamf.
async function historyTick() {
  if (!isConfigured() || loadHistory()[dayKey()]) return;
  const cc = loadCache(COMPUTERS_CACHE), mc = loadCache(MOBILE_CACHE);
  const fresh = x => x?.data && Date.now() - x.ts < 24 * 60 * 60 * 1000;
  if (fresh(cc) && fresh(mc)) { if (recordSnapshot()) console.log('[history] Daily snapshot taken from the cache'); return; }
  try {
    console.log('[history] No snapshot today and the cache is stale — refreshing from Jamf');
    await Promise.all([getComputers(true), getMobile(true)]);
  } catch (err) { console.warn('[history] daily refresh failed:', err.message); }
}

// Automatic refresh: every few minutes, fetch the inventory from Jamf Pro again
// when the stored copy is older than the interval set in Settings → Organization. A
// failed attempt is not repeated for half an hour, so a Jamf Pro that is down
// is not hammered.
const REFRESH_RETRY_MS = 30 * 60 * 1000;
let lastAutoRefresh = 0;
function autoRefreshDue(now, hours, computersTs, mobileTs, lastAttempt) {
  if (!hours) return false;
  const oldest = Math.min(Number(computersTs) || 0, Number(mobileTs) || 0);
  return now - oldest >= hours * 60 * 60 * 1000 && now - lastAttempt >= REFRESH_RETRY_MS;
}
async function autoRefreshTick() {
  const hours = displaySettings().refreshHours, now = Date.now();
  if (!isConfigured() || computersInflight || mobileInflight) return;
  if (!autoRefreshDue(now, hours, loadCache(COMPUTERS_CACHE)?.ts, loadCache(MOBILE_CACHE)?.ts, lastAutoRefresh)) return;
  lastAutoRefresh = now;
  try {
    console.log(`[refresh] The stored inventory is over ${hours} ${hours === 1 ? 'hour' : 'hours'} old — refreshing from Jamf`);
    await Promise.all([getComputers(true), getMobile(true)]);
  } catch (err) { console.warn('[refresh] automatic refresh failed:', err.message); }
}

app.get('/api/history', (req, res) => {
  const want = Math.min(HISTORY_KEEP_DAYS, Math.max(1, parseInt(req.query.days, 10) || 90));
  res.json({ days: scopeHistory(siteScope(req), historyDays(want)) });
});

// ── Alerts ("Needs attention" on the overview) ────────────────────────────────
// What an admin has decided about each alert, shared by everyone who views the
// dashboard. <DATA_DIR>/alerts.json =
//   { marks: { "<alert id>|<site>": { status: 'ack' | 'dismissed', count, at } },
//     disabled: ["<alert id>", …] }
// A mark holds while the alert's number is no higher than `count`; the page
// works the numbers out, the server only remembers the decisions.
const ALERTS_FILE = path.join(DATA_DIR, 'alerts.json');
const ALERT_ID = /^[\w.:\-]{1,200}$/;
let alertState = null;
function loadAlerts() {
  if (alertState) return alertState;
  let raw = {};
  try { raw = JSON.parse(fs.readFileSync(ALERTS_FILE, 'utf8')) || {}; } catch { /* none yet */ }
  alertState = {
    marks: raw.marks && typeof raw.marks === 'object' && !Array.isArray(raw.marks) ? raw.marks : {},
    disabled: Array.isArray(raw.disabled) ? raw.disabled.filter(x => typeof x === 'string') : [],
  };
  return alertState;
}
function saveAlerts() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${ALERTS_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(alertState), { mode: 0o600 });
  fs.renameSync(tmp, ALERTS_FILE);
}

app.get('/api/alerts', (req, res) => {
  // The roles that see alerts get them (for their sites); a viewer gets nothing to act on.
  res.json(allowed(req, 'seeAlerts') ? scopeAlerts(siteScope(req), loadAlerts()) : { marks: {}, disabled: [], hidden: true });
});

// { id, action: 'ack' | 'dismiss' | 'clear' | 'disable' | 'enable', site?, count? }
// Acknowledging, dismissing and reopening are for whoever may act on alerts,
// within their sites; turning an alert off or on for everyone is configuration.
app.post('/api/admin/alerts', requireCan('actOnAlerts'), (req, res) => {
  const { id, action } = req.body || {};
  const site = String(req.body?.site ?? 'all');
  if (typeof id !== 'string' || !ALERT_ID.test(id)) return res.status(400).json({ error: 'Unknown alert' });
  const scope = siteScope(req);
  if ((action === 'disable' || action === 'enable') && !allowed(req, 'configure')) {
    return refuse(req, res, `Turning the alert "${id}" ${action === 'disable' ? 'off' : 'on'} for everyone`, 'Only an owner can turn an alert off or on for everyone.');
  }
  // A mark on "all sites" speaks for the whole fleet, so it isn't a limited account's to set.
  if (scope && (action === 'ack' || action === 'dismiss' || action === 'clear') && !scope.has(site)) {
    return refuse(req, res, `Marking the alert "${id}" for a site outside this account's sites`, "Your account doesn't include that site. Choose one of your sites.");
  }
  const st = loadAlerts();
  if (action === 'disable' || action === 'enable') {
    st.disabled = st.disabled.filter(x => x !== id);
    if (action === 'disable') {
      if (st.disabled.length >= 200) return res.status(400).json({ error: 'Too many alerts are turned off' });
      st.disabled.push(id);
    }
  } else if (action === 'ack' || action === 'dismiss' || action === 'clear') {
    if (!/^(all|-?\d{1,9})$/.test(site)) return res.status(400).json({ error: 'Unknown site' });
    const key = `${id}|${site}`;
    if (action === 'clear') delete st.marks[key];
    else {
      const count = Number(req.body?.count);
      if (!Number.isInteger(count) || count < 0) return res.status(400).json({ error: 'A count is required' });
      if (!st.marks[key] && Object.keys(st.marks).length >= 2000) return res.status(400).json({ error: 'Too many alerts are marked' });
      st.marks[key] = { status: action === 'ack' ? 'ack' : 'dismissed', count, at: Date.now() };
    }
  } else return res.status(400).json({ error: 'Unknown action' });
  try { saveAlerts(); } catch (err) { console.warn('[alerts] could not save:', err.message); return res.status(500).json({ error: 'Could not save' }); }
  console.log(`[alerts] ${action} ${id}${action === 'disable' || action === 'enable' ? '' : ` (${site})`}`);
  const verb = { ack: 'Acknowledged', dismiss: 'Dismissed', clear: 'Reopened', disable: 'Turned off', enable: 'Turned on' }[action];
  const where = action === 'disable' || action === 'enable' ? '' : (site === 'all' ? 'All sites' : siteLabel(siteNamesMemo.names, site));
  logAccess(req, 'changed', `${verb} the alert "${id}"`, where);
  res.json(scopeAlerts(scope, st));
});

// ── Stats dashboard ──────────────────────────────────────────────────────────
// Fleet statistics for people who must not see devices (the Executive role,
// and share links): counts, shares, short per-site and per-version rows and
// trend numbers by day, worked out by fleet.dashboardNumbers from the cached
// inventory and history — never a device, name, serial number, person or model.
// The layout (which tiles, in what order) is one for everyone, kept in
// config.dashboard = { title, tiles: [{ tile, size, options }] } and set by an
// account that can('editDashboard').
//   GET /api/dashboard[?site=<key>]  – the numbers for the caller's sites, plus the layout [everyone]
//   PUT /api/dashboard/layout        – { title, tiles } [owner, administrator]
const SITE_KEY_RE = /^(all|-?\d{1,10})$/;
const dashboardLayout = () => fleet.cleanDashboardLayout(config.dashboard, { lenient: true });
// The answer for a scope (null = every site) and one site key or 'all'. Throws
// { notConfigured } before Jamf Pro is connected.
async function dashboardAnswer(scope, site) {
  if (!isConfigured()) throw Object.assign(new Error('MDMLens is not connected to Jamf Pro yet, so there are no numbers to show.'), { notConfigured: true });
  const [computers, mobile] = await Promise.all([getComputers(false), getMobile(false)]);
  productDb();                         // the product database decides which hardware can run the target
  const names = await siteNames(), display = displaySettings();
  const numbers = fleet.dashboardNumbers({
    computers: scopeDevices(scope, computers.data), mobile: scopeDevices(scope, mobile.data),
    history: scopeHistory(scope, historyDays()), site, names,
    patchPolicy: display.patchPolicy, staleDays: display.staleDays,
    trackedApps: scopeTrackedApps(scope, display.trackedApps), now: Date.now(),
  });
  const layout = dashboardLayout();
  return {
    orgName: display.orgName, title: layout.title, layout: layout.tiles,
    asOf: Math.min(computers.ts, mobile.ts),
    sites: numbers.bySite.map(r => ({ key: r.key, name: r.name })),
    ...numbers,
  };
}
function sendDashboardError(res, err) {
  if (err.notConfigured) return res.status(503).json({ error: err.message, notConfigured: true });
  console.error('[dashboard]', err.message);
  return res.status(500).json({ error: 'The dashboard could not be worked out. Try again in a few minutes.' });
}

app.get('/api/dashboard', requireCan('viewDashboard'), async (req, res) => {
  const site = typeof req.query.site === 'string' && req.query.site ? req.query.site : 'all';
  if (!SITE_KEY_RE.test(site)) return res.status(400).json({ error: 'Unknown site.' });
  const scope = siteScope(req);
  if (scope && site !== 'all' && !scope.has(site)) return refuse(req, res, "The dashboard for a site outside this account's sites", "Your account doesn't include that site.");
  try {
    res.json(await dashboardAnswer(scope, site));
    noteListView(req, 'Dashboard', site === 'all' ? scope : new Set([site]));
  } catch (err) { sendDashboardError(res, err); }
});

app.put('/api/dashboard/layout', requireCan('editDashboard'), (req, res) => {
  let next;
  try { next = fleet.cleanDashboardLayout(req.body); } catch (err) { return res.status(400).json({ error: err.message }); }
  const before = dashboardLayout();
  config.dashboard = next;
  saveConfig();
  if (JSON.stringify(before) !== JSON.stringify(next)) {
    const names = next.tiles.map(t => fleet.DASHBOARD_TILES.find(x => x.id === t.tile).name);
    console.log(`[dashboard] Layout changed: ${next.tiles.length} tiles`);
    logAccess(req, 'changed', `Changed the dashboard layout${before.title !== next.title ? ` and its title to "${next.title}"` : ''}: ${next.tiles.length} ${next.tiles.length === 1 ? 'tile' : 'tiles'} (${names.join(', ')})`);
  }
  res.json({ success: true, title: next.title, layout: next.tiles });
});

// ── Dashboard share links ────────────────────────────────────────────────────
// lib/share-links.js keeps them in <DATA_DIR>/share-links.json, by sha256 of the
// token. Public (registered before the sign-in gate, see the top of the routes):
//   GET /share/<token>                – the shared view: public/v2/share.html, no shell, no sign-in
//   GET /api/share/<token>/dashboard  – the same numbers as /api/dashboard, for the link's sites (?site= within them)
// An unknown, revoked or expired token gets the same plain 404; an address that
// keeps trying unknown tokens is paused. Each open goes to the access history as
// a view by the link (its name, the address), at most once an hour per link and address.
// Owner only (configure):
//   GET    /api/admin/share-links      – the links (never a token)
//   POST   /api/admin/share-links      – { name, sites: null | [site ids], days: 7 | 30 | 90 | 365 | null } → { link, path } — the token, once
//   DELETE /api/admin/share-links/:id  – revoke
let shareStoreMemo = null;
const shareStore = () => (shareStoreMemo ||= require('./lib/share-links').create({ dataDir: DATA_DIR }));
const SHARE_FAIL_LIMIT = 20, SHARE_FAIL_MS = 15 * 60 * 1000, SHARE_LOG_MS = 60 * 60 * 1000;
const shareFailures = new Map();          // ip → { count, resetAt }
const shareLogged = new Map();            // "<link id>|<ip>" → when an open was last written to the access history
function shareBlocked(ip) {
  const f = shareFailures.get(ip);
  if (!f) return false;
  if (f.resetAt < Date.now()) { shareFailures.delete(ip); return false; }
  return f.count >= SHARE_FAIL_LIMIT;
}
function noteShareFailure(ip) {
  const t = Date.now(), f = shareFailures.get(ip);
  if (f && f.resetAt >= t) { f.count++; return; }
  if (shareFailures.size >= 10000) for (const [k, v] of shareFailures) if (v.resetAt < t) shareFailures.delete(k);
  if (shareFailures.size < 10000) shareFailures.set(ip, { count: 1, resetAt: t + SHARE_FAIL_MS });
}
const SHARE_NOT_FOUND = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Not found</title></head><body><p>There is nothing at this address.</p></body></html>';
async function shareRequest(req, res, kind) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  const ip = req.ip;
  const notFound = () => (kind === 'page' ? res.status(404).type('html').send(SHARE_NOT_FOUND) : res.status(404).json({ error: 'Not found.' }));
  // The brake only holds back wrong links: the tokens are far too long to guess,
  // so a right one is served even while one address (perhaps the reverse proxy
  // everyone comes through) is being slowed for wrong ones.
  const link = shareStore().find(req.params.token);
  if (!link) {
    if (shareBlocked(ip)) {
      return kind === 'page' ? res.status(429).type('text').send('Too many requests. Try again later.') : res.status(429).json({ error: 'Too many requests. Try again later.' });
    }
    noteShareFailure(ip); return notFound();
  }
  const scope = Array.isArray(link.sites) ? new Set(link.sites) : null;
  const site = typeof req.query.site === 'string' && req.query.site ? req.query.site : 'all';
  if (kind === 'numbers' && (!SITE_KEY_RE.test(site) || (scope && site !== 'all' && !scope.has(site)))) return res.status(400).json({ error: 'Unknown site.' });
  shareStore().noteOpen(link.id, { page: kind === 'page' });
  const key = `${link.id}|${ip}`, last = shareLogged.get(key);
  if (!last || Date.now() - last >= SHARE_LOG_MS) {
    shareLogged.set(key, Date.now());
    if (shareLogged.size > 5000) for (const [k, v] of shareLogged) if (Date.now() - v >= SHARE_LOG_MS) shareLogged.delete(k);
    siteNames().catch(() => ({})).then(names => recordAccess(req, { username: '', name: `Share link "${link.name}"` }, 'viewed',
      `Dashboard opened through the share link "${link.name}" from ${ip}`, scopeLabel(names, scope)));      // the address is in the words too, so views from two screens are not folded into one
  }
  if (kind === 'page') return res.type('html').sendFile(path.join(__dirname, 'public', 'v2', 'share.html'));
  try { res.json(await dashboardAnswer(scope, site)); } catch (err) { sendDashboardError(res, err); }
}

// ── Read-only API tokens ─────────────────────────────────────────────────────
let apiTokensMemo = null;
const apiTokens = () => (apiTokensMemo ||= require('./lib/api-tokens').create({ dataDir: DATA_DIR }));
const apiTokenLogged = new Map();          // token id → when its use last went to the access history
const READ_WHATS = new Set(['summary', 'history', 'alerts', 'computers', 'mobile-devices']);
async function readApi(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const ip = req.ip;
  const m = /^Bearer\s+(\S+)\s*$/i.exec(String(req.headers.authorization || ''));
  const tok = m ? apiTokens().find(m[1]) : null;
  if (!tok) {                         // as with share links, only wrong tokens are braked
    if (shareBlocked(ip)) return res.status(429).json({ error: 'Too many requests. Try again later.' });
    noteShareFailure(ip);
    res.setHeader('WWW-Authenticate', 'Bearer');
    return res.status(401).json({ error: 'A valid API token is needed: Authorization: Bearer mdml_…' });
  }
  const what = String(req.params.what || '');
  if (!READ_WHATS.has(what)) return res.status(404).json({ error: 'Not found. Try summary, history, alerts, computers or mobile-devices.' });
  const devices = what === 'computers' || what === 'mobile-devices';
  if (devices && tok.scope !== 'devices') return res.status(403).json({ error: 'This token may read statistics only, not device lists.' });
  if (!isConfigured()) return res.status(503).json({ error: 'MDMLens is not connected to Jamf Pro yet.' });
  const scope = Array.isArray(tok.sites) ? new Set(tok.sites) : null;
  apiTokens().noteUse(tok.id);
  const last = apiTokenLogged.get(tok.id);
  if (!last || Date.now() - last >= SHARE_LOG_MS) {
    apiTokenLogged.set(tok.id, Date.now());
    siteNames().catch(() => ({})).then(names => recordAccess(req, { username: '', name: `API token "${tok.name}"` }, 'viewed',
      `Read /api/read/${what} with the API token "${tok.name}" from ${ip}`, scopeLabel(names, scope)));
  }
  try {
    if (what === 'summary') {
      const site = typeof req.query.site === 'string' && req.query.site ? req.query.site : 'all';
      if (!SITE_KEY_RE.test(site) || (scope && site !== 'all' && !scope.has(site))) return res.status(400).json({ error: 'Unknown site.' });
      const { layout: _layout, title: _title, ...numbers } = await dashboardAnswer(scope, site);   // the figures, not how a screen lays them out
      return res.json({ site, ...numbers });
    }
    if (what === 'history') {
      const want = Math.min(HISTORY_KEEP_DAYS, Math.max(1, parseInt(req.query.days, 10) || 90));
      return res.json({ days: scopeHistory(scope, historyDays(want)) });
    }
    const [computers, mobile] = await Promise.all([getComputers(false), getMobile(false)]);
    const C = scopeDevices(scope, computers.data), M = scopeDevices(scope, mobile.data);
    if (what === 'computers') return res.json({ computers: C.map(publicComputer), cachedAt: computers.ts });
    if (what === 'mobile-devices') return res.json({ devices: M, cachedAt: mobile.ts });
    // alerts: the Needs attention list for the token's sites, without the device lists
    productDb();
    const display = displaySettings(), off = new Set(loadAlerts().disabled);
    const alerts = fleet.attentionAlerts({
      computers: C, mobile: M, fleetComputers: computers.data, fleetMobile: mobile.data,
      targets: fleet.fleetTargets(computers.data, mobile.data, display.patchPolicy),
      staleDays: display.staleDays, seenDays: display.attentionSeenDays, trackedApps: scopeTrackedApps(scope, display.trackedApps),
      requirements: scopeTrackedApps(scope, display.requirements),
      services: loadCache(SERVICES_CACHE)?.data?.checks,
    }).filter(a => !off.has(a.id)).map(a => ({ id: a.id, count: a.n, level: a.tone === 'bad' ? 'critical' : 'warning', name: a.name, title: a.title }));
    return res.json({ alerts, cachedAt: Math.min(computers.ts, mobile.ts) });
  } catch (err) {
    console.error('[read-api]', what, err.message);
    return res.status(500).json({ error: 'Something went wrong reading the numbers.' });
  }
}

app.get('/api/admin/api-tokens', requireCan('configure'), (_req, res) => {
  res.json({ tokens: apiTokens().list(), expiryDays: apiTokens().EXPIRY_DAYS, scopes: apiTokens().SCOPES, max: apiTokens().MAX_TOKENS });
});
app.post('/api/admin/api-tokens', requireCan('configure'), async (req, res) => {
  const body = req.body ?? {};
  const days = body.days === undefined ? 365 : (body.days === null ? null : Number(body.days));
  let made;
  try { made = apiTokens().make({ name: body.name, scope: body.scope, sites: body.sites ?? null, days, createdBy: currentUser(req).username }); } catch (err) {
    if (err.userError) return res.status(400).json({ error: err.message });
    console.error('[api-tokens] make:', err.message);
    return res.status(500).json({ error: 'Something went wrong. No token was made.' });
  }
  const until = made.token.expiresAt ? `until ${new Date(made.token.expiresAt).toISOString().slice(0, 10)}` : 'with no end date';
  console.log(`[api-tokens] ${currentUser(req).username} made the API token "${made.token.name}"`);
  logAccess(req, 'changed', `Made the API token "${made.token.name}" (${made.token.scope === 'devices' ? 'statistics and device lists' : 'statistics only'}), working ${until}`, await sitesText(made.token.sites));
  // The secret goes back once, in this answer, and is never shown again.
  res.json({ success: true, token: made.token, secret: made.secret });
});
app.delete('/api/admin/api-tokens/:id', requireCan('configure'), async (req, res) => {
  const gone = apiTokens().revoke(String(req.params.id));
  if (!gone) return res.status(404).json({ error: 'No such token.' });
  console.log(`[api-tokens] ${currentUser(req).username} revoked the API token "${gone.name}"`);
  logAccess(req, 'changed', `Revoked the API token "${gone.name}"`, await sitesText(gone.sites));
  res.json({ success: true });
});

app.get('/api/admin/share-links', requireCan('configure'), (_req, res) => {
  res.json({ links: shareStore().list(), expiryDays: shareStore().EXPIRY_DAYS, max: shareStore().MAX_LINKS });
});

app.post('/api/admin/share-links', requireCan('configure'), async (req, res) => {
  const body = req.body ?? {};
  const days = body.days === undefined ? 90 : (body.days === null ? null : Number(body.days));
  let made;
  try { made = shareStore().make({ name: body.name, sites: body.sites ?? null, days, createdBy: currentUser(req).username }); } catch (err) {
    if (err.userError) return res.status(400).json({ error: err.message });
    console.error('[share] make:', err.message);
    return res.status(500).json({ error: 'Something went wrong. No link was made.' });
  }
  const until = made.link.expiresAt ? `until ${new Date(made.link.expiresAt).toISOString().slice(0, 10)}` : 'with no end date';
  console.log(`[share] ${currentUser(req).username} made the share link "${made.link.name}"`);
  logAccess(req, 'changed', `Made the dashboard share link "${made.link.name}", working ${until}`, await sitesText(made.link.sites));
  // The token goes back once, in this answer, and is never shown again.
  res.json({ success: true, link: made.link, path: `/share/${made.token}` });
});

app.delete('/api/admin/share-links/:id', requireCan('configure'), async (req, res) => {
  const gone = shareStore().revoke(String(req.params.id));
  if (!gone) return res.status(404).json({ error: 'That link no longer exists.' });
  for (const k of shareLogged.keys()) if (k.startsWith(`${gone.id}|`)) shareLogged.delete(k);
  console.log(`[share] ${currentUser(req).username} revoked the share link "${gone.name}"`);
  logAccess(req, 'changed', `Revoked the dashboard share link "${gone.name}"`, await sitesText(gone.sites));
  res.json({ success: true, link: gone });
});

// ── Notifications: email and webhook delivery ────────────────────────────────
// Scheduled report emails and alert notices (lib/notifications.js, loaded on
// first use). What the owner enters is kept in config.json under `notify`:
//   { timeZone, dashboardUrl,
//     smtp:    { host, port, security: 'starttls' | 'tls' | 'none', username, password, from },
//     webhook: { url, format: 'slack' | 'teams' },
//     notices: { email, webhook, recipients: [], digestTime: 'HH:MM' },  (alert notices: which routes are on; email goes daily)
//     schedules: [{ id, type, variant, site, days, every, weekday, monthDay, time, recipients, enabled }] }
// The SMTP password and the webhook address never go back to a page. What the
// server remembers about sending is in <DATA_DIR>/notifications.json. Nothing
// leaves the server until a mail server or a webhook has been saved.
const notifyLib = () => require('./lib/notifications');
const notifySettings = () => notifyLib().readSettings(config.notify);
const orgLabel = () => displaySettings().orgName.trim() || 'Your organization';
let notifierMemo = null;
function notifier() {
  return (notifierMemo ||= notifyLib().create({
    dataDir: DATA_DIR, getSettings: notifySettings, orgName: orgLabel,
    makeReport: scheduledReport, getAlerts: currentAlerts,
    alertEvents: { wanted: relayAlertsWanted, send: relayAlertEvents },
  }));
}
// Everything the Notifications section shows: the settings, and each schedule
// with when it was last sent, any error and when it is next due.
function notifyView() {
  const lib = notifyLib(), settings = notifySettings(), seen = notifier().view();
  return {
    ...lib.publicSettings(settings),
    notices: { ...settings.notices, ...seen.alerts },
    schedules: settings.schedules.map(s => ({ ...s, ...seen.schedules[s.id] })),
    reportTypes: REPORT_TYPES,
    limits: { schedules: lib.MAX_SCHEDULES, recipients: lib.MAX_RECIPIENTS, rules: lib.MAX_RULES },
    // Every alert there is (for "All sites"), so the page can set a rule per alert.
    alertList: alertCatalogue(),
  };
}
function alertCatalogue() {
  try {
    const cur = currentAlerts();
    return cur ? cur.alerts.map(a => ({ id: a.id, name: a.name, n: a.n, tone: a.tone })) : [];
  } catch (err) { console.warn('[notify] alert list:', err.message); return []; }
}
// One scheduled report, built and printed exactly as a download of it would be.
// Schedules belong to the owner, so the report covers every site unless the
// schedule names one. Throws with a message in words.
async function scheduledReport(s) {
  if (!isConfigured()) throw new Error('MDMLens is not connected to Jamf Pro, so there is nothing to report.');
  if (!REPORT_TYPES.includes(s.type)) throw new Error('This kind of report no longer exists. Edit the schedule and choose another.');
  const timeZone = notifySettings().timeZone;
  let options;
  try { options = await reportOptions(s.type, s.variant, { site: s.site, days: s.days, timeZone }, null); } catch (err) {
    throw new Error(`The inventory could not be read from Jamf Pro (${err.message}).`);
  }
  const report = buildReport(options);        // "nothing to report" reasons are already in words
  console.log(`[report] Rendering ${report.slug} (${s.type}/${s.variant}) for a scheduled email…`);
  let pdf;
  try { pdf = await printReportPdf(report); } catch (err) { throw new Error(`The PDF could not be made. ${err.message}`); }
  const stamp = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  return { pdf, filename: `MDMLens-${report.slug}-${stamp}.pdf`, name: reportName(report), where: reportWhere(options, null), asOf: options.dataAsOf };
}
// A refusal worded for the person (400), a delivery failure in words (502), or a fault.
function sendNotifyError(res, err, where) {
  if (err.userError) return res.status(400).json({ error: err.message });
  if (err.delivery) return res.status(502).json({ error: err.message });
  console.error(`[notify] ${where}:`, err.message);
  return res.status(500).json({ error: 'Something went wrong. Nothing was changed.' });
}
// What a save changed, as one line for the access history; null when nothing did.
function describeNotifyChange(a, b) {
  const out = [], smtp = s => (s.host ? `${s.host}:${s.port} (${{ starttls: 'STARTTLS', tls: 'TLS', none: 'not encrypted' }[s.security]}${s.username ? `, user ${s.username}` : ''}, from ${s.from})` : 'none');
  const hook = w => { try { return w.url ? `${new URL(w.url).host}, ${w.format === 'teams' ? 'Microsoft Teams' : 'Slack-compatible'} format` : 'none'; } catch { return 'saved'; } };
  if (smtp(a.smtp) !== smtp(b.smtp)) out.push(`mail server to ${smtp(b.smtp)}`);
  else if (a.smtp.password !== b.smtp.password) out.push('mail server password');
  if (a.webhook.url !== b.webhook.url || a.webhook.format !== b.webhook.format) out.push(`webhook to ${hook(b.webhook)}`);
  if (a.timeZone !== b.timeZone) out.push(`time zone to ${b.timeZone}`);
  if (a.dashboardUrl !== b.dashboardUrl) out.push(`dashboard address to ${b.dashboardUrl || 'none'}`);
  const notices = n => [n.email ? `daily email at ${n.digestTime} to ${n.recipients.join(', ')}` : '', n.webhook ? 'the webhook' : ''].filter(Boolean).join(' and ') || 'off';
  if (notices(a.notices) !== notices(b.notices)) out.push(`alert notices to ${notices(b.notices)}`);
  const ROUTE_WORDS = { both: 'email and chat', email: 'email only', chat: 'chat only', none: 'not sent' };
  const rule = r => `${ROUTE_WORDS[r.route]}${r.route === 'none' ? '' : `, rise of ${r.minRise}+${r.minPct ? ` and ${r.minPct}%+` : ''}`}`;
  const da = a.notices.defaultRule, db = b.notices.defaultRule;
  if (rule(da) !== rule(db)) out.push(`the rule for alerts to ${rule(db)}`);
  for (const id of new Set([...Object.keys(a.notices.rules), ...Object.keys(b.notices.rules)])) {
    const ra = a.notices.rules[id], rb = b.notices.rules[id];
    if ((ra && rule(ra)) !== (rb && rule(rb))) out.push(`the rule for the alert ${id} to ${rb ? rule(rb) : 'the default'}`);
  }
  return out.length ? `Changed notification settings: ${out.join('; ')}` : null;
}

// A site-limited administrator reads only the scheduled reports for their own
// sites (not those for every site, or for other sites, nor who receives them).
app.get('/api/admin/notifications', requireCan('readSettings'), (req, res) => {
  try {
    const view = notifyView(), scope = siteScope(req);
    if (scope) view.schedules = view.schedules.filter(s => s.site !== 'all' && scope.has(String(s.site)));
    // The alert list counts the whole fleet (and names every tracked app); it is
    // there for the notice rules, which only the Owner can change.
    if (!allowed(req, 'configure')) delete view.alertList;
    res.json(view);
  } catch (err) { sendNotifyError(res, err, 'read'); }
});

// Only the parts sent change: { timeZone?, dashboardUrl?, smtp?, webhook?, notices? }.
// A blank SMTP password keeps the saved one (while the server and username stay
// the same); a blank host removes the mail server; webhook.url '' removes the webhook.
app.put('/api/admin/notifications', requireCan('configure'), (req, res) => {
  try {
    const lib = notifyLib(), before = notifySettings();
    config.notify = lib.applyPatch(before, req.body ?? {});
    saveConfig();
    const after = notifySettings();
    const changed = describeNotifyChange(before, after);
    if (changed) { console.log(`[admin] ${changed}`); logAccess(req, 'changed', changed); }
    // An alert notice route just came on: it starts from nothing told, and says where things stand now.
    const turnedOn = { email: lib.emailNoticesOn(after) && !lib.emailNoticesOn(before), webhook: lib.webhookNoticesOn(after) && !lib.webhookNoticesOn(before) };
    if (turnedOn.email || turnedOn.webhook) { notifier().resetAlerts(turnedOn); queueAlertCheck(); }
    res.json({ success: true, ...notifyView() });
  } catch (err) { sendNotifyError(res, err, 'save'); }
});

// Both tests use the saved settings and answer with what happened, in words.
app.post('/api/admin/notifications/test-email', requireCan('configure'), async (req, res) => {
  let to = '';
  try {
    to = await notifier().testEmail(req.body?.to);
    console.log(`[notify] Test email sent to ${to}`);
    logAccess(req, 'changed', `Sent a test email to ${to}`);
    res.json({ success: true, to });
  } catch (err) {
    if (err.delivery) { console.warn(`[notify] Test email failed: ${err.message}`); logAccess(req, 'changed', `A test email could not be sent: ${err.message}`); }
    sendNotifyError(res, err, 'test email');
  }
});

app.post('/api/admin/notifications/test-webhook', requireCan('configure'), async (req, res) => {
  try {
    await notifier().testWebhook();
    console.log('[notify] Test message sent to the webhook');
    logAccess(req, 'changed', 'Sent a test message to the webhook');
    res.json({ success: true });
  } catch (err) {
    if (err.delivery) { console.warn(`[notify] Test webhook message failed: ${err.message}`); logAccess(req, 'changed', `A test message could not be sent to the webhook: ${err.message}`); }
    sendNotifyError(res, err, 'test webhook');
  }
});

// ── Notifications: alert notices ─────────────────────────────────────────────
// After a refresh from Jamf or the daily snapshot, the "Needs attention" alerts
// are worked out for all sites — by the same code the Overview uses — and one
// message goes out when an alert has appeared or risen (see lib/notifications.js).
// A refresh fetches computers and mobile devices separately, so the check waits
// until both have settled; the changes from one refresh then go in one message.
const ALERT_SETTLE_MS = testMs('NOTIFY_SETTLE_MS', 20 * 1000);
let alertCheckTimer = null;
function queueAlertCheck() {
  if (!relayAlertsWanted() && (!config.notify?.notices || !notifyLib().noticesOn(notifySettings()))) return;
  clearTimeout(alertCheckTimer);
  const run = () => {
    if (computersInflight || mobileInflight) { alertCheckTimer = setTimeout(run, ALERT_SETTLE_MS); alertCheckTimer.unref(); return; }
    notifier().checkAlerts();            // never throws; failures go to the server log and the settings page
  };
  alertCheckTimer = setTimeout(run, ALERT_SETTLE_MS);
  alertCheckTimer.unref();
}
// The alerts as the Overview shows them for "All sites", and the ones turned off. null = no fleet data yet.
function currentAlerts() {
  const cc = loadCache(COMPUTERS_CACHE), mc = loadCache(MOBILE_CACHE);
  if (!cc?.data || !mc?.data) return null;
  productDb();
  const display = displaySettings();
  return {
    alerts: fleet.attentionAlerts({
      computers: cc.data, mobile: mc.data, targets: fleet.fleetTargets(cc.data, mc.data, display.patchPolicy),
      staleDays: display.staleDays, seenDays: display.attentionSeenDays, trackedApps: display.trackedApps, requirements: display.requirements,
      services: loadCache(SERVICES_CACHE)?.data?.checks,
    }),
    disabled: loadAlerts().disabled,
  };
}

// ── Notifications: scheduled reports ─────────────────────────────────────────
// { type, variant, site, days, every: 'weekly' | 'monthly', weekday (0 = Sunday),
//   monthDay (1–28), time: 'HH:MM', recipients: [], enabled }. Times are in the
// notification time zone. Only an owner makes
// schedules, so a schedule may carry any report that role may download; the
// same rules are applied again here.
function scheduleRefused(req, res, s) {
  if (s.type === 'filevault' && s.variant === 'detailed' && !allowed(req, 'fileVaultDetail')) {
    refuse(req, res, 'Scheduling the detailed FileVault report', "Your role doesn't include the detailed FileVault report (it contains user names and email addresses).");
    return true;
  }
  if (s.type === 'roles' && !displaySettings().roleTool.enabled) {
    res.status(400).json({ error: 'Device roles are turned off, so the roles report cannot be scheduled.' });
    return true;
  }
  return false;
}
// "computers (overview), All sites, every Monday at 07:00, to 2 recipients" for the access history.
async function scheduleWords(s) {
  const where = s.site === 'all' ? 'All sites' : siteLabel(await siteNames().catch(() => ({})), s.site);
  return `${s.type} report (${s.variant}), ${where}, ${notifyLib().whenWords(s)}, to ${s.recipients.length} ${s.recipients.length === 1 ? 'recipient' : 'recipients'}${s.enabled ? '' : ', turned off'}`;
}
function storeSchedules(list) {
  config.notify = { ...notifyLib().applyPatch(notifySettings(), {}), schedules: list };
  saveConfig();
}

app.post('/api/admin/notifications/schedules', requireCan('configure'), async (req, res) => {
  try {
    const lib = notifyLib(), current = notifySettings().schedules;
    if (current.length >= lib.MAX_SCHEDULES) return res.status(400).json({ error: `At most ${lib.MAX_SCHEDULES} scheduled reports.` });
    const made = lib.cleanSchedule(req.body, { reportTypes: REPORT_TYPES });
    if (scheduleRefused(req, res, made)) return;
    storeSchedules([...current, made]);
    notifier().scheduleSaved(made.id);
    const words = await scheduleWords(made);
    console.log(`[admin] Scheduled report added: ${words}`);
    logAccess(req, 'changed', `Added a scheduled report: ${words}`);
    res.json({ success: true, id: made.id, ...notifyView() });
  } catch (err) { sendNotifyError(res, err, 'add schedule'); }
});

app.put('/api/admin/notifications/schedules/:id', requireCan('configure'), async (req, res) => {
  try {
    const lib = notifyLib(), current = notifySettings().schedules;
    const before = current.find(x => x.id === req.params.id);
    if (!before) return res.status(404).json({ error: 'That schedule no longer exists.' });
    const next = lib.cleanSchedule(req.body, { reportTypes: REPORT_TYPES, existing: before });
    if (scheduleRefused(req, res, next)) return;
    storeSchedules(current.map(x => (x.id === before.id ? next : x)));
    // New timing, or switched back on: it next runs at its next due time, never for one already past.
    notifier().scheduleSaved(next.id, { timingChanged: !lib.sameTiming(before, next) || (next.enabled && !before.enabled) });
    const words = await scheduleWords(next);
    console.log(`[admin] Scheduled report changed: ${words}`);
    logAccess(req, 'changed', `Changed a scheduled report: ${words}`);
    res.json({ success: true, id: next.id, ...notifyView() });
  } catch (err) { sendNotifyError(res, err, 'change schedule'); }
});

app.delete('/api/admin/notifications/schedules/:id', requireCan('configure'), async (req, res) => {
  try {
    const current = notifySettings().schedules, gone = current.find(x => x.id === req.params.id);
    if (!gone) return res.status(404).json({ error: 'That schedule no longer exists.' });
    storeSchedules(current.filter(x => x.id !== gone.id));
    notifier().scheduleDeleted(gone.id);
    const words = await scheduleWords(gone);
    console.log(`[admin] Scheduled report deleted: ${words}`);
    logAccess(req, 'changed', `Deleted a scheduled report: ${words}`);
    res.json({ success: true, ...notifyView() });
  } catch (err) { sendNotifyError(res, err, 'delete schedule'); }
});

// "Send now": builds, prints and emails the report at once, whatever its timing.
app.post('/api/admin/notifications/schedules/:id/send', requireCan('configure'), async (req, res) => {
  const s = notifySettings().schedules.find(x => x.id === req.params.id);
  if (!s) return res.status(404).json({ error: 'That schedule no longer exists.' });
  if (scheduleRefused(req, res, s)) return;
  try {
    const sent = await notifier().sendNow(s.id);
    console.log(`[notify] Scheduled report sent on request: ${sent.name} (${s.variant}), ${sent.where}, to ${sent.recipients} ${sent.recipients === 1 ? 'recipient' : 'recipients'}`);
    logAccess(req, 'downloaded', `${sent.name} (PDF, ${s.variant}) emailed to ${s.recipients.join(', ')}`, sent.where);
    res.json({ success: true, sent, ...notifyView() });
  } catch (err) {
    if (err.userError) return res.status(400).json({ error: err.message });
    console.warn(`[notify] Scheduled report ${s.id} (${s.type}) was not sent on request: ${err.message}`);
    logAccess(req, 'changed', `A scheduled report (${s.type}) could not be emailed: ${err.message}`);
    res.status(502).json({ error: err.message, ...notifyView() });
  }
});

// Once a minute: send the scheduled reports and the daily alert email that are
// due. Does nothing (and loads nothing) until a schedule exists or alert emails are on.
const NOTIFY_TICK_MS = testMs('NOTIFY_TICK_MS', 60 * 1000);
function notifyTick() {
  const schedules = Array.isArray(config.notify?.schedules) && config.notify.schedules.length > 0;
  if (!schedules && config.notify?.notices?.email !== true) return;
  notifier().tick().catch(err => console.warn('[notify] tick failed:', err.message));
}

// ── Jamf webhook relay: settings ─────────────────────────────────────────────
// config.relay = { enabled, keys: [{ id, hash, createdAt, retiresAt }],
//                  ipCheck: 'off' | 'warn' | 'enforce', jamfRegion, privateHosts: [host] }
// Routes, destinations and what was sent live in relay.db (lib/relay/store.js).
// Keys are kept only as hashes: a new key is shown once, in the answer that makes it.
const RELAY_IP_CHECKS = ['off', 'warn', 'enforce'];
function relaySettings() {
  const r = config.relay || {};
  return {
    enabled: r.enabled === true,
    ipCheck: RELAY_IP_CHECKS.includes(r.ipCheck) ? r.ipCheck : 'warn',
    jamfRegion: typeof r.jamfRegion === 'string' && r.jamfRegion ? r.jamfRegion : 'us-all-regions',
    privateHosts: Array.isArray(r.privateHosts) ? r.privateHosts.filter(h => typeof h === 'string') : [],
    publicUrl: typeof r.publicUrl === 'string' ? r.publicUrl : '',
  };
}
let relayJamfIpsMemo = null;
function relayJamfIps() {
  if (!relayJamfIpsMemo) {
    relayJamfIpsMemo = require('./lib/relay/jamf-ips').create({ dataDir: DATA_DIR, region: 'any' });
    try { relayJamfIpsMemo.setRegion(relaySettings().jamfRegion); } catch { /* an unknown region: every region */ }
  }
  return relayJamfIpsMemo;
}
let relayEnricherMemo = null;
function relayEnrich(stored, parsed) {
  relayEnricherMemo ||= require('./lib/relay/enrich').create({
    files: { computer: COMPUTERS_CACHE, mobile: MOBILE_CACHE }, load: loadCache, fleet,
    requirements: () => displaySettings().requirements, siteName: id => siteNamesMemo.names[id] || null,
  });
  const fields = relayEnricherMemo.describe({ deviceKind: parsed.deviceKind, deviceId: parsed.deviceId, serial: parsed.serial });
  if (fields) relayStore().addToEvent(stored.id, fields);
}
// What every message is filled in with, besides the event.
function relayMessageSettings() {
  const n = notifySettings();
  return { org: displaySettings().orgName, dashboardUrl: n.dashboardUrl, jamfUrl: config.jamf?.baseUrl || '', timeZone: n.timeZone };
}
// After an event is stored and answered: add what MDMLens knows, route it, send.
async function relayAfterStore(stored, parsed) {
  relayEnrich(stored, parsed);
  const e = relayStore().getEventById(stored.id);
  const r = await require('./lib/relay/router').routeEvent(e, { store: relayStore(), settings: relayMessageSettings });
  if (r.deliveries) setImmediate(() => relayWorker().tick());
}
// MDMLens's own alerts as events (MDMLensAlert), when an enabled route asks for them.
// The notifier decides what is new or has risen, as it does for Alert delivery.
function relayAlertsWanted() {
  if (!relayOn()) return false;
  try { return relayStore().listRoutes().some(r => r.enabled && r.destinationIds.length && (r.spec.events || []).includes('MDMLensAlert')); }
  catch { return false; }
}
async function relayAlertEvents(changes) {
  const router = require('./lib/relay/router');
  let sent = 0;
  for (const c of changes) {
    const a = c.alert || {};
    const alert = { id: c.id, name: a.name || c.title, title: c.title, count: c.n, was: c.was, change: c.kind, changeWords: c.words ? c.words[0].toUpperCase() + c.words.slice(1) : '',
      tone: a.tone || null, note: a.note || null, link: c.link || '' };
    const stored = relayStore().addEvent({ source: 'mdmlens', type: 'MDMLensAlert', subject: c.title, outcome: a.tone === 'bad' ? 'failure' : 'info',
      raw: JSON.stringify({ alert }), normalized: { alert }, keepDays: 30 });
    const e = relayStore().getEventById(stored.id);
    const r = await router.routeEvent(e, { store: relayStore(), settings: relayMessageSettings });
    sent += r.deliveries;
  }
  console.log(`[relay] ${changes.length} alert${changes.length === 1 ? '' : 's'} new or risen; ${sent} message${sent === 1 ? '' : 's'} queued`);
  if (sent) setImmediate(() => relayWorker().tick());
}
// A destination's secrets, sealed with the encryption key and bound to the destination's id.
const destLabel = id => `relay:destination:${id}`;
function relaySecretsOf(d) {
  if (!d || !d.secrets || !SECRET_KEY) return null;
  try { return JSON.parse(require('./lib/secret-box').open(d.secrets, SECRET_KEY, destLabel(d.id))); } catch { return null; }
}
const relaySeal = (id, secrets) => (secrets ? require('./lib/secret-box').seal(JSON.stringify(secrets), SECRET_KEY, destLabel(id)) : null);
let relayWorkerMemo = null;
function relayWorker() {
  return (relayWorkerMemo ||= require('./lib/relay/worker').create({
    store: relayStore(), secretsOf: relaySecretsOf,
    env: () => ({ smtp: notifySettings().smtp, privateHosts: relaySettings().privateHosts }),
  }));
}
function relayView() {
  const s = relaySettings(), now = Date.now();
  const keys = (config.relay?.keys || []).filter(k => !k.retiresAt || k.retiresAt > now)
    .map(k => ({ id: k.id, createdAt: k.createdAt, retiresAt: k.retiresAt || null }));
  let counts = null;
  if (relayOn() || fs.existsSync(path.join(DATA_DIR, 'relay.db'))) {
    try { counts = relayStore().eventCounts(); } catch (err) { counts = { error: err.message }; }
  }
  return {
    on: relayOn(), enabled: s.enabled, enabledByEnv: process.env.RELAY === 'on',
    path: '/in/jamf', header: 'X-MDMLens-Key', keys, ipCheck: s.ipCheck, ipChecks: RELAY_IP_CHECKS, privateHosts: s.privateHosts,
    keyReady: !!SECRET_KEY, dashboardUrl: notifySettings().dashboardUrl, publicUrl: s.publicUrl,
    jamfUrl: config.jamf?.baseUrl || '',
    jamfIps: relayJamfIps().info(), intake: relayIngest.stats(), counts,
  };
}
function saveRelay(patch) {
  config.relay = { ...(config.relay || {}), ...patch };
  saveConfig();
}

app.get('/api/admin/relay', requireCan('readSettings'), (req, res) => res.json(relayView()));

app.put('/api/admin/relay', requireCan('configure'), (req, res) => {
  const b = req.body ?? {}, patch = {}, said = [], wasOn = relayOn();
  if (b.enabled !== undefined) {
    if (typeof b.enabled !== 'boolean') return res.status(400).json({ error: 'enabled must be true or false.' });
    patch.enabled = b.enabled;
    said.push(`${b.enabled ? 'Turned on' : 'Turned off'} receiving Jamf webhooks`);
  }
  if (b.ipCheck !== undefined) {
    if (!RELAY_IP_CHECKS.includes(b.ipCheck)) return res.status(400).json({ error: `ipCheck must be one of: ${RELAY_IP_CHECKS.join(', ')}.` });
    patch.ipCheck = b.ipCheck;
    said.push(`Set the Jamf Cloud address check to "${b.ipCheck}"`);
  }
  if (b.jamfRegion !== undefined) {
    try { relayJamfIps().setRegion(String(b.jamfRegion)); } catch (err) { return res.status(400).json({ error: err.message }); }
    patch.jamfRegion = String(b.jamfRegion);
    said.push(`Set the Jamf Cloud region to ${patch.jamfRegion}`);
  }
  if (b.publicUrl !== undefined) {
    const raw = String(b.publicUrl || '').trim();
    let url = '';
    if (raw) {
      let u;
      try { u = new URL(raw.includes('://') ? raw : `https://${raw}`); } catch { u = null; }
      if (!u || u.protocol !== 'https:' || u.username || u.password) return res.status(400).json({ error: 'Enter the public address as https://hooks.example.org' });
      url = u.origin;
    }
    patch.publicUrl = url;
    said.push(`Set the public address for Jamf webhooks to ${url || 'none'}`);
  }
  if (b.privateHosts !== undefined) {
    const list = (Array.isArray(b.privateHosts) ? b.privateHosts : String(b.privateHosts).split(/[\s,]+/)).map(x => String(x).trim().toLowerCase()).filter(Boolean);
    if (list.length > 20) return res.status(400).json({ error: 'At most 20 hosts.' });
    const bad = list.find(x => !/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$|^[0-9a-f:]+$/.test(x));
    if (bad) return res.status(400).json({ error: `"${bad.slice(0, 60)}" is not a host name or address (no http:// and no port).` });
    patch.privateHosts = [...new Set(list)];
    said.push(`Set the destinations allowed on the local network to: ${patch.privateHosts.join(', ') || 'none'}`);
  }
  if (!said.length) return res.status(400).json({ error: 'Nothing to change.' });
  saveRelay(patch);
  for (const line of said) logAccess(req, 'changed', line);
  if (!wasOn && relayOn()) relayStarted();
  res.json(relayView());
});

// A new key. Keys made earlier keep working for a day, so each webhook in Jamf Pro can be updated.
app.post('/api/admin/relay/keys', requireCan('configure'), (req, res) => {
  const made = require('./lib/relay/ingest').makeKey(config.relay?.keys || []);
  saveRelay({ keys: made.keys });
  logAccess(req, 'changed', `Made a new key for Jamf webhooks (${made.record.id})`);
  res.json({ key: made.key, id: made.record.id, ...relayView() });
});

app.delete('/api/admin/relay/keys/:id', requireCan('configure'), (req, res) => {
  const keys = config.relay?.keys || [];
  if (!keys.some(k => k.id === req.params.id)) return res.status(404).json({ error: 'That key no longer exists.' });
  saveRelay({ keys: keys.filter(k => k.id !== req.params.id) });
  logAccess(req, 'changed', `Removed a key for Jamf webhooks (${req.params.id})`);
  res.json(relayView());
});

app.post('/api/admin/relay/jamf-ips/refresh', requireCan('configure'), async (req, res) => {
  const r = await relayJamfIps().refresh();
  if (r.error) return res.status(502).json({ error: `Could not fetch Jamf Cloud's address list: ${r.error}`, ...relayView() });
  res.json({ changed: r.changed, added: r.added, removed: r.removed, ...relayView() });
});

// The event log: for everyone who reads settings, limited to their sites. An
// event MDMLens could not place at a site is shown only to those who see every site.
const relayDbThere = () => relayOn() || fs.existsSync(path.join(DATA_DIR, 'relay.db'));
const relaySitesFor = req => { const scope = siteScope(req); return scope ? [...scope] : null; };
function relayEventVisible(req, e) {
  const sites = relaySitesFor(req);
  return !sites || sites.includes(String(e.normalized?.known?.siteId ?? ''));
}
const relayDeliveryView = d => ({ id: d.id, status: d.status, attempts: d.attempts, routeId: d.routeId, routeName: d.routeName ?? null,
  destinationId: d.destinationId, destinationName: d.destinationName ?? null, destinationType: d.destinationType ?? null,
  lastStatus: d.lastStatus, lastError: d.lastError, lastAttemptAt: d.lastAttemptAt, nextAttemptAt: d.nextAttemptAt, doneAt: d.doneAt });

app.get('/api/admin/relay/events', requireCan('readSettings'), (req, res) => {
  if (!relayDbThere()) return res.json({ rows: [], total: 0, counts: null });
  const q = req.query, num = v => (v === undefined || v === '' ? undefined : Number(v));
  const status = typeof q.status === 'string' ? q.status : '';
  const out = relayStore().listEvents({
    ...(status === 'problems' ? { statuses: ['failed', 'retrying', 'held'] } : { status: status || undefined }),
    type: q.type || undefined, deviceKind: q.deviceKind || undefined, deviceId: q.deviceId || undefined, site: q.site || undefined,
    outcome: q.outcome || undefined, sites: relaySitesFor(req) || undefined,
    q: typeof q.q === 'string' ? q.q.slice(0, 200) : undefined, since: num(q.since), until: num(q.until),
    ...(q.format === 'csv' ? { limit: RELAY_CSV_MAX, max: RELAY_CSV_MAX } : { limit: num(q.limit), offset: num(q.offset) }),
  });
  const ds = relayStore().deliveryRows(out.rows.map(e => e.id));
  if (q.format === 'csv') return relayEventsCsv(req, res, out, ds);
  const rows = out.rows.map(({ raw, id, ...e }) => ({ ...e, deliveries: ds.filter(d => d.eventId === id).map(relayDeliveryView) }));
  const counts = relaySitesFor(req) ? null : relayStore().eventCounts({ since: num(q.since) });
  res.json({ total: out.total, rows, counts });
});

// The event log as CSV: the filters on screen, newest first, at most 10,000 events.
const RELAY_CSV_MAX = 10000;
function relayEventsCsv(req, res, out, ds) {
  const cell = v => {
    let t = v === null || v === undefined ? '' : String(v);
    if (/^[=+\-@\t\r]/.test(t)) t = `'${t}`;
    return /[",\r\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
  };
  const { label } = require('./lib/relay/template');
  const lines = [['Received', 'Event', 'Type', 'Device or subject', 'Serial number', 'Site', 'Status', 'Sent to', 'ID'].join(',')];
  for (const e of out.rows) {
    const sent = ds.filter(d => d.eventId === e.id).map(d => `${d.routeName || 'Route removed'} → ${d.destinationName || 'removed'} (${d.status})`).join('; ');
    lines.push([new Date(e.receivedAt).toISOString(), label(e.type, e.outcome), e.type, e.subject, e.serial, e.normalized?.known?.site,
      e.status, sent, e.publicId].map(cell).join(','));
  }
  logAccess(req, 'downloaded', `Event log (CSV, ${out.rows.length} event${out.rows.length === 1 ? '' : 's'})`);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="MDMLens-events-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send(lines.join('\r\n') + '\r\n');
}

app.get('/api/admin/relay/events/:publicId', requireCan('readSettings'), (req, res) => {
  const e = relayDbThere() ? relayStore().getEvent(req.params.publicId) : null;
  if (!e || !relayEventVisible(req, e)) return res.status(404).json({ error: 'No such event (it may have passed its keep date).' });
  const { id, ...rest } = e;
  res.json({ ...rest, deliveries: relayStore().deliveryRows([id]).map(relayDeliveryView) });
});

// Send again: an event's failed or cancelled messages, or (with none) route it again.
app.post('/api/admin/relay/events/:publicId/resend', requireCan('configure'), async (req, res) => {
  const e = relayDbThere() ? relayStore().getEvent(req.params.publicId) : null;
  if (!e) return res.status(404).json({ error: 'No such event (it may have passed its keep date).' });
  const again = relayStore().deliveriesFor(e.id).filter(d => d.status === 'failed' || d.status === 'cancelled');
  let routed = null;
  if (again.length) for (const d of again) relayStore().requeue(d.id);
  else routed = await require('./lib/relay/router').routeEvent(e, { store: relayStore(), settings: relayMessageSettings });
  relayStore().settleEvent(e.id);
  logAccess(req, 'changed', `Sent the Jamf event ${e.type} (${e.publicId}) again`);
  setImmediate(() => relayWorker().tick());
  res.json({ requeued: again.length, routed });
});

app.post('/api/admin/relay/deliveries/:id/resend', requireCan('configure'), (req, res) => {
  const d = relayDbThere() ? relayStore().getDelivery(req.params.id) : null;
  if (!d) return res.status(404).json({ error: 'That message no longer exists.' });
  relayStore().requeue(d.id);
  relayStore().settleEvent(d.eventId);
  logAccess(req, 'changed', `Sent a Jamf event message again (${d.id})`);
  setImmediate(() => relayWorker().tick());
  res.json({ ok: true });
});

// A device page's "Recent Jamf events": anyone who may see the device.
app.get('/api/relay/device-events', (req, res) => {
  const kind = req.query.kind === 'mobile' ? 'mobile' : 'computer', id = String(req.query.id || '');
  if (!/^\d{1,12}$/.test(id)) return res.status(400).json({ error: 'id is a Jamf id.' });
  if (!relayDbThere()) return res.json({ on: relayOn(), rows: [], total: 0 });
  const sites = relaySitesFor(req);
  const out = relayStore().listEvents({ deviceKind: kind, deviceId: id, limit: 10, sites: sites || undefined });
  res.json({ on: relayOn(), total: out.total, rows: out.rows.map(({ raw, id: _id, normalized, ...e }) => ({ ...e, known: normalized?.known || null })) });
});

// For Home: is anything failing to send? Owners, Administrators and Auditors.
app.get('/api/admin/relay/summary', requireCan('readSettings'), (req, res) => {
  if (!relayDbThere()) return res.json({ on: relayOn(), failed24h: 0, destinations: 0 });
  const f = relayStore().failedSince(Date.now() - 24 * 60 * 60 * 1000);
  res.json({ on: relayOn(), failed24h: f.c || 0, destinations: f.d || 0 });
});

// ── Routes ──
const relayRouter = () => require('./lib/relay/router');
function relayRouteView(r, counts) {
  return { id: r.id, name: r.name, enabled: r.enabled, builtin: r.builtin, spec: r.spec, destinationIds: r.destinationIds, position: r.position,
    week: counts[r.id] || { sent: 0, failed: 0, waiting: 0 }, updatedAt: r.updatedAt };
}
function relayRoutesView() {
  const st = relayStore(), since = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const counts = st.routeCounts(since);
  const tpl = require('./lib/relay/template');
  return {
    routes: st.listRoutes().map(r => relayRouteView(r, counts)),
    destinations: st.listDestinations().map(d => ({ id: d.id, name: d.name, type: d.type, enabled: d.enabled })),
    fields: relayFieldsView(),
    ops: relayRouter().OPS, eventTypes: [...require('./lib/relay/jamf').EVENT_TYPES, 'MDMLensAlert'], labels: tpl.LABELS,
    templateFields: tpl.FIELDS, defaults: tpl.DEFAULT, timeZone: notifySettings().timeZone, rich: relayRichView(),
    unrouted24h: st.eventCounts().byStatus.unrouted || 0,
  };
}
// The Slack and Teams part of the route editor: the fields a layout can show, and the starting code.
function relayRichView() {
  const rich = require('./lib/relay/rich');
  return { facts: Object.entries(rich.FACTS).map(([key, f]) => ({ key, label: f.label })), layout: rich.DEFAULT_LAYOUT, starters: rich.STARTER, maxFacts: rich.SLACK.fields };
}
// Condition fields for the editor; the alert field lists today's alerts by name.
function relayFieldsView() {
  const out = Object.fromEntries(Object.entries(relayRouter().FIELDS).map(([k, f]) => [k, { label: f.label, values: f.values || null }]));
  let alerts = [];
  try { alerts = currentAlerts()?.alerts || []; } catch { /* no fleet data yet */ }
  out.alert.values = alerts.map(a => a.id);
  out.alert.names = Object.fromEntries(alerts.map(a => [a.id, a.name || a.id]));
  out.alertChange.names = { new: 'new', up: 'risen' };
  return out;
}
function relayRouteInput(req, res) {
  const b = req.body ?? {};
  const name = String(b.name ?? '').trim().slice(0, 80);
  if (!name) { res.status(400).json({ error: 'Give the route a name.' }); return null; }
  let spec;
  try { spec = relayRouter().cleanSpec(b.spec, { eventTypes: [] }); } catch (err) { res.status(400).json({ error: err.message }); return null; }
  const known = new Set(relayStore().listDestinations().map(d => d.id));
  const destinationIds = [...new Set((Array.isArray(b.destinationIds) ? b.destinationIds : []).map(Number))];
  if (destinationIds.some(id => !known.has(id))) { res.status(400).json({ error: 'A chosen destination no longer exists.' }); return null; }
  // Own versions are kept only for destinations the route still sends to.
  spec.versions = Object.fromEntries(Object.entries(spec.versions || {}).filter(([id]) => destinationIds.includes(Number(id))));
  return { name, enabled: b.enabled !== false, spec, destinationIds };
}
const relayNeedsOn = (req, res, next) => (relayDbThere() ? next() : res.status(409).json({ error: 'Turn on receiving Jamf webhooks first (Settings › Jamf webhooks).' }));

app.get('/api/admin/relay/routes', requireCan('readSettings'), (req, res) => {
  if (!relayDbThere()) return res.json({ ...relayRoutesViewEmpty(), off: true });
  res.json(relayRoutesView());
});
function relayRoutesViewEmpty() {
  const tpl = require('./lib/relay/template');
  return { routes: [], destinations: [], fields: {}, ops: relayRouter().OPS, eventTypes: [...require('./lib/relay/jamf').EVENT_TYPES, 'MDMLensAlert'], labels: tpl.LABELS,
    templateFields: tpl.FIELDS, defaults: tpl.DEFAULT, rich: relayRichView(), unrouted24h: 0 };
}
app.post('/api/admin/relay/routes', requireCan('configure'), relayNeedsOn, (req, res) => {
  const r = relayRouteInput(req, res);
  if (!r) return;
  const id = relayStore().saveRoute(r);
  if (relayAlertsWanted()) queueAlertCheck();     // a route for alerts: its first look, soon
  logAccess(req, 'changed', `Made the route "${r.name}" for Jamf events`);
  res.json({ id, ...relayRoutesView() });
});
app.put('/api/admin/relay/routes/:id', requireCan('configure'), relayNeedsOn, (req, res) => {
  const before = relayStore().getRoute(req.params.id);
  if (!before) return res.status(404).json({ error: 'That route no longer exists.' });
  // Turning a route on or off sends only { enabled }.
  if (Object.keys(req.body ?? {}).join() === 'enabled') {
    relayStore().saveRoute({ ...before, enabled: req.body.enabled === true, destinationIds: undefined });
  if (relayAlertsWanted()) queueAlertCheck();
    logAccess(req, 'changed', `${req.body.enabled === true ? 'Turned on' : 'Paused'} the route "${before.name}"`);
    return res.json(relayRoutesView());
  }
  const r = relayRouteInput(req, res);
  if (!r) return;
  relayStore().saveRoute({ ...r, id: before.id });
  if (relayAlertsWanted()) queueAlertCheck();
  logAccess(req, 'changed', `Changed the route "${r.name}" for Jamf events`);
  res.json(relayRoutesView());
});
app.delete('/api/admin/relay/routes/:id', requireCan('configure'), relayNeedsOn, (req, res) => {
  const before = relayStore().getRoute(req.params.id);
  if (!before) return res.status(404).json({ error: 'That route no longer exists.' });
  relayStore().deleteRoute(before.id);
  logAccess(req, 'changed', `Removed the route "${before.name}"`);
  res.json(relayRoutesView());
});
app.put('/api/admin/relay/routes-order', requireCan('configure'), relayNeedsOn, (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number) : [];
  const known = relayStore().listRoutes().map(r => r.id);
  if (ids.length !== known.length || !known.every(id => ids.includes(id))) return res.status(400).json({ error: 'Send every route id, in the new order.' });
  relayStore().orderRoutes(ids);
  res.json(relayRoutesView());
});

// The editor's preview: the message for an event (the one asked for, else the
// latest that matches), and how many events of the last 7 days would have matched.
app.post('/api/admin/relay/routes/preview', requireCan('configure'), relayNeedsOn, async (req, res) => {
  const b = req.body ?? {};
  let spec;
  try { spec = relayRouter().cleanSpec(b.spec, {}); } catch (err) { return res.status(400).json({ error: err.message }); }
  const st = relayStore(), since = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const recent = st.listEvents({ since, limit: 5000, max: 5000 }).rows;
  const hits = recent.filter(e => relayRouter().matches(spec, e));
  let e = b.eventId ? st.getEvent(String(b.eventId)) : null;
  e ||= hits[0] || null;
  if (!e) return res.json({ matches7d: hits.length, scanned: recent.length, event: null, message: null });
  const msg = await relayRouter().message(spec, e, relayMessageSettings());
  // What Slack and Teams would get (Slack with @here, as a destination that mentions).
  const rich = require('./lib/relay/rich');
  const formats = { slack: rich.build('slack', msg, { mention: msg.importance === 'high' }), teams: rich.build('teams', msg) };
  // Each destination the route sends to (or, with none picked yet, Slack, Teams and email as examples).
  const dl = require('./lib/relay/destinations');
  const ids = Array.isArray(b.destinationIds) ? b.destinationIds.map(Number) : [];
  const picked = st.listDestinations().filter(d => ids.includes(d.id));
  const shownDests = [];
  for (const d of picked.length ? picked : ['slack', 'teams', 'email'].map(type => ({ id: null, type, name: '', settings: {}, example: true }))) {
    const own = d.id !== null && !!spec.versions?.[String(d.id)];
    const m = own ? await relayRouter().message(relayRouter().specFor(spec, d.id), e, relayMessageSettings()) : msg;
    const { vars: _v, code: _c, tz: _t, ...seen } = m;
    shownDests.push({ id: d.id, type: d.type, typeLabel: dl.TYPES[d.type]?.label || d.type, name: d.name, example: !!d.example, own, message: seen, ...dl.preview(d, m) });
  }
  const { vars, code, tz, ...shown } = msg;
  res.json({ matches7d: hits.length, scanned: recent.length, sample: hits.slice(0, 5).map(x => ({ publicId: x.publicId, type: x.type, subject: x.subject, receivedAt: x.receivedAt })),
    event: { publicId: e.publicId, type: e.type, subject: e.subject, receivedAt: e.receivedAt, matches: relayRouter().matches(spec, e) }, message: shown, formats, destinations: shownDests });
});

// Send a test: the route's message for its latest matching event (or a made-up one) to each of its destinations, now.
app.post('/api/admin/relay/routes/:id/test', requireCan('configure'), relayNeedsOn, async (req, res) => {
  const r = relayStore().getRoute(req.params.id);
  if (!r) return res.status(404).json({ error: 'That route no longer exists.' });
  const e = relayStore().listEvents({ limit: 500 }).rows.find(x => relayRouter().matches(r.spec, x)) || relaySampleEvent(r.spec.events[0]);
  const results = [];
  for (const id of r.destinationIds) {
    const d = relayStore().getDestination(id);
    if (!d) continue;
    const msg = await relayRouter().message(relayRouter().specFor(r.spec, id), e, relayMessageSettings());   // its own version, if it has one
    msg.title = `Test: ${msg.title}`;
    results.push({ destinationId: id, name: d.name, ...(await relayTrySend(d, msg)) });
  }
  logAccess(req, 'changed', `Sent a test message for the route "${r.name}"`);
  res.json({ results });
});
function relaySampleEvent(type = 'ComputerPolicyFinished') {
  const t = type === '*' ? 'ComputerPolicyFinished' : type;
  if (t === 'MDMLensAlert') {
    const alert = { id: 'unmanaged-computers', name: 'Unmanaged computers', title: '3 computers are unmanaged', count: 3, was: 1, change: 'up',
      changeWords: 'Up 2 since the last notice, was 1', tone: 'bad', note: null, link: '' };
    return { id: 0, publicId: 'evt_test', source: 'mdmlens', type: t, outcome: 'failure', subject: alert.title, receivedAt: Date.now(), eventTime: Date.now(),
      status: 'new', raw: JSON.stringify({ alert }), normalized: { alert } };
  }
  return { id: 0, publicId: 'evt_test', type: t, outcome: 'failure', subject: 'Test Mac', serial: 'C02TEST000', deviceKind: 'computer', deviceId: null,
    receivedAt: Date.now(), eventTime: Date.now(), status: 'new', raw: '{}',
    normalized: { policy: { id: '1' }, known: { inMDMLens: false } } };
}
async function relayTrySend(d, msg) {
  const lib = require('./lib/relay/destinations');
  const secrets = lib.TYPES[d.type]?.secret ? relaySecretsOf(d) : null;
  if (lib.TYPES[d.type]?.secret && !secrets) return { ok: false, error: 'Its secrets could not be decrypted: the encryption key is missing or different. Enter them again.' };
  try {
    const r = await lib.send(d, secrets, msg, { smtp: notifySettings().smtp, privateHosts: relaySettings().privateHosts });
    return { ok: true, status: r.status ?? null, ms: r.ms ?? null };
  } catch (err) { return { ok: false, status: err.status ?? null, error: err.message }; }
}

// ── Destinations ──
function relayDestinationsView() {
  const lib = require('./lib/relay/destinations'), st = relayStore();
  const health = st.destinationHealth();
  const routes = st.listRoutes();
  return {
    destinations: st.listDestinations().map(d => ({
      ...lib.view(d, relaySecretsOf(d)), secretUnreadable: !!d.secrets && !relaySecretsOf(d),
      health: health[d.id] || { waiting: 0, held: 0, sent7: 0, failed7: 0, last: null },
      routes: routes.filter(r => r.destinationIds.includes(d.id)).map(r => ({ id: r.id, name: r.name })),
    })),
    types: lib.TYPES, keyReady: !!SECRET_KEY, smtpReady: notifyLib().emailReady(notifySettings()),
    privateHosts: relaySettings().privateHosts, timeZone: notifySettings().timeZone, dashboardUrl: notifySettings().dashboardUrl,
  };
}
app.get('/api/admin/relay/destinations', requireCan('readSettings'), (req, res) => {
  if (!relayDbThere()) {
    const lib = require('./lib/relay/destinations');
    return res.json({ off: true, destinations: [], types: lib.TYPES, keyReady: !!SECRET_KEY, smtpReady: notifyLib().emailReady(notifySettings()), privateHosts: relaySettings().privateHosts });
  }
  res.json(relayDestinationsView());
});
function relayDestinationSave(req, res, before) {
  const lib = require('./lib/relay/destinations');
  const b = req.body ?? {};
  const name = String(b.name ?? '').trim().slice(0, 80);
  if (!name) return res.status(400).json({ error: 'Give the destination a name.' });
  const type = before ? before.type : String(b.type || '');
  let cleaned;
  try { cleaned = lib.clean(type, b, before ? relaySecretsOf(before) : null); } catch (err) { return res.status(400).json({ error: err.message }); }
  if (cleaned.secrets && !SECRET_KEY) {
    return res.status(409).json({ error: 'Set up the encryption key first: webhook addresses and tokens are saved encrypted (SETUP.md, "Encryption key for stored secrets").' });
  }
  const st = relayStore();
  const enabled = b.enabled === undefined ? (before ? before.enabled : true) : b.enabled === true;
  const id = st.saveDestination({ id: before?.id, name, type, settings: cleaned.settings, secrets: before?.secrets ?? null, enabled });
  st.saveDestination({ id, name, type, settings: cleaned.settings, secrets: relaySeal(id, cleaned.secrets), enabled });
  if (enabled && before && !before.enabled) st.releaseHeld(id);
  logAccess(req, 'changed', `${before ? 'Changed' : 'Added'} the ${lib.TYPES[type].label} destination "${name}"`);
  res.json({ id, ...relayDestinationsView() });
}
app.post('/api/admin/relay/destinations', requireCan('configure'), relayNeedsOn, (req, res) => relayDestinationSave(req, res, null));
app.put('/api/admin/relay/destinations/:id', requireCan('configure'), relayNeedsOn, (req, res) => {
  const before = relayStore().getDestination(req.params.id);
  if (!before) return res.status(404).json({ error: 'That destination no longer exists.' });
  // Turning a destination on or off sends only { enabled }.
  if (Object.keys(req.body ?? {}).join() === 'enabled') {
    const on = req.body.enabled === true;
    relayStore().saveDestination({ ...before, enabled: on });
    if (on) relayStore().releaseHeld(before.id);
    logAccess(req, 'changed', `${on ? 'Turned on' : 'Paused'} the destination "${before.name}"`);
    if (on) setImmediate(() => relayWorker().tick());
    return res.json(relayDestinationsView());
  }
  relayDestinationSave(req, res, before);
});
app.delete('/api/admin/relay/destinations/:id', requireCan('configure'), relayNeedsOn, (req, res) => {
  const before = relayStore().getDestination(req.params.id);
  if (!before) return res.status(404).json({ error: 'That destination no longer exists.' });
  relayStore().deleteDestination(before.id);
  logAccess(req, 'changed', `Removed the destination "${before.name}"`);
  res.json(relayDestinationsView());
});
app.post('/api/admin/relay/destinations/:id/test', requireCan('configure'), relayNeedsOn, async (req, res) => {
  const d = relayStore().getDestination(req.params.id);
  if (!d) return res.status(404).json({ error: 'That destination no longer exists.' });
  const org = displaySettings().orgName || 'MDMLens', base = notifySettings().dashboardUrl;
  const msg = { title: `${org} · MDMLens test`, body: `This is a test message for the destination "${d.name}". It is set up correctly.`, importance: 'normal',
    links: base ? [{ title: 'Open MDMLens', url: base }] : [], data: { test: true } };
  const r = await relayTrySend(d, msg);
  logAccess(req, 'changed', `Sent a test message to the destination "${d.name}"`);
  res.status(r.ok ? 200 : 502).json(r.ok ? r : { ...r, error: `Not sent: ${r.error}` });
});

// ── Errors ───────────────────────────────────────────────────────────────────
// Last in line: anything a route or the body parser throws is answered with a
// short message and never with Express's own page, which shows the stack and
// the server's file paths to whoever sent the request. The detail goes to the log.
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const status = Number.isInteger(err.status) && err.status >= 400 && err.status < 500 ? err.status : 500;
  if (status >= 500) console.error(`[error] ${req.method} ${req.path}:`, err.stack || err.message);
  else console.warn(`[error] ${req.method} ${req.path}: ${status} ${err.type || err.message}`);
  const message = status === 413 ? 'That request is too large.'
    : status < 500 ? 'The request could not be read.' : 'Something went wrong on the server.';
  if (req.path.startsWith('/api/')) return res.status(status).json({ error: message });
  res.status(status).type('text').send(message);
});

// ── Start ────────────────────────────────────────────────────────────────────
// HOST defaults to loopback so a plain `node server.js` on a workstation stays
// non-routable. The Docker image overrides this to 0.0.0.0 so the container's
// published port works — limit exposure with `-p 127.0.0.1:3000:3000` on host.
console.log(`[version] MDMLens ${APP_RELEASE || '?'} (build ${APP_VERSION.version}${APP_VERSION.date ? `, ${APP_VERSION.date}` : ''})`);
logSecretKey();
loadConfig();
productDb();
if (process.env.ACCESS_MODE) console.warn('[config] ACCESS_MODE is no longer used and is ignored: everyone signs in with an account');
if (accountSetupRequired()) {
  console.log(accountsFileDamaged()
    ? '[accounts] users.json was unreadable and has been set aside; first-time setup is off until it is restored or the .corrupt-* copy is removed'
    : '[accounts] No accounts yet — the first owner is created on the sign-in page');
  if (!accountsFileDamaged() && SETUP_CODE_FROM === 'log') {
    console.log(`[accounts] Setup code for the first owner account: ${ENV_ADMIN_PASSWORD}`);
    console.log('[accounts] (a new code is made at each start until the first owner exists; set ADMIN_PASSWORD to choose your own)');
  }
}
// Expired sign-in sessions are dropped from sessions.json once an hour.
setInterval(() => {
  try { accountStore().pruneSessions(); } catch (err) { console.warn('[accounts] session clean-up failed:', err.message); }
}, 60 * 60 * 1000).unref();
setTimeout(historyTick, 60 * 1000);
setInterval(historyTick, 30 * 60 * 1000);
setTimeout(autoRefreshTick, 2 * 60 * 1000).unref();
setInterval(autoRefreshTick, testMs('REFRESH_TICK_MS', 5 * 60 * 1000)).unref();
setInterval(notifyTick, NOTIFY_TICK_MS).unref();
setTimeout(securityFeedTick, testMs('SECURITY_FEED_FIRST_MS', 30 * 1000)).unref();
setInterval(securityFeedTick, 30 * 60 * 1000).unref();

// How long the one server thread is kept busy, logged when it passes a quarter
// of a second: tells whether webhooks would have to wait during a Jamf refresh.
require('./lib/loop-lag').start();

// The Jamf webhook relay (lib/relay/). Off until turned on with RELAY=on or
// relay.enabled in config.json; while off, relay.db is never created.
const relayOn = () => process.env.RELAY === 'on' || config.relay?.enabled === true;
let relayStoreMemo = null;
function relayStore() {
  return (relayStoreMemo ||= require('./lib/relay/store').open({ dataDir: DATA_DIR }));
}
// The timers run always and do nothing while the relay is off, so turning it
// on in Settings needs no restart.
setInterval(() => {
  if (!relayOn()) return;
  try {
    const r = relayStore().prune();
    if (r.events) console.log(`[relay] Removed ${r.events} event${r.events === 1 ? '' : 's'} past their keep date`);
  } catch (err) { console.warn('[relay] clean-up failed:', err.message); }
}, 60 * 60 * 1000).unref();
// Jamf Cloud's address list: once a day, and soon after the relay starts.
const RELAY_IPS_FIRST_MS = testMs('RELAY_IPS_FIRST_MS', 30 * 1000);
setInterval(() => { if (relayOn() && process.env.RELAY_JAMF_IPS !== 'off') relayJamfIps().refresh(); }, 24 * 60 * 60 * 1000).unref();
function relayStarted() {
  try {
    const c = relayStore().eventCounts();
    const keys = (config.relay?.keys || []).length;
    console.log(`[relay] On. ${c.total} event${c.total === 1 ? '' : 's'} received in the last 24 hours. ${keys ? '' : 'No key yet: make one in Settings before pointing Jamf Pro here.'}`.trim());
  } catch (err) { console.error('[relay] Could not open relay.db:', err.message); }
  if (process.env.RELAY_JAMF_IPS !== 'off') setTimeout(() => relayJamfIps().refresh(), RELAY_IPS_FIRST_MS).unref();
  relayWorker().start(RELAY_TICK_MS);
}
const RELAY_TICK_MS = testMs('RELAY_TICK_MS', 5000);
if (relayOn()) relayStarted();

settleJamfCertificate().catch(err => console.warn('[jamf] certificate check failed:', err.message));

// The way back in for someone whose phone and recovery codes are both gone and
// who has nobody to reset it for them: start once with TWO_STEP_RESET=<username>.
if (process.env.TWO_STEP_RESET) {
  const name = process.env.TWO_STEP_RESET.trim().toLowerCase();
  try {
    const { user, wasOn } = accountStore().resetTwoStep(name);
    if (wasOn) {
      console.log(`[accounts] TWO_STEP_RESET: two-step sign-in was removed from the account "${user.username}". Take the setting out again.`);
      accessLog().record({ user: '', name: 'Server setting', type: 'changed', what: `Reset two-step sign-in for the account "${user.username}" (TWO_STEP_RESET)` });
    } else console.log(`[accounts] TWO_STEP_RESET: two-step sign-in is not on for the account "${user.username}". Take the setting out again.`);
  } catch (err) {
    console.warn(`[accounts] TWO_STEP_RESET: ${err instanceof AccountError ? `there is no account "${name}"` : err.message}`);
  }
}

const PORT = process.env.PORT || 3000;
const HOST = LISTEN_HOST;
const httpServer = app.listen(PORT, HOST, () => {
  console.log('\n┌─────────────────────────────────────────┐');
  console.log(`│  MDMLens          http://localhost:${PORT}  │`);
  console.log('└─────────────────────────────────────────┘\n');
});

// Says at start-up whether stored secrets are encrypted, with a fingerprint
// to compare against the key file (deploy/secret-key.sh prints the same one).
function logSecretKey() {
  if (secretKeyProblem) console.error(`[secrets] ${secretKeyProblem}`);
  else if (SECRET_KEY) console.log(`[secrets] Encryption key loaded (fingerprint ${require('./lib/secret-box').fingerprint(SECRET_KEY)})`);
  else console.log('[secrets] No encryption key (MDMLENS_SECRET_KEY): secrets are saved unencrypted, and webhook destinations that need one cannot be saved');
}

// `docker stop` sends SIGTERM: finish the requests in flight, then leave (files
// are written to a temporary name and renamed, so nothing is left half-written).
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.once(sig, () => {
    console.log(`[server] ${sig}: shutting down`);
    httpServer.close(() => {
      try { relayStoreMemo?.close(); } catch { /* already closed */ }
      process.exit(0);
    });
    httpServer.closeIdleConnections?.();
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
