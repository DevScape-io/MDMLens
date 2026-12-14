/* Shared fleet-data logic — pure functions over the device lists.
   Loaded by the dashboard page (as a plain script: every function below is a
   global) and by the server-side report builder (via require). Keep it free of
   DOM, `state` and Node APIs so both sides compute the same numbers. */

function countField(items, field, transformFn) {
  const map = {};
  items.forEach(item => {
    const raw = (String(item[field] || '')).trim() || 'Unknown';
    const v   = transformFn ? (transformFn(raw) || 'Unknown') : raw;
    map[v] = (map[v] || 0) + 1;
  });
  return Object.entries(map)
    .map(([value, count]) => ({ value, count, pct: items.length ? count / items.length * 100 : 0 }))
    .sort((a, b) => b.count - a.count);
}

/* Strip Jamf's marketing-spec parens/brackets/year/size noise off a hardware
   model string and append the chip generation when we can detect it. So:
     "MacBook Pro (16-inch, Nov 2023) [M3 Max]"   → "MacBook Pro M3 Max"
     "MacBook Pro (14-inch, M2 Max, 2023)"         → "MacBook Pro M2 Max"
     "MacBook Air (M2, 2022)"                      → "MacBook Air M2"
     "MacBook Pro (16-inch, 2018)"                 → "MacBook Pro Intel"
     "MacBook Pro (16-inch, 2021)"                 → "MacBook Pro"   (chip not in
       the model string — leave as base family rather than guess Pro/Max). */
function extractComputerFamily(model) {
  if (!model || model === 'Unknown') return 'Unknown';
  const base = model
    .replace(/\s*\(.*?\)\s*/g, ' ')
    .replace(/\s*\[.*?\]\s*/g, ' ')
    .replace(/\s+\d+\.?\d*-inch\b/gi, '')
    .replace(/\b20\d{2}\b/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (/\b(M\d+(?:\s+(?:Pro|Max|Ultra))?|Intel)\b/i.test(base)) return base;
  const m = model.match(/\bM(\d+)(?:\s+(Pro|Max|Ultra))?\b/i);
  if (m) return `${base} ${m[2] ? `M${m[1]} ${m[2]}` : `M${m[1]}`}`;
  const intel = model.match(/\bIntel(?:\s+i[3579])?\b/i);
  if (intel) return `${base} ${intel[0]}`;
  const year = model.match(/\b(20\d{2})\b/);
  if (year && parseInt(year[1], 10) < 2020) return `${base} Intel`;   // pre-2020 Macs were Intel
  return base;
}

/* Highest OS each device family is expected to support. */
function maxOSFor(family, kind) {
  if (!family || family === 'Unknown') return null;
  if (kind === 'computer') return /intel/i.test(family) ? 'macOS 14 Sonoma' : 'macOS 26';
  if (kind === 'mobile') return maxMobileOSFor(family);
  return null;
}

/* Per-family iOS/iPadOS ceiling. Uses generation number when Jamf includes
   it, falls back to the chip name (A16, M4, etc.). Conservative on bare
   "iPad Air" / "iPad mini" / "iPad Pro" — those are the original-generation
   model strings, which sit on old A-series chips and old OS ceilings. */
function maxMobileOSFor(family) {
  const f = family.toLowerCase();
  if (/apple\s*tv/.test(f))    return null;          // model strings don't say enough to cap an Apple TV
  if (/ipod\s*touch/.test(f))  return 'iOS 15';
  if (/iphone/.test(f)) {
    if (/iphone\s*se\s*(?:\(?(?:2nd|3rd|[23])\)?)/.test(f)) return 'iOS 26';
    if (/iphone\s*(?:6|6s|7|se)\b/.test(f))   return 'iOS 15';
    if (/iphone\s*(?:8|x)\b/.test(f))         return 'iOS 16';
    if (/iphone\s*(?:xs|xr|11)\b/.test(f))    return 'iOS 18';
    return 'iOS 26';
  }
  if (!/ipad/.test(f)) return null;
  const gm  = f.match(/(\d+)(?:st|nd|rd|th)?\s*gen/);
  const gen = gm ? parseInt(gm[1], 10) : null;
  const hasAppleSiliconChip = /\b(?:a1[5-9]|a[2-9]\d|m\d+)\b/.test(f);
  if (/ipad\s*mini/.test(f)) {
    if (gen !== null) return gen <= 4 ? 'iPadOS 15' : (gen === 5 ? 'iPadOS 17' : 'iPadOS 26');
    return hasAppleSiliconChip ? 'iPadOS 26' : 'iPadOS 15';
  }
  if (/ipad\s*air/.test(f)) {
    if (gen !== null) return gen <= 2 ? 'iPadOS 15' : (gen === 3 ? 'iPadOS 17' : 'iPadOS 26');
    return hasAppleSiliconChip ? 'iPadOS 26' : 'iPadOS 12';
  }
  if (/ipad\s*pro/.test(f)) {
    if (gen !== null) return gen <= 2 ? 'iPadOS 16' : (gen <= 4 ? 'iPadOS 18' : 'iPadOS 26');
    return hasAppleSiliconChip ? 'iPadOS 26' : 'iPadOS 16';
  }
  if (gen !== null) return gen <= 5 ? 'iPadOS 16' : (gen <= 7 ? 'iPadOS 17' : (gen <= 9 ? 'iPadOS 18' : 'iPadOS 26'));
  return 'iPadOS 26';
}

/* Rebuild the mobile family so iPad generations and chip names survive:
     "iPad Pro (12.9-inch) (5th generation)" → "iPad Pro 5th generation"
     "iPad Air 13-inch (M4) Wifi"            → "iPad Air M4" */
function extractMobileFamily(model) {
  if (!model || model === 'Unknown') return 'Unknown';
  let m = model;
  m = m.replace(/\s*\d+\.?\d*\s*[- ]?inch\s*/gi, ' ');
  m = m.replace(/\(\s*(?:wi-?fi|cellular|gps)(?:\s*\+\s*(?:wi-?fi|cellular|gps))*\s*\)/gi, ' ');
  m = m.replace(/\b(?:wi-?fi|cellular|gps)\b/gi, ' ');
  m = m.replace(/[()]/g, ' ');
  m = m.replace(/\s+(?:Plus|Max)\b/gi, ' ');
  m = m.replace(/\s+/g, ' ').trim();
  return m || model;
}

function getMacMajor(v) {
  if (!v || v === 'Unknown') return 'Unknown';
  const p = v.split('.');
  return p[0] === '10' ? `${p[0]}.${p[1] || '0'}` : p[0];
}
function getIOSMajor(v) {
  if (!v || v === 'Unknown') return 'Unknown';
  return v.split('.')[0];
}

/* Apple jumped version numbers in 2025 (macOS 15 → 26, iOS 18 → 26). These
   map a major version to its position in the release sequence so "one major
   behind" is computed correctly across the jump. −1 = unknown. */
function macOrd(major) {
  const s = String(major || '');
  if (s.startsWith('10.')) return 10 + (parseInt(s.split('.')[1], 10) || 0) / 100;
  const n = parseInt(s, 10);
  if (isNaN(n)) return -1;
  return n >= 26 ? n - 10 : n;
}
function iosOrd(major) {
  const n = parseInt(String(major || ''), 10);
  if (isNaN(n)) return -1;
  return n >= 26 ? n - 7 : n;
}

/* Collapse trailing-zero version segments: "26.5.0" → "26.5", "26.0" → "26".
   Apple reports the same release as either form; bucketing them separately
   undercounts the headline version vs Jamf's UI. */
function normalizeVersion(v) {
  if (!v) return v;
  const parts = String(v).trim().split('.');
  while (parts.length > 1 && parts[parts.length - 1] === '0') parts.pop();
  return parts.join('.');
}

/* Compare two version strings ("2.4.1" vs "2.4.10"). 1 if a > b, −1 if a < b. */
function compareVersions(a, b) {
  const pa = String(a).split('.').map(n => parseInt(n, 10) || 0);
  const pb = String(b).split('.').map(n => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const av = pa[i] ?? 0, bv = pb[i] ?? 0;
    if (av > bv) return 1;
    if (av < bv) return -1;
  }
  return 0;
}

/* Count devices per exact OS version, newest first, and work out which major
   is the newest one present in the list ("latest major"). A row's `latest`
   flag means "meets the patching target": the newest major by default, or
   whatever `target` (see osTarget) says. */
function versionStats(list, field, kind, target) {
  const majorOf = kind === 'mac' ? getMacMajor : getIOSMajor;
  const ord     = kind === 'mac' ? macOrd : iosOrd;
  const counts = new Map();
  let latestOrd = -1, latestMajor = null;
  list.forEach(d => {
    const v = normalizeVersion(String(d[field] || '').trim()) || 'Unknown';
    counts.set(v, (counts.get(v) || 0) + 1);
    if (v !== 'Unknown') {
      const m = majorOf(v), o = ord(m);
      if (o > latestOrd) { latestOrd = o; latestMajor = m; }
    }
  });
  const all = [...counts].map(([label, count]) => ({
    label, count,
    latest: label !== 'Unknown' && (target ? target.meets(label) : latestOrd >= 0 && ord(majorOf(label)) === latestOrd),
  })).sort((a, b) => (a.label === 'Unknown' ? 1 : (b.label === 'Unknown' ? -1 : compareVersions(b.label, a.label))));
  const onLatest = all.reduce((n, r) => n + (r.latest ? r.count : 0), 0);
  return { all, latestMajor, latestOrd, onLatest, total: list.length, target: target || null };
}

/* ── Patching policy ───────────────────────────────────────── */
/* Not every organization moves to the newest OS straight away, so what counts
   as "patched" is a setting. Per platform (`mac`, `ios`) the rule is one of:
     { mode: 'latest' }                    the newest major in the fleet (default)
     { mode: 'previous' }                  that major or the one before it (N-1)
     { mode: 'minimum', version: '15.6' }  this version or anything newer
   osTarget() turns a rule plus the fleet-wide versionStats into a target:
     label     "macOS 15 or newer"   — fits after "on …", "run …"
     describe  the rule in words, for settings and report footnotes
     meets(v)  does OS version v satisfy it? (unknown versions never do) */
const POLICY_MODES = ['latest', 'previous', 'minimum'];
const macMajorAt = ord => (ord >= 16 ? ord + 10 : (ord <= 10 ? '10.15' : ord));
const iosMajorAt = ord => (ord >= 19 ? ord + 7 : ord);
function osTarget(kind, stats, rule) {
  const mac = kind === 'mac';
  const majorOf = mac ? getMacMajor : getIOSMajor, ord = mac ? macOrd : iosOrd;
  const name = v => (mac ? `macOS ${v}` : `version ${v}`);
  const clean = v => normalizeVersion(String(v || '').trim());
  const ordOf = v => { const n = clean(v); return n ? ord(majorOf(n)) : -1; };
  const top = stats ? stats.latestOrd : -1, topMajor = stats ? stats.latestMajor : null;
  const min = rule && rule.mode === 'minimum' ? clean(rule.version) : '';
  if (min && /^\d+(\.\d+)*$/.test(min)) {
    return { mode: 'minimum', version: min, needOrd: ordOf(min), isDefault: false, label: `${name(min)} or newer`, describe: `${name(min)} or newer`,
      meets: v => { const n = clean(v); return /^\d/.test(n || '') && compareVersions(n, min) >= 0; } };
  }
  if (rule && rule.mode === 'previous') {
    const prev = top >= 1 ? (mac ? macMajorAt : iosMajorAt)(Math.floor(top) - 1) : null;
    return { mode: 'previous', needOrd: top >= 1 ? Math.floor(top) - 1 : -1, isDefault: false,
      label: prev ? `${name(prev)} or newer` : 'one of the two newest major versions',
      describe: `the newest major version or the one before it${prev ? ` (${name(prev)} or newer)` : ''}`,
      meets: v => { const o = ordOf(v); return top >= 0 && o >= 0 && o >= Math.floor(top) - 1; } };
  }
  return { mode: 'latest', needOrd: top, isDefault: true,
    label: topMajor ? name(topMajor) : (mac ? 'the latest macOS' : 'the latest version'),
    describe: `the newest major version${topMajor ? ` (${name(topMajor)})` : ''}`,
    meets: v => top >= 0 && ordOf(v) === top };
}
// Fleet-wide version stats for both platforms, each carrying its policy target.
function fleetTargets(computers, mobile, policy) {
  const mac = versionStats(computers || [], 'operatingSystemVersion', 'mac');
  const ios = versionStats(mobile || [], 'osVersion', 'ios');
  mac.target = osTarget('mac', mac, policy && policy.mac);
  ios.target = osTarget('ios', ios, policy && policy.ios);
  return { mac, ios };
}
function meetsMacTarget(c, L) { return (L.mac.target || (L.mac.target = osTarget('mac', L.mac))).meets(c.operatingSystemVersion); }
function meetsIOSTarget(d, L) { return (L.ios.target || (L.ios.target = osTarget('ios', L.ios))).meets(d.osVersion); }
/* Can this hardware run an OS that meets the target? A device already meeting it
   can; otherwise the model's OS ceiling decides. Hardware nothing is known about
   is taken as able to, so only models known to be capped are set apart. */
function canMeetTarget(model, kind, target, version) {
  if (target.meets(version)) return true;
  const cap = osCeilingForModel(model || '', kind);
  const m = cap && /(\d+(?:\.\d+)*)/.exec(cap);
  if (!m || !(target.needOrd >= 0)) return true;
  const o = kind === 'computer' ? macOrd(getMacMajor(m[1])) : iosOrd(getIOSMajor(m[1]));
  return o < 0 || o >= target.needOrd;
}
function macCanMeetTarget(c, L) { return canMeetTarget(c.hardwareModel || c.model, 'computer', L.mac.target || (L.mac.target = osTarget('mac', L.mac)), c.operatingSystemVersion); }
function iosCanMeetTarget(d, L) { return canMeetTarget(d.model, 'mobile', L.ios.target || (L.ios.target = osTarget('ios', L.ios)), d.osVersion); }
/* Replacement planning: the devices whose hardware cannot run an OS that meets the
   patching target, so no update will ever bring them into line. One entry each:
   { d, mac, model, family, type, cap } — cap is the newest OS the model can run
   ("macOS 13 Ventura"). The complement of macCanMeetTarget / iosCanMeetTarget. */
function replacementList(computers, mobile, L) {
  const out = [];
  for (const c of computers || []) {
    if (macCanMeetTarget(c, L)) continue;
    const model = String(c.hardwareModel || c.model || '').trim();
    out.push({ d: c, mac: true, model: model || 'Unknown model', family: extractComputerFamily(model), type: computerKind(c) === 'Mac laptops' ? 'Mac laptop' : 'Mac desktop', cap: osCeilingForModel(model, 'computer') || '' });
  }
  for (const d of mobile || []) {
    if (iosCanMeetTarget(d, L)) continue;
    const model = String(d.model || '').trim();
    out.push({ d, mac: false, model: model || 'Unknown model', family: extractMobileFamily(model), type: mobileType(d), cap: osCeilingForModel(model, 'mobile') || '' });
  }
  return out;
}
function isBehind(d, L) {
  const o = iosOrd(getIOSMajor(normalizeVersion(d.osVersion)));
  return o >= 0 && L.ios.latestOrd >= 0 && o <= L.ios.latestOrd - 2;
}

function mobileType(d) {
  const m = String(d.model || '').toLowerCase();
  if (/ipad/.test(m)) return 'iPad';
  if (/iphone/.test(m)) return 'iPhone';
  if (/apple\s*tv/.test(m)) return 'Apple TV';
  if (/ipod/.test(m)) return 'iPod touch';
  const t = String(d.deviceType || '').toLowerCase();
  if (t === 'ipados') return 'iPad';
  if (t === 'tvos') return 'Apple TV';
  if (t === 'ios') return 'iPhone';
  return 'Other';
}
function osLabel(d) {
  if (isComputer(d)) return d.operatingSystemVersion ? `macOS ${d.operatingSystemVersion}` : '—';
  if (!d.osVersion) return '—';
  const t = mobileType(d);
  const name = t === 'iPad' ? 'iPadOS' : (t === 'Apple TV' ? 'tvOS' : 'iOS');
  return `${name} ${d.osVersion}`;
}

// 'ok' = escrowed, 'warn' = not escrowed, 'unknown', or null for unmanaged Macs.
function tokenState(c) {
  if (!c.mdmManaged) return null;
  const s = String(c.bootstrapTokenEscrowedStatus || '').toUpperCase();
  if (s === 'ESCROWED') return 'ok';
  if (s === 'NOT_ESCROWED') return 'warn';
  return 'unknown';
}

/* ── Sites ─────────────────────────────────────────────────── */
function siteKey(d) {
  const k = String(d.siteId ?? '-1');
  return (k === '' || k === '0' || k === 'null' || k === 'undefined') ? '-1' : k;
}
function bySite(list, key) {
  if (!list) return [];
  return key === 'all' ? list : list.filter(d => siteKey(d) === key);
}

/* ── Tracked apps ──────────────────────────────────────────── */
// Apps are only reported by managed iPads/iPhones, so that's the scope.
/* A tracked app is for mobile devices (the default) or for Macs (spec.platform 'mac').
   Every function below takes the list of the app's own platform: appDevices picks it. */
const isComputer = d => !!d && 'mdmManaged' in d;
function appPlatform(spec) { return spec && spec.platform === 'mac' ? 'mac' : 'mobile'; }
function appDevices(spec, computers, mobile) { return appPlatform(spec) === 'mac' ? (computers || []) : (mobile || []); }
// The devices that could report a tracked app: managed Macs, or managed mobile devices but Apple TVs.
function appScope(devices) {
  return devices.filter(d => (isComputer(d) ? d.mdmManaged : d.managed && mobileType(d) !== 'Apple TV'));
}
function scopeNoun(scope) {
  if (scope.length && scope.every(isComputer)) return 'Macs';
  const types = new Set(scope.map(mobileType));
  if (types.size === 1 && types.has('iPad')) return 'iPads';
  if (types.size === 1 && types.has('iPhone')) return 'iPhones';
  return 'devices';
}
function appHit(d, bundleId) {
  const apps = Array.isArray(d.applications) ? d.applications : [];
  return apps.find(a => (a?.bundleId || '').toLowerCase() === bundleId) || null;
}
// An app can be limited to some sites (spec.sites = site keys); none means every site.
function appApplies(spec, d) {
  return !Array.isArray(spec.sites) || !spec.sites.length || spec.sites.includes(siteKey(d));
}
/* Patching, not coverage: an app isn't expected on every device, so only the
   devices that HAVE it count. The target is the app's own `targetVersion` when
   the admin set one, otherwise the highest version installed anywhere in
   `fleet` (default: `devices`), so filtering to one site doesn't lower the
   bar. A device is patched when its version is the target or newer. */
function appStats(spec, devices, fleet) {
  const id = spec.bundleId.toLowerCase();
  const installs = list => appScope(list || []).filter(d => appApplies(spec, d)).reduce((out, d) => {
    const hit = appHit(d, id);
    if (hit) out.push({ device: d, version: String(hit.version || hit.short_version || 'Unknown') });
    return out;
  }, []);
  const rows = installs(devices);
  let highest = null;
  (fleet && fleet !== devices ? installs(fleet) : rows).forEach(({ version: v }) => {
    if (v !== 'Unknown' && (highest === null || compareVersions(v, highest) > 0)) highest = v;
  });
  const set = /^\d+(\.\d+)*$/.test(String(spec.targetVersion || '')) ? String(spec.targetVersion) : null;
  const target = set || highest;
  const isLatest = v => target !== null && v !== 'Unknown' && compareVersions(v, target) >= 0;
  const versions = new Map();
  rows.forEach(r => versions.set(r.version, (versions.get(r.version) || 0) + 1));
  const versionRows = [...versions].map(([label, count]) => ({ label, count, latest: isLatest(label) }))
    .sort((a, b) => (a.label === 'Unknown' ? 1 : (b.label === 'Unknown' ? -1 : compareVersions(b.label, a.label))));
  return {
    name: spec.name, bundleId: id, sites: Array.isArray(spec.sites) && spec.sites.length ? spec.sites : null,
    platform: appPlatform(spec),              // so a stats object can stand in for its spec here too
    devices: rows, installed: rows.length, highest,
    target, targetSet: !!set,                 // targetSet: an admin chose it (else it's the newest seen)
    targetVersion: set,                       // so a stats object can stand in for its spec
    targetLabel: set ? `${set} or newer` : (highest || 'the latest version'),
    latestCount: rows.filter(r => isLatest(r.version)).length,
    // Installed, but older than the target (unknown versions can't be judged).
    outdated: rows.filter(r => target !== null && r.version !== 'Unknown' && compareVersions(r.version, target) < 0),
    versionRows,
  };
}

/* ── Compliance requirements ───────────────────────────────── */
/* What every managed Mac, or every managed iPhone and iPad, at a requirement's
   sites must have (Settings → Compliance baseline; checked on the
   server by lib/requirements.js). Unlike a tracked app, a requirement is
   expected on every device it applies to, so "not installed" counts against it.
     kind 'app'        installed (bundleId), at minVersion or newer when set, and
                       when `check` is set an extension attribute says it is running
     kind 'profile'    a configuration profile is installed, matched by identifier or name
     kind 'attribute'  an extension attribute has the value asked for
   A device record carries what the requirements need: `applications` (null when
   Jamf Pro's installed-apps section could not be read), `profiles` and
   `attributes` (missing when not read). A result is 'met', 'failed' or 'unknown'
   (the inventory doesn't say). Shares are of the devices that can be judged. */
const REQ_MATCH_WORDS = { is: 'is', contains: 'contains', any: 'has a value' };
function reqPlatform(r) { return r && r.platform === 'mac' ? 'mac' : 'mobile'; }
function reqDevices(r, computers, mobile) { return reqPlatform(r) === 'mac' ? (computers || []) : (mobile || []); }
const reqApplies = appApplies;
// "Falcon status is “Running”" · "Asset tag has a value"
function checkWords(check) {
  if (!check) return '';
  return check.match === 'any' ? `${check.attribute} has a value` : `${check.attribute} ${REQ_MATCH_WORDS[check.match] || 'is'} “${check.value}”`;
}
// What a requirement asks for, in one line.
function reqDescribe(r) {
  if (r.kind === 'profile') return `Configuration profile ${r.profile} installed`;
  if (r.kind === 'attribute') return `Extension attribute: ${checkWords(r.check)}`;
  return `${r.bundleId} installed${r.minVersion ? `, version ${r.minVersion} or newer` : ''}${r.check ? `, and ${checkWords(r.check)}` : ''}`;
}
// Short words for the kind, for a column.
function reqKindWord(r) {
  if (r.kind === 'profile') return 'Configuration profile';
  if (r.kind === 'attribute') return 'Extension attribute';
  return r.check ? 'App, installed and running' : 'App installed';
}
// An attribute's value on a device: text ('' = none), or null when attributes weren't read.
function reqAttribute(d, name) {
  if (!d.attributes || typeof d.attributes !== 'object') return null;
  const v = d.attributes[String(name || '').toLowerCase()];
  return v === undefined || v === null ? '' : String(v);
}
function checkPasses(check, value) {
  const v = String(value || '').trim().toLowerCase(), want = String(check.value || '').trim().toLowerCase();
  if (check.match === 'any') return v !== '';
  if (check.match === 'contains') return v.includes(want);
  return v === want;
}
function checkResult(check, d, lead) {
  const v = reqAttribute(d, check.attribute);
  if (v === null) return { state: 'unknown', reason: 'Extension attributes were not read from Jamf Pro' };
  if (checkPasses(check, v)) return { state: 'met', reason: `${lead}${check.attribute}: ${v}` };
  const why = v ? `${check.attribute} is “${v}”` : `${check.attribute} has no value`;
  return { state: 'failed', reason: `${lead}${why}`, why };
}
/** One requirement on one device → { state: 'met' | 'failed' | 'unknown', reason, why }.
    reason says it for this device; why (failed only) is the same without the
    installed version, so devices failing the same way can be grouped. */
function reqResult(r, d) {
  if (r.kind === 'profile') {
    if (!Array.isArray(d.profiles)) return { state: 'unknown', reason: 'Configuration profiles were not read from Jamf Pro' };
    const want = String(r.profile || '').toLowerCase();
    const hit = d.profiles.find(p => String(p.identifier || '').toLowerCase() === want || String(p.name || '').toLowerCase() === want);
    return hit ? { state: 'met', reason: 'Installed' } : { state: 'failed', reason: 'Profile not installed', why: 'Profile not installed' };
  }
  if (r.kind === 'attribute') return checkResult(r.check, d, '');
  if (!Array.isArray(d.applications)) return { state: 'unknown', reason: 'Installed apps were not read from Jamf Pro' };
  const hit = appHit(d, String(r.bundleId || '').toLowerCase());
  if (!hit) return { state: 'failed', reason: 'Not installed', why: 'Not installed' };
  const version = String(hit.version || hit.short_version || '');
  if (r.minVersion) {
    if (!version || !/\d/.test(version)) return { state: 'unknown', reason: 'Installed; the version is not reported' };
    if (compareVersions(version, r.minVersion) < 0) return { state: 'failed', reason: `Version ${version}; needs ${r.minVersion} or newer`, why: `Older than ${r.minVersion}` };
  }
  const lead = `Installed${version ? ` (${version})` : ''}`;
  if (!r.check) return { state: 'met', reason: lead };
  const c = checkResult(r.check, d, `${lead} · `);
  return c.state === 'failed' ? { ...c, why: `Installed, but ${c.why}` } : c;
}
/** One requirement across `devices` (its own platform's list): the managed devices
    at its sites, and how each fares. */
function reqStats(r, devices) {
  const rows = appScope(devices || []).filter(d => reqApplies(r, d)).map(d => ({ device: d, ...reqResult(r, d) }));
  const met = rows.filter(x => x.state === 'met').length;
  const failed = rows.filter(x => x.state === 'failed'), unknown = rows.filter(x => x.state === 'unknown');
  return {
    id: r.id, name: r.name, platform: reqPlatform(r), kind: r.kind, sites: Array.isArray(r.sites) && r.sites.length ? r.sites : null,
    describe: reqDescribe(r), kindWord: reqKindWord(r),
    rows, applies: rows.length, met, failed, unknown, judged: met + failed.length,
  };
}
/** Every requirement that applies to one device → { results: [{ req, state, reason }], state }.
    state: 'failing' (one or more not met), 'unknown' (none failed, some can't be judged),
    'compliant', or 'none' (no requirement applies). */
function deviceCompliance(d, requirements) {
  const p = isComputer(d) ? 'mac' : 'mobile';
  const results = (requirements || []).filter(r => reqPlatform(r) === p && reqApplies(r, d)).map(r => ({ req: r, ...reqResult(r, d) }));
  const state = !results.length ? 'none' : results.some(x => x.state === 'failed') ? 'failing' : results.some(x => x.state === 'unknown') ? 'unknown' : 'compliant';
  return { results, state };
}
/** The managed devices that at least one requirement applies to, each with its
    results. platform: 'all' (default), 'mac' or 'mobile'. */
function complianceRows(requirements, computers, mobile, platform) {
  const out = [];
  const add = (list, p) => {
    const rs = (requirements || []).filter(r => reqPlatform(r) === p);
    if (!rs.length) return;
    appScope(list || []).forEach(d => {
      const c = deviceCompliance(d, rs);
      if (c.results.length) out.push({ device: d, platform: p, results: c.results, state: c.state, failed: c.results.filter(x => x.state === 'failed') });
    });
  };
  if (platform !== 'mobile') add(computers, 'mac');
  if (platform !== 'mac') add(mobile, 'mobile');
  return out;
}
/** Counts over complianceRows: devices, compliant, failing, unknown, judged (compliant + failing). */
function complianceCounts(rows) {
  const n = s => rows.filter(x => x.state === s).length;
  const compliant = n('compliant'), failing = n('failing');
  return { devices: rows.length, compliant, failing, unknown: n('unknown'), judged: compliant + failing };
}

/* ── Stale devices ─────────────────────────────────────────── */
// When a device last talked to Jamf: a Mac's check-in, a mobile device's inventory update.
function lastSeen(d) { return parseFleetDate(d.lastContactTime || d.lastInventory); }
function daysSinceSeen(d, now) {
  const t = lastSeen(d);
  return t ? Math.floor(((now ? +now : Date.now()) - t) / 86400000) : null;
}
// Not seen for `days` or more. A device with no date at all can't be judged, so it isn't flagged.
function isStale(d, days, now) {
  const n = daysSinceSeen(d, now);
  return n !== null && n >= days;
}
// Seen in the last `days` days, the other side of isStale: a device with no date is kept.
function seenWithin(d, days, now) { return !isStale(d, days, now); }
// The "count only devices seen in the last N days" setting, or a ?seen= in an address: 1–3650, else none (null).
function seenLimit(v) { const n = Number(v); return v !== null && v !== '' && Number.isInteger(n) && n >= 1 && n <= 3650 ? n : null; }

function parseFleetDate(v) {
  if (!v) return null;
  const t = new Date(typeof v === 'string' ? v.replace(/([+-]\d{2})(\d{2})$/, '$1:$2') : v);
  return !isNaN(t) && t.getFullYear() > 2000 ? t : null;
}

/* ── Product database ──────────────────────────────────────── */
/* A table of Apple products (release date, newest OS supported, whether it
   runs the current OS) maintained OUTSIDE this code: the bundled copy is
   shared/apple-products.json and the server can be pointed at a newer one
   (see server.js, productDb). When a Jamf model name matches a row, the row
   wins over the hand-written rules further down (modelYear, maxOSFor). */
let PRODUCTS = [];
const productCache = new Map();

const PRODUCT_FAMILIES = ['ipad mini', 'ipad air', 'ipad pro', 'ipad', 'iphone', 'ipod touch', 'apple tv 4k', 'apple tv hd', 'apple tv',
  'macbook air', 'macbook pro', 'macbook neo', 'macbook', 'mac mini', 'mac studio', 'mac pro', 'imac pro', 'imac'];
const flatName = t => ' ' + String(t || '').toLowerCase().replace(/[()\[\],]/g, ' ').replace(/\s+/g, ' ').trim() + ' ';
const familyIn = t => { const f = flatName(t); return PRODUCT_FAMILIES.find(k => f.includes(' ' + k + ' ')) || null; };

// The distinguishing marks in a model name: generation, chip, year, screen size.
function modelMarks(text, chipText) {
  const t = String(text || '').toLowerCase();
  const gens = [];
  for (const m of t.matchAll(/(?:(\d+(?:\.\d+)?)-inch\)?\s*)?\(?(\d+)(?:st|nd|rd|th)\s*gen/g)) gens.push({ size: m[1] ? parseFloat(m[1]) : null, gen: parseInt(m[2], 10) });
  const tail = t.match(/^ipad(?: mini| air)? (\d)\b(?!\d|\.|-| ?(?:st|nd|rd|th))/);     // "iPad 2", "iPad mini 4"
  if (tail && !gens.length) gens.push({ size: null, gen: parseInt(tail[1], 10) });
  const chips = new Set();
  const chipSrc = /intel/i.test(chipText || '') || /intel/.test(t) ? '' : `${t} ${String(chipText || '').toLowerCase()}`;
  for (const m of chipSrc.matchAll(/\b([am]\d{1,2}[xz]?)(?:\s+(pro|max|ultra))?\b/g)) { chips.add(m[1]); if (m[2]) chips.add(`${m[1]} ${m[2]}`); }
  const years = [...t.matchAll(/\b(20[0-3]\d)\b/g)].map(m => parseInt(m[1], 10));
  const sizes = [];
  for (const m of t.matchAll(/(\d+(?:\.\d+)?)(?:\/(\d+(?:\.\d+)?))?-inch/g)) { sizes.push(parseFloat(m[1])); if (m[2]) sizes.push(parseFloat(m[2])); }
  return { gens, chips, years, sizes };
}

// "iPhone 14 / 14 Pro / 14 Pro Max" → ['14', '14 pro', '14 pro max']
const iphoneVariant = t => String(t || '').toLowerCase().replace(/\(.*?\)/g, ' ').replace(/\biphone\b/g, ' ').replace(/\s+/g, ' ').trim();

function setProductDb(rows) {
  productCache.clear();
  PRODUCTS = (Array.isArray(rows) ? rows : []).filter(r => r && r.product).map(r => {
    const segments = String(r.product).split(' / ');
    const families = new Set(segments.map(familyIn).filter(Boolean));
    const whole = familyIn(r.product);
    if (whole) families.add(whole);
    const marks = modelMarks(r.product, r.chip);
    const released = parseFleetDate(r.released);
    return {
      ...r, families, marks, releasedDate: released,
      years: marks.years.length ? marks.years : (released ? [released.getFullYear()] : []),
      variants: families.has('iphone') ? segments.map(iphoneVariant).filter(Boolean) : [],
      flat: flatName(r.product),
    };
  }).filter(r => r.families.size);
}

/* The database row for a Jamf model name (or a family name), or null. A match
   needs the same product family plus a generation, chip or year that agrees;
   a name that could be two rows goes to the older one. */
function findProduct(model) {
  const key = String(model || '');
  if (!key || !PRODUCTS.length) return null;
  if (productCache.has(key)) return productCache.get(key);
  const found = matchProduct(key);
  productCache.set(key, found);
  return found;
}

function matchProduct(model) {
  const family = familyIn(model);
  if (!family) return null;
  const cands = PRODUCTS.filter(r => r.families.has(family));
  if (!cands.length) return null;
  const flat = flatName(model);
  const exact = cands.find(r => r.flat === flat);
  if (exact) return exact;
  const m = modelMarks(model);
  const oldest = list => [...list].sort((a, b) => (a.releasedDate || 0) - (b.releasedDate || 0))[0] || null;

  if (family === 'iphone') {
    const v = iphoneVariant(model);
    if (/^se\b/.test(v)) return cands.find(r => r.variants.some(x => /^se\b/.test(x)) && r.marks.gens.some(g => m.gens.some(y => y.gen === g.gen))) || null;
    const same = cands.filter(r => r.variants.includes(v));
    if (same.length) return oldest(same);
    const num = v.match(/^(\d+)\b/);
    return num ? oldest(cands.filter(r => r.variants.some(x => new RegExp(`^${num[1]}(?: |$)`).test(x)))) : null;
  }

  const gen = m.gens[0] || null;
  const chipFull = [...m.chips].find(c => c.includes(' ')) || null;
  const chipBase = [...m.chips].find(c => !c.includes(' ')) || null;
  const year = m.years[0] || null, size = m.sizes[0] || null;
  if (!gen && !chipBase && !year) return cands.length === 1 ? cands[0] : null;

  let best = [], bestScore = 3;       // a match needs at least one firm agreement
  for (const r of cands) {
    let score = 0;
    if (gen) {
      const hit = r.marks.gens.some(g => g.gen === gen.gen && (g.size === null || gen.size === null || g.size === gen.size));
      if (hit) score += 6; else if (r.marks.gens.length || !chipBase) score -= 100;
    }
    if (chipBase) {
      if (chipFull && r.marks.chips.has(chipFull)) score += 6;
      else if (r.marks.chips.has(chipBase)) score += 4;
      else score -= 100;
    } else if (r.marks.chips.size && !gen && year && !r.years.includes(year)) score -= 100;
    if (year) score += r.years.includes(year) ? 4 : -3;
    if (size && r.marks.sizes.length) score += r.marks.sizes.includes(size) ? 1 : -1;
    if (score > bestScore) { best = [r]; bestScore = score; } else if (score === bestScore && best.length) best.push(r);
  }
  return oldest(best);
}

// From a database row: the newest OS a product supports when that is NOT the
// current one ("iPadOS 26"), null when it runs the current OS, undefined when
// the row doesn't say.
function productCeiling(p) {
  if (!p) return undefined;
  if (p.runsCurrentOS === 'Yes') return null;
  if (p.runsCurrentOS !== 'No') return undefined;
  const os = String(p.latestOS || '').split(/\s*[(;]/)[0].trim();
  return os && !/^n\/a$/i.test(os) ? os : undefined;
}

/* ── OS ceilings ───────────────────────────────────────────── */
/* The product database answers first. Behind it, maxOSFor() is a hand-kept
   table whose newest entry is version 26: it knows
   which OLD hardware is capped, not what Apple's newest release is. So only a
   ceiling below 26 is meaningful ("capped"); anything at the table's top is
   treated as able to run the current OS. */
const NEWEST_IN_CEILING_TABLE = 26;
function osCeiling(family, kind) {
  const known = productCeiling(findProduct(family));
  if (known !== undefined) return known;
  const max = maxOSFor(family, kind);
  if (!max) return null;
  const m = /(\d+)/.exec(max);
  if (!m || parseInt(m[1], 10) >= NEWEST_IN_CEILING_TABLE) return null;
  return max;
}
// Same, from the full model name as Jamf reports it (more for the database to go on).
function osCeilingForModel(model, kind) {
  const known = productCeiling(findProduct(model));
  if (known !== undefined) return known;
  return osCeiling(kind === 'computer' ? extractComputerFamily(model || '') : extractMobileFamily(model || ''), kind);
}

// Ceiling per model family, worked out from the devices themselves:
// Map(family → "iPadOS 26" | 'Varies' (members disagree) | null (runs current)).
function familyCeilings(list, kind) {
  const field = kind === 'computer' ? 'hardwareModel' : 'model';
  const familyOf = kind === 'computer' ? extractComputerFamily : extractMobileFamily;
  const seen = new Map();
  for (const d of list) {
    const raw = String(d[field] || '').trim() || 'Unknown';
    const fam = familyOf(raw) || 'Unknown';
    (seen.get(fam) || seen.set(fam, new Set()).get(fam)).add(osCeilingForModel(raw, kind));
  }
  const out = new Map();
  for (const [fam, caps] of seen) out.set(fam, caps.size === 1 ? [...caps][0] : 'Varies');
  return out;
}

/* ── Computers ─────────────────────────────────────────────── */
function computerKind(c) {
  return /book/i.test(String(c.hardwareModel || '')) ? 'Mac laptops' : 'Mac desktops';
}

// FileVault state of a computer from the cached inventory fields:
// 'encrypted' | 'encrypting' | 'off' | 'unknown' (Jamf reported nothing)
function fvState(c) {
  const part = String(c.fvPartitionState || '').toUpperCase();
  const os = String(c.fileVault2Status || '').toUpperCase();
  if (part === 'ENCRYPTING' || os === 'ENCRYPTING') return 'encrypting';
  if (part === 'ENCRYPTED' || os === 'ALL_ENCRYPTED' || os === 'BOOT_ENCRYPTED') return 'encrypted';
  if (part || os) return 'off';
  if (c.fvEnabled === true) return 'encrypted';
  if (c.fvEnabled === false) return 'off';
  return 'unknown';
}

// Personal recovery key as Jamf Pro reports it:
// 'escrowed' | 'invalid' | 'unknown' (not reported / not verified) | 'none'
function recoveryKeyState(c) {
  const s = String(c.recoveryKeyStatus || '').toUpperCase();
  if (s === 'VALID') return 'escrowed';
  if (s === 'INVALID') return 'invalid';
  if (!s || s === 'UNKNOWN') return 'unknown';
  return 'none';
}

/* ── Mac security settings ─────────────────────────────────── */
/* The settings Jamf Pro reports in a computer's security section, as
   'on' | 'off' | 'unknown' (not reported). Counted among managed Macs only. */
function sipState(c) {
  const s = String(c.sipStatus || '').toUpperCase();
  if (s === 'ENABLED') return 'on';
  if (s === 'DISABLED') return 'off';
  return 'unknown';                          // NOT_COLLECTED, NOT_AVAILABLE or missing
}
function gatekeeperState(c) {
  const s = String(c.gatekeeperStatus || '').toUpperCase();
  if (s === 'APP_STORE_AND_IDENTIFIED_DEVELOPERS' || s === 'APP_STORE') return 'on';
  if (s === 'DISABLED') return 'off';
  return 'unknown';
}
function firewallState(c) {
  return c.firewallEnabled === true ? 'on' : c.firewallEnabled === false ? 'off' : 'unknown';
}
// XProtect definitions behind the newest Apple has published (from the security feed);
// null when either version is unknown.
function xprotectBehind(c) {
  const latest = SECURITY && SECURITY.xprotect && Number(SECURITY.xprotect.version);
  const have = Number(c.xprotectVersion);
  if (!latest || !c.xprotectVersion || !Number.isFinite(have)) return null;
  return have < latest;
}

/* ── Free space ────────────────────────────────────────────── */
/* An OS update needs room to download and unpack: below this much free space
   (in GB) a managed device is listed as low on space. */
const LOW_DISK_GB = { mac: 20, mobile: 5 };
// Free space in GB, or null when Jamf Pro did not report it.
function freeGb(d) {
  const n = d.freeMb;
  return n === null || n === undefined || !Number.isFinite(Number(n)) ? null : Number(n) / 1024;
}
function lowOnSpace(d) {
  const mac = isComputer(d);
  if (!(mac ? d.mdmManaged : d.managed)) return false;
  const gb = freeGb(d);
  return gb !== null && gb < LOW_DISK_GB[mac ? 'mac' : 'mobile'];
}

/* ── Apple security releases ───────────────────────────────── */
/* The feed (see lib/apple-security.js): { fetchedAt, mac, ios, xprotect }, each
   platform { lines: [{ major, name, releases: [{ v, date, exploited, cves, url }] }] },
   newest first. The server and the page hand it in once with setSecurityFeed;
   until then the functions below answer null and the alerts count nothing. */
let SECURITY = null, exposureMemo = new Map();
function setSecurityFeed(doc) {
  SECURITY = doc && doc.mac && doc.ios && Array.isArray(doc.mac.lines) && Array.isArray(doc.ios.lines) ? doc : null;
  exposureMemo = new Map();
}
function securityFeed() { return SECURITY; }
/* An OS line Apple has stopped patching: its newest security release came out
   more than this many days before the newest release of any line. */
const LINE_ENDED_DAYS = 90;
// 'mac' for computers, 'ios' for iPhones, iPads and iPod touch; null for Apple TVs and the rest.
function exposurePlatform(d) {
  if (isComputer(d)) return 'mac';
  const t = mobileType(d);
  return t === 'iPhone' || t === 'iPad' || t === 'iPod touch' ? 'ios' : null;
}
function lineEnded(feed, line) {
  const newest = feed.lines.reduce((m, l) => (l.releases[0] && l.releases[0].date > m ? l.releases[0].date : m), '');
  const own = line.releases[0] ? line.releases[0].date : '';
  return !!own && (Date.parse(newest) - Date.parse(own)) / 86400000 > LINE_ENDED_DAYS;
}
function exposureOf(p, raw) {
  const feed = SECURITY[p];
  const v = normalizeVersion(String(raw || '').replace(/\s*\([a-z]\)\s*$/i, '').trim());
  if (!v || !/^\d+(\.\d+)*$/.test(v)) return { state: 'unknown' };
  const major = p === 'mac' ? getMacMajor(v) : getIOSMajor(v), ord = p === 'mac' ? macOrd : iosOrd;
  const line = feed.lines.find(l => l.major === major);
  const newestLine = feed.lines.reduce((best, l) => (!best || ord(l.major) > ord(best.major) ? l : best), null);
  if (!line) {
    const oldest = Math.min(...feed.lines.map(l => ord(l.major)));
    return ord(major) >= 0 && ord(major) < oldest
      ? { state: 'ended', line: major, since: null, latest: newestLine ? newestLine.releases[0].v : null }
      : { state: 'unknown' };
  }
  const missing = line.releases.filter(r => compareVersions(r.v, v) > 0);
  const exploited = [...new Set(missing.flatMap(r => r.exploited || []))].sort();
  const since = missing.length ? missing.reduce((m, r) => (r.date < m ? r.date : m), missing[0].date) : null;
  const base = { line: major, lineName: line.name, latest: line.releases[0].v, missing: missing.length, exploited, since,
    cves: missing.reduce((n, r) => n + (r.cves || 0), 0), url: missing.length ? missing[0].url : null };
  if (lineEnded(feed, line)) return { ...base, state: 'ended', lineLast: line.releases[0].date, latest: newestLine.releases[0].v };
  return { ...base, state: missing.length ? 'missing' : 'current' };
}
/* What the security feed says about a device's OS version, or null (no feed, or
   a device the feed doesn't cover):
     state      'current'  every security update for its OS line is installed
                'missing'  an update for its line is out and not installed
                'ended'    Apple no longer patches its OS line (or never listed it)
                'unknown'  no usable version reported
     exploited  actively exploited CVEs fixed by the updates it is missing
     since      release date ('YYYY-MM-DD') of the oldest update it is missing
     missing, cves, latest (newest version of its line), url (Apple's notes) */
function osExposure(d) {
  if (!SECURITY) return null;
  const p = exposurePlatform(d);
  if (!p) return null;
  const raw = String((p === 'mac' ? d.operatingSystemVersion : d.osVersion) || '').trim();
  const key = `${p}|${raw}`;
  let e = exposureMemo.get(key);
  if (!e) { e = exposureOf(p, raw); exposureMemo.set(key, e); }
  return e;
}
// Missing an update that fixes an actively exploited CVE.
function exploitedExposed(d) { const e = osExposure(d); return !!e && e.state === 'missing' && e.exploited.length > 0; }
// On an OS line that no longer gets security updates.
function osLineEnded(d) { const e = osExposure(d); return !!e && e.state === 'ended'; }
// Whole days the device has been missing a security update (0 when current), or null.
function daysMissingUpdate(d, now) {
  const e = osExposure(d);
  if (!e || e.state === 'unknown') return null;
  if (!e.since) return e.state === 'current' ? 0 : null;
  return Math.max(0, Math.floor(((now ? +now : Date.now()) - Date.parse(e.since)) / 86400000));
}

/* ── Patch speed ───────────────────────────────────────────── */
/* How fast devices take a security release: per release day (the date Apple put
   out security updates for a platform), the share of managed devices that have
   every update of their OS line released up to that day, recorded in each daily
   snapshot (counts `rd`), and the days it took to reach PATCH_SPEED_GOAL.
   Devices on an OS line Apple no longer patches count as not patched. */
const PATCH_SPEED_GOAL = 90, PATCH_SPEED_DAYS = 180, PATCH_SPEED_MAX_RELEASES = 12;
// The release days a snapshot records, newest first: { mac: [day], ios: [day] }.
function releaseDays(now) {
  const out = { mac: [], ios: [] };
  if (!SECURITY) return out;
  const since = new Date((now ? +now : Date.now()) - PATCH_SPEED_DAYS * 86400000).toISOString().slice(0, 10);
  for (const p of ['mac', 'ios']) {
    const days = new Set();
    for (const l of SECURITY[p].lines) for (const r of l.releases) if (r.date >= since) days.add(r.date);
    out[p] = [...days].sort().reverse().slice(0, PATCH_SPEED_MAX_RELEASES);
  }
  return out;
}
// The versions Apple released on a day, newest line first: "26.7.3, 15.8.3".
function releasesOn(p, day) {
  if (!SECURITY) return [];
  return SECURITY[p].lines.flatMap(l => l.releases.filter(r => r.date === day).map(r => ({ ...r, line: l.major })));
}
// Is a device patched for a release day? null = not counted (no feed, Apple TV, unknown version, unmanaged).
function patchedFor(d, day) {
  const mac = isComputer(d);
  if (!(mac ? d.mdmManaged : d.managed)) return null;
  const e = osExposure(d);
  if (!e || e.state === 'unknown') return null;
  if (e.state === 'ended') return false;
  return !e.since || e.since > day;
}
/* Per release day, how a site (or 'all') took it, from the stored days
   ([{ date, sites }], oldest first) and today's devices:
     [{ platform, day, versions: [{ v, exploited }], now: share today (%),
        reached: date the goal was first met | null, days: days it took | null,
        atMost: true when the goal was already met on the first snapshot that
        counted this release (then `days` is an upper bound), age: days since release }] */
function patchSpeed(history, site, devices, now) {
  const today = now ? +now : Date.now();
  const out = [];
  const rd = releaseDays(today);
  for (const p of ['mac', 'ios']) {
    const list = (devices || []).filter(d => exposurePlatform(d) === p);
    for (const day of rd[p]) {
      let first = null, reached = null;
      for (const h of history || []) {
        if (h.date < day) continue;
        let yes = 0, of = 0;
        for (const [k, v] of Object.entries(h.sites || {})) {
          if (site !== 'all' && k !== site) continue;
          const x = v && v.rd && v.rd[p] && v.rd[p][day];
          if (Array.isArray(x)) { yes += Number(x[0]) || 0; of += Number(x[1]) || 0; }
        }
        if (!of) continue;
        if (!first) first = h.date;
        if (yes / of * 100 >= PATCH_SPEED_GOAL) { reached = h.date; break; }
      }
      let yes = 0, of = 0;
      for (const d of list) { const r = patchedFor(d, day); if (r === null) continue; of++; if (r) yes++; }
      const age = Math.floor((today - Date.parse(day)) / 86400000);
      out.push({
        platform: p, day, age, now: of ? yes / of * 100 : null, counted: of,
        versions: releasesOn(p, day).map(r => ({ v: r.v, exploited: (r.exploited || []).length })),
        reached, days: reached ? Math.round((Date.parse(reached) - Date.parse(day)) / 86400000) : null,
        atMost: !!reached && reached === first && first > day,
        tracked: !!first,                        // false: no snapshot has counted this release yet
      });
    }
  }
  return out;
}
// The middle of the days-to-goal of the releases that reached it ({ days, of }), or null.
// Upper bounds (`atMost`: already at the goal when tracking began) are left out —
// on the first days after an upgrade they would all be "release date to today".
function patchSpeedMedian(rows, platform) {
  const d = rows.filter(r => r.platform === platform && r.days !== null && !r.atMost).map(r => r.days).sort((a, b) => a - b);
  if (!d.length) return null;
  const mid = Math.floor(d.length / 2);
  return { days: d.length % 2 ? d[mid] : Math.round((d[mid - 1] + d[mid]) / 2), of: d.length };
}

/* ── Age ───────────────────────────────────────────────────── */
/* The year a model was released, read from its name — or null when the name
   doesn't say (new or unfamiliar models). Used only to ESTIMATE a device's age
   when Jamf Pro has no purchase date for it. */
function modelYear(model) {
  const m = String(model || '');
  const f = m.toLowerCase();
  if (!f) return null;
  const year = m.match(/\b(20[0-3]\d)\b/);                 // "MacBook Pro (14-inch, 2024)"
  if (year) return parseInt(year[1], 10);
  const gm = f.match(/(\d+)(?:st|nd|rd|th)\s*gen/);
  const gen = gm ? parseInt(gm[1], 10) : null;
  const chip = f.match(/\bm(\d)\b/);                        // Apple silicon generation
  const chipYear = chip ? { 1: 2020, 2: 2022, 3: 2023, 4: 2024, 5: 2025 }[chip[1]] || null : null;

  if (/iphone/.test(f)) {
    if (/\bse\b/.test(f)) return gen === 3 ? 2022 : (gen === 2 ? 2020 : null);
    if (/iphone\s*x[sr]/.test(f)) return 2018;
    if (/iphone\s*x\b/.test(f)) return 2017;
    const n = f.match(/iphone\s*(\d+)/);
    if (!n) return null;
    const v = parseInt(n[1], 10);
    if (v >= 11) return 2008 + v;                          // iPhone 11 → 2019, one a year since
    return { 8: 2017, 7: 2016, 6: 2014 }[v] || null;
  }
  if (/apple\s*tv/.test(f)) {
    if (/4k/.test(f)) return { 1: 2017, 2: 2021, 3: 2022 }[gen] || null;
    return /hd/.test(f) ? 2015 : null;
  }
  if (/ipad\s*mini/.test(f)) return /a17/.test(f) ? 2024 : ({ 4: 2015, 5: 2019, 6: 2021 }[gen] || null);
  if (/ipad\s*air/.test(f)) return chip ? ({ 1: 2022, 2: 2024, 3: 2025 }[chip[1]] || null) : ({ 2: 2014, 3: 2019, 4: 2020, 5: 2022 }[gen] || null);
  if (/ipad\s*pro/.test(f)) return chip ? ({ 1: 2021, 2: 2022, 4: 2024, 5: 2025 }[chip[1]] || null) : null;
  if (/ipad/.test(f)) return /a16/.test(f) ? 2025 : (gen && gen >= 5 && gen <= 10 ? 2012 + gen : null);
  if (/mac/.test(f)) return chipYear;
  return null;
}

/* Where a device's age is counted from, best source first:
     'purchase'  the purchase date recorded in Jamf Pro
     'model'     estimated: the model's release date from the product database,
                 else mid-year of the release year read from its name (never
                 later than the day the device was first enrolled)
     'enrolled'  first enrollment in Jamf Pro — a floor, not the real age
   Returns { date, source } or null. */
function ageInfo(d) {
  const bought = parseFleetDate(d.purchaseDate);
  if (bought) return { date: bought, source: 'purchase' };
  const enrolled = parseFleetDate(d.enrolledDate);
  const model = d.hardwareModel || d.model;
  const product = findProduct(model);
  const y = product && product.releasedDate ? product.releasedDate.getFullYear() : modelYear(model);
  if (y) {
    const est = product && product.releasedDate ? product.releasedDate : new Date(y, 6, 1);
    return { date: enrolled && enrolled < est ? enrolled : est, source: 'model', year: y };
  }
  return enrolled ? { date: enrolled, source: 'enrolled' } : null;
}
function ageBasis(d) { const a = ageInfo(d); return a ? a.date : null; }
function ageYears(d, now) {
  const t = ageBasis(d);
  return t ? Math.max(0, (now - t) / (365.25 * 24 * 3600 * 1000)) : null;
}

/* ── Trends ────────────────────────────────────────────────── */
// The measures tracked over time, worked out from a day's stored counts.
const pctOf = (n, d) => (d ? n / d * 100 : null);
const TREND_METRICS = [
  { id: 'mac',   label: 'macOS meeting patch target',        value: x => pctOf(x.cT, x.c), able: x => pctOf(x.cT, x.cC) },
  { id: 'ios',   label: 'iOS / iPadOS meeting patch target', value: x => pctOf(x.mT, x.m), able: x => pctOf(x.mT, x.mC) },
  { id: 'mgd',   label: 'Devices under management',          value: x => pctOf(x.cM + x.mM, x.c + x.m) },
  { id: 'fv',    label: 'FileVault on (managed Macs)',       value: x => pctOf(x.fvOn, x.fvK) },
  { id: 'apps',  label: 'Tracked apps on target version',    value: x => pctOf(x.aT, x.aI) },
  { id: 'stale', label: 'Devices not seen recently',         value: x => x.cS + x.mS, count: true, lowerIsBetter: true },
  // Recorded from 2026-12-03: older days have no xK / fwK and give no value.
  { id: 'exploited', label: 'Devices exposed to exploited flaws', value: x => (x.xK ? x.cX + x.mX : null), count: true, lowerIsBetter: true },
  { id: 'firewall', label: 'Firewall on (managed Macs)',     value: x => pctOf(x.fwOn, x.fwK) },
];
/* The second number of a measure over a run of days ([{ t, counts }], oldest first):
   the same share counted only among hardware that can run an OS meeting the target.
   Days saved before that was recorded (no cC / mC) are skipped; null when no day has it. */
function ableTrend(m, rows) {
  if (!m.able) return null;
  const pts = rows.map(r => ({ t: r.t, v: m.able(r.counts) })).filter(p => p.v !== null && isFinite(p.v));
  if (!pts.length) return null;
  const first = pts[0], last = pts[pts.length - 1];
  return { first, last, diff: last.v - first.v, days: pts.length };
}
// One day's counts for a site filter: that site, or every site added together.
function dayCounts(day, site) {
  const sum = { c: 0, cM: 0, cT: 0, cC: 0, mC: 0, cS: 0, fvOn: 0, fvK: 0, tok: 0, m: 0, mM: 0, mT: 0, mS: 0, aI: 0, aT: 0, xK: 0, cX: 0, mX: 0, fwOn: 0, fwK: 0 };
  for (const [k, v] of Object.entries(day.sites || {})) {
    if (site !== 'all' && k !== site) continue;
    for (const f in sum) sum[f] += Number(v[f]) || 0;
  }
  return sum;
}
// One day's device counts per major OS version ('cv' computers, 'mv' mobile) for a
// site filter: { "26": 410, "15": 62 }. Snapshots taken before these were recorded give {}.
function dayVersions(day, site, field) {
  const out = {};
  for (const [k, v] of Object.entries(day.sites || {})) {
    if (site !== 'all' && k !== site) continue;
    for (const [major, n] of Object.entries((v && v[field]) || {})) out[major] = (out[major] || 0) + (Number(n) || 0);
  }
  return out;
}

// Role picked in Jamf Setup (or a tool like it). The server reads it from the
// mobile device extension attribute chosen in Settings → Device roles; '' = no role set.
function roleOf(d) { return String(d.role ?? '').trim(); }
// One entry per role, most devices first, with "no role" ('') last.
function roleStats(mobile, L, staleAfter) {
  const map = new Map();
  for (const d of mobile) {
    const role = roleOf(d);
    const s = map.get(role) || map.set(role, { role, count: 0, managed: 0, onTarget: 0, stale: 0 }).get(role);
    s.count++;
    if (d.managed) s.managed++;
    if (meetsIOSTarget(d, L)) s.onTarget++;
    if (isStale(d, staleAfter)) s.stale++;
  }
  return [...map.values()].sort((a, b) => (!a.role) - (!b.role) || b.count - a.count || a.role.localeCompare(b.role));
}

/* ── Expiry dates ──────────────────────────────────────────── */
/* How soon something counts as expiring, in days, and as urgent. */
const EXPIRY_SOON_DAYS = 30, EXPIRY_URGENT_DAYS = 7;
// Whole days from `now` until a date (negative once it has passed), or null.
function daysUntil(v, now) {
  const t = parseFleetDate(v);
  return t ? Math.floor((t - (now ? +now : Date.now())) / 86400000) : null;
}
// A managed device whose MDM profile expires within `days` (or has expired).
function mdmProfileExpiring(d, now, days = EXPIRY_SOON_DAYS) {
  if (!(d.mdmManaged ?? d.managed)) return false;
  const n = daysUntil(d.mdmProfileExpires, now);
  return n !== null && n <= days;
}
/* The Jamf Pro services' dates (/api/jamf-services `checks`), one row per token
   or certificate: { kind, label, name, expires, days }, soonest first. */
function serviceExpiries(checks, now) {
  const out = [];
  for (const c of checks || []) {
    for (const x of c.items || []) out.push({ kind: c.kind, label: c.label, name: x.name, expires: x.expires, days: daysUntil(x.expires, now) });
  }
  return out.sort((a, b) => (a.days ?? Infinity) - (b.days ?? Infinity));
}
const inDaysText = n => (n < 0 ? `expired ${-n === 1 ? 'yesterday' : `${-n} days ago`}` : n === 0 ? 'expires today' : n === 1 ? 'expires tomorrow' : `expires in ${n} days`);

/* ── OS update progress ────────────────────────────────────── */
/* Of the managed devices below the patching target that CAN run a version
   meeting it (the rest need new hardware, not an update), what Jamf Pro's
   managed software update plans (/api/update-plans `plans`) say:
     pending   an update was sent and is under way
     failed    the last update plan failed
     done      a plan finished, but the inventory still shows the old version
     none      no update plan (never sent, or only canceled ones)
   mac: true for computers. Answers { behind, rows: [{ d, plan, state }], counts }. */
function osUpdateProgress(devices, plans, L, mac) {
  const type = mac ? 'computer' : 'mobile';
  const byId = new Map((plans || []).filter(p => p.type === type).map(p => [String(p.id), p]));
  const rows = (devices || []).filter(d => (mac ? d.mdmManaged : d.managed)
    && (mac ? !meetsMacTarget(d, L) && macCanMeetTarget(d, L) : !meetsIOSTarget(d, L) && iosCanMeetTarget(d, L)))
    .map(d => {
      const plan = byId.get(String(d.id)) || null;
      const state = plan && plan.state !== 'canceled' ? plan.state : 'none';
      return { d, plan, state };
    });
  const counts = { pending: 0, failed: 0, done: 0, none: 0 };
  rows.forEach(r => { counts[r.state]++; });
  return { behind: rows.length, rows, counts };
}

/* ── Needs attention ───────────────────────────────────────── */
/* The alerts on the Overview, worked out here so the page and the server (which
   sends notices about them) list the same ones with the same ids and words.
     computers, mobile   the devices in view (one site, or every site)
     fleetMobile         every mobile device, so a tracked app's target does not
                         drop when one site is picked (default: `mobile`)
     fleetComputers      the same for Mac apps (default: `computers`)
     targets             fleetTargets() for the whole fleet
     staleDays, trackedApps   the settings
     seenDays            optional (the attentionSeenDays setting): count only devices
                         seen in the last this many days (or with no date to judge);
                         each list link then carries ?seen= so the list matches
     services            optional: /api/jamf-services `checks` (ADE, VPP, CA dates)
     fmt                 how a number is written (default "1,284")
   Each alert: id (fixed, decisions are remembered by it), n (how many devices),
   tone 'bad' | 'warn', noun, title, name, kind, note and `list`, where its
   devices are listed: { page, id?, query? }. Alerts with n = 0 are included. */
// The areas Needs attention groups its alerts into, in the order they are shown.
const ATTENTION_AREAS = ['Security', 'Compliance', 'Management', 'Apps and storage', 'Jamf Pro'];
function attentionArea(id) {
  if (id.startsWith('req:')) return 'Compliance';
  if (id.startsWith('app:') || id.startsWith('low-disk')) return 'Apps and storage';
  if (id === 'jamf-services') return 'Jamf Pro';
  if (/^(exploited|os-ended|sip-off|firewall-off|gatekeeper-off)/.test(id)) return 'Security';
  return 'Management';
}
function attentionAlerts(o) {
  const L = o.targets, stale = o.staleDays, now = o.now;
  const seen = seenLimit(o.seenDays);
  const C0 = o.computers || [], M0 = o.mobile || [];
  const C = seen ? C0.filter(d => seenWithin(d, seen, now)) : C0, M = seen ? M0.filter(d => seenWithin(d, seen, now)) : M0;
  const fmt = o.fmt || (n => Number(n || 0).toLocaleString('en-US'));
  const plural = (n, one, many) => (n === 1 ? one : (many || one + 's'));
  const count = (n, one) => `${fmt(n)} ${plural(n, one)}`;
  const are = n => plural(n, 'is', 'are');
  const cUn = C.filter(c => !c.mdmManaged).length, mUn = M.filter(d => !d.managed).length;
  const token = C.filter(c => tokenState(c) === 'warn').length;
  const behind = M.filter(d => isBehind(d, L)).length;
  const staleC = C.filter(c => isStale(c, stale, now)).length, staleM = M.filter(d => isStale(d, stale, now)).length;
  const mdmC = C.filter(c => mdmProfileExpiring(c, now)).length, mdmM = M.filter(d => mdmProfileExpiring(d, now)).length;
  const svc = serviceExpiries(o.services, now).filter(x => x.days !== null && x.days <= EXPIRY_SOON_DAYS);
  const mC = C.filter(c => c.mdmManaged), mM = M.filter(d => d.managed);
  const xC = mC.filter(exploitedExposed).length, xM = mM.filter(exploitedExposed).length;
  const eC = mC.filter(osLineEnded).length, eM = mM.filter(osLineEnded).length;
  const fwOff = mC.filter(c => firewallState(c) === 'off').length;
  const sipOff = mC.filter(c => sipState(c) === 'off').length;
  const gkOff = mC.filter(c => gatekeeperState(c) === 'off').length;
  const lowC = C.filter(lowOnSpace).length, lowM = M.filter(lowOnSpace).length;
  const feedNote = SECURITY ? '' : ' (the Apple security feed has not been loaded yet)';
  const list = [
    // Missing fixes for flaws being exploited: the most urgent, so first.
    { id: 'exploited-computers', n: xC, tone: 'bad', noun: 'computer', title: `${count(xC, 'computer')} ${plural(xC, 'is', 'are')} missing a fix for an actively exploited flaw`, name: 'Computers exposed to actively exploited flaws', kind: 'computers missing fixes for actively exploited flaws',
      note: `Managed Macs missing a macOS security update that fixes a flaw Apple or CISA says is being exploited${feedNote}`, list: { page: 'computers', query: { filter: 'exploited' } } },
    { id: 'exploited-mobile', n: xM, tone: 'bad', noun: 'mobile device', title: `${count(xM, 'mobile device')} ${plural(xM, 'is', 'are')} missing a fix for an actively exploited flaw`, name: 'Mobile devices exposed to actively exploited flaws', kind: 'mobile devices missing fixes for actively exploited flaws',
      note: `Managed iPhones and iPads missing an iOS or iPadOS security update that fixes a flaw being exploited${feedNote}`, list: { page: 'mobile', query: { filter: 'exploited' } } },
    { id: 'unmanaged-computers', n: cUn, tone: 'bad', noun: 'computer', title: `${count(cUn, 'computer')} ${are(cUn)} unmanaged`, name: 'Unmanaged computers', kind: 'unmanaged computers',
      note: 'In inventory but not under management', list: { page: 'computers', query: { filter: 'unmanaged' } } },
    { id: 'bootstrap-token', n: token, tone: 'warn', noun: 'computer', title: `${count(token, 'computer')} ${plural(token, 'has', 'have')} no Bootstrap token escrowed`, name: 'Bootstrap token not escrowed', kind: 'Bootstrap tokens that are not escrowed',
      note: 'Managed Macs without an escrowed token', list: { page: 'computers', query: { filter: 'token' } } },
    { id: 'unmanaged-mobile', n: mUn, tone: 'bad', noun: 'mobile device', title: `${count(mUn, 'mobile device')} ${are(mUn)} unmanaged`, name: 'Unmanaged mobile devices', kind: 'unmanaged mobile devices',
      note: 'In inventory but not under management', list: { page: 'mobile', query: { filter: 'unmanaged' } } },
    { id: 'mobile-behind', n: behind, tone: 'warn', noun: 'mobile device', title: `${count(behind, 'mobile device')} ${are(behind)} two or more major versions behind`, name: 'Mobile devices two or more major versions behind', kind: 'mobile devices two or more major versions behind',
      note: `Latest in the fleet is version ${L.ios.latestMajor}`, list: { page: 'mobile', query: { filter: 'behind' } } },
    { id: 'stale-computers', n: staleC, tone: 'warn', noun: 'computer', title: `${count(staleC, 'computer')} not seen in ${stale}+ days`, name: `Computers not seen in ${stale}+ days`, kind: 'computers that have not checked in',
      note: 'No check-in with Jamf Pro: lost, shelved or broken?', list: { page: 'computers', query: { filter: 'stale' } } },
    { id: 'stale-mobile', n: staleM, tone: 'warn', noun: 'mobile device', title: `${count(staleM, 'mobile device')} not seen in ${stale}+ days`, name: `Mobile devices not seen in ${stale}+ days`, kind: 'mobile devices that have not reported in',
      note: 'No inventory update from the device', list: { page: 'mobile', query: { filter: 'stale' } } },
    { id: 'mdm-profile-computers', n: mdmC, tone: 'warn', noun: 'computer', title: `${count(mdmC, 'computer')} ${plural(mdmC, 'has its', 'have their')} MDM profile expiring within ${EXPIRY_SOON_DAYS} days`, name: 'Computer MDM profiles expiring', kind: 'computer MDM profiles near expiry',
      note: 'Renew before it lapses, or the Mac drops out of management', list: { page: 'computers', query: { filter: 'mdm-expiring' } } },
    { id: 'mdm-profile-mobile', n: mdmM, tone: 'warn', noun: 'mobile device', title: `${count(mdmM, 'mobile device')} ${plural(mdmM, 'has its', 'have their')} MDM profile expiring within ${EXPIRY_SOON_DAYS} days`, name: 'Mobile device MDM profiles expiring', kind: 'mobile device MDM profiles near expiry',
      note: 'Renew before it lapses, or the device drops out of management', list: { page: 'mobile', query: { filter: 'mdm-expiring' } } },
    { id: 'jamf-services', n: svc.length, tone: svc.some(x => x.days <= EXPIRY_URGENT_DAYS) ? 'bad' : 'warn', noun: 'token or certificate', nouns: 'tokens and certificates',
      title: svc.length === 1 ? `${svc[0].label} “${svc[0].name}” ${inDaysText(svc[0].days)}` : `${fmt(svc.length)} Jamf Pro tokens or certificates expire within ${EXPIRY_SOON_DAYS} days`,
      name: 'Jamf Pro tokens and certificates expiring', kind: 'Jamf Pro tokens and certificates near expiry',
      note: 'Jamf Pro stops enrolling, assigning apps or managing devices with what has lapsed', list: { page: 'health' } },
    { id: 'os-ended-computers', n: eC, tone: 'warn', noun: 'computer', title: `${count(eC, 'computer')} ${are(eC)} on a macOS version Apple no longer patches`, name: 'Computers on a macOS Apple no longer patches', kind: 'computers on a macOS that gets no security updates',
      note: 'Upgrade to a newer major version, or replace the hardware if it cannot run one', list: { page: 'computers', query: { filter: 'os-ended' } } },
    { id: 'os-ended-mobile', n: eM, tone: 'warn', noun: 'mobile device', title: `${count(eM, 'mobile device')} ${are(eM)} on an iOS or iPadOS version Apple no longer patches`, name: 'Mobile devices on an iOS Apple no longer patches', kind: 'mobile devices on an iOS or iPadOS that gets no security updates',
      note: 'Upgrade to a newer major version, or replace the device if it cannot run one', list: { page: 'mobile', query: { filter: 'os-ended' } } },
    { id: 'sip-off', n: sipOff, tone: 'bad', noun: 'computer', title: `${count(sipOff, 'computer')} ${plural(sipOff, 'has', 'have')} System Integrity Protection off`, name: 'System Integrity Protection off', kind: 'computers with System Integrity Protection off',
      note: 'Managed Macs where SIP has been turned off in recovery', list: { page: 'computers', query: { filter: 'sip-off' } } },
    { id: 'firewall-off', n: fwOff, tone: 'warn', noun: 'computer', title: `${count(fwOff, 'computer')} ${plural(fwOff, 'has', 'have')} the firewall off`, name: 'Firewall off', kind: 'computers with the firewall off',
      note: 'Managed Macs with the macOS application firewall turned off', list: { page: 'computers', query: { filter: 'firewall-off' } } },
    { id: 'gatekeeper-off', n: gkOff, tone: 'warn', noun: 'computer', title: `${count(gkOff, 'computer')} ${plural(gkOff, 'has', 'have')} Gatekeeper off`, name: 'Gatekeeper off', kind: 'computers with Gatekeeper off',
      note: 'Managed Macs that open apps from anywhere', list: { page: 'computers', query: { filter: 'gatekeeper-off' } } },
    { id: 'low-disk-computers', n: lowC, tone: 'warn', noun: 'computer', title: `${count(lowC, 'computer')} ${plural(lowC, 'has', 'have')} less than ${LOW_DISK_GB.mac} GB free`, name: `Computers with less than ${LOW_DISK_GB.mac} GB free`, kind: 'computers low on disk space',
      note: 'A macOS update may not have room to install', list: { page: 'computers', query: { filter: 'low-disk' } } },
    { id: 'low-disk-mobile', n: lowM, tone: 'warn', noun: 'mobile device', title: `${count(lowM, 'mobile device')} ${plural(lowM, 'has', 'have')} less than ${LOW_DISK_GB.mobile} GB free`, name: `Mobile devices with less than ${LOW_DISK_GB.mobile} GB free`, kind: 'mobile devices low on storage',
      note: 'An iOS or iPadOS update may not have room to install', list: { page: 'mobile', query: { filter: 'low-disk' } } },
  ];
  (o.trackedApps || []).forEach(spec => {
    const mac = appPlatform(spec) === 'mac', noun = mac ? 'computer' : 'mobile device';
    const a = appStats(spec, mac ? C : M, mac ? (o.fleetComputers || C0) : (o.fleetMobile || M0)), n = a.outdated.length;
    list.push({ id: `app:${a.bundleId}`, n, tone: 'warn', noun, title: `${spec.name} is out of date on ${count(n, noun)}`, name: `${spec.name} out of date`, kind: `out-of-date installs of ${spec.name}`,
      note: `Tracked app · installed version is older than ${a.target}`, list: { page: 'apps', id: a.bundleId } });
  });
  // Compliance requirements: one alert each, counting the devices that fail it.
  (o.requirements || []).forEach(r => {
    const mac = reqPlatform(r) === 'mac', noun = mac ? 'computer' : 'mobile device';
    const s = reqStats(r, mac ? C : M), n = s.failed.length;
    list.push({ id: `req:${r.id}`, n, tone: 'bad', noun, title: `${count(n, noun)} ${plural(n, 'does', 'do')} not meet “${r.name}”`, name: `${r.name} not met`, kind: `devices not meeting ${r.name}`,
      note: `Compliance requirement · ${s.describe}`, list: { page: 'compliance', id: r.id } });
  });
  // Each alert's area: the tiles and groups of the Needs attention page.
  list.forEach(a => { a.area = attentionArea(a.id); });
  // The lists behind the device alerts show the same devices: ?seen= limits them too.
  if (seen) list.forEach(a => { if (a.id !== 'jamf-services') a.list = { ...a.list, query: { ...(a.list.query || {}), seen } }; });
  return list;
}

/* ── Stats dashboard ───────────────────────────────────────── */
/* The numbers behind the stats dashboard (#/dashboard and share links), for
   people who see fleet statistics but never a device. Only counts, shares and
   short per-site and per-version rows come out: no device, name, serial number,
   person or model. Worked out with the same functions as the Overview, so the
   two agree.
     computers, mobile   the devices the viewer may see (all their sites)
     history             the stored days ([{ date, sites }]), the viewer's sites only
     site                'all' or one site key: what the headline numbers cover
     names               { siteKey: name } for the By site rows
     patchPolicy, staleDays, trackedApps   the settings
     now                 the clock (ms), for "not seen in N days" */
const DASH_TREND_DAYS = 365;
// The figures of one group of devices (the whole view, or one site).
function dashMeasures(C, M, L, o, fleetMobile, fleetComputers) {
  const n = (list, test) => list.reduce((k, d) => k + (test(d) ? 1 : 0), 0);
  const managedMacs = C.filter(c => c.mdmManaged);
  let appsInstalled = 0, appsOnTarget = 0;
  (o.trackedApps || []).forEach(spec => {
    const a = appStats(spec, appDevices(spec, C, M), appDevices(spec, fleetComputers || C, fleetMobile));
    appsInstalled += a.installed;
    appsOnTarget += a.installed - a.outdated.length;       // as the trend counts it: only installs known to be older are off target
  });
  const out = {
    computers: C.length, mobile: M.length, devices: C.length + M.length,
    computersManaged: managedMacs.length, mobileManaged: n(M, d => d.managed),
    macOnTarget: n(C, c => meetsMacTarget(c, L)), macAble: n(C, c => macCanMeetTarget(c, L)),
    iosOnTarget: n(M, d => meetsIOSTarget(d, L)), iosAble: n(M, d => iosCanMeetTarget(d, L)),
    fvKnown: n(managedMacs, c => fvState(c) !== 'unknown'), fvOn: n(managedMacs, c => fvState(c) === 'encrypted'),
    tokenEscrowed: n(managedMacs, c => tokenState(c) === 'ok'), tokenNotEscrowed: n(managedMacs, c => tokenState(c) === 'warn'),
    staleComputers: n(C, c => isStale(c, o.staleDays, o.now)), staleMobile: n(M, d => isStale(d, o.staleDays, o.now)),
    appsInstalled, appsOnTarget,
    // Apple security feed (null without it): managed devices it covers, and those missing a fix for an exploited flaw.
    securityCounted: SECURITY ? n(managedMacs, c => !!osExposure(c) && osExposure(c).state !== 'unknown') + n(M, d => d.managed && !!osExposure(d) && osExposure(d).state !== 'unknown') : null,
    exploited: SECURITY ? n(managedMacs, exploitedExposed) + n(M, d => d.managed && exploitedExposed(d)) : null,
    exploitedComputers: SECURITY ? n(managedMacs, exploitedExposed) : null,
    exploitedMobile: SECURITY ? n(M, d => d.managed && exploitedExposed(d)) : null,
    osEnded: SECURITY ? n(managedMacs, osLineEnded) + n(M, d => d.managed && osLineEnded(d)) : null,
    fwKnown: n(managedMacs, c => firewallState(c) !== 'unknown'), fwOn: n(managedMacs, c => firewallState(c) === 'on'),
  };
  out.managed = out.computersManaged + out.mobileManaged;
  out.stale = out.staleComputers + out.staleMobile;
  out.replaceComputers = out.computers - out.macAble;
  out.replaceMobile = out.mobile - out.iosAble;
  out.replace = out.replaceComputers + out.replaceMobile;
  return out;
}
// Devices per major OS version, newest first, each with how many meet the
// patching target and a word for it (the colour only repeats the word).
const BEHIND_WORDS = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine'];
function dashVersions(list, kind, stats) {
  const mac = kind === 'mac', field = mac ? 'operatingSystemVersion' : 'osVersion';
  const majorOf = mac ? getMacMajor : getIOSMajor, ord = mac ? macOrd : iosOrd;
  const target = stats.target, rows = new Map();
  for (const r of versionStats(list, field, kind, target).all) {
    const major = r.label === 'Unknown' ? 'Unknown' : majorOf(r.label);
    const row = rows.get(major) || rows.set(major, { major, count: 0, onTarget: 0 }).get(major);
    row.count += r.count;
    if (r.latest) row.onTarget += r.count;
  }
  return [...rows.values()].sort((a, b) => (a.major === 'Unknown') - (b.major === 'Unknown') || ord(b.major) - ord(a.major)).map(r => {
    let word, tone;
    if (r.major === 'Unknown') { word = 'Version not reported'; tone = 'neutral'; }
    else if (!target.isDefault) {
      [word, tone] = r.onTarget === r.count ? ['Meets target', 'ok'] : r.onTarget ? ['Partly meets target', 'warn'] : ['Below target', 'bad'];
    } else {
      const behind = Math.floor(stats.latestOrd) - Math.floor(ord(r.major));
      [word, tone] = behind <= 0 ? ['Latest major', 'ok'] : behind === 1 ? ['One behind', 'warn'] : [`${BEHIND_WORDS[behind] || behind} behind`, 'bad'];
    }
    return { label: r.major === 'Unknown' ? 'Unknown' : `${mac ? 'macOS' : 'iOS/iPadOS'} ${r.major}`, count: r.count, onTarget: r.onTarget, word, tone };
  });
}
function dashboardNumbers(o) {
  const allC = o.computers || [], allM = o.mobile || [], site = o.site || 'all';
  const opts = { staleDays: o.staleDays || 30, now: o.now || Date.now(), trackedApps: o.trackedApps || [] };
  // Targets from every device in view, as the Overview does, so picking a site doesn't move the goalposts.
  const L = fleetTargets(allC, allM, o.patchPolicy);
  const C = bySite(allC, site), M = bySite(allM, site);
  const names = o.names || {};
  const nameOf = k => (k === '-1' ? 'Unassigned' : (names[k] || `Site ${k}`));
  const keys = [...new Set([...allC, ...allM].map(siteKey))];
  const named = keys.filter(k => k !== '-1').sort((a, b) => nameOf(a).localeCompare(nameOf(b)));
  const siteKeys = keys.includes('-1') ? [...named, '-1'] : named;

  // Trends: one value a day for each measure, over the last year at most.
  const since = (o.now || Date.now()) - DASH_TREND_DAYS * 86400000;
  const days = (o.history || []).filter(d => Date.parse(d.date) >= since);
  const rows = days.map(d => ({ t: Date.parse(d.date), counts: dayCounts(d, site) }));
  const round = v => (v === null || !isFinite(v) ? null : Math.round(v * 100) / 100);
  const trends = {
    days: days.map(d => d.date),
    metrics: TREND_METRICS.map(m => ({
      id: m.id, label: m.label, count: !!m.count, lowerIsBetter: !!m.lowerIsBetter,
      values: rows.map(r => round(m.value(r.counts))),
      able: m.able ? rows.map(r => round(m.able(r.counts))) : null,
    })),
  };
  // Patch speed for the picked site: per platform, the middle of the days it took to reach the goal,
  // and the newest release day with its share today.
  const speedRows = patchSpeed(days, site, [...C, ...M], o.now || Date.now());
  const speedOf = p => {
    const rowsP = speedRows.filter(r => r.platform === p);
    if (!SECURITY) return null;
    const latest = rowsP[0] || null;
    return { median: patchSpeedMedian(speedRows, p), releases: rowsP.length,
      latest: latest ? { day: latest.day, now: latest.now === null ? null : Math.round(latest.now * 10) / 10, days: latest.days, atMost: latest.atMost, age: latest.age,
        versions: latest.versions.map(v => v.v) } : null };
  };
  const target = (stats, kind) => ({ label: stats.target.label, isDefault: !!stats.target.isDefault, latest: stats.latestMajor ? `${kind === 'mac' ? 'macOS' : 'version'} ${stats.latestMajor}` : null });
  return {
    site,
    staleDays: opts.staleDays,
    targets: { mac: target(L.mac, 'mac'), ios: target(L.ios, 'ios') },
    trackedApps: opts.trackedApps.length,
    now: dashMeasures(C, M, L, opts, allM, allC),
    versions: { mac: dashVersions(C, 'mac', L.mac), ios: dashVersions(M, 'ios', L.ios) },
    bySite: siteKeys.map(k => ({ key: k, name: nameOf(k), ...dashMeasures(bySite(allC, k), bySite(allM, k), L, opts, allM, allC) })),
    trends,
    patchSpeed: { goal: PATCH_SPEED_GOAL, mac: speedOf('mac'), ios: speedOf('ios') },
  };
}

/* The tiles a dashboard layout can hold, and their options. A layout is
   { title, tiles: [{ tile, size: 'normal' | 'wide', options }] }; the server
   keeps one, set by an Owner or Administrator, and everyone sees it. */
const DASHBOARD_MEASURES = [
  ['os', 'Meeting the OS target'], ['managed', 'Under management'], ['mac', 'macOS meeting the target'], ['ios', 'iOS and iPadOS meeting the target'],
  ['filevault', 'FileVault on'], ['token', 'Bootstrap token escrowed'], ['apps', 'Tracked apps on target'],
  ['stale', 'Not seen recently'], ['replace', 'Devices to replace'], ['devices', 'Devices'],
  ['exploited', 'Exposed to exploited flaws'], ['firewall', 'Firewall on'],
];
const TREND_PERIOD_DAYS = [30, 90, 365];
const DASHBOARD_TILES = [
  { id: 'devices',   name: 'Devices',                     about: 'How many devices, and the share under management' },
  { id: 'computers', name: 'Computers',                   about: 'How many computers, and how many are managed' },
  { id: 'mobile',    name: 'Mobile devices',              about: 'How many mobile devices, and how many are managed' },
  { id: 'mac',       name: 'macOS on target',             about: 'Share of computers meeting the patching target' },
  { id: 'ios',       name: 'iOS and iPadOS on target',    about: 'Share of mobile devices meeting the patching target' },
  { id: 'managed',   name: 'Under management',            about: 'Share of all devices that are managed' },
  { id: 'filevault', name: 'FileVault on',                about: 'Share of managed Macs with FileVault on' },
  { id: 'token',     name: 'Bootstrap token escrowed',    about: 'Share of managed Macs with a Bootstrap token escrowed' },
  { id: 'stale',     name: 'Not seen recently',           about: 'Devices that have not checked in for a while' },
  { id: 'apps',      name: 'Tracked apps on target',      about: 'Share of tracked app installs on the target version' },
  { id: 'replace',   name: 'Devices to replace',          about: 'Hardware that cannot run an OS meeting the target' },
  { id: 'exploited', name: 'Exposed to exploited flaws',  about: 'Managed devices missing a security update that fixes an actively exploited flaw' },
  { id: 'firewall',  name: 'Firewall on',                 about: 'Share of managed Macs with the firewall on' },
  { id: 'patchspeed', name: 'Time to patch',              about: `Days a security update took to reach ${PATCH_SPEED_GOAL}% of managed devices`, options: {
    platform: { label: 'Devices', choices: [['mac', 'Computers (macOS)'], ['ios', 'Mobile devices (iOS and iPadOS)']], default: 'mac' } } },
  { id: 'trend',     name: 'Trend',                       about: 'One measure over 30 days, 90 days or a year', options: {
    metric: { label: 'Measure', choices: TREND_METRICS.map(m => [m.id, m.label]), default: 'mac' },
    days: { label: 'Period', choices: TREND_PERIOD_DAYS.map(d => [d, d === 365 ? '1 year' : `${d} days`]), default: 90 } } },
  { id: 'versions',  name: 'OS versions',                 about: 'Devices per major OS version, as one bar', options: {
    platform: { label: 'Devices', choices: [['mac', 'Computers (macOS)'], ['ios', 'Mobile devices (iOS and iPadOS)']], default: 'mac' } } },
  { id: 'sites',     name: 'By site',                     about: 'One row per site for a chosen measure', options: {
    measure: { label: 'Measure', choices: DASHBOARD_MEASURES, default: 'os' } } },
];
const DASHBOARD_MAX_TILES = 30;
const DEFAULT_DASHBOARD = {
  title: 'Fleet dashboard',
  tiles: [
    { tile: 'devices' }, { tile: 'mac' }, { tile: 'ios' }, { tile: 'filevault' },
    { tile: 'trend', options: { metric: 'mac', days: 90 } }, { tile: 'trend', options: { metric: 'ios', days: 90 } },
    { tile: 'stale' }, { tile: 'replace' },
    { tile: 'versions', size: 'wide', options: { platform: 'mac' } }, { tile: 'versions', size: 'wide', options: { platform: 'ios' } },
    { tile: 'sites', size: 'wide', options: { measure: 'os' } },
  ],
};
/* A layout as sent by a page, checked: { title, tiles } with every option filled
   in. Throws an Error with a message for the person when something is wrong.
   lenient: for a stored layout — unknown tiles and options are dropped instead. */
function cleanDashboardLayout(raw, { lenient = false } = {}) {
  const bad = msg => { if (lenient) return null; throw new Error(msg); };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { if (lenient) return cleanDashboardLayout(DEFAULT_DASHBOARD); throw new Error('Send the layout as { title, tiles }.'); }
  let title = typeof raw.title === 'string' ? raw.title.replace(/\s+/g, ' ').trim() : '';
  if (title.length > 80) { if (!lenient) throw new Error('The title can be at most 80 characters.'); title = title.slice(0, 80); }
  if (!title) title = DEFAULT_DASHBOARD.title;
  if (!Array.isArray(raw.tiles)) { if (lenient) return cleanDashboardLayout(DEFAULT_DASHBOARD); throw new Error('Send the tiles as a list.'); }
  if (raw.tiles.length > DASHBOARD_MAX_TILES && !lenient) throw new Error(`A dashboard can have at most ${DASHBOARD_MAX_TILES} tiles.`);
  const tiles = [];
  for (const t of raw.tiles.slice(0, DASHBOARD_MAX_TILES)) {
    const spec = DASHBOARD_TILES.find(x => x.id === (t && t.tile));
    if (!spec) { bad(`There is no tile called "${String(t && t.tile).slice(0, 40)}".`); continue; }
    const size = t.size === undefined || t.size === 'normal' ? 'normal' : (t.size === 'wide' ? 'wide' : (lenient ? 'normal' : bad(`"${spec.name}": a tile is normal or wide.`)));
    if (size === null) continue;
    const options = {};
    let ok = true;
    for (const [key, o] of Object.entries(spec.options || {})) {
      const given = t.options && t.options[key];
      if (given === undefined) { options[key] = o.default; continue; }
      const hit = o.choices.find(([v]) => String(v) === String(given));
      if (hit) options[key] = hit[0];
      else if (lenient) options[key] = o.default;
      else { ok = false; bad(`"${spec.name}": "${String(given).slice(0, 40)}" is not one of the choices for ${o.label.toLowerCase()}.`); }
    }
    if (ok) tiles.push({ tile: spec.id, size, options });
  }
  return { title, tiles };
}

/* ── Jamf Pro webhook events (the relay) ────────────────────── */
/** Plain words for each Jamf Pro webhook event type; MDMLensAlert is MDMLens's own. */
const JAMF_EVENT_LABELS = {
  ComputerAdded: 'Computer added', ComputerCheckIn: 'Computer checked in', ComputerInventoryCompleted: 'Computer inventory',
  ComputerPatchPolicyCompleted: 'Patch policy finished', ComputerPolicyFinished: 'Policy finished', ComputerPushCapabilityChanged: 'Computer push changed',
  DeviceAddedToDEP: 'Added to Automated Device Enrollment', JSSShutdown: 'Jamf Pro stopping', JSSStartup: 'Jamf Pro started',
  MobileDeviceCheckIn: 'Mobile device checked in', MobileDeviceCommandCompleted: 'Command finished', MobileDeviceEnrolled: 'Mobile device enrolled',
  MobileDeviceInventoryCompleted: 'Mobile device inventory', MobileDevicePushSent: 'Push sent', MobileDeviceUnEnrolled: 'Mobile device unenrolled',
  PatchSoftwareTitleUpdated: 'New version available', PushSent: 'Push sent', RestAPIOperation: 'Jamf Pro API change', SCEPChallenge: 'SCEP challenge',
  SmartGroupComputerMembershipChange: 'Smart group changed (computers)', SmartGroupMobileDeviceMembershipChange: 'Smart group changed (mobile)',
  SmartGroupUserMembershipChange: 'Smart group changed (users)', MDMLensAlert: 'MDMLens alert',
};
const JAMF_EVENT_FAILED = { ComputerPolicyFinished: 'Policy failed', ComputerPatchPolicyCompleted: 'Patch policy failed', MobileDeviceCommandCompleted: 'Command failed' };
/** "Policy failed", "Computer checked in"; an unknown type is split into words. */
function jamfEventLabel(type, outcome) {
  if (outcome === 'failure' && JAMF_EVENT_FAILED[type]) return JAMF_EVENT_FAILED[type];
  return JAMF_EVENT_LABELS[type] || String(type || '').replace(/([a-z])([A-Z])/g, '$1 $2');
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    JAMF_EVENT_LABELS, jamfEventLabel,
    countField, extractComputerFamily, maxOSFor, maxMobileOSFor, osCeiling, osCeilingForModel, extractMobileFamily,
    setProductDb, findProduct, productCeiling, familyCeilings,
    getMacMajor, getIOSMajor, macOrd, iosOrd, normalizeVersion, compareVersions, versionStats,
    osTarget, fleetTargets, meetsMacTarget, meetsIOSTarget, canMeetTarget, macCanMeetTarget, iosCanMeetTarget, replacementList, macMajorAt, iosMajorAt, POLICY_MODES, isBehind, mobileType, osLabel, tokenState, siteKey, bySite,
    appPlatform, appDevices, isComputer, appScope, scopeNoun, appHit, appApplies, appStats,
    reqPlatform, reqDevices, reqApplies, reqDescribe, reqKindWord, reqResult, reqStats, checkWords, deviceCompliance, complianceRows, complianceCounts, lastSeen, daysSinceSeen, isStale, seenWithin, seenLimit, parseFleetDate, pctOf, TREND_METRICS, ableTrend, dayCounts, dayVersions, computerKind, fvState, recoveryKeyState, modelYear, ageInfo, ageBasis, ageYears, roleOf, roleStats, attentionAlerts, ATTENTION_AREAS, osUpdateProgress, daysUntil, mdmProfileExpiring, serviceExpiries, EXPIRY_SOON_DAYS, EXPIRY_URGENT_DAYS,
    sipState, gatekeeperState, firewallState, xprotectBehind, LOW_DISK_GB, freeGb, lowOnSpace,
    setSecurityFeed, securityFeed, exposurePlatform, osExposure, exploitedExposed, osLineEnded, daysMissingUpdate, LINE_ENDED_DAYS,
    PATCH_SPEED_GOAL, PATCH_SPEED_DAYS, releaseDays, releasesOn, patchedFor, patchSpeed, patchSpeedMedian,
    dashboardNumbers, DASHBOARD_TILES, DASHBOARD_MEASURES, DEFAULT_DASHBOARD, DASHBOARD_MAX_TILES, cleanDashboardLayout,
  };
}
