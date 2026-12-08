'use strict';
/* Apple security releases, from SOFA (the Simple Organized Feed for Apple
   Software Updates, sofa.macadmins.io, run by the Mac admins community).

   SOFA lists every macOS and iOS/iPadOS release Apple has published security
   content for, with its date and the CVEs it fixed, and marks the ones that are
   actively exploited (Apple's notes and CISA's Known Exploited Vulnerabilities
   catalog). MDMLens fetches the two feeds, keeps only what it counts with, and
   stores that as <DATA_DIR>/apple-security.json:

     { fetchedAt, source, mac: Feed, ios: Feed, xprotect: { version, date } | null }
     Feed = { lines: [{ major, name, releases: [Release] }] }   newest line first
     Release = { v, date, exploited: [cve], cves, url }          newest first

   Nothing about the fleet is sent: these are two plain GETs of public files.
   Turned off with APPLE_SECURITY_FEED=off; APPLE_SECURITY_FEED_URL points at
   another copy of the feeds (a mirror), the folder holding
   macos_data_feed.json and ios_data_feed.json. */
const https = require('https');
const fs = require('fs');

const DEFAULT_BASE = 'https://sofafeed.macadmins.io/v2/';
const FILES = { mac: 'macos_data_feed.json', ios: 'ios_data_feed.json' };
const MAX_BYTES = 8 * 1024 * 1024;           // the feeds are under 1 MB today
const TIMEOUT_MS = 30 * 1000;
const MAX_LINES = 12, MAX_RELEASES = 80, MAX_CVES_PER_RELEASE = 200;

const CVE_RE = /^CVE-\d{4}-\d{3,7}$/;
const VERSION_RE = /^\d{1,3}(\.\d{1,4}){0,3}$/;

function baseUrl() {
  const b = String(process.env.APPLE_SECURITY_FEED_URL || DEFAULT_BASE).trim();
  return b.endsWith('/') ? b : `${b}/`;
}
function enabled() {
  return !/^(off|false|0|no)$/i.test(String(process.env.APPLE_SECURITY_FEED || '').trim());
}

// GET one JSON document over https, with a size limit and a time limit.
function getJson(url) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch { return reject(new Error('The feed address is not a valid URL.')); }
    if (u.protocol !== 'https:') return reject(new Error('The feed address must start with https://.'));
    const req = https.get(u, { headers: { 'User-Agent': 'MDMLens', Accept: 'application/json' }, timeout: TIMEOUT_MS }, res => {
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`The feed answered ${res.statusCode}.`)); }
      const chunks = []; let size = 0;
      res.on('data', c => {
        size += c.length;
        if (size > MAX_BYTES) { req.destroy(new Error('The feed is larger than expected.')); return; }
        chunks.push(c);
      });
      res.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new Error('The feed is not valid JSON.')); }
      });
      res.on('error', reject);
    });
    // `timeout` above only notices a silent connection; this caps the whole
    // download, so a server that drips a byte at a time can't hold it open.
    const deadline = setTimeout(() => req.destroy(new Error('The feed did not answer in time.')), TIMEOUT_MS * 3);
    deadline.unref?.();
    req.on('close', () => clearTimeout(deadline));
    req.on('timeout', () => req.destroy(new Error('The feed did not answer in time.')));
    req.on('error', reject);
  });
}

const isoDay = v => {
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : null;
};
// "Tahoe 26" / "26" / "Golden Gate 27" → "26" / "27"; macOS 10.x lines → "10.15".
function majorOf(name, releases) {
  const fromName = String(name || '').match(/(\d+(?:\.\d+)?)\s*$/);
  const v = releases.find(r => r.v)?.v || '';
  if (/^10\./.test(v)) return v.split('.').slice(0, 2).join('.');
  if (fromName) return fromName[1];
  return v.split('.')[0] || null;
}

/* The parts of one SOFA feed MDMLens counts with. Throws when the document
   doesn't look like a SOFA v2 feed. */
function compact(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.OSVersions)) throw new Error('The feed has no OSVersions list.');
  const lines = [];
  for (const o of raw.OSVersions.slice(0, MAX_LINES)) {
    const releases = [];
    for (const r of (Array.isArray(o?.SecurityReleases) ? o.SecurityReleases : []).slice(0, MAX_RELEASES)) {
      const v = String(r?.ProductVersion || '').trim();
      const date = isoDay(r?.ReleaseDate);
      if (!VERSION_RE.test(v) || !date) continue;
      const exploited = (Array.isArray(r.ActivelyExploitedCVEs) ? r.ActivelyExploitedCVEs : [])
        .map(x => String(x).trim()).filter(x => CVE_RE.test(x)).slice(0, MAX_CVES_PER_RELEASE);
      const cves = Number(r.UniqueCVEsCount);
      const url = /^https:\/\/support\.apple\.com\/[\w\-/]+$/.test(String(r.SecurityInfo || '')) ? r.SecurityInfo : null;
      releases.push({ v, date, exploited: [...new Set(exploited)], cves: Number.isFinite(cves) && cves >= 0 ? cves : null, url });
    }
    if (!releases.length) continue;
    releases.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));      // newest first, whatever order the feed used
    const major = majorOf(o.OSVersion, releases);
    if (!major) continue;
    lines.push({ major, name: String(o.OSVersion || major).slice(0, 40), releases });
  }
  if (!lines.length) throw new Error('The feed lists no security releases.');
  return { lines };
}

// XProtect's newest definitions version, as Jamf Pro reports it on a Mac (com.apple.XProtect).
function xprotectOf(raw) {
  const x = raw && raw.XProtectPlistConfigData;
  const version = x && String(x['com.apple.XProtect'] || '').trim();
  return version && /^\d{1,8}$/.test(version) ? { version, date: isoDay(x.ReleaseDate) } : null;
}

/* Fetch both feeds and answer the document to store. */
async function fetchFeed() {
  const base = baseUrl();
  const [mac, ios] = await Promise.all([getJson(base + FILES.mac), getJson(base + FILES.ios)]);
  return { fetchedAt: new Date().toISOString(), source: base, mac: compact(mac), ios: compact(ios), xprotect: xprotectOf(mac) };
}

/* A stored document, checked as strictly as a fetched one: null when unusable.
   Lines or releases that don't have the stored shape are dropped; a missing or
   unreadable fetch time counts as long ago, so the feed is fetched again. */
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
function storedPlatform(p) {
  if (!p || !Array.isArray(p.lines)) return null;
  const lines = [];
  for (const l of p.lines.slice(0, MAX_LINES)) {
    if (!l || typeof l.major !== 'string' || !l.major || !Array.isArray(l.releases)) continue;
    const releases = l.releases.slice(0, MAX_RELEASES).filter(r => r && VERSION_RE.test(String(r.v)) && DAY_RE.test(String(r.date)))
      .map(r => ({
        v: String(r.v), date: String(r.date),
        exploited: (Array.isArray(r.exploited) ? r.exploited : []).map(String).filter(x => CVE_RE.test(x)).slice(0, MAX_CVES_PER_RELEASE),
        cves: Number.isFinite(r.cves) && r.cves >= 0 ? r.cves : null,
        url: /^https:\/\/support\.apple\.com\/[\w\-/]+$/.test(String(r.url || '')) ? r.url : null,
      }))
      .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
    if (releases.length) lines.push({ major: l.major.slice(0, 12), name: String(l.name || l.major).slice(0, 40), releases });
  }
  return lines.length ? { lines } : null;
}
function readStored(file) {
  try {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    const mac = storedPlatform(doc && doc.mac), ios = storedPlatform(doc && doc.ios);
    if (!mac || !ios) return null;
    const x = doc.xprotect;
    return {
      fetchedAt: Number.isFinite(Date.parse(doc.fetchedAt)) ? String(doc.fetchedAt) : new Date(0).toISOString(),
      source: typeof doc.source === 'string' ? doc.source : '',
      mac, ios,
      xprotect: x && /^\d{1,8}$/.test(String(x.version)) ? { version: String(x.version), date: DAY_RE.test(String(x.date)) ? x.date : null } : null,
    };
  } catch { return null; }
}

module.exports = { fetchFeed, compact, xprotectOf, readStored, enabled, baseUrl, DEFAULT_BASE };
