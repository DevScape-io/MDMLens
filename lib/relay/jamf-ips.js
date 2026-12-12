'use strict';

// Which addresses Jamf Cloud sends from (service jamf_pro_cloud, outbound), so
// webhooks from anywhere else can be flagged or refused. Jamf publishes the
// list as JSON and says it can change at any time, so it is fetched once a day
// and kept in <dataDir>/jamf-ips.json; a copy bundled with MDMLens
// (jamf-ips.default.json) is used until the first fetch succeeds.
//
//   create({ dataDir, region?, fetchText?, now?, log? }) →
//     check(ip)   → true (a Jamf Cloud address), false (not one), null (no list for this region)
//     refresh()   → Promise<{ changed, added, removed }>; never throws
//     info()      → { region, regions, publishDate, fetchedAt, count, prefixes, changedAt, lastChange, lastError }
//     setRegion(region)
//
// region: one of the list's region names (us-all-regions, eu-central-1, …) or
// 'any' for every region at once.

const fs = require('fs');
const path = require('path');
const https = require('https');
const net = require('net');

const URL_DEFAULT = 'https://engineering.jamf.com/tc-docs-public-ip-lists/public-ips.json';
const SERVICE = 'jamf_pro_cloud';
const MAX_BYTES = 2 * 1024 * 1024;
const FILE = 'jamf-ips.json';
const DEFAULT = require('./jamf-ips.default.json');

function httpsText(url, { timeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { timeout: timeoutMs, headers: { 'User-Agent': 'MDMLens', Accept: 'application/json' } }, res => {
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`HTTP ${res.statusCode}`)); }
      let size = 0;
      const chunks = [];
      res.on('data', c => {
        size += c.length;
        if (size > MAX_BYTES) { req.destroy(new Error('The list is larger than expected')); return; }
        chunks.push(c);
      });
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('No answer in time')));
    req.on('error', reject);
  });
}

function validPrefix(p) {
  if (typeof p !== 'string') return null;
  const [addr, bits] = p.trim().split('/');
  const fam = net.isIP(addr);
  if (!fam) return null;
  const max = fam === 4 ? 32 : 128;
  const n = bits === undefined ? max : Number(bits);
  if (!Number.isInteger(n) || n < 0 || n > max) return null;
  return { addr, bits: n, type: fam === 4 ? 'ipv4' : 'ipv6', text: `${addr}/${n}` };
}

/** Jamf's public-ips.json → { publishDate, regions: { region: [prefix, …] } } (jamf_pro_cloud, outbound only). */
function readJamfList(text) {
  const doc = JSON.parse(text);
  if (!doc || !Array.isArray(doc.public_ips)) throw new Error('Not the Jamf address list: public_ips is missing');
  const regions = {};
  for (const e of doc.public_ips) {
    if (!e || e.service !== SERVICE || e.traffic !== 'outbound' || typeof e.region !== 'string' || !Array.isArray(e.ip_prefixes)) continue;
    const list = e.ip_prefixes.map(validPrefix).filter(Boolean).map(p => p.text);
    if (list.length) regions[e.region] = [...new Set([...(regions[e.region] || []), ...list])];
  }
  if (!Object.keys(regions).length) throw new Error(`The Jamf address list has no ${SERVICE} outbound addresses`);
  return { publishDate: typeof doc.publish_date === 'string' ? doc.publish_date : null, regions };
}

function create({ dataDir, region = 'us-all-regions', url = URL_DEFAULT, fetchText = httpsText, now = () => Date.now(), log = console } = {}) {
  const file = path.join(dataDir, FILE);
  let state = { publishDate: DEFAULT.publishDate, regions: DEFAULT.regions, fetchedAt: null, changedAt: null, lastChange: null, lastError: null };
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (saved && saved.regions && typeof saved.regions === 'object') state = { ...state, ...saved };
  } catch { /* none yet: the bundled copy */ }
  let block = null;

  const prefixesFor = r => (r === 'any' ? [...new Set(Object.values(state.regions).flat())] : state.regions[r] || []);
  function rebuild() {
    const list = prefixesFor(region);
    if (!list.length) { block = null; return; }
    block = new net.BlockList();
    for (const p of list.map(validPrefix).filter(Boolean)) block.addSubnet(p.addr, p.bits, p.type);
  }
  rebuild();

  function check(ip) {
    if (!block || typeof ip !== 'string') return null;
    const v4 = ip.startsWith('::ffff:') && net.isIPv4(ip.slice(7)) ? ip.slice(7) : ip;   // IPv4 seen through an IPv6 socket
    const fam = net.isIP(v4);
    if (!fam) return false;
    return block.check(v4, fam === 4 ? 'ipv4' : 'ipv6');
  }

  function save() {
    try {
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (err) { log.warn(`[relay] Could not save ${FILE}: ${err.message}`); }
  }

  async function refresh() {
    try {
      const next = readJamfList(await fetchText(url));
      const before = new Set(prefixesFor(region));
      const prevRegions = state.regions;
      state = { ...state, ...next, fetchedAt: now(), lastError: null };
      const after = new Set(prefixesFor(region));
      const added = [...after].filter(x => !before.has(x)), removed = [...before].filter(x => !after.has(x));
      const changed = added.length > 0 || removed.length > 0;
      if (changed) {
        state.changedAt = now();
        state.lastChange = { added, removed, region };
        log.log(`[relay] Jamf Cloud's address list for ${region} changed: ${added.length} added, ${removed.length} removed. Update the Cloudflare rule to match.`);
      }
      if (prevRegions !== state.regions) rebuild();
      save();
      return { changed, added, removed };
    } catch (err) {
      state.lastError = { at: now(), message: err.message };
      save();
      log.warn(`[relay] Could not fetch Jamf Cloud's address list: ${err.message}`);
      return { changed: false, added: [], removed: [], error: err.message };
    }
  }

  function setRegion(r) {
    if (r !== 'any' && !Object.hasOwn(state.regions, r)) throw new Error(`Unknown region ${r}`);
    region = r;
    rebuild();
  }

  const info = () => ({
    region, regions: Object.keys(state.regions).sort(), publishDate: state.publishDate, fetchedAt: state.fetchedAt,
    prefixes: prefixesFor(region), count: prefixesFor(region).length, changedAt: state.changedAt, lastChange: state.lastChange, lastError: state.lastError,
  });

  return { check, refresh, info, setRegion };
}

module.exports = { create, readJamfList, URL_DEFAULT };
