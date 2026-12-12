'use strict';

// Scheduled report emails and alert notices.
//
// What the owner entered lives in config.json under `notify` (see
// readSettings); what the server remembers about sending lives in
// <dataDir>/notifications.json:
//   { v: 1,
//     schedules: { "<schedule id>": { handled, pending?, lastSentAt, lastError,
//                                      lastErrorAt, lastMissed } },
//     alerts:    { baseline, levels: { "<alert id>": count }, toldAt: { "<alert id>": ms },
//                  lastNoticeAt, lastError, lastErrorAt,          (the chat channel)
//                  digest: { baseline, levels, toldAt, handled, pending?,
//                            lastSentAt, lastError, lastErrorAt } } }  (email)
//
// Scheduled reports. A schedule is weekly (a weekday) or monthly (a day 1–28)
// at a time of day in the notification time zone. `handled` is the latest due
// moment that has been dealt with; it is written BEFORE the send starts, so a
// restart in the middle of a send never sends twice. A due moment found more
// than 24 hours late (the server was down) is skipped, and only the most
// recent one is ever looked at, so a long outage is caught up with at most one
// email. A send that fails is tried again (three attempts, 15 minutes apart).
//
// Alert notices. Each route keeps its own `levels`: per alert, the highest
// count already told. A notice lists the alerts that appeared or rose above
// that. A count that falls does not lower the level, so a count that wobbles
// (12, 11, 12) is not news again; the level is forgotten when the alert clears
// and comes down to the count of the day once it is HOLD_MS old. The first
// message on a route after it is turned on is headed "Current state". Alerts
// that are turned off are followed quietly and never told.
//   Rules per alert (notices.rules, by alert id; notices.defaultRule for the
// rest): `route` says which channels hear of it ('both', 'email', 'chat',
// 'none': an alert left off a route is followed there quietly), and a rise is
// news only when it is at least `minRise` devices AND at least `minPct` percent
// of the count already told. A smaller rise keeps the old level, so small rises
// add up until together they pass the bar. An alert that appears for the first
// time must reach `minRise`. The "Current state" message lists every open alert
// on its route, whatever the bar.
//   The chat channel is told after each refresh from Jamf. Email is told at
// most once a day, at notices.digestTime, as a summary of what is new or has
// risen since the last one; only the "Current state" email goes at once.
//
// Everything that reaches outside goes through `deps`, so tests can stand in:
//   create({ dataDir, getSettings, makeReport, getAlerts, orgName,
//            now, log, sendMail, postWebhook })
//     getSettings()        → readSettings(config.notify)
//     makeReport(schedule) → Promise<{ pdf: Buffer, filename, name, where, asOf }>
//     getAlerts()          → { alerts: fleet.attentionAlerts(…), disabled: [ids] } or null (no data yet)
//
// nodemailer is loaded on the first email, never before.

const fs = require('fs');
const path = require('path');
const https = require('https');
const dns = require('dns');
const net = require('net');
const crypto = require('crypto');

const FILE_VERSION = 1;
const CATCH_UP_MS = 24 * 60 * 60 * 1000;
const RETRY_MS = 15 * 60 * 1000;
const HOLD_MS = 7 * 24 * 60 * 60 * 1000;
const DIGEST_TIME = '08:00';
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const MAX_ATTEMPTS = 3;
const MAX_SCHEDULES = 30;
const MAX_RECIPIENTS = 20;
const SECURITY = ['starttls', 'tls', 'none'];
const DEFAULT_PORT = { starttls: 587, tls: 465, none: 25 };
const WEBHOOK_FORMATS = ['slack', 'teams'];
const ROUTES = ['both', 'email', 'chat', 'none'];
const DEFAULT_RULE = { route: 'both', minRise: 1, minPct: 0 };
const MAX_RULES = 200, MAX_MIN_RISE = 100000;
const ALERT_ID_RE = /^[a-z0-9][a-z0-9:._-]{0,199}$/i;
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const TREND_DAYS = [30, 90, 365];
const EMAIL_RE = /^[^\s@<>(),;:"\\]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*$/;

// A mistake in what was entered: the message is written for the person.
function userError(message) {
  const err = new Error(message);
  err.userError = true;
  return err;
}

// ── Time zones ───────────────────────────────────────────────────────────────
function validTimeZone(tz) {
  if (typeof tz !== 'string' || !tz || tz.length > 64) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}
function serverTimeZone() {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; }
}

const partsMemo = new Map();
function partsFormat(tz) {
  let f = partsMemo.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' });
    partsMemo.set(tz, f);
  }
  return f;
}
// The clock and calendar reading of a moment in a time zone.
function wallParts(ms, tz) {
  const out = {};
  for (const p of partsFormat(tz).formatToParts(new Date(ms))) if (p.type !== 'literal') out[p.type] = Number(p.value);
  return { y: out.year, m: out.month, d: out.day, h: out.hour % 24, min: out.minute };
}
// The moment a clock in `tz` reads y-m-d h:min. A time that does not exist (the
// hour skipped when clocks go forward) lands within the hour around it; a time
// that happens twice (clocks go back) gives one of the two.
function wallToUtc(y, m, d, h, min, tz) {
  const want = Date.UTC(y, m - 1, d, h, min);
  let guess = want;
  for (let i = 0; i < 3; i++) {
    const p = wallParts(guess, tz);
    const diff = want - Date.UTC(p.y, p.m - 1, p.d, p.h, p.min);
    if (!diff) break;
    guess += diff;
  }
  return guess;
}
const clock = s => { const m = /^(\d{2}):(\d{2})$/.exec(s.time || ''); return m ? [Number(m[1]), Number(m[2])] : [7, 0]; };
// The due moments of a schedule on the days around `now`, found by walking the
// calendar of the time zone day by day (step −1 = back, +1 = forward).
function dueNear(s, now, tz, step) {
  const p = wallParts(now, tz), [h, min] = clock(s);
  for (let i = 0; i <= 62; i++) {
    const day = new Date(Date.UTC(p.y, p.m - 1, p.d + i * step));
    const match = s.every === 'daily' || (s.every === 'monthly' ? day.getUTCDate() === s.monthDay : day.getUTCDay() === s.weekday);
    if (!match) continue;
    const t = wallToUtc(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), h, min, tz);
    if (step < 0 ? t <= now : t > now) return t;
  }
  return null;
}
/** The latest moment at or before `now` at which the schedule was due. */
const lastDue = (s, now, tz) => dueNear(s, now, tz, -1);
/** The first moment after `now` at which the schedule is due. */
const nextDue = (s, now, tz) => dueNear(s, now, tz, 1);

/** What the tick should do with a schedule: { action: 'none' | 'send' | 'skip', due }.
    `st` is the schedule's remembered state ({ handled, pending }). */
function decide(s, st, now, tz) {
  if (!s.enabled) return { action: 'none' };
  const due = lastDue(s, now, tz);
  if (due === null) return { action: 'none' };
  const handled = Number(st && st.handled) || 0;
  if (due > handled) return { action: now - due > CATCH_UP_MS ? 'skip' : 'send', due };
  const p = st && st.pending;
  if (p && p.due === due && p.attempts < MAX_ATTEMPTS && now - due <= CATCH_UP_MS && now - p.lastTryAt >= RETRY_MS) return { action: 'send', due, retry: true };
  return { action: 'none' };
}

// ── Settings ─────────────────────────────────────────────────────────────────
const text = (v, max) => String(v ?? '').trim().slice(0, max);
function parseRecipients(raw, what) {
  const list = Array.isArray(raw) ? raw : String(raw ?? '').split(/[\s,;]+/);
  const out = [];
  for (const item of list) {
    const a = String(item ?? '').trim();
    if (!a) continue;
    if (a.length > 254 || !EMAIL_RE.test(a)) throw userError(`"${a.slice(0, 80)}" is not an email address (${what}).`);
    if (!out.some(x => x.toLowerCase() === a.toLowerCase())) out.push(a);
  }
  if (out.length > MAX_RECIPIENTS) throw userError(`At most ${MAX_RECIPIENTS} email addresses (${what}).`);
  return out;
}
// "reports@example.org" or "MDMLens <reports@example.org>"
function parseFrom(raw) {
  const v = text(raw, 320);
  const m = /^([^<>\r\n"]{0,120})<([^<>\s]+)>$/.exec(v);
  const address = m ? m[2] : v;
  if (!EMAIL_RE.test(address)) throw userError('Enter the From address as an email address, e.g. mdmlens@example.org.');
  return m && m[1].trim() ? `${m[1].trim()} <${address}>` : address;
}

function readSchedule(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string') return null;
  return {
    id: raw.id,
    type: String(raw.type || ''), variant: raw.variant === 'detailed' ? 'detailed' : 'overview',
    site: typeof raw.site === 'string' && /^(all|-?\d{1,10})$/.test(raw.site) ? raw.site : 'all',
    days: TREND_DAYS.includes(raw.days) ? raw.days : 90,
    every: raw.every === 'monthly' ? 'monthly' : 'weekly',
    weekday: Number.isInteger(raw.weekday) && raw.weekday >= 0 && raw.weekday <= 6 ? raw.weekday : 1,
    monthDay: Number.isInteger(raw.monthDay) && raw.monthDay >= 1 && raw.monthDay <= 28 ? raw.monthDay : 1,
    time: TIME_RE.test(raw.time || '') ? raw.time : '07:00',
    recipients: Array.isArray(raw.recipients) ? raw.recipients.filter(x => typeof x === 'string') : [],
    enabled: raw.enabled !== false,
  };
}

/** config.notify, with every field present. Holds the SMTP password and the
    webhook address: never hand it to a page as it is (see publicSettings). */
/* One alert rule as stored: { route, minRise, minPct }, or null when unusable. */
function readRule(r) {
  if (!r || typeof r !== 'object') return null;
  const minRise = Number(r.minRise), minPct = Number(r.minPct);
  return {
    route: ROUTES.includes(r.route) ? r.route : DEFAULT_RULE.route,
    minRise: Number.isInteger(minRise) && minRise >= 1 && minRise <= MAX_MIN_RISE ? minRise : DEFAULT_RULE.minRise,
    minPct: Number.isInteger(minPct) && minPct >= 0 && minPct <= 1000 ? minPct : DEFAULT_RULE.minPct,
  };
}
function readRules(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [id, r] of Object.entries(raw).slice(0, MAX_RULES)) {
    const rule = ALERT_ID_RE.test(id) ? readRule(r) : null;
    if (rule) out[id] = rule;
  }
  return out;
}
/* A rule as sent by the page, checked: throws a userError worded for the person. */
function cleanRule(r, what) {
  if (!r || typeof r !== 'object') throw userError(`Send the rule for ${what} as { route, minRise, minPct }.`);
  const route = r.route === undefined ? DEFAULT_RULE.route : r.route;
  if (!ROUTES.includes(route)) throw userError(`Choose where ${what} goes: email and chat, email only, chat only, or nowhere.`);
  const minRise = r.minRise === undefined || r.minRise === '' ? DEFAULT_RULE.minRise : Number(r.minRise);
  if (!Number.isInteger(minRise) || minRise < 1 || minRise > MAX_MIN_RISE) throw userError(`The smallest rise for ${what} is a whole number of devices from 1 to ${MAX_MIN_RISE.toLocaleString('en-US')}.`);
  const minPct = r.minPct === undefined || r.minPct === '' ? DEFAULT_RULE.minPct : Number(r.minPct);
  if (!Number.isInteger(minPct) || minPct < 0 || minPct > 1000) throw userError(`The smallest rise in percent for ${what} is a whole number from 0 to 1000.`);
  return { route, minRise, minPct };
}
const sameRule = (a, b) => a.route === b.route && a.minRise === b.minRise && a.minPct === b.minPct;
/** The rule that applies to an alert id. */
function ruleFor(notices, id) {
  return (notices && notices.rules && notices.rules[id]) || (notices && notices.defaultRule) || DEFAULT_RULE;
}
/** Does an alert with this rule go to a channel ('email' | 'chat')? */
const routeHas = (rule, channel) => rule.route === 'both' || rule.route === channel;
/** The smallest count that is news after `was` was told. */
function riseBar(rule, was) {
  return was + Math.max(rule.minRise, Math.ceil(was * rule.minPct / 100));
}

function readSettings(raw) {
  const n = raw && typeof raw === 'object' ? raw : {};
  const s = n.smtp || {}, w = n.webhook || {}, a = n.notices || {};
  const security = SECURITY.includes(s.security) ? s.security : 'starttls';
  return {
    timeZone: validTimeZone(n.timeZone) ? n.timeZone : serverTimeZone(),
    timeZoneSet: validTimeZone(n.timeZone),
    dashboardUrl: typeof n.dashboardUrl === 'string' ? n.dashboardUrl : '',
    smtp: {
      host: typeof s.host === 'string' ? s.host : '',
      port: Number.isInteger(s.port) && s.port > 0 && s.port < 65536 ? s.port : DEFAULT_PORT[security],
      security,
      username: typeof s.username === 'string' ? s.username : '',
      password: typeof s.password === 'string' ? s.password : '',
      from: typeof s.from === 'string' ? s.from : '',
    },
    webhook: { url: typeof w.url === 'string' ? w.url : '', format: WEBHOOK_FORMATS.includes(w.format) ? w.format : 'slack' },
    notices: { email: a.email === true, webhook: a.webhook === true, recipients: Array.isArray(a.recipients) ? a.recipients.filter(x => typeof x === 'string') : [],
      digestTime: TIME_RE.test(a.digestTime || '') ? a.digestTime : DIGEST_TIME,
      defaultRule: readRule(a.defaultRule) || { ...DEFAULT_RULE }, rules: readRules(a.rules) },
    schedules: (Array.isArray(n.schedules) ? n.schedules : []).map(readSchedule).filter(Boolean),
  };
}
const emailReady = s => !!(s.smtp.host && s.smtp.from);
const webhookReady = s => !!s.webhook.url;
/** Is the alert notice by email (or in the chat channel) switched on and able to send? */
const emailNoticesOn = s => !!(s.notices.email && emailReady(s) && s.notices.recipients.length > 0);
const webhookNoticesOn = s => !!(s.notices.webhook && webhookReady(s));
/** Is any alert notice channel switched on and able to send? */
const noticesOn = s => emailNoticesOn(s) || webhookNoticesOn(s);
/** The daily alert email as a schedule, for lastDue/nextDue/decide. */
const digestSchedule = s => ({ enabled: true, every: 'daily', time: s.notices.digestTime });

/** What a page may see: no password, and of the webhook only its host. */
function publicSettings(s) {
  let host = '';
  try { host = s.webhook.url ? new URL(s.webhook.url).host : ''; } catch { /* not shown */ }
  return {
    timeZone: s.timeZone, serverTimeZone: serverTimeZone(), dashboardUrl: s.dashboardUrl,
    smtp: { host: s.smtp.host, port: s.smtp.port, security: s.smtp.security, username: s.smtp.username, hasPassword: !!s.smtp.password, from: s.smtp.from },
    webhook: { saved: !!s.webhook.url, host, format: s.webhook.format },
    notices: { ...s.notices },
  };
}

/** The settings after a change. `patch` holds only the parts being changed
    ({ timeZone?, dashboardUrl?, smtp?, webhook?, notices? }); throws a
    userError worded for the person. Returns the object to store as config.notify. */
function applyPatch(current, patch) {
  const p = patch && typeof patch === 'object' ? patch : {};
  const next = {
    timeZone: current.timeZoneSet ? current.timeZone : '', dashboardUrl: current.dashboardUrl,
    smtp: { ...current.smtp }, webhook: { ...current.webhook },
    notices: { ...current.notices, recipients: [...current.notices.recipients], defaultRule: { ...current.notices.defaultRule }, rules: { ...current.notices.rules } },
    schedules: current.schedules,
  };
  if (p.timeZone !== undefined) {
    const tz = text(p.timeZone, 64);
    if (tz && !validTimeZone(tz)) throw userError(`"${tz}" is not a time zone name. Use a name such as America/Chicago or Europe/London.`);
    next.timeZone = tz;
  }
  if (p.dashboardUrl !== undefined) {
    const raw = text(p.dashboardUrl, 300);
    if (!raw) next.dashboardUrl = '';
    else {
      let u;
      try { u = new URL(raw); } catch { u = null; }
      if (!u || (u.protocol !== 'https:' && u.protocol !== 'http:') || u.username || u.password) throw userError('Enter the dashboard address as a web address, e.g. https://mdmlens.example.org');
      next.dashboardUrl = (u.origin + u.pathname).replace(/\/+$/, '');
    }
  }
  if (p.smtp !== undefined) {
    const s = p.smtp || {}, host = text(s.host, 255).toLowerCase();
    if (!host) next.smtp = { host: '', port: 587, security: 'starttls', username: '', password: '', from: '' };
    else {
      if (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$|^\[[0-9a-f:]+\]$/.test(host)) throw userError('Enter the mail server as a host name, e.g. smtp.example.org (no http:// and no port).');
      const security = s.security === undefined ? current.smtp.security : s.security;
      if (!SECURITY.includes(security)) throw userError('Choose how the connection to the mail server is secured.');
      const port = s.port === undefined || s.port === '' || s.port === null ? DEFAULT_PORT[security] : Number(s.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw userError('The mail server port is a number from 1 to 65535 (usually 587, 465 or 25).');
      const username = text(s.username, 200);
      // The saved password stays only while it would go to the same server for the same user.
      const same = current.smtp.host === host && current.smtp.username === username;
      const password = typeof s.password === 'string' && s.password ? s.password.slice(0, 500) : (same ? current.smtp.password : '');
      next.smtp = { host, port, security, username, password: username ? password : '', from: parseFrom(s.from) };
    }
  }
  if (p.webhook !== undefined) {
    const w = p.webhook || {};
    if (w.format !== undefined) {
      if (!WEBHOOK_FORMATS.includes(w.format)) throw userError('Choose the webhook format: Slack-compatible or Microsoft Teams.');
      next.webhook.format = w.format;
    }
    if (w.url !== undefined) {
      const raw = text(w.url, 2000);
      if (!raw) next.webhook.url = '';
      else {
        let u;
        try { u = new URL(raw); } catch { u = null; }
        if (!u || u.protocol !== 'https:') throw userError('The webhook address must start with https://');
        next.webhook.url = u.href;
      }
    }
  }
  if (p.notices !== undefined) {
    const a = p.notices || {};
    if (a.email !== undefined) next.notices.email = a.email === true;
    if (a.webhook !== undefined) next.notices.webhook = a.webhook === true;
    if (a.recipients !== undefined) next.notices.recipients = parseRecipients(a.recipients, 'alert notices');
    if (a.digestTime !== undefined) {
      if (!TIME_RE.test(String(a.digestTime))) throw userError('Enter the time for the daily alert email as hours and minutes, e.g. 08:00.');
      next.notices.digestTime = a.digestTime;
    }
    if (a.defaultRule !== undefined) next.notices.defaultRule = cleanRule(a.defaultRule, 'the other alerts');
    // rules: { "<alert id>": rule | null } — null (or the same as the default) removes the alert's own rule.
    if (a.rules !== undefined) {
      if (!a.rules || typeof a.rules !== 'object' || Array.isArray(a.rules)) throw userError('Send the alert rules as { alert id: rule }.');
      for (const [id, r] of Object.entries(a.rules)) {
        if (!ALERT_ID_RE.test(id)) throw userError('One of the alerts in the rules is not known.');
        if (r === null) { delete next.notices.rules[id]; continue; }
        next.notices.rules[id] = cleanRule(r, 'this alert');
      }
    }
    for (const [id, r] of Object.entries(next.notices.rules)) if (sameRule(r, next.notices.defaultRule)) delete next.notices.rules[id];
    if (Object.keys(next.notices.rules).length > MAX_RULES) throw userError(`At most ${MAX_RULES} alerts can have their own rule.`);
  }
  // Turning a notice on needs somewhere to send it. Taking the mail server or
  // the webhook away later switches the notice that used it off.
  const asked = p.notices || {};
  if (next.notices.email && !(next.smtp.host && next.smtp.from)) {
    if (asked.email === true) throw userError('Enter the mail server and From address before turning on email notices.');
    next.notices.email = false;
  }
  if (next.notices.email && !next.notices.recipients.length) {
    if (p.notices !== undefined) throw userError('Add at least one email address for alert notices, or turn the email notice off.');
    next.notices.email = false;
  }
  if (next.notices.webhook && !next.webhook.url) {
    if (asked.webhook === true) throw userError('Enter the webhook address before turning on webhook notices.');
    next.notices.webhook = false;
  }
  return next;
}

/** A schedule as sent by the page, checked. `reportTypes` are the server's;
    `existing` keeps the id when editing. Throws a userError. */
function cleanSchedule(raw, { reportTypes, existing = null }) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const type = String(r.type || '').toLowerCase();
  if (!reportTypes.includes(type)) throw userError('Choose which report to send.');
  const site = String(r.site ?? 'all');
  if (!/^(all|-?\d{1,10})$/.test(site)) throw userError('Choose a site for the report.');
  if (r.every !== 'weekly' && r.every !== 'monthly') throw userError('Choose how often the report is sent: weekly or monthly.');
  const weekday = Number(r.weekday ?? 1), monthDay = Number(r.monthDay ?? 1);
  if (r.every === 'weekly' && !(Number.isInteger(weekday) && weekday >= 0 && weekday <= 6)) throw userError('Choose the day of the week.');
  if (r.every === 'monthly' && !(Number.isInteger(monthDay) && monthDay >= 1 && monthDay <= 28)) throw userError('Choose a day of the month from 1 to 28.');
  if (!TIME_RE.test(String(r.time || ''))) throw userError('Enter the time of day as hours and minutes, e.g. 07:00.');
  const days = r.days === undefined || r.days === null ? 90 : Number(r.days);
  if (!TREND_DAYS.includes(days)) throw userError('Choose a period of 30 days, 90 days or 1 year.');
  const recipients = parseRecipients(r.recipients, 'recipients');
  if (!recipients.length) throw userError('Add at least one email address to send the report to.');
  return {
    id: existing ? existing.id : crypto.randomBytes(6).toString('hex'),
    type, variant: r.variant === 'detailed' ? 'detailed' : 'overview', site, days,
    every: r.every, weekday: Number.isInteger(weekday) ? weekday : 1, monthDay: Number.isInteger(monthDay) ? monthDay : 1,
    time: r.time, recipients, enabled: r.enabled !== false,
  };
}
const sameTiming = (a, b) => a.every === b.every && a.weekday === b.weekday && a.monthDay === b.monthDay && a.time === b.time;
/** "every Monday at 07:00" · "on day 1 of each month at 07:00" */
const whenWords = s => (s.every === 'monthly' ? `on day ${s.monthDay} of each month at ${s.time}` : `every ${WEEKDAYS[s.weekday]} at ${s.time}`);

// ── Alert notices: what changed ──────────────────────────────────────────────
/** Compares the alerts now with the levels already told on one route.
      alerts   [{ id, n, title, … }]  (fleet.attentionAlerts for all sites)
      state    { baseline, levels, toldAt }   (baseline false = nothing has been told yet)
      disabled alert ids that are turned off
      at       the time now
    → { changes: [{ id, title, n, was, kind: 'current' | 'new' | 'up', alert }], levels, toldAt }
    A count at or below its level keeps the level (so a dip and a return are
    not news) until the level is HOLD_MS old; then the level comes down to the
    count now. An alert that clears, or no longer exists, is forgotten.
    Turned-off alerts are followed without being told. */
function diffAlerts(alerts, state, disabled = [], at = Date.now(), { channel = null, notices = null } = {}) {
  const off = new Set(disabled), first = !(state && state.baseline);
  const before = (state && state.levels) || {}, since = (state && state.toldAt) || {};
  const levels = {}, toldAt = {}, changes = [];
  for (const a of alerts) {
    const n = Number(a.n) || 0;
    if (n <= 0) continue;
    const rule = ruleFor(notices, a.id);
    // Turned off, or not on this channel: followed quietly, never told.
    if (off.has(a.id) || (channel && !routeHas(rule, channel))) { levels[a.id] = n; toldAt[a.id] = at; continue; }
    const was = first ? 0 : (Number(before[a.id]) || 0);
    if (n > was && !first && n < riseBar(rule, was)) {
      // Risen, but not by enough to be news: the told level stays, so small rises add up.
      const t = Number(since[a.id]);
      levels[a.id] = was; toldAt[a.id] = Number.isFinite(t) && t <= at ? t : at;
      continue;
    }
    if (n > was) {
      changes.push({ id: a.id, title: a.title, n, was, kind: first ? 'current' : (was ? 'up' : 'new'), alert: a });
      levels[a.id] = n; toldAt[a.id] = at;
      continue;
    }
    const t = Number(since[a.id]), told = Number.isFinite(t) && t <= at ? t : at;
    if (at - told >= HOLD_MS) { levels[a.id] = n; toldAt[a.id] = at; } else { levels[a.id] = was; toldAt[a.id] = told; }
  }
  return { changes, levels, toldAt };
}

// ── Messages ─────────────────────────────────────────────────────────────────
const changeWords = (c, last = 'notice') => (c.kind === 'current' ? '' : (c.kind === 'new' ? 'new' : `up ${(c.n - c.was).toLocaleString('en-US')} since the last ${last}, was ${c.was.toLocaleString('en-US')}`));
function alertLink(base, a) {
  if (!base || !a || !a.list) return '';
  const l = a.list;
  const q = l.query ? new URLSearchParams(l.query).toString() : '';
  return `${base}/#/${encodeURIComponent(l.page)}${l.id ? `/${encodeURIComponent(l.id)}` : ''}${q ? `?${q}` : ''}`;
}
/** One notice in every form it is sent in: { subject, text, slack, teams }.
    `daily` words it as the daily email (a summary) rather than a chat notice. */
function noticeMessage({ org, changes, dashboardUrl = '', daily = false }) {
  const current = changes.every(c => c.kind === 'current');
  const last = daily ? 'summary' : 'notice';
  const head = current ? 'Current state' : (daily ? 'Daily summary' : 'Needs attention');
  const lead = current
    ? (daily
      ? 'Alert emails have just been turned on. These alerts are open now. From here on you get at most one email a day, listing only alerts that are new or have risen.'
      : 'Alert notices have just been turned on. These alerts are open now. From here on a notice only lists alerts that are new or have risen.')
    : `New or risen since the last ${last}:`;
  const rows = changes.map(c => { const w = changeWords(c, last); return { line: `${c.title}${w ? ` (${w})` : ''}`, link: alertLink(dashboardUrl, c.alert) }; });
  const n = changes.length;
  const subject = `${org}: ${current ? `current state, ${n} open ${n === 1 ? 'alert' : 'alerts'}` : `${daily ? 'daily summary, ' : ''}${n} ${n === 1 ? 'alert needs' : 'alerts need'} attention`}`;
  const textBody = [
    `${org} · MDMLens · ${head}`, '', lead, '',
    ...rows.map(r => `- ${r.line}${r.link ? `\n  ${r.link}` : ''}`),
    ...(dashboardUrl ? ['', `Open the dashboard: ${dashboardUrl}`] : []),
    '', daily ? 'Sent by MDMLens, at most once a day, because alert emails are turned on in Settings → Alert delivery.' : 'Sent by MDMLens because alert notices are turned on in Settings → Alert delivery.',
  ].join('\n');
  const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const slack = { text: [
    `*${esc(org)} · MDMLens · ${head}*`, esc(lead),
    ...rows.map(r => `• ${esc(r.line)}${r.link ? ` <${r.link}|Open the list>` : ''}`),
    ...(dashboardUrl ? [`<${dashboardUrl}|Open the dashboard>`] : []),
  ].join('\n') };
  const teams = teamsCard(`${org} · MDMLens · ${head}`, [lead, ...rows.map(r => `- ${r.line}${r.link ? ` ([open the list](${r.link}))` : ''}`)], dashboardUrl);
  return { subject, text: textBody, slack, teams };
}
// An Adaptive Card in the envelope that Teams Workflows ("When a Teams webhook request is received") expects.
function teamsCard(title, lines, dashboardUrl) {
  return {
    type: 'message',
    attachments: [{
      contentType: 'application/vnd.microsoft.card.adaptive', contentUrl: null,
      content: {
        $schema: 'http://adaptivecards.io/schemas/adaptive-card.json', type: 'AdaptiveCard', version: '1.4',
        body: [
          { type: 'TextBlock', text: title, weight: 'Bolder', size: 'Medium', wrap: true },
          ...lines.map(t => ({ type: 'TextBlock', text: t, wrap: true })),
        ],
        ...(dashboardUrl ? { actions: [{ type: 'Action.OpenUrl', title: 'Open the dashboard', url: dashboardUrl }] } : {}),
      },
    }],
  };
}
function testMessage(org, dashboardUrl) {
  const line = 'This is a test message from MDMLens. The webhook is set up correctly.';
  return {
    slack: { text: `*${org} · MDMLens*\n${line}${dashboardUrl ? `\n<${dashboardUrl}|Open the dashboard>` : ''}` },
    teams: teamsCard(`${org} · MDMLens`, [line], dashboardUrl),
  };
}

// ── Delivery ─────────────────────────────────────────────────────────────────
// A failure in plain words; the technical detail follows in brackets.
function mailError(err, smtp) {
  const where = `${smtp.host} on port ${smtp.port}`, code = String((err && err.code) || ''), detail = String((err && err.message) || err);
  let words;
  if (code === 'EAUTH') words = 'The mail server did not accept the username and password';
  else if (code === 'EDNS' || /ENOTFOUND|EAI_AGAIN/.test(detail)) words = `The mail server ${smtp.host} could not be found. Check the name`;
  else if (/ECONNREFUSED/.test(detail)) words = `Nothing answered at ${where}. Check the server name and port`;
  else if (code === 'ETIMEDOUT' || /timeout|ETIMEDOUT/i.test(detail)) words = `The mail server at ${where} did not answer in time`;
  else if (code === 'ETLS' || /certificate|SSL|TLS|wrong version number/i.test(detail)) words = `A secure connection to ${where} could not be set up. Check the security setting and port`;
  else if (code === 'EENVELOPE') words = 'The mail server refused the From address or a recipient';
  else words = 'The mail server refused the message';
  // A mail server's own numbered reply is shown as it is; anything else that
  // answered (not a mail server at all) is not repeated back.
  const shown = err && err.code === 'EPROTOCOL' && !err.responseCode ? 'the server did not answer as a mail server does' : detail;
  const out = new Error(`${words} (${shown.replace(/\s+/g, ' ').slice(0, 240)}).`);
  out.delivery = true;
  return out;
}
async function smtpSend(smtp, message) {
  const nodemailer = require('nodemailer');
  const transport = nodemailer.createTransport({
    host: smtp.host.replace(/^\[|\]$/g, ''), port: smtp.port,
    secure: smtp.security === 'tls', requireTLS: smtp.security === 'starttls', ignoreTLS: smtp.security === 'none',
    auth: smtp.username ? { user: smtp.username, pass: smtp.password } : undefined,
    connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 60000,
    disableFileAccess: true, disableUrlAccess: true,
  });
  try { return await transport.sendMail(message); } finally { transport.close(); }
}
// Slack and Teams webhooks are on the public internet. A webhook address that
// leads to this machine or the local network is refused, so the setting can't
// be used to reach (and read answers from) services inside it. The check is
// made on the address actually connected to, after the name is looked up.
// WEBHOOK_ALLOW_PRIVATE=true lifts it, for a receiver inside the network.
const INTERNAL = new net.BlockList();
for (const [a, n] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4]]) INTERNAL.addSubnet(a, n, 'ipv4');
for (const [a, n] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['64:ff9b::', 96]]) INTERNAL.addSubnet(a, n, 'ipv6');
function internalAddress(ip) {
  const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (v4) return INTERNAL.check(v4[1], 'ipv4');
  const family = net.isIP(ip);
  return family === 0 || INTERNAL.check(ip, family === 6 ? 'ipv6' : 'ipv4');
}
const allowPrivateWebhook = () => /^(1|true|yes)$/i.test(process.env.WEBHOOK_ALLOW_PRIVATE || '');
const INTERNAL_REFUSED = 'that address is on this server or the local network; webhooks go to Slack, Teams or another internet service';
function publicOnlyLookup(host, options, callback) {
  dns.lookup(host, { ...options, all: true }, (err, list) => {
    if (err) return callback(err);
    const bad = list.find(a => internalAddress(a.address));
    if (bad) return callback(Object.assign(new Error(INTERNAL_REFUSED), { code: 'EINTERNAL' }));
    if (options && options.all) return callback(null, list);
    callback(null, list[0].address, list[0].family);
  });
}
function httpsPost(url, payload) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload);
    const u = new URL(url);
    if (u.protocol !== 'https:') return reject(new Error('The webhook address must start with https://'));
    const literal = u.hostname.replace(/^\[|\]$/g, '');
    const guard = !allowPrivateWebhook();
    if (guard && net.isIP(literal) && internalAddress(literal)) return reject(new Error(INTERNAL_REFUSED));
    const req = https.request(u, { method: 'POST', timeout: 15000, ...(guard ? { lookup: publicOnlyLookup } : {}), headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'User-Agent': 'MDMLens' } }, res => {
      const chunks = [];
      let size = 0;
      res.on('data', c => { if (size < 2000) { chunks.push(c); size += c.length; } });
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8').slice(0, 300) }));
    });
    req.on('timeout', () => req.destroy(new Error('no answer within 15 seconds')));
    req.on('error', reject);
    req.end(body);
  });
}

// ── The notifier ─────────────────────────────────────────────────────────────
function create(deps) {
  const {
    dataDir, getSettings, makeReport, getAlerts,
    orgName = () => 'Your organization',
    now = () => Date.now(), log = console, sendMail = smtpSend, postWebhook = httpsPost,
    // Alerts as events for the relay's routes: { wanted() → bool, send(changes, settings) → Promise }.
    alertEvents = null,
  } = deps;
  const FILE = path.join(dataDir, 'notifications.json');
  let state = null;
  const running = new Set();          // schedule ids being sent right now
  let checking = null;                // the alert check in progress
  let digesting = false;              // the daily alert email is being sent

  function load() {
    if (state) return state;
    let raw = {};
    try { raw = JSON.parse(fs.readFileSync(FILE, 'utf8')) || {}; } catch (err) {
      if (err.code !== 'ENOENT') log.warn('[notify] notifications.json could not be read; starting afresh:', err.message);
    }
    const obj = x => (x && typeof x === 'object' && !Array.isArray(x) ? x : {});
    const a = obj(raw.alerts), dg = obj(a.digest);
    // Before the daily email existed both routes shared one set of levels: the email starts from them.
    const digest = a.digest ? { ...dg, baseline: dg.baseline === true, levels: obj(dg.levels), toldAt: obj(dg.toldAt) }
      : { baseline: a.baseline === true, levels: { ...obj(a.levels) }, toldAt: {} };
    const ev = obj(a.events);
    const events = { ...ev, baseline: ev.baseline === true, levels: obj(ev.levels), toldAt: obj(ev.toldAt) };
    state = { v: FILE_VERSION, schedules: obj(raw.schedules), alerts: { ...a, baseline: a.baseline === true, levels: obj(a.levels), toldAt: obj(a.toldAt), digest, events } };
    return state;
  }
  function save() {
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = `${FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
    fs.renameSync(tmp, FILE);
  }
  const entry = id => (load().schedules[id] ||= {});

  async function email(settings, message) {
    if (!emailReady(settings)) throw userError('Email is not set up yet. Enter the mail server and From address, and save, first.');
    try { await sendMail(settings.smtp, { from: settings.smtp.from, ...message }); } catch (err) { throw mailError(err, settings.smtp); }
  }
  async function webhook(settings, forms) {
    if (!webhookReady(settings)) throw userError('No webhook address is saved yet.');
    let answer;
    try { answer = await postWebhook(settings.webhook.url, settings.webhook.format === 'teams' ? forms.teams : forms.slack); } catch (err) {
      throw Object.assign(new Error(`The webhook could not be reached (${String(err.message || err).slice(0, 200)}).`), { delivery: true });
    }
    if (answer.status < 200 || answer.status > 299) {
      const said = answer.body.replace(/\s+/g, ' ').trim().slice(0, 160);
      throw Object.assign(new Error(`The webhook answered with an error (HTTP ${answer.status}${said ? `: ${said}` : ''}). Check the address and the format.`), { delivery: true });
    }
  }

  // Builds, prints and emails one scheduled report. Throws with a message in words.
  async function deliver(s, settings) {
    if (!emailReady(settings)) throw new Error('Email is not set up yet. Enter the mail server and From address first.');
    if (!s.recipients.length) throw new Error('This schedule has no recipients.');
    const report = await makeReport(s);
    const org = orgName(), tz = settings.timeZone;
    const date = new Intl.DateTimeFormat('en-US', { timeZone: tz, dateStyle: 'full' }).format(new Date(now()));
    const short = new Intl.DateTimeFormat('en-US', { timeZone: tz, dateStyle: 'medium' }).format(new Date(now()));
    const asOf = report.asOf ? new Intl.DateTimeFormat('en-US', { timeZone: tz, dateStyle: 'medium', timeStyle: 'short' }).format(new Date(report.asOf)) : '';
    await email(settings, {
      to: s.recipients.join(', '),
      subject: `${org}: ${report.name}, ${short}`,
      text: [
        org, `${report.name} (${s.variant === 'detailed' ? 'detailed' : 'overview'})`, `Site: ${report.where}`, `Date: ${date}`, '',
        `The report is attached as a PDF${asOf ? `, made from Jamf Pro inventory as of ${asOf}` : ''}.`,
        `MDMLens sends it ${whenWords(s)} (${tz}).`,
        ...(settings.dashboardUrl ? ['', settings.dashboardUrl] : []),
      ].join('\n'),
      attachments: [{ filename: report.filename, content: report.pdf, contentType: 'application/pdf' }],
    });
    return report;
  }

  /** "Send now": one schedule, at once, whatever its timing. → { name, where, recipients } */
  async function sendNow(id) {
    const settings = getSettings(), s = settings.schedules.find(x => x.id === id);
    if (!s) throw userError('That schedule no longer exists.');
    if (running.has(id)) throw userError('This report is being sent right now. Try again in a minute.');
    running.add(id);
    const st = entry(id);
    try {
      const report = await deliver(s, settings);
      Object.assign(st, { lastSentAt: now(), lastError: null, lastErrorAt: null });
      delete st.pending;
      return { name: report.name, where: report.where, recipients: s.recipients.length };
    } catch (err) {
      Object.assign(st, { lastError: String(err.message || err).slice(0, 500), lastErrorAt: now() });
      throw err;
    } finally {
      running.delete(id);
      try { save(); } catch (err) { log.warn('[notify] could not save notifications.json:', err.message); }
    }
  }

  /** Called about once a minute: sends what is due. Never throws. */
  async function tick() {
    let settings;
    try { settings = getSettings(); } catch (err) { log.warn('[notify] tick:', err.message); return; }
    const st = load();
    let dirty = false;
    for (const id of Object.keys(st.schedules)) {
      if (!settings.schedules.some(s => s.id === id)) { delete st.schedules[id]; dirty = true; }
    }
    const jobs = [];
    for (const s of settings.schedules) {
      const e = entry(s.id);
      // A schedule the server has no memory of starts from now: nothing in the past is sent.
      if (!Number.isFinite(e.handled)) { e.handled = now(); dirty = true; continue; }
      if (running.has(s.id)) continue;
      const d = decide(s, e, now(), settings.timeZone);
      if (d.action === 'skip') {
        Object.assign(e, { handled: d.due, lastMissed: d.due });
        delete e.pending;
        dirty = true;
        log.log(`[notify] Scheduled report ${s.id} (${s.type}) was due ${new Date(d.due).toISOString()} while the server was not running; skipped`);
      } else if (d.action === 'send') {
        const attempts = d.retry ? e.pending.attempts + 1 : 1;
        e.handled = d.due;
        delete e.pending;              // from here a restart does not send this one again
        dirty = true;
        jobs.push({ s, e, due: d.due, attempts });
      }
    }
    if (dirty || jobs.length) { try { save(); } catch (err) { log.warn('[notify] could not save notifications.json; nothing is sent this minute:', err.message); return; } }
    for (const job of jobs) {
      const { s, e } = job;
      running.add(s.id);
      try {
        const report = await deliver(s, settings);
        Object.assign(e, { lastSentAt: now(), lastError: null, lastErrorAt: null });
        log.log(`[notify] Scheduled report sent: ${report.name} (${s.variant}), ${report.where}, to ${s.recipients.length} ${s.recipients.length === 1 ? 'recipient' : 'recipients'}`);
      } catch (err) {
        const again = job.attempts < MAX_ATTEMPTS;
        Object.assign(e, { lastError: String(err.message || err).slice(0, 500), lastErrorAt: now(), pending: { due: job.due, attempts: job.attempts, lastTryAt: now() } });
        log.warn(`[notify] Scheduled report ${s.id} (${s.type}) was not sent (attempt ${job.attempts} of ${MAX_ATTEMPTS}${again ? ', will try again' : ''}): ${err.message}`);
      } finally {
        running.delete(s.id);
        try { save(); } catch (err) { log.warn('[notify] could not save notifications.json:', err.message); }
      }
    }
    await digestTick(settings);
  }

  /** Tells one route what is new or has risen since its levels. `rs` is the
      route's state ({ baseline, levels, toldAt, … }), changed in place; the
      caller saves. → { sent, changes, error? }. Never throws. */
  async function tell(rs, view, { daily, send, what, sentKey, channel }) {
    const at = now(), settings = getSettings();
    const { changes, levels, toldAt } = diffAlerts(view.alerts, rs, view.disabled, at, { channel, notices: settings.notices });
    if (!changes.length) {
      // Nothing to tell: only move the levels (held ones that have aged, alerts that cleared or are gone).
      Object.assign(rs, { levels, toldAt, baseline: true });
      return { sent: false, changes: 0 };
    }
    const msg = noticeMessage({ org: orgName(), changes, dashboardUrl: settings.dashboardUrl, daily });
    try {
      await send(settings, msg, changes);
    } catch (err) {
      const error = String(err.message || err);
      Object.assign(rs, { lastError: error.slice(0, 500), lastErrorAt: at });
      log.warn(`[notify] ${what} not sent: ${error}`);
      return { sent: false, changes: changes.length, error };
    }
    Object.assign(rs, { levels, toldAt, baseline: true, [sentKey]: at, lastError: null, lastErrorAt: null });
    log.log(`[notify] ${what} sent: ${changes.map(c => `${c.id}=${c.n}`).join(', ')}`);
    return { sent: true, changes: changes.length };
  }
  const byEmail = daily => ({
    daily, channel: 'email', what: daily ? 'Daily alert email' : 'Alert email (current state)', sentKey: 'lastSentAt',
    send: (settings, msg) => email(settings, { to: settings.notices.recipients.join(', '), subject: msg.subject, text: msg.text }),
  });
  const byWebhook = { daily: false, channel: 'chat', what: 'Alert notice by webhook', sentKey: 'lastNoticeAt', send: (settings, msg) => webhook(settings, msg) };
  // Every alert that is told (not turned off; risen past its bar), whatever its channels:
  // routes choose where each goes. The first look only takes note of what is open now.
  const byEvents = {
    daily: false, channel: null, what: 'Alert events for routes', sentKey: 'lastEventAt',
    send: async (settings, msg, changes) => {
      const fresh = changes.filter(c => c.kind !== 'current');
      if (fresh.length) await alertEvents.send(fresh.map(c => ({ ...c, link: alertLink(settings.dashboardUrl, c.alert), words: changeWords(c) })), settings);
    },
  };
  const eventsWanted = () => { try { return !!(alertEvents && alertEvents.wanted()); } catch { return false; } };

  /** After a refresh: posts in the chat channel when something is new or has
      risen, and sends the "Current state" email when alert emails have just
      come on (later emails wait for the daily time, see digestTick).
      → { sent: bool, changes: n, errors: [] }. Never throws. */
  function checkAlerts() {
    if (checking) return checking;
    checking = (async () => {
      const out = { sent: false, changes: 0, errors: [] };
      try {
        const settings = getSettings(), events = eventsWanted();
        const st = load().alerts, jobs = [];
        // No route wants alerts: forget the levels, so a route made later starts from what is open then.
        if (!events && st.events.baseline) { st.events = { baseline: false, levels: {}, toldAt: {} }; save(); }
        if (!noticesOn(settings) && !events) return out;
        const view = await getAlerts();
        if (!view) return out;                      // no fleet data yet
        if (events) jobs.push(tell(st.events, view, byEvents));
        if (webhookNoticesOn(settings)) jobs.push(tell(st, view, byWebhook));
        if (emailNoticesOn(settings) && !st.digest.baseline) jobs.push(tell(st.digest, view, byEmail(true)));
        for (const r of await Promise.all(jobs)) {
          out.sent = out.sent || r.sent;
          out.changes = Math.max(out.changes, r.changes);
          if (r.error) out.errors.push(r.error);
        }
        save();
      } catch (err) {
        out.errors.push(String(err.message || err));
        log.warn('[notify] alert check failed:', err.message);
      }
      return out;
    })().finally(() => { checking = null; });
    return checking;
  }

  /** Called from tick: the daily alert email, when its time has come. It is
      handled like a scheduled report (written as handled before sending, at
      most one catch-up, three attempts), and sent only when something is new
      or has risen since the last one. */
  async function digestTick(settings) {
    if (digesting || !emailNoticesOn(settings)) return;
    const d = load().alerts.digest;
    if (!d.baseline) return;                        // the "Current state" email has not gone yet: checkAlerts sends it
    if (!Number.isFinite(d.handled)) { d.handled = now(); save(); return; }
    const dec = decide(digestSchedule(settings), d, now(), settings.timeZone);
    if (dec.action === 'none') return;
    if (dec.action === 'skip') {
      d.handled = dec.due;
      delete d.pending;
      save();
      log.log(`[notify] Daily alert email was due ${new Date(dec.due).toISOString()} while the server was not running; skipped`);
      return;
    }
    const attempts = dec.retry ? d.pending.attempts + 1 : 1;
    d.handled = dec.due;
    delete d.pending;                               // from here a restart does not send this one again
    save();
    digesting = true;
    try {
      const view = await getAlerts();
      if (!view) return;
      const r = await tell(d, view, byEmail(true));
      if (r.error) d.pending = { due: dec.due, attempts, lastTryAt: now() };
      else if (!r.changes) log.log('[notify] Daily alert email: nothing new or risen, nothing sent');
    } catch (err) {
      log.warn('[notify] daily alert email failed:', err.message);
    } finally {
      digesting = false;
      try { save(); } catch (err) { log.warn('[notify] could not save notifications.json:', err.message); }
    }
  }

  /** Alert notices just came on for a route ({ email?, webhook? }): its next message tells the current state once. */
  function resetAlerts(routes = { email: true, webhook: true }) {
    const st = load();
    if (routes.webhook) Object.assign(st.alerts, { baseline: false, levels: {}, toldAt: {}, lastNoticeAt: null, lastError: null, lastErrorAt: null });
    if (routes.email) st.alerts.digest = { baseline: false, levels: {}, toldAt: {} };
    save();
  }

  async function testEmail(to) {
    const [address] = parseRecipients([to], 'test email');
    if (!address) throw userError('Enter the email address to send the test to.');
    const settings = getSettings(), org = orgName();
    await email(settings, {
      to: address, subject: `${org}: MDMLens test email`,
      text: [`${org} · MDMLens`, '', 'This is a test email from MDMLens. The mail server settings work.', ...(settings.dashboardUrl ? ['', settings.dashboardUrl] : [])].join('\n'),
    });
    return address;
  }
  async function testWebhook() {
    const settings = getSettings();
    await webhook(settings, testMessage(orgName(), settings.dashboardUrl));
  }

  /** A schedule was added or its timing changed: it next runs at its next due time, not for a past one. */
  function scheduleSaved(id, { timingChanged = true } = {}) {
    const e = entry(id);
    if (timingChanged || !Number.isFinite(e.handled)) { e.handled = now(); delete e.pending; }
    save();
  }
  function scheduleDeleted(id) {
    delete load().schedules[id];
    save();
  }

  /** What a page shows beside the settings: per schedule when it was last sent, any error and the next time. */
  function view() {
    const settings = getSettings(), st = load();
    const schedules = {};
    for (const s of settings.schedules) {
      const e = st.schedules[s.id] || {};
      schedules[s.id] = {
        lastSentAt: e.lastSentAt || null, lastError: e.lastError || null, lastErrorAt: e.lastErrorAt || null, lastMissed: e.lastMissed || null,
        retrying: !!(e.pending && e.pending.attempts < MAX_ATTEMPTS),
        nextAt: s.enabled ? nextDue(s, now(), settings.timeZone) : null,
      };
    }
    const d = st.alerts.digest;
    return { schedules, alerts: {
      lastNoticeAt: st.alerts.lastNoticeAt || null, lastError: st.alerts.lastError || null, lastErrorAt: st.alerts.lastErrorAt || null,
      digest: { lastSentAt: d.lastSentAt || null, lastError: d.lastError || null, lastErrorAt: d.lastErrorAt || null,
        nextAt: emailNoticesOn(settings) ? nextDue(digestSchedule(settings), now(), settings.timeZone) : null },
    } };
  }

  return { tick, sendNow, checkAlerts, resetAlerts, eventsWanted, testEmail, testWebhook, scheduleSaved, scheduleDeleted, view, file: FILE };
}

module.exports = {
  create, readSettings, publicSettings, applyPatch, cleanSchedule, sameTiming, whenWords, noticesOn, emailNoticesOn, webhookNoticesOn, emailReady, webhookReady,
  validTimeZone, serverTimeZone, wallParts, wallToUtc, lastDue, nextDue, decide, diffAlerts, noticeMessage, teamsCard, testMessage, alertLink, changeWords,
  CATCH_UP_MS, RETRY_MS, MAX_ATTEMPTS, HOLD_MS, DIGEST_TIME, MAX_SCHEDULES, MAX_RECIPIENTS, WEEKDAYS, TREND_DAYS,
  internalAddress, httpsPost, smtpSend, mailError, ROUTES, DEFAULT_RULE, MAX_RULES, ruleFor, riseBar, routeHas,
};
