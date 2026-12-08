'use strict';

/**
 * MDMLens — access history store
 *
 * Records who signed in, what they looked at, downloaded or changed, and what
 * they were refused, so an administrator can review it later.
 *
 *   const log = require('./lib/access-log').create({ dataDir, now, keepDays, dedupeMs });
 *
 * Options:
 *   dataDir   – directory holding access-log.jsonl (required)
 *   now       – clock, () => ms epoch (default Date.now; injectable for tests)
 *   keepDays  – retention in days (default 400)
 *   dedupeMs  – window for collapsing repeated views (default 300000; 0 turns it off)
 *
 * Storage: append-only JSON Lines at <dataDir>/access-log.jsonl, one entry per
 * line, mode 0600. The file is read once, on first use, and kept in memory;
 * later writes go to both. One process owns the file — a second writer would
 * not be seen by this one's cache.
 *
 * Stored entry:
 *   { id, at, user, name, type, what, site, client, ip }
 *   id      – monotonic unique string (sorts in write order)
 *   at      – ms epoch
 *   user    – username, or the attempted username for a failed sign-in
 *   name    – display name at the time, or 'Unknown'
 *   type    – one of TYPES
 *   what    – short human sentence, at most 300 characters
 *   site    – site name, 'All sites', or '' when not applicable
 *   client  – browser/device description, e.g. "Chrome on macOS"
 *   ip      – client address
 * Entries handed out are frozen; they are the cached objects themselves.
 *
 * Methods of the object returned by create():
 *   record({ user, name, type, what, site = '', userAgent = '', ip = '' }) → entry
 *       Throws TypeError for an unknown type (a programming error). Never
 *       throws for a storage problem: that goes to console.error and the entry
 *       is still returned (and kept in memory for this process).
 *       A 'viewed' entry identical in user, what and site to one recorded less
 *       than dedupeMs ago is not stored again — the earlier entry is returned.
 *       The window runs from the stored entry, so a page left refreshing still
 *       shows up once per window. No other type is ever collapsed.
 *       Runs prune() by itself at most once a day.
 *   describeClient(userAgent) → "Chrome on macOS" | "Unknown browser" | ''
 *   query({ user, type, since, until, search, site, limit = 50, offset = 0 })
 *       → { total, entries }, newest first. total counts every match, not just
 *       the page. user and site match exactly; type is one type or an array;
 *       since/until are inclusive (ms epoch, Date, or a date string); search is
 *       a case-insensitive substring over what/user/name/site/client/ip; limit
 *       is clamped to 1–500. An empty or missing filter does not filter.
 *   summary(username, { days = 30 }) → { count, last }
 *       count is the user's entries in the last `days` days; last is their
 *       newest entry of all (so it can be older than the window), or null.
 *   prune() → number of entries removed
 *       Drops entries older than keepDays and rewrites the file atomically.
 *   exportCsv(queryOptions) → string
 *       Same filters as query(), but every match is exported — limit and
 *       offset are ignored. RFC 4180, CRLF line ends, header
 *       "When,Account,Name,Type,What,Site,Device,IP address".
 *   TYPES – the array of valid types
 *
 * Module exports: create, describeClient, TYPES.
 */

const fs   = require('fs');
const path = require('path');

const TYPES = Object.freeze(['sign-in', 'failed-sign-in', 'sign-out', 'viewed', 'downloaded', 'changed', 'denied']);

const FILE_NAME  = 'access-log.jsonl';
const DAY_MS     = 24 * 60 * 60 * 1000;
const WHAT_MAX   = 300;
const FIELD_MAX  = 200;   // user, name, site, ip — generous, but bounded so one request can't bloat the file
const LIMIT_MAX  = 500;
const CSV_HEADER = ['When', 'Account', 'Name', 'Type', 'What', 'Site', 'Device', 'IP address'];

// C0 and C1 controls plus the Unicode line/paragraph separators: none of them
// belong in a one-line entry, and a stray newline would split a JSONL record
// when someone reads the file by eye.
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g;

function clean(value, max) {
  if (value === null || value === undefined) return '';
  let s = String(value).replace(CONTROL_CHARS, ' ').trim();
  if (s.length > max) {
    s = s.slice(0, max);
    // Don't leave half of a surrogate pair at the cut.
    const last = s.charCodeAt(s.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) s = s.slice(0, -1);
    s = s.trimEnd();
  }
  return s;
}

// "Chrome on macOS" from a User-Agent header. Order matters: Edge also says
// Chrome, Chrome also says Safari, Android also says Linux, and iOS devices
// say "like Mac OS X". An iPad asking for the desktop site presents as a Mac
// and is reported as one — there is no honest way to tell from the header.
function describeClient(userAgent) {
  const ua = clean(userAgent, 1000);
  if (!ua) return '';

  let browser = '';
  if (/\bEdg(?:e|A|iOS)?\//.test(ua)) browser = 'Edge';
  else if (/\b(?:Firefox|FxiOS)\//.test(ua)) browser = 'Firefox';
  else if (/\b(?:Chrome|CriOS|Chromium)\//.test(ua)) browser = 'Chrome';
  else if (/\bSafari\//.test(ua) && /\bAppleWebKit\//.test(ua)) browser = 'Safari';
  if (!browser) return 'Unknown browser';

  let os = '';
  if (/\biPhone\b/.test(ua)) os = 'iPhone';
  else if (/\biPad\b/.test(ua)) os = 'iPad';
  else if (/\bAndroid\b/.test(ua)) os = 'Android';
  else if (/\bWindows\b/.test(ua)) os = 'Windows';
  else if (/\bMacintosh\b|\bMac OS X\b/.test(ua)) os = 'macOS';
  else if (/\bCrOS\b/.test(ua)) os = 'ChromeOS';
  else if (/\bLinux\b|\bX11\b/.test(ua)) os = 'Linux';

  return os ? `${browser} on ${os}` : browser;
}

// ms epoch from a number, Date, numeric string or date string; null if unusable.
function toMs(value) {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.getTime();
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const s = String(value).trim();
  if (/^-?\d+$/.test(s)) return Number(s);
  const parsed = Date.parse(s);
  return Number.isNaN(parsed) ? null : parsed;
}

function csvCell(value) {
  let s = value === null || value === undefined ? '' : String(value);
  // A spreadsheet treats these leading characters as the start of a formula;
  // the quote makes it show the text instead of running it.
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function create({ dataDir, now = Date.now, keepDays = 400, dedupeMs = 300000 } = {}) {
  if (typeof dataDir !== 'string' || !dataDir) throw new TypeError('access-log: dataDir is required');
  const file = path.join(dataDir, FILE_NAME);

  let entries     = null;        // parsed file, oldest first; null until first use
  let loadFailed  = false;       // the file exists but could not be read
  let needNewline = false;       // the file ends mid-line (a write was cut short)
  let lastIdMs    = -1;
  let lastIdSeq   = 0;
  let lastPruneAt = -Infinity;
  const recentViews = new Map(); // dedupe key → newest stored 'viewed' entry

  const viewKey = (e) => `${e.user}\u0000${e.what}\u0000${e.site}`;

  function load() {
    if (entries) return entries;
    entries = [];
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (err) {
      if (err.code !== 'ENOENT') {
        loadFailed = true;
        console.error('[access-log] read failed:', err.message);
      }
      return entries;
    }
    needNewline = raw.length > 0 && !raw.endsWith('\n');

    for (const line of raw.split('\n')) {
      if (!line) continue;
      let e;
      try { e = JSON.parse(line); } catch { continue; }   // corrupt line: skip it, keep the rest
      if (!e || typeof e !== 'object' || Array.isArray(e)) continue;
      if (!Number.isFinite(e.at) || typeof e.type !== 'string') continue;
      entries.push(Object.freeze(e));

      // Carry the id sequence on from the highest id on disk.
      const m = /^(\d{13})-(\d+)$/.exec(typeof e.id === 'string' ? e.id : '');
      if (m) {
        const ms = Number(m[1]);
        const seq = Number(m[2]);
        if (ms > lastIdMs || (ms === lastIdMs && seq > lastIdSeq)) { lastIdMs = ms; lastIdSeq = seq; }
      }
    }

    // Views from just before a restart still collapse.
    const cutoff = now() - dedupeMs;
    for (let i = entries.length - 1; i >= 0 && entries[i].at >= cutoff; i--) {
      const e = entries[i];
      if (e.type === 'viewed' && !recentViews.has(viewKey(e))) recentViews.set(viewKey(e), e);
    }
    return entries;
  }

  // Zero-padded ms + counter, so ids sort as strings in the order they were
  // written — even for several in one millisecond or if the clock steps back.
  function nextId(at) {
    const ms = Math.max(at, lastIdMs);
    lastIdSeq = ms === lastIdMs ? lastIdSeq + 1 : 0;
    lastIdMs = ms;
    return `${String(ms).padStart(13, '0')}-${String(lastIdSeq).padStart(4, '0')}`;
  }

  function prune() {
    const list = load();
    // After a failed read the cache is not the whole file; rewriting from it
    // would throw the unread history away.
    if (loadFailed || !(keepDays > 0)) return 0;
    const cutoff = now() - keepDays * DAY_MS;
    const kept = list.filter((e) => e.at >= cutoff);
    const removed = list.length - kept.length;
    if (!removed) return 0;

    const tmp = file + '.tmp';
    try {
      fs.writeFileSync(tmp, kept.map((e) => JSON.stringify(e) + '\n').join(''), { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (err) {
      console.error('[access-log] prune failed:', err.message);
      try { fs.unlinkSync(tmp); } catch { /* nothing to tidy */ }
      return 0;
    }
    entries = kept;
    needNewline = false;
    return removed;
  }

  function record({ user, name, type, what, site = '', userAgent = '', ip = '' } = {}) {
    if (!TYPES.includes(type)) throw new TypeError(`access-log: unknown type "${type}"`);

    const at = now();
    const fields = {
      user:   clean(user, FIELD_MAX),
      name:   clean(name, FIELD_MAX) || 'Unknown',
      type,
      what:   clean(what, WHAT_MAX),
      site:   clean(site, FIELD_MAX),
      client: describeClient(userAgent),
      ip:     clean(ip, FIELD_MAX),
    };

    // Recording must never break the request it describes.
    let list;
    try {
      list = load();
      if (at - lastPruneAt >= DAY_MS) {
        lastPruneAt = at;
        prune();
        list = entries;
        const cutoff = at - dedupeMs;
        for (const [key, e] of recentViews) if (e.at < cutoff) recentViews.delete(key);
      }
    } catch (err) {
      console.error('[access-log] housekeeping failed:', err.message);
      list = entries || (entries = []);
    }

    if (type === 'viewed' && dedupeMs > 0) {
      const earlier = recentViews.get(viewKey(fields));
      if (earlier && at >= earlier.at && at - earlier.at < dedupeMs) return earlier;
    }

    const entry = Object.freeze({ id: nextId(at), at, ...fields });
    try {
      fs.appendFileSync(file, (needNewline ? '\n' : '') + JSON.stringify(entry) + '\n', { mode: 0o600 });
      needNewline = false;
    } catch (err) {
      console.error('[access-log] write failed:', err.message);
    }
    list.push(entry);
    if (type === 'viewed') recentViews.set(viewKey(entry), entry);
    return entry;
  }

  // One predicate for query() and exportCsv(), so the export is exactly what
  // the screen was showing.
  // `users`, when given, is the whole set of accounts the asker may read about:
  // entries of any other account never match, whatever the other filters say.
  function matcher({ user, users, type, since, until, search, site } = {}) {
    const only = users === null || users === undefined ? null : new Set(users);
    const types = type === null || type === undefined || type === '' ? null : new Set([].concat(type));
    const from = toMs(since);
    const to = toMs(until);
    const needle = typeof search === 'string' ? search.trim().toLowerCase() : '';
    return (e) => {
      if (only && !only.has(e.user)) return false;
      if (user && e.user !== user) return false;
      if (types && types.size && !types.has(e.type)) return false;
      if (site && e.site !== site) return false;
      if (from !== null && e.at < from) return false;
      if (to !== null && e.at > to) return false;
      if (needle) {
        const hay = `${e.what || ''}\n${e.user || ''}\n${e.name || ''}\n${e.site || ''}\n${e.client || ''}\n${e.ip || ''}`;
        if (!hay.toLowerCase().includes(needle)) return false;
      }
      return true;
    };
  }

  function query(opts = {}) {
    const list = load();
    const matches = matcher(opts);
    let limit = Math.floor(Number(opts.limit === undefined ? 50 : opts.limit));
    if (!Number.isFinite(limit)) limit = 50;
    limit = Math.min(LIMIT_MAX, Math.max(1, limit));
    let offset = Math.floor(Number(opts.offset));
    if (!Number.isFinite(offset) || offset < 0) offset = 0;

    let total = 0;
    const page = [];
    for (let i = list.length - 1; i >= 0; i--) {
      if (!matches(list[i])) continue;
      if (total >= offset && page.length < limit) page.push(list[i]);
      total++;
    }
    return { total, entries: page };
  }

  function summary(username, { days = 30 } = {}) {
    const list = load();
    const cutoff = now() - days * DAY_MS;
    let count = 0;
    let last = null;
    for (let i = list.length - 1; i >= 0; i--) {
      const e = list[i];
      if (e.user !== username) continue;
      if (!last) last = e;
      if (e.at >= cutoff) count++;
    }
    return { count, last };
  }

  function exportCsv(opts = {}) {
    const list = load();
    const matches = matcher(opts);
    const lines = [CSV_HEADER.join(',')];
    for (let i = list.length - 1; i >= 0; i--) {
      const e = list[i];
      if (!matches(e)) continue;
      lines.push([
        new Date(e.at).toISOString(), e.user, e.name, e.type, e.what, e.site, e.client, e.ip,
      ].map(csvCell).join(','));
    }
    return lines.join('\r\n') + '\r\n';
  }

  // The directory is normally there already; if it can't be made, the first
  // write says so.
  try { fs.mkdirSync(dataDir, { recursive: true }); } catch { /* reported on write */ }

  return { record, describeClient, query, summary, prune, exportCsv, TYPES };
}

module.exports = { create, describeClient, TYPES };
