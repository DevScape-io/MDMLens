'use strict';

/**
 * MDMLens PDF reports — builds one self-contained HTML document per report
 * from the server's cached inventory. render-doc.py prints it to PDF.
 *
 * Seventeen reports, each in two depths:
 *   computers  Overview: macOS versions, models, management · Detailed: per-computer list
 *   mobile     Overview: iOS/iPadOS/tvOS versions, types, models · Detailed: per-device list
 *   apps       Overview: patching by app and site · Detailed: one chapter per tracked app
 *   compliance Overview: requirements, platforms, sites · Detailed: plus every device not compliant
 *   site       Overview / Detailed: one chapter per site
 *   lifecycle  Overview: age, warranty, forecast  · Detailed: by model + replacement list
 *   filevault  Overview: encryption status        · Detailed: per device & user (admin only)
 *   trends     Overview: one chart per measure     · Detailed: by measure, by site, snapshot table
 *   sitetrends Overview: movers per measure        · Detailed: every site ranked per measure
 *   monthly    Overview: month-end table           · Detailed: one table per measure
 *   growth     Overview: net change by month       · Detailed: by site
 *   adoption   Overview: version share over time   · Detailed: share tables
 *   executive  Overview: one page across the fleet · Detailed: all issues, trend, hardware, all sites
 *   security   Overview: controls and sites        · Detailed: every device with a gap
 *   eligibility Overview: can upgrade vs limited   · Detailed: device lists
 *   hardware   Overview: models, storage, sites    · Detailed: models, then model × storage per site
 *   assignments Overview: people with 2+ devices   · Detailed: each person's devices
 *
 * All numbers come from public/shared/fleet.js, the same logic the dashboard
 * page runs, so a report never disagrees with the screen.
 */

const fs = require('fs');
const path = require('path');
const F = require('../public/shared/fleet.js');

const REPORT_TYPES = ['computers', 'mobile', 'apps', 'compliance', 'site', 'lifecycle', 'filevault', 'trends',
  'sitetrends', 'monthly', 'growth', 'adoption', 'executive', 'security', 'eligibility', 'hardware', 'assignments', 'roles'];
const REFRESH_YEARS = 5;          // hardware refresh cycle used by the life-cycle report
// First month of the fiscal year, 0-based. Set per report from the admin
// setting (Admin settings → Display & reports); a build is synchronous.
let fiscalStart = 6;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// MDMLens brand kit (light theme) — see public/index.html for the token names.
const K = {
  ink: '#0B1220', muted: '#4A5568', line: '#E2E8F0', sunken: '#EDF1F7',
  cobalt: '#2453E6', older: '#A9BCF5', ok: '#15803D', warn: '#B45309', danger: '#B91C1C',
  mix: ['#16379E', '#2453E6', '#6D8DF0', '#A9BCF5', '#4A5568', '#94A3B8'],
};

const CSS = fs.readFileSync(path.join(__dirname, 'report.css'), 'utf8');

/* ── formatting ──────────────────────────────────────────────── */
const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const fmt = n => Number(n || 0).toLocaleString('en-US');
const pct = (a, b, d = 0) => (b ? (a / b * 100).toFixed(d) + '%' : '—');
const ratio = (a, b) => (b ? a / b * 100 : null);
const plural = (n, one, many) => (n === 1 ? one : (many || one + 's'));
const sum = (list, fn) => list.reduce((n, x) => n + fn(x), 0);
const byName = (a, b) => String(a.name || '').localeCompare(String(b.name || ''), undefined, { numeric: true });

function parseDate(v) {
  if (v === null || v === undefined || v === '') return null;
  const t = new Date(typeof v === 'string' ? v.replace(/([+-]\d{2})(\d{2})$/, '$1:$2') : v);
  return isNaN(t) || t.getFullYear() < 2001 ? null : t;
}

/* ── HTML blocks ─────────────────────────────────────────────── */
function header(ctx, eyebrow, title, subHTML) {
  return `<header class="head">
    <div class="head-main">
      <span class="eyebrow">${esc(eyebrow)}</span>
      <h1>${esc(title)}</h1>
      <span class="sub">${subHTML}</span>
    </div>
    <dl class="meta">
      <dt>Date</dt><dd>${esc(ctx.dateLabel)}</dd>
      <dt>Data as of</dt><dd>${esc(ctx.asOfLabel)}</dd>
      <dt>Reported by</dt><dd>${esc(ctx.reportedBy)}</dd>
    </dl>
  </header>`;
}

// items: [{label, value, sub}]
function kpis(items, { compact = false } = {}) {
  return `<div class="kpis${compact ? ' compact' : ''}" style="grid-template-columns:repeat(${items.length},minmax(0,1fr))">${items.map(k => `<div class="kpi">
      <span class="k-label">${esc(k.label)}</span>
      <span class="k-value">${esc(k.value)}</span>
      ${k.sub ? `<span class="k-sub">${esc(k.sub)}</span>` : ''}
    </div>`).join('')}</div>`;
}

function h2(title, noteText, { rule = false } = {}) {
  return `<div class="h2row${rule ? ' rule' : ''}"><h2>${esc(title)}</h2>${noteText ? `<span class="note">${esc(noteText)}</span>` : ''}</div>`;
}

// columns: [{label, right, mono, bold, nw, width}] (right-aligned and mono columns never wrap) · rows: arrays of cell text (or {html}) · last row bold when `total`
function table(columns, rows, { total = false, empty = 'Nothing to list.' } = {}) {
  if (!rows.length) return `<p class="empty">${esc(empty)}</p>`;
  const cell = (c, v) => {
    const cls = [c.right ? 'r' : '', c.mono ? 'mono' : '', c.bold ? 'b' : '', c.right || c.mono || c.nw ? 'nw' : ''].filter(Boolean).join(' ');
    const body = v && typeof v === 'object' ? v.html : esc(v ?? '');
    return `<td${cls ? ` class="${cls}"` : ''}>${body}</td>`;
  };
  return `<table>
    <thead><tr>${columns.map(c => `<th scope="col"${c.right ? ' class="r"' : ''}${c.width ? ` style="width:${c.width}"` : ''}>${esc(c.label)}</th>`).join('')}</tr></thead>
    <tbody>${rows.map((r, i) => `<tr${total && i === rows.length - 1 ? ' class="total"' : ''}>${columns.map((c, j) => cell(c, r[j])).join('')}</tr>`).join('')}</tbody>
  </table>`;
}

// rows: [{label, count, share, latest}] — bar width is relative to the biggest row
function barRows(rows, empty = 'No devices.') {
  if (!rows.length) return `<p class="empty">${esc(empty)}</p>`;
  const max = Math.max(1, ...rows.map(r => r.count));
  return rows.map(r => `<div class="bar-row">
      <span class="b-label">${esc(r.label)}</span>
      <span class="track"><span style="width:${Math.max(r.count / max * 100, 1).toFixed(1)}%;background:${r.latest ? K.cobalt : K.older}"></span></span>
      <span class="num">${fmt(r.count)}</span>
      <span class="num muted">${esc(r.share)}</span>
    </div>`).join('');
}

function legend(items) {
  return `<div class="legend">${items.map(([color, label]) => `<span><i style="background:${color}"></i>${esc(label)}</span>`).join('')}</div>`;
}

// parts: [{label, count, color}] → one stacked bar plus its key
function stacked(parts, { tall = false, keyColumns = 0 } = {}) {
  const total = sum(parts, p => p.count);
  if (!total) return `<p class="empty">No devices.</p>`;
  const shown = parts.filter(p => p.count > 0);
  return `<span class="stack${tall ? ' tall' : ''}">${shown.map(p => `<span style="flex:${p.count} 0 4px;background:${p.color}"></span>`).join('')}</span>
    <div class="stack-key"${keyColumns ? ` style="display:grid;grid-template-columns:repeat(${keyColumns},minmax(0,1fr))"` : ''}>${parts.map(p =>
      `<span><i style="background:${p.color}"></i><span><strong>${fmt(p.count)}</strong> ${esc(p.label)}</span></span>`).join('')}</div>`;
}

function keyPoints(points) {
  const list = points.filter(Boolean);
  if (!list.length) return '';
  return `<section class="points keep"><h2>Key points</h2><ul>${list.map(t => `<li>${esc(t)}</li>`).join('')}</ul></section>`;
}

function miniBar(value, color) {
  return { html: `<span class="mini"><span class="track"><span style="width:${Math.max(0, Math.min(100, value || 0)).toFixed(1)}%;background:${color}"></span></span><span>${value === null ? '—' : value.toFixed(1) + '%'}</span></span>` };
}

const chapter = html => `<section class="chapter">${html}</section>`;

/* ── shared calculations ─────────────────────────────────────── */
function makeContext(o) {
  const now = o.now || new Date();
  const tz = (() => { try { new Intl.DateTimeFormat('en-US', { timeZone: o.timeZone }); return o.timeZone; } catch { return undefined; } })();
  const dfmt = opts => new Intl.DateTimeFormat('en-US', { timeZone: tz, ...opts });
  const dateOnly = d => (d ? dfmt({ month: 'short', day: 'numeric', year: 'numeric' }).format(d) : '');

  const allC = o.computers || [], allM = o.mobile || [];
  // Fleet-wide versions plus the admin's patching policy: L.mac.target / L.ios.target.
  const L = F.fleetTargets(allC, allM, o.patchPolicy);
  const policyDefault = L.mac.target.isDefault && L.ios.target.isDefault;
  const siteName = key => (key === 'all' ? 'All sites' : (key === '-1' ? 'Unassigned' : (o.sites[key] || `Site ${key}`)));
  const seen = new Set([...allC, ...allM].map(F.siteKey));
  const named = [...seen].filter(k => k !== '-1').sort((a, b) => siteName(a).localeCompare(siteName(b)));
  const siteKeys = seen.has('-1') ? [...named, '-1'] : named;
  const site = o.site === 'all' || seen.has(o.site) ? o.site : 'all';

  const macOrdOf = c => F.macOrd(F.getMacMajor(F.normalizeVersion(c.operatingSystemVersion)));
  const iosOrdOf = d => F.iosOrd(F.getIOSMajor(F.normalizeVersion(d.osVersion)));
  // How many majors behind the fleet's newest: 0, 1, 2…, or null when unknown.
  const behind = (ord, latest) => (ord < 0 || latest < 0 ? null : Math.max(0, Math.floor(latest) - Math.floor(ord)));

  return {
    ...o, now, L, siteName, siteKeys, site, allC, allM,
    C: F.bySite(allC, site), M: F.bySite(allM, site),
    macBehind: c => behind(macOrdOf(c), L.mac.latestOrd),
    iosBehind: d => behind(iosOrdOf(d), L.ios.latestOrd),
    // What a device has to run to count as patched, e.g. "macOS 26" or "macOS 15 or newer".
    macName: L.mac.target.label,
    iosName: L.ios.target.label,
    osKpi: policyDefault ? 'On latest OS' : 'Meeting OS target',
    dateOnly,
    dateLabel: dateOnly(now),
    asOfLabel: o.dataAsOf ? dfmt({ month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(new Date(o.dataAsOf)) : '—',
    whereLabel: siteName(site),
  };
}

// Major version number at a given distance behind the fleet's newest.
const { macMajorAt, iosMajorAt } = F;

// States the patching policy on the page, so "on target" figures can be read correctly.
function policyNote(ctx, kinds) {
  const part = { mac: ['macOS', ctx.L.mac.target], ios: ['iOS, iPadOS &amp; tvOS', ctx.L.ios.target] };
  return `<p class="policy"><b>Patching target</b>${kinds.map(k => `<span>${part[k][0]}: ${esc(part[k][1].describe)}</span>`).join('')}</p>`;
}

// Top five versions (newest first) plus an "Other" row.
function versionBarRows(stats) {
  let rows = stats.all, other = 0;
  if (rows.length > 6) {
    const top = new Set([...rows].sort((a, b) => b.count - a.count).slice(0, 5));
    other = sum(rows.filter(r => !top.has(r)), r => r.count);
    rows = rows.filter(r => top.has(r));
  }
  const out = rows.map(r => ({ label: r.label, count: r.count, share: pct(r.count, stats.total), latest: r.latest }));
  if (other) out.push({ label: 'Other', count: other, share: pct(other, stats.total), latest: false });
  return out;
}

function fileVaultCounts(list) {
  const managed = list.filter(c => c.mdmManaged);
  const n = { managed: managed.length, encrypted: 0, encrypting: 0, off: 0, unknown: 0, keyEscrowed: 0, keyMissing: 0 };
  for (const c of managed) {
    const s = F.fvState(c);
    n[s]++;
    if (s === 'encrypted') {
      if (F.recoveryKeyState(c) === 'escrowed') n.keyEscrowed++;
      else n.keyMissing++;
    }
  }
  n.known = n.managed - n.unknown;
  return n;
}

const tokenPct = list => {
  const managed = list.filter(c => c.mdmManaged);
  return ratio(managed.filter(c => F.tokenState(c) === 'ok').length, managed.length);
};

function warrantyState(d, now) {
  const w = parseDate(d.warrantyDate);
  if (!w) return 'none';
  if (w < now) return 'expired';
  return (w - now) / 86400000 <= 90 ? 'soon' : 'active';
}
function warrantyText(d, now) {
  const w = parseDate(d.warrantyDate);
  if (!w) return 'None recorded';
  const my = new Intl.DateTimeFormat('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' }).format(w);
  return w < now ? `Expired ${w.getUTCFullYear()}` : `Expires ${my}`;
}

// The newest OS a device's model supports when that is not the current one, or
// null. Comes from the product database (else the built-in rules); a device
// already running something newer overrules it.
function cappedAt(d, kind) {
  const cap = F.osCeilingForModel(kind === 'computer' ? d.hardwareModel : d.model, kind);
  if (!cap) return null;
  const capMajor = parseInt(/(\d+)/.exec(cap)[1], 10);
  const major = parseInt(F.normalizeVersion(String((kind === 'computer' ? d.operatingSystemVersion : d.osVersion) || '')), 10);
  return !isNaN(major) && major > capMajor && major !== 10 ? null : cap;
}

// A fiscal year is named for the calendar year it ends in (a January start is just the calendar year).
const fiscalYear = d => (fiscalStart > 0 && d.getMonth() >= fiscalStart ? d.getFullYear() + 1 : d.getFullYear());
const refreshDate = d => { const t = F.ageBasis(d); if (!t) return null; const r = new Date(t); r.setFullYear(r.getFullYear() + REFRESH_YEARS); return r; };
// "Aug 14, 2020" (purchased) · "2021 model (est.)" · "Enrolled May 1, 2026"
function ageSince(ctx, d) {
  const a = F.ageInfo(d);
  if (!a) return '—';
  if (a.source === 'purchase') return `Purchased ${ctx.dateOnly(a.date)}`;
  if (a.source === 'model') return `${a.year} model (est.)`;
  return `Enrolled ${ctx.dateOnly(a.date)}`;
}
const ageText = y => (y === null ? '—' : `${y.toFixed(1)} yrs`);
const avg = list => (list.length ? sum(list, x => x) / list.length : null);

function requireDevices(list, what) {
  if (!list.length) {
    const err = new Error(`No ${what} in this selection.`);
    err.userError = true;
    throw err;
  }
}

/* ══════════════════════════════════════════════════════════════
   COMPUTER REPORT · MOBILE DEVICE REPORT
══════════════════════════════════════════════════════════════ */
function platformOverview(ctx, mac) {
  const list = mac ? ctx.C : ctx.M;
  requireDevices(list, mac ? 'computers' : 'mobile devices');
  const L = ctx.L;
  const target = mac ? L.mac.target : L.ios.target;
  const stats = F.versionStats(list, mac ? 'operatingSystemVersion' : 'osVersion', mac ? 'mac' : 'ios', target);
  const behindOf = mac ? ctx.macBehind : ctx.iosBehind;
  const onLatest = d => (mac ? F.meetsMacTarget(d, L) : F.meetsIOSTarget(d, L));
  const managed = list.filter(d => (mac ? d.mdmManaged : d.managed)).length;
  const latest = list.filter(onLatest).length;
  const behind = list.filter(d => (behindOf(d) ?? 0) >= 2).length;
  const latestName = mac ? ctx.macName : ctx.iosName;
  const noun = n => (mac ? plural(n, 'computer') : plural(n, 'device'));

  const models = F.countField(list, mac ? 'hardwareModel' : 'model', mac ? F.extractComputerFamily : F.extractMobileFamily);
  const keep = mac ? 4 : 6;   // the computer page also carries the security table; keep it to one sheet
  const top = models.slice(0, keep), rest = sum(models.slice(keep), m => m.count);
  const modelRows = top.map(m => ({ label: m.value, count: m.count, share: pct(m.count, list.length), latest: true }));
  if (rest) modelRows.push({ label: 'Other models', count: rest, share: pct(rest, list.length), latest: false });

  let middle;
  if (mac) {
    const tokenOk = list.filter(c => F.tokenState(c) === 'ok').length;
    const fv = fileVaultCounts(list);
    middle = `<section class="block keep">${h2('Management & security', `${fmt(managed)} managed ${plural(managed, 'computer')}`, { rule: true })}
      ${table([{ label: 'Measure' }, { label: 'Computers', right: true }, { label: 'Share', right: true, bold: true }], [
        ['Managed by Jamf Pro', fmt(managed), pct(managed, list.length, 1)],
        ['Bootstrap token escrowed (of managed)', fmt(tokenOk), pct(tokenOk, managed, 1)],
        ['FileVault on (of managed)', fmt(fv.encrypted), pct(fv.encrypted, fv.known, 1)],
        [`Two or more major versions behind`, fmt(behind), pct(behind, list.length, 1)],
      ])}</section>`;
  } else {
    const types = F.countField(list.map(d => ({ t: F.mobileType(d) })), 't');
    middle = `<section class="block keep">${h2('Device types', '', { rule: true })}
      ${stacked(types.map((t, i) => ({ label: t.value, count: t.count, color: K.mix[(i + 1) % K.mix.length] })), { tall: true })}</section>`;
  }

  let lagging = null;
  if (ctx.site === 'all' && ctx.siteKeys.length > 1) {
    const rows = ctx.siteKeys.map(k => { const d = F.bySite(list, k); return { name: ctx.siteName(k), n: d.length, p: ratio(d.filter(onLatest).length, d.length) }; })
      .filter(r => r.n >= 5).sort((a, b) => a.p - b.p);
    if (rows.length > 1 && rows[0].p < rows[rows.length - 1].p) lagging = rows[0];
  }

  return chapter(`
    ${header(ctx, `${mac ? 'Computer' : 'Mobile device'} report · Overview`, mac ? 'Computers' : 'Mobile devices',
      `${esc(ctx.orgName)} · ${esc(ctx.whereLabel)} · ${mac ? 'macOS' : 'iOS, iPadOS and tvOS'}`)}
    ${policyNote(ctx, [mac ? 'mac' : 'ios'])}
    ${kpis([
      { label: mac ? 'Computers' : 'Mobile devices', value: fmt(list.length), sub: `${fmt(managed)} managed` },
      { label: 'Unmanaged', value: fmt(list.length - managed), sub: `${pct(list.length - managed, list.length, 1)} of ${mac ? 'computers' : 'devices'}` },
      { label: `On ${latestName}`, value: pct(latest, list.length), sub: `${fmt(latest)} ${noun(latest)}` },
      { label: 'Two or more behind', value: fmt(behind), sub: 'Major versions' },
    ])}
    <section class="block keep">
      ${h2(mac ? 'macOS versions' : 'iOS, iPadOS & tvOS versions', `${fmt(list.length)} ${mac ? noun(list.length) : `mobile ${noun(list.length)}`}`, { rule: true })}
      ${barRows(versionBarRows(stats))}
      ${legend(target.isDefault ? [[K.cobalt, 'Latest major version in the fleet'], [K.older, 'Older versions']]
        : [[K.cobalt, `Meets the patching target (${target.label})`], [K.older, 'Below the target']])}
    </section>
    ${middle}
    <section class="block keep">${h2('Models', `${fmt(models.length)} model ${plural(models.length, 'family', 'families')}`, { rule: true })}
      <div class="model-bars">${barRows(modelRows)}</div>
    </section>
    ${keyPoints([
      `${pct(latest, list.length)} of ${mac ? 'computers' : 'mobile devices'} run ${latestName}.`,
      behind ? `${fmt(behind)} ${noun(behind)} ${behind === 1 ? 'is' : 'are'} two or more major versions behind.` : `No ${mac ? 'computer' : 'device'} is two or more major versions behind.`,
      lagging ? `${lagging.name} lags the most: ${lagging.p.toFixed(0)}% of its ${mac ? 'computers' : 'devices'} are on ${latestName}.` : null,
    ])}`);
}

function platformDetailed(ctx, mac) {
  const list = mac ? ctx.C : ctx.M;
  const noun = mac ? 'computer' : 'device';
  requireDevices(list, mac ? 'computers' : 'mobile devices');
  const field = mac ? 'operatingSystemVersion' : 'osVersion';
  const target = mac ? ctx.L.mac.target : ctx.L.ios.target;
  const meets = d => target.meets(d[field]);
  const stats = F.versionStats(list, field, mac ? 'mac' : 'ios', target);
  const latestOrd = mac ? ctx.L.mac.latestOrd : ctx.L.ios.latestOrd;
  const behindOf = mac ? ctx.macBehind : ctx.iosBehind;
  const managedOf = d => (mac ? d.mdmManaged : d.managed);
  const osName = mac ? 'macOS' : 'Version';
  const latestName = mac ? ctx.macName : ctx.iosName;
  const majorAt = mac ? macMajorAt : iosMajorAt;
  const verOf = d => F.normalizeVersion(String(d[field] || '').trim()) || 'Unknown';

  const groups = { 0: [], 1: [], 2: [], unknown: [] };
  for (const d of list) {
    const b = behindOf(d);
    groups[b === null ? 'unknown' : Math.min(b, 2)].push(d);
  }
  const newest = stats.all.find(r => r.label !== 'Unknown');
  const statusOf = (label, b) => {
    if (b === null) return 'Unknown';
    if (b === 0) return newest && label === newest.label ? 'Latest' : 'Latest major';
    return b === 1 ? 'One major behind' : (b === 2 ? 'Two majors behind' : `${b} majors behind`);
  };

  const versionRows = stats.all.map(r => {
    const devs = list.filter(d => verOf(d) === r.label);
    const m = devs.filter(managedOf).length;
    const status = statusOf(r.label, devs.length ? behindOf(devs[0]) : null);
    // With a policy other than "latest major", say on each row whether it passes.
    const verdict = target.isDefault || r.label === 'Unknown' ? '' : (r.latest ? ' · meets target' : ' · below target');
    return [r.label, fmt(r.count), pct(r.count, list.length, 1), fmt(m), fmt(r.count - m), status + verdict];
  });
  const managedTotal = list.filter(managedOf).length;
  versionRows.push(['Total', fmt(list.length), '100%', fmt(managedTotal), fmt(list.length - managedTotal), '']);

  const prevLabel = latestOrd >= 1 ? `${osName} ${majorAt(Math.floor(latestOrd) - 1)}` : 'One behind';
  const olderLabel = latestOrd >= 2 ? `${majorAt(Math.floor(latestOrd) - 2)} and older` : 'Older';
  const siteRow = (name, devs) => {
    const b = { 0: 0, 1: 0, 2: 0 };
    devs.forEach(d => { const x = behindOf(d); if (x !== null) b[Math.min(x, 2)]++; });
    return [name, fmt(b[0]), fmt(b[1]), fmt(b[2]), fmt(devs.length), pct(devs.filter(meets).length, devs.length, 1)];
  };
  const keys = ctx.site === 'all' ? ctx.siteKeys.filter(k => F.bySite(list, k).length) : [];
  const siteRows = keys.map(k => siteRow(ctx.siteName(k), F.bySite(list, k)));
  siteRows.push(siteRow(ctx.whereLabel, list));

  const onTarget = list.filter(meets).length;
  const notLatest = list.filter(d => !meets(d))
    .sort((a, b) => F.compareVersions(verOf(a) === 'Unknown' ? '0' : verOf(a), verOf(b) === 'Unknown' ? '0' : verOf(b)) || byName(a, b));
  const seenOf = d => ctx.dateOnly(parseDate(mac ? d.lastContactTime : d.lastInventory)) || '—';

  return chapter(`
    ${header(ctx, `${mac ? 'Computer' : 'Mobile device'} report · Detailed`, mac ? 'macOS versions' : 'iOS, iPadOS & tvOS versions',
      `${esc(ctx.orgName)} · ${esc(ctx.whereLabel)} · ${fmt(list.length)} ${mac ? plural(list.length, 'computer') : `mobile ${plural(list.length, 'device')}`}`)}
    ${policyNote(ctx, [mac ? 'mac' : 'ios'])}
    ${kpis([
      { label: `On ${latestName}`, value: `${fmt(onTarget)} · ${pct(onTarget, list.length, 1)}` },
      { label: newest ? `On latest (${newest.label})` : 'On latest', value: newest ? `${fmt(newest.count)} · ${pct(newest.count, list.length, 1)}` : '—' },
      { label: 'One major behind', value: fmt(groups[1].length) },
      { label: 'Two or more behind', value: fmt(groups[2].length) },
    ], { compact: true })}
    <section class="block">${h2('1. Versions in use')}
      ${table([{ label: 'Version', bold: true }, { label: mac ? 'Computers' : 'Devices', right: true }, { label: '% of fleet', right: true },
        { label: 'Managed', right: true }, { label: 'Unmanaged', right: true }, { label: 'Status' }], versionRows, { total: true })}
    </section>
    <section class="block">${h2('2. By site')}
      ${table([{ label: 'Site' }, { label: latestOrd >= 0 ? `${osName} ${majorAt(Math.floor(latestOrd))}` : 'Latest', right: true }, { label: prevLabel, right: true },
        { label: olderLabel, right: true }, { label: 'Total', right: true }, { label: `On ${latestName}`, right: true, bold: true }], siteRows, { total: true })}
    </section>
    <section class="block">${h2(`3. ${mac ? 'Computers' : 'Devices'} not on ${latestName}`, `${fmt(notLatest.length)} ${plural(notLatest.length, noun)} · oldest version first`)}
      ${table([{ label: mac ? 'Computer' : 'Device', bold: true }, { label: 'Serial', mono: true }, { label: 'Model' }, { label: mac ? 'macOS' : 'OS', nw: true },
        { label: 'Site' }, { label: mac ? 'Last check-in' : 'Last inventory', nw: true }],
        notLatest.map(d => [d.name || '(unnamed)', d.serialNumber || '—', (mac ? d.hardwareModel : d.model) || '—', mac ? (d[field] || '—') : F.osLabel(d),
          ctx.siteName(F.siteKey(d)), seenOf(d)]),
        { empty: `Every ${noun} in this selection is on ${latestName}.` })}
    </section>`);
}

/* ══════════════════════════════════════════════════════════════
   TRACKED APP REPORT
══════════════════════════════════════════════════════════════ */
function selectedApps(ctx) {
  let apps = ctx.trackedApps || [];
  if (!apps.length) {
    const err = new Error('No tracked apps are configured. An admin can add them under Admin settings → Tracked apps.');
    err.userError = true;
    throw err;
  }
  if (ctx.appBundleIds) apps = apps.filter(a => ctx.appBundleIds.includes(a.bundleId.toLowerCase()));
  if (!apps.length) {
    const err = new Error('Select at least one tracked app.');
    err.userError = true;
    throw err;
  }
  return apps;
}

// Which sites an app is tracked at, for a subtitle.
function appSitesLabel(ctx, a) {
  if (!a.sites) return 'All sites';
  return a.sites.length > 3 ? `${a.sites.length} sites` : a.sites.map(ctx.siteName).join(', ');
}

// A tracked app's devices: Macs for a Mac app, mobile devices otherwise. `key`: one site, or the selection.
const appDevs = (ctx, spec, key) => { const list = F.appDevices(spec, ctx.C, ctx.M); return key === undefined ? list : F.bySite(list, key); };
const appAll = (ctx, spec) => F.appDevices(spec, ctx.allC, ctx.allM);

/* Tracked apps are reported on patching only: of the devices that have the
   app, how many run the latest version seen in the fleet. An app isn't
   expected on every device, so "not installed" is never counted. */
function appsOverview(ctx) {
  const specs = selectedApps(ctx);
  const stats = specs.map(s => F.appStats(s, appDevs(ctx, s), appAll(ctx, s)));
  const installs = sum(stats, a => a.installed);
  if (!installs) {
    const err = new Error('None of the selected apps is installed on a managed device in this selection.');
    err.userError = true;
    throw err;
  }
  const onLatest = sum(stats, a => a.latestCount);
  const behind = sum(stats, a => a.outdated.length);
  const share = a => (a.installed ? a.latestCount / a.installed * 100 : 0);

  const pinned = stats.filter(a => a.targetSet);
  const targetNote = `<p class="policy"><b>Patching target</b>${pinned.map(a => `<span>${esc(a.name)}: ${esc(a.targetLabel)}</span>`).join('')}<span>${
    pinned.length === stats.length ? '' : `${pinned.length ? 'Other apps' : 'Each app'}: the newest version installed in the fleet`}</span></p>`;

  const cols = stats.slice(0, 4);   // the site table has room for four apps
  const siteRow = (name, key) => [name, ...cols.map(a => {
    const x = F.appStats(a, appDevs(ctx, a, key), appAll(ctx, a));
    return x.installed ? `${pct(x.latestCount, x.installed)} of ${fmt(x.installed)}` : '—';
  })];
  const keys = ctx.site === 'all' ? ctx.siteKeys.filter(k => stats.some(a => F.appStats(a, appDevs(ctx, a, k)).installed)) : [];
  const siteRows = [...keys.map(k => siteRow(ctx.siteName(k), k)), siteRow(ctx.whereLabel)];

  const ranked = stats.filter(a => a.installed).sort((a, b) => share(b) - share(a));
  const best = ranked[0], worst = ranked[ranked.length - 1];

  return chapter(`
    ${header(ctx, 'Tracked app report · Overview', 'Tracked app patching', `${esc(ctx.orgName)} · ${esc(ctx.whereLabel)} · ${fmt(installs)} ${plural(installs, 'install')} across ${fmt(specs.length)} ${plural(specs.length, 'app')}`)}
    ${kpis([
      { label: 'Apps tracked', value: fmt(specs.length), sub: (() => { const macs = specs.filter(x => F.appPlatform(x) === 'mac').length; return macs === specs.length ? 'Mac apps' : macs ? 'iPhone, iPad and Mac apps' : 'iPhone and iPad apps'; })() },
      { label: 'Installs', value: fmt(installs), sub: 'On managed devices' },
      { label: pinned.length ? 'On target version' : 'On latest version', value: pct(onLatest, installs), sub: `${fmt(onLatest)} of ${fmt(installs)} ${plural(installs, 'install')}` },
      { label: 'Need an update', value: fmt(behind), sub: behind ? 'Installs on an older version' : 'Everything is current' },
    ])}
    ${targetNote}
    <section class="block">${h2('Patching by app', `Share of installs on the ${pinned.length ? 'target' : 'latest'} version`, { rule: true })}
      ${stats.map(a => `<div class="app-row keep">
        <span class="app-id"><b>${esc(a.name)}</b><span class="mono muted">${esc(a.bundleId)}</span><span class="muted">${esc(appSitesLabel(ctx, a))}</span></span>
        <span class="app-bar"><span class="track tall"><span style="width:${share(a).toFixed(1)}%;background:${K.cobalt}"></span></span>
          <span class="muted">${a.installed ? `${fmt(a.installed)} installed · ${fmt(a.latestCount)} on ${esc(a.targetLabel)} · ${fmt(a.outdated.length)} on an older version` : 'Not installed on any device in this selection'}</span></span>
        <span class="app-pct">${pct(a.latestCount, a.installed)}</span>
      </div>`).join('')}
    </section>
    <section class="block keep">${h2('Patching by site', `On the ${pinned.length ? 'target' : 'latest'} version, of the devices that have the app${stats.length > cols.length ? ` · first ${cols.length} apps shown` : ''}`)}
      ${table([{ label: 'Site' }, ...cols.map(a => ({ label: a.name, right: true }))], siteRows, { total: true })}
    </section>
    ${keyPoints([
      behind ? `${fmt(behind)} ${plural(behind, 'install')} ${behind === 1 ? 'is' : 'are'} on an older version and ${behind === 1 ? 'needs' : 'need'} an update.` : `Every install is on the ${pinned.length ? 'target' : 'latest'} version.`,
      `${best.name} is the most current: ${pct(best.latestCount, best.installed)} of its ${fmt(best.installed)} ${plural(best.installed, 'install')} ${best.installed === 1 ? 'is' : 'are'} on ${best.targetLabel}.`,
      ranked.length > 1 && worst.outdated.length ? `${worst.name} is furthest behind: ${fmt(worst.outdated.length)} of ${fmt(worst.installed)} ${plural(worst.installed, 'install')} still ${worst.outdated.length === 1 ? 'runs' : 'run'} a version older than ${worst.target}.` : null,
    ])}`);
}

function appsDetailed(ctx) {
  const specs = selectedApps(ctx);

  return specs.map((spec, idx) => {
    const a = F.appStats(spec, appDevs(ctx, spec), appAll(ctx, spec));
    const versionRows = a.versionRows.map(v => [v.latest ? `${v.label} (${a.targetSet ? 'meets target' : 'latest'})` : v.label, fmt(v.count), pct(v.count, a.installed, 1)]);
    versionRows.push(['Total', fmt(a.installed), a.installed ? '100%' : '—']);
    const siteRow = (name, key) => {
      const x = F.appStats(spec, appDevs(ctx, spec, key), appAll(ctx, spec));
      return [name, fmt(x.installed), fmt(x.latestCount), fmt(x.outdated.length), pct(x.latestCount, x.installed)];
    };
    const keys = ctx.site === 'all' ? ctx.siteKeys.filter(k => F.appStats(spec, appDevs(ctx, spec, k)).installed) : [];
    const siteRows = [...keys.map(k => siteRow(ctx.siteName(k), k)), siteRow(ctx.whereLabel)];
    const outdated = [...a.outdated].sort((x, y) => ctx.siteName(F.siteKey(x.device)).localeCompare(ctx.siteName(F.siteKey(y.device))) || byName(x.device, y.device));

    return chapter(`
      ${header(ctx, 'Tracked app report · Detailed', spec.name,
        `<span class="mono">${esc(a.bundleId)}</span> · App ${idx + 1} of ${specs.length} · ${esc(ctx.whereLabel)} · Tracked at: ${esc(appSitesLabel(ctx, a))}`)}
      <p class="policy"><b>Patching target</b><span>${a.targetSet ? `Version ${esc(a.targetLabel)}${a.highest ? ` · newest installed is ${esc(a.highest)}` : ''}` : 'The newest version installed in the fleet'}</span></p>
      ${kpis([
        { label: 'Installed', value: fmt(a.installed) },
        { label: a.targetSet ? 'Target version' : 'Latest version', value: a.target || '—' },
        { label: a.targetSet ? 'On target' : 'On latest', value: a.installed ? `${fmt(a.latestCount)} · ${pct(a.latestCount, a.installed)}` : '—' },
        { label: 'Need an update', value: fmt(a.outdated.length) },
      ], { compact: true })}
      <div class="two">
        <section class="block">${h2('1. Installed versions')}
          ${table([{ label: 'Version', bold: true }, { label: 'Devices', right: true }, { label: 'Share', right: true }], versionRows, { total: true })}
        </section>
        <section class="block">${h2('2. Patching by site')}
          ${table([{ label: 'Site' }, { label: 'Installed', right: true }, { label: a.targetSet ? 'On target' : 'On latest', right: true }, { label: 'Behind', right: true }, { label: '%', right: true, bold: true }], siteRows, { total: true })}
        </section>
      </div>
      <section class="block">${h2('3. Devices on an older version', `${fmt(outdated.length)} ${plural(outdated.length, 'device')} · by site, then name`)}
        ${table([{ label: 'Device', bold: true }, { label: 'Serial', mono: true }, { label: 'Version', nw: true }, { label: 'Model' }, { label: 'OS', nw: true }, { label: 'Site' }, { label: 'Last seen', nw: true }],
          outdated.map(({ device: d, version }) => [d.name || '(unnamed)', d.serialNumber || '—', version, d.model || d.hardwareModel || '—', F.osLabel(d), ctx.siteName(F.siteKey(d)), ctx.dateOnly(F.lastSeen(d)) || '—']),
          { empty: a.installed ? `Every device with ${spec.name} is on ${a.targetSet ? 'the target version or newer' : 'the latest version'}.` : `${spec.name} is not installed on any device in this selection.` })}
      </section>`);
  }).join('');
}

/* ══════════════════════════════════════════════════════════════
   COMPLIANCE REPORT
   Every managed device a requirement applies to must meet it. Shares are of
   the devices that can be judged; those the inventory says nothing about are
   counted apart. ctx.compliancePlatform: 'all', 'mac' or 'mobile'.
══════════════════════════════════════════════════════════════ */
const PLATFORM_WORDS = { all: 'Macs, iPhone and iPad', mac: 'Macs', mobile: 'iPhone and iPad' };
function complianceFacts(ctx) {
  const all = ctx.requirements || [];
  if (!all.length) userFail('No compliance requirements are set. An admin can add them under Admin settings → Compliance requirements.');
  const has = p => all.some(r => F.reqPlatform(r) === p);
  // Asked for one platform that has no requirements: say so rather than print an empty report.
  const platform = ctx.compliancePlatform === 'mac' || ctx.compliancePlatform === 'mobile' ? ctx.compliancePlatform : 'all';
  if (platform !== 'all' && !has(platform)) userFail(`No compliance requirement applies to ${PLATFORM_WORDS[platform]}.`);
  const reqs = all.filter(r => platform === 'all' || F.reqPlatform(r) === platform);
  const rows = F.complianceRows(reqs, ctx.C, ctx.M, platform);
  if (!rows.length) userFail('No managed device in this selection has a compliance requirement.');
  const stats = reqs.map(r => F.reqStats(r, F.reqDevices(r, ctx.C, ctx.M)));
  const counts = F.complianceCounts(rows);
  const both = platform === 'all' && has('mac') && has('mobile');
  const perPlatform = both ? ['mac', 'mobile'].map(p => ({ p, ...F.complianceCounts(rows.filter(x => x.platform === p)) })) : [];
  return { platform, reqs, rows, stats, counts, both, perPlatform };
}
const cmpPct = c => pct(c.compliant, c.judged);
function complianceTables(ctx, x) {
  const row = (label, c) => [label, fmt(c.devices), fmt(c.compliant), fmt(c.failing), fmt(c.unknown), cmpPct(c)];
  const cols = first => [{ label: first, bold: true }, { label: 'Devices', right: true }, { label: 'Compliant', right: true }, { label: 'Not compliant', right: true }, { label: "Can't judge", right: true }, { label: 'Compliant %', right: true, bold: true }];
  const platformTable = x.both ? `<section class="block keep">${h2('By platform', 'Macs and mobile devices apart, then together')}
    ${table(cols('Devices'), [...x.perPlatform.map(c => row(PLATFORM_WORDS[c.p], c)), row('All devices', x.counts)], { total: true })}</section>` : '';
  const keys = ctx.site === 'all' ? ctx.siteKeys.filter(k => x.rows.some(r => F.siteKey(r.device) === k)) : [];
  const siteRows = [...keys.map(k => row(ctx.siteName(k), F.complianceCounts(x.rows.filter(r => F.siteKey(r.device) === k)))), row(ctx.whereLabel, x.counts)];
  const siteTable = `<section class="block keep">${h2('By site', 'Compliant: meets every requirement that applies to it')}${table(cols('Site'), siteRows, { total: true })}</section>`;
  return platformTable + siteTable;
}
// The most common way a requirement fails, for one line.
function topFailure(s) {
  const why = new Map();
  s.failed.forEach(x => why.set(x.why || x.reason, (why.get(x.why || x.reason) || 0) + 1));
  const top = [...why].sort((a, b) => b[1] - a[1])[0];
  return top ? `${top[0]} (${fmt(top[1])})` : '';
}
function requirementRows(ctx, x) {
  return x.stats.map(s => {
    const share = s.judged ? s.met / s.judged * 100 : 0;
    return `<div class="app-row keep">
      <span class="app-id"><b>${esc(s.name)}</b><span class="muted">${esc(PLATFORM_WORDS[s.platform])} · ${esc(s.sites ? (s.sites.length > 3 ? `${s.sites.length} sites` : s.sites.map(ctx.siteName).join(', ')) : 'All sites')}</span></span>
      <span class="app-bar"><span class="muted">${esc(s.describe)}</span><span class="track tall"><span style="width:${share.toFixed(1)}%;background:${s.failed.length ? K.danger : K.ok}"></span></span>
        <span class="muted">${s.judged ? `${fmt(s.met)} of ${fmt(s.judged)} met · ${fmt(s.failed.length)} not met${s.unknown.length ? ` · ${fmt(s.unknown.length)} can't be judged` : ''}${s.failed.length ? ` · most often: ${esc(topFailure(s))}` : ''}` : 'No managed device in this selection to judge'}</span></span>
      <span class="app-pct">${pct(s.met, s.judged)}</span>
    </div>`;
  }).join('');
}
function compliancePoints(x) {
  const worst = x.stats.filter(s => s.judged).sort((a, b) => a.met / a.judged - b.met / b.judged)[0];
  const unknown = x.counts.unknown;
  return keyPoints([
    x.counts.failing ? `${fmt(x.counts.failing)} of ${fmt(x.counts.judged)} ${plural(x.counts.judged, 'device')} (${pct(x.counts.failing, x.counts.judged)}) ${x.counts.failing === 1 ? 'misses' : 'miss'} at least one requirement.` : 'Every device that could be judged meets all of its requirements.',
    x.both ? x.perPlatform.map(c => `${PLATFORM_WORDS[c.p]}: ${cmpPct(c)} compliant`).join('; ') + '.' : null,
    worst && worst.failed.length ? `${worst.name} is met least often: ${pct(worst.met, worst.judged)} of ${fmt(worst.judged)} ${plural(worst.judged, 'device')}; most often because: ${topFailure(worst)}.` : null,
    unknown ? `${fmt(unknown)} ${plural(unknown, 'device')} could not be judged, because Jamf Pro's inventory did not include what a requirement checks. Check the API role's privileges.` : null,
  ]);
}
function complianceOverview(ctx) {
  const x = complianceFacts(ctx);
  return chapter(`
    ${header(ctx, 'Compliance report · Overview', 'Compliance', `${esc(ctx.orgName)} · ${esc(ctx.whereLabel)} · ${esc(PLATFORM_WORDS[x.platform])}`)}
    ${kpis([
      { label: 'Compliant', value: cmpPct(x.counts), sub: `${fmt(x.counts.compliant)} of ${fmt(x.counts.judged)} managed ${plural(x.counts.judged, 'device')}` },
      { label: 'Not compliant', value: fmt(x.counts.failing), sub: x.counts.failing ? 'Missing one or more requirements' : 'None' },
      { label: "Can't be judged", value: fmt(x.counts.unknown), sub: x.counts.unknown ? 'The inventory does not say' : 'Every device was checked' },
      { label: 'Requirements', value: fmt(x.reqs.length), sub: PLATFORM_WORDS[x.platform] },
    ])}
    <section class="block">${h2('Requirements', 'Share of the devices each applies to that meet it', { rule: true })}${requirementRows(ctx, x)}</section>
    ${complianceTables(ctx, x)}
    ${compliancePoints(x)}`);
}
function complianceDetailed(ctx) {
  const x = complianceFacts(ctx);
  const failing = x.rows.filter(r => r.state === 'failing')
    .sort((a, b) => ctx.siteName(F.siteKey(a.device)).localeCompare(ctx.siteName(F.siteKey(b.device))) || byName(a.device, b.device));
  const reqTable = table([{ label: 'Requirement', bold: true }, { label: 'What is checked' }, { label: 'On', nw: true }, { label: 'Met', right: true }, { label: 'Not met', right: true }, { label: "Can't judge", right: true }, { label: '%', right: true, bold: true }],
    x.stats.map(s => [s.name, s.describe, PLATFORM_WORDS[s.platform], fmt(s.met), fmt(s.failed.length), fmt(s.unknown.length), pct(s.met, s.judged)]));
  return chapter(`
    ${header(ctx, 'Compliance report · Detailed', 'Compliance', `${esc(ctx.orgName)} · ${esc(ctx.whereLabel)} · ${esc(PLATFORM_WORDS[x.platform])}`)}
    ${kpis([
      { label: 'Compliant', value: cmpPct(x.counts), sub: `${fmt(x.counts.compliant)} of ${fmt(x.counts.judged)}` },
      { label: 'Not compliant', value: fmt(x.counts.failing) },
      { label: "Can't be judged", value: fmt(x.counts.unknown) },
      { label: 'Requirements', value: fmt(x.reqs.length) },
    ], { compact: true })}
    <section class="block">${h2('1. Requirements')}${reqTable}</section>
    ${complianceTables(ctx, x).replace('<h2>By platform', '<h2>2. By platform').replace('<h2>By site', `<h2>${x.both ? 3 : 2}. By site`)}`)
  + chapter(`
    ${header(ctx, 'Compliance report · Detailed', 'Devices not compliant', `${esc(ctx.orgName)} · ${esc(ctx.whereLabel)} · ${fmt(failing.length)} ${plural(failing.length, 'device')} · by site, then name`)}
    <section class="block">${table([{ label: 'Device', bold: true }, { label: 'Serial', mono: true }, { label: 'Not met, and why' }, { label: 'Model' }, { label: 'Site' }, { label: 'Last seen', nw: true }],
      failing.map(r => [r.device.name || '(unnamed)', r.device.serialNumber || '—', { html: r.failed.map(f => `<b>${esc(f.req.name)}</b>: ${esc(f.reason)}`).join('<br>') },
        r.device.model || r.device.hardwareModel || '—', ctx.siteName(F.siteKey(r.device)), ctx.dateOnly(F.lastSeen(r.device)) || '—']),
      { empty: 'Every device that could be judged meets all of its requirements.' })}</section>`);
}

/* ══════════════════════════════════════════════════════════════
   SITE REPORT — one chapter per site
══════════════════════════════════════════════════════════════ */
function siteFacts(ctx, key) {
  const C = F.bySite(ctx.allC, key), M = F.bySite(ctx.allM, key), L = ctx.L;
  return {
    key, name: ctx.siteName(key), C, M,
    cManaged: C.filter(c => c.mdmManaged).length, mManaged: M.filter(d => d.managed).length,
    cLatest: C.filter(c => F.meetsMacTarget(c, L)).length, mLatest: M.filter(d => F.meetsIOSTarget(d, L)).length,
    // Hardware able to run an OS that meets the target: the base of the second OS number.
    cAble: C.filter(c => F.macCanMeetTarget(c, L)).length, mAble: M.filter(d => F.iosCanMeetTarget(d, L)).length,
    fv: fileVaultCounts(C),
  };
}
const idLabel = key => (key === '-1' ? 'Devices with no Jamf site' : `Jamf site ID ${key}`);
const pts = (a, b) => (a === null || b === null ? '—' : `${a - b >= 0 ? '+' : '−'}${Math.abs(a - b).toFixed(Math.abs(a - b) < 10 ? 1 : 0)} pts`);
const pctOrDash = (v, d = 0) => (v === null ? '—' : v.toFixed(d) + '%');

function siteChapters(ctx, fn) {
  const keys = ctx.site === 'all' ? ctx.siteKeys : [ctx.site];
  requireDevices(keys, 'sites with devices');
  return keys.map(k => fn(ctx, siteFacts(ctx, k))).join('');
}

function siteOverview(ctx, s) {
  const org = { C: ctx.allC, M: ctx.allM };
  const total = s.C.length + s.M.length;
  const orgTotal = org.C.length + org.M.length;
  const orgLatest = org.C.filter(c => F.meetsMacTarget(c, ctx.L)).length + org.M.filter(d => F.meetsIOSTarget(d, ctx.L)).length;
  const unmanagedC = s.C.length - s.cManaged, unmanagedM = s.M.length - s.mManaged;

  const mixCounts = new Map();
  s.C.forEach(c => { const k = F.computerKind(c); mixCounts.set(k, (mixCounts.get(k) || 0) + 1); });
  s.M.forEach(d => { const k = F.mobileType(d); mixCounts.set(k, (mixCounts.get(k) || 0) + 1); });
  const mixOrder = ['Mac laptops', 'Mac desktops', 'iPad', 'iPhone', 'Apple TV', 'iPod touch', 'Other'];
  const mix = mixOrder.filter(k => mixCounts.get(k)).map((k, i) => ({ label: k, count: mixCounts.get(k), color: K.mix[i % K.mix.length] }));

  const osBlock = (title, list, behindOf, latestOrd, osName, majorAt) => {
    if (!list.length) return `<section class="block">${h2(title, '', { rule: true })}<p class="empty">No devices at this site.</p></section>`;
    const b = { 0: 0, 1: 0, 2: 0 };
    list.forEach(d => { const x = behindOf(d); if (x !== null) b[Math.min(x, 2)]++; });
    const o = Math.floor(latestOrd);
    const rows = [[`${osName} ${majorAt(o)}`, b[0]], [`${osName} ${majorAt(o - 1)}`, b[1]], [`${osName} ${majorAt(o - 2)} and older`, b[2]]];
    return `<section class="block">${h2(title, '', { rule: true })}
      ${rows.map(([label, n], i) => `<div class="os-row"><span class="os-top"><b>${esc(label)}</b><span class="num">${fmt(n)} · ${pct(n, list.length)}</span></span>
        <span class="track"><span style="width:${(n / list.length * 100).toFixed(1)}%;background:${i === 0 ? K.cobalt : K.older}"></span></span></div>`).join('')}
    </section>`;
  };

  const orgFv = fileVaultCounts(org.C);
  const orgC = org.C.filter(c => F.meetsMacTarget(c, ctx.L)).length, orgM = org.M.filter(d => F.meetsIOSTarget(d, ctx.L)).length;
  const orgCAble = org.C.filter(c => F.macCanMeetTarget(c, ctx.L)).length, orgMAble = org.M.filter(d => F.iosCanMeetTarget(d, ctx.L)).length;
  // The second OS number gets a row only where some hardware cannot run the target; otherwise it repeats the row above.
  const health = [
    [`Computers on ${ctx.macName}`, ratio(s.cLatest, s.C.length), ratio(orgC, org.C.length), 0],
    s.cAble < s.C.length || orgCAble < org.C.length ? ['… among computers that can run it', ratio(s.cLatest, s.cAble), ratio(orgC, orgCAble), 0] : null,
    [`Mobile devices on ${ctx.iosName}`, ratio(s.mLatest, s.M.length), ratio(orgM, org.M.length), 0],
    s.mAble < s.M.length || orgMAble < org.M.length ? ['… among mobile devices that can run it', ratio(s.mLatest, s.mAble), ratio(orgM, orgMAble), 0] : null,
    ['Bootstrap token escrowed (managed Macs)', tokenPct(s.C), tokenPct(org.C), 1],
    ['FileVault on (managed Macs)', ratio(s.fv.encrypted, s.fv.known), ratio(orgFv.encrypted, orgFv.known), 1],
    ...(ctx.trackedApps || []).filter(spec => F.appApplies(spec, { siteId: s.key })).slice(0, 4).map(spec => {
      const a = F.appStats(spec, F.appDevices(spec, s.C, s.M), F.appDevices(spec, org.C, org.M)), o = F.appStats(spec, F.appDevices(spec, org.C, org.M));
      return [`${spec.name} on ${o.targetSet ? `${o.target} or newer` : 'latest version'} (where installed)`, ratio(a.latestCount, a.installed), ratio(o.latestCount, o.installed), 0];
    }),
  ].filter(Boolean).map(([k, a, b, d]) => [k, pctOrDash(a, d), pctOrDash(b, d), pts(a, b)]);

  return chapter(`
    ${header(ctx, 'Site report · Overview', s.name, `${esc(ctx.orgName)} · ${esc(idLabel(s.key))} · ${fmt(total)} ${plural(total, 'device')}`)}
    ${policyNote(ctx, ['mac', 'ios'])}
    ${kpis([
      { label: 'Computers', value: fmt(s.C.length), sub: `${fmt(s.cManaged)} managed` },
      { label: 'Mobile devices', value: fmt(s.M.length), sub: `${fmt(s.mManaged)} managed` },
      { label: ctx.osKpi, value: pct(s.cLatest + s.mLatest, total), sub: `All sites: ${pct(orgLatest, orgTotal)}` },
      { label: 'Unmanaged', value: fmt(unmanagedC + unmanagedM), sub: `${fmt(unmanagedC)} ${plural(unmanagedC, 'computer')} · ${fmt(unmanagedM)} mobile` },
    ])}
    <section class="block keep">${h2('Device mix', '', { rule: true })}
      ${stacked(mix, { tall: true, keyColumns: Math.max(mix.length, 1) })}
    </section>
    <div class="two keep">
      ${osBlock('macOS', s.C, ctx.macBehind, ctx.L.mac.latestOrd, 'macOS', macMajorAt)}
      ${osBlock('iOS, iPadOS & tvOS', s.M, ctx.iosBehind, ctx.L.ios.latestOrd, 'Version', iosMajorAt)}
    </div>
    <section class="block keep">${h2('Health compared with the whole organization')}
      ${table([{ label: 'Measure' }, { label: s.name, right: true, bold: true }, { label: 'All sites', right: true }, { label: 'Difference', right: true, bold: true }], health)}
    </section>`);
}

function siteDetailed(ctx, s) {
  const total = s.C.length + s.M.length;
  const orgTotal = ctx.allC.length + ctx.allM.length;
  const orgLatest = ctx.allC.filter(c => F.meetsMacTarget(c, ctx.L)).length + ctx.allM.filter(d => F.meetsIOSTarget(d, ctx.L)).length;
  const managedC = s.C.filter(c => c.mdmManaged);
  const tokenMissing = managedC.filter(c => F.tokenState(c) === 'warn').length;
  const oldC = s.C.filter(c => (F.ageYears(c, ctx.now) ?? 0) >= REFRESH_YEARS).length;
  const oldM = s.M.filter(d => (F.ageYears(d, ctx.now) ?? 0) >= REFRESH_YEARS).length;

  const modelRows = (list, field, onLatest) => {
    const groups = new Map();
    list.forEach(d => { const k = String(d[field] || '').trim() || 'Unknown'; (groups.get(k) || groups.set(k, []).get(k)).push(d); });
    const sorted = [...groups].sort((a, b) => b[1].length - a[1].length);
    const top = sorted.slice(0, 6), rest = sorted.slice(6).flatMap(([, v]) => v);
    const row = (name, devs) => [name, fmt(devs.length), pct(devs.filter(onLatest).length, devs.length)];
    const rows = top.map(([k, v]) => row(k, v));
    if (rest.length) rows.push(row('Other models', rest));
    rows.push(row('Total', list));
    return rows;
  };

  // Tracked apps: only installs on an older version count (apps aren't expected everywhere).
  const outdatedApps = (ctx.trackedApps || []).map(spec => {
    const a = F.appStats(spec, F.appDevices(spec, s.C, s.M), appAll(ctx, spec));
    return { name: spec.name, target: a.target, versions: new Map(a.outdated.map(r => [r.device, r.version])) };
  });

  const issues = [];
  for (const c of s.C) {
    const why = [];
    if (!c.mdmManaged) why.push('Unmanaged');
    else {
      if (F.fvState(c) === 'off') why.push('FileVault not enabled');
      if (F.tokenState(c) === 'warn') why.push('Bootstrap token not escrowed');
    }
    const b = ctx.macBehind(c);
    if (b !== null && b >= 2) why.push(b === 2 ? 'Two majors behind' : `${b} majors behind`);
    for (const app of outdatedApps) if (app.versions.has(c)) why.push(`${app.name} ${app.versions.get(c)} is out of date (target ${app.target})`);
    if (why.length) issues.push([c.name || '(unnamed)', 'Computer', c.hardwareModel || '—', c.operatingSystemVersion ? `macOS ${c.operatingSystemVersion}` : '—', why.join(' · ')]);
  }
  for (const d of s.M) {
    const why = [];
    if (!d.managed) why.push('Unmanaged');
    const b = ctx.iosBehind(d);
    const cap = cappedAt(d, 'mobile');
    if (cap && b !== null && b >= 1) why.push(`Can’t update past ${cap}`);
    else if (b !== null && b >= 2) why.push(b === 2 ? 'Two majors behind' : `${b} majors behind`);
    for (const app of outdatedApps) if (app.versions.has(d)) why.push(`${app.name} ${app.versions.get(d)} is out of date (target ${app.target})`);
    if (why.length) issues.push([d.name || '(unnamed)', F.mobileType(d), d.model || '—', F.osLabel(d), why.join(' · ')]);
  }

  return chapter(`
    ${header(ctx, 'Site report · Detailed', s.name,
      `${esc(ctx.orgName)} · ${esc(idLabel(s.key))} · ${fmt(s.C.length)} ${plural(s.C.length, 'computer')} · ${fmt(s.M.length)} mobile ${plural(s.M.length, 'device')}`)}
    ${policyNote(ctx, ['mac', 'ios'])}
    <section class="block keep">${h2('1. Compliance summary')}
      ${kpis([
        { label: 'Managed', value: pct(s.cManaged + s.mManaged, total, 1), sub: `${fmt(total - s.cManaged - s.mManaged)} unmanaged` },
        { label: ctx.osKpi, value: pct(s.cLatest + s.mLatest, total), sub: `All sites: ${pct(orgLatest, orgTotal)}` },
        { label: 'Bootstrap token', value: pctOrDash(tokenPct(s.C), 1), sub: `${fmt(tokenMissing)} not escrowed` },
        { label: 'FileVault on', value: pct(s.fv.encrypted, s.fv.known, 1), sub: `${fmt(s.fv.off)} not enabled` },
        { label: `Past ${REFRESH_YEARS} years`, value: fmt(oldC + oldM), sub: `${fmt(oldC)} ${plural(oldC, 'Mac')} · ${fmt(oldM)} mobile` },
      ], { compact: true })}
    </section>
    <div class="two">
      <section class="block">${h2('2. Computers by model')}
        ${table([{ label: 'Model' }, { label: 'Count', right: true }, { label: `On ${ctx.macName}`, right: true }],
          s.C.length ? modelRows(s.C, 'hardwareModel', c => F.meetsMacTarget(c, ctx.L)) : [], { total: true, empty: 'No computers at this site.' })}
      </section>
      <section class="block">${h2('Mobile devices by model')}
        ${table([{ label: 'Model' }, { label: 'Count', right: true }, { label: `On ${ctx.iosName}`, right: true }],
          s.M.length ? modelRows(s.M, 'model', d => F.meetsIOSTarget(d, ctx.L)) : [], { total: true, empty: 'No mobile devices at this site.' })}
      </section>
    </div>
    <section class="block">${h2('3. Devices needing attention', `${fmt(issues.length)} ${plural(issues.length, 'device')}`)}
      ${table([{ label: 'Device', bold: true, nw: true }, { label: 'Type', nw: true }, { label: 'Model' }, { label: 'OS', nw: true }, { label: 'Issue' }], issues,
        { empty: 'No device at this site needs attention.' })}
    </section>`);
}

/* ══════════════════════════════════════════════════════════════
   DEVICE LIFE CYCLE
══════════════════════════════════════════════════════════════ */
function lifecycleFacts(ctx) {
  const now = ctx.now;
  const fy = fiscalYear(now);
  const withAge = list => list.map(d => ({ d, age: F.ageYears(d, now), due: refreshDate(d) }));
  const C = withAge(ctx.C), M = withAge(ctx.M);
  const dated = x => x.age !== null;
  const all = [...C, ...M];
  const bySource = src => all.filter(x => (F.ageInfo(x.d) || {}).source === src).length;
  const src = { purchase: bySource('purchase'), model: bySource('model'), enrolled: bySource('enrolled'), none: all.filter(x => !dated(x)).length };
  // One sentence per source actually used, so the reader knows how firm the ages are.
  const parts = [];
  if (src.purchase) parts.push(`${fmt(src.purchase)} from the purchase date in Jamf Pro`);
  if (src.model) parts.push(`${fmt(src.model)} estimated from the model’s release date (no purchase date recorded)`);
  if (src.enrolled) parts.push(`${fmt(src.enrolled)} from first enrollment, a minimum age (no purchase date, and a model not in the product database)`);
  const ageNote = `Device age: ${parts.join('; ') || 'no dates available'}.${src.none ? ` ${fmt(src.none)} ${plural(src.none, 'device')} with no date at all ${src.none === 1 ? 'is' : 'are'} left out.` : ''}`;
  return { now, fy, C, M, datedC: C.filter(dated), datedM: M.filter(dated), undated: src.none, src, ageNote };
}
const fyRange = fy => (fiscalStart === 0 ? `FY${fy} (Jan – Dec ${fy})` : `FY${fy} (${MONTHS[fiscalStart]} ${fy - 1} – ${MONTHS[fiscalStart - 1]} ${fy})`);

function lifecycleOverview(ctx) {
  requireDevices([...ctx.C, ...ctx.M], 'devices');
  const f = lifecycleFacts(ctx);
  const past = x => x.age >= REFRESH_YEARS;
  const pastC = f.datedC.filter(past).length, pastM = f.datedM.filter(past).length;
  const w = { active: 0, soon: 0, expired: 0, none: 0 };
  ctx.C.forEach(c => { w[warrantyState(c, f.now)]++; });
  const cappedC = ctx.C.filter(c => cappedAt(c, 'computer')).length;
  const cappedM = ctx.M.filter(d => cappedAt(d, 'mobile')).length;

  const histogram = (title, totalText, list) => {
    const buckets = [0, 0, 0, 0, 0, 0];
    list.forEach(x => { buckets[Math.min(5, Math.max(0, Math.floor(x.age)))]++; });
    const max = Math.max(1, ...buckets);
    return `<section class="block keep">${h2(title, totalText, { rule: true })}
      <div class="hist">${buckets.map((n, i) => `<div><span class="num">${fmt(n)}</span><span class="col" style="height:${Math.round(n / max * 130)}px;background:${i === 5 ? K.warn : K.cobalt}"></span></div>`).join('')}</div>
      <div class="hist-axis"><span>&lt;1 yr</span><span>1–2</span><span>2–3</span><span>3–4</span><span>4–5</span><span>${REFRESH_YEARS}+</span></div>
    </section>`;
  };

  const forecast = [0, 1, 2, 3].map(i => {
    const year = f.fy + i;
    const hit = x => x.due && (i === 0 ? fiscalYear(x.due) <= year : fiscalYear(x.due) === year);
    const a = f.datedC.filter(hit).length, b = f.datedM.filter(hit).length;
    return [i === 0 ? fyRange(year) : `FY${year}`, fmt(a), fmt(b), fmt(a + b)];
  });

  return chapter(`
    ${header(ctx, 'Device life cycle · Overview', 'Fleet age & refresh outlook', `${esc(ctx.orgName)} · ${esc(ctx.whereLabel)} · ${REFRESH_YEARS}-year refresh cycle`)}
    ${kpis([
      { label: f.src.purchase === f.C.length + f.M.length ? 'Average Mac age' : 'Average Mac age (est.)', value: ageText(avg(f.datedC.map(x => x.age))), sub: `Mobile devices: ${ageText(avg(f.datedM.map(x => x.age)))}` },
      { label: `Past ${REFRESH_YEARS} years`, value: fmt(pastC + pastM), sub: `${fmt(pastC)} ${plural(pastC, 'Mac')} · ${fmt(pastM)} mobile` },
      { label: 'Warranty ≤90 days', value: fmt(w.soon), sub: 'Macs with warranty ending' },
      { label: 'Can’t run latest OS', value: fmt(cappedC + cappedM), sub: `${fmt(cappedC)} ${plural(cappedC, 'Mac')} · ${fmt(cappedM)} mobile` },
    ])}
    <div class="two">
      ${histogram('Macs by age', `${fmt(f.datedC.length)} ${plural(f.datedC.length, 'computer')}`, f.datedC)}
      ${histogram('Mobile devices by age', `${fmt(f.datedM.length)} ${plural(f.datedM.length, 'device')}`, f.datedM)}
    </div>
    <section class="block keep">${h2('Mac warranty status', '', { rule: true })}
      ${stacked([
        { label: 'under warranty', count: w.active, color: K.ok },
        { label: 'expiring within 90 days', count: w.soon, color: K.warn },
        { label: 'out of warranty', count: w.expired, color: K.muted },
        { label: 'with no warranty date in Jamf Pro', count: w.none, color: K.line },
      ].filter((p, i) => i < 3 || p.count))}
    </section>
    <section class="block keep">${h2('Replacement forecast')}
      ${table([{ label: 'Fiscal year' }, { label: `Macs reaching ${REFRESH_YEARS} years`, right: true }, { label: `Mobile devices reaching ${REFRESH_YEARS} years`, right: true }, { label: 'Total', right: true, bold: true }], forecast)}
      <p class="foot-note">FY${f.fy} includes ${fmt(pastC + pastM)} ${plural(pastC + pastM, 'device')} already past ${REFRESH_YEARS} years. ${esc(f.ageNote)}</p>
    </section>`);
}

function lifecycleDetailed(ctx) {
  requireDevices([...ctx.C, ...ctx.M], 'devices');
  const f = lifecycleFacts(ctx);
  const total = ctx.C.length + ctx.M.length;

  const groups = new Map();
  const add = (x, family, kind) => { const k = `${kind}:${family}`; (groups.get(k) || groups.set(k, { family, kind, items: [] }).get(k)).items.push(x); };
  f.C.forEach(x => add(x, F.extractComputerFamily(x.d.hardwareModel || '') || 'Unknown', 'computer'));
  f.M.forEach(x => add(x, F.extractMobileFamily(x.d.model || '') || 'Unknown', 'mobile'));
  const sorted = [...groups.values()].sort((a, b) => b.items.length - a.items.length);
  const modelRow = (name, kind, items) => {
    const ages = items.filter(x => x.age !== null).map(x => x.age);
    const a = avg(ages);
    const warr = items.filter(x => parseDate(x.d.warrantyDate));
    const due = a === null ? '—' : (a >= REFRESH_YEARS ? 'Now' : `FY${fiscalYear(new Date(f.now.getTime() + (REFRESH_YEARS - a) * 365.25 * 86400000))}`);
    const caps = kind ? new Set(items.map(x => cappedAt(x.d, kind))) : null;
    const cap = !caps ? null : (caps.size === 1 ? [...caps][0] : 'Varies');
    return [name, fmt(items.length), ageText(a),
      warr.length ? pct(warr.filter(x => parseDate(x.d.warrantyDate) >= f.now).length, items.length) : '—',
      kind ? (cap || 'Current') : 'Varies', kind ? due : 'Varies'];
  };
  const modelRows = sorted.slice(0, 14).map(g => modelRow(g.family, g.kind, g.items));
  const rest = sorted.slice(14).flatMap(g => g.items);
  if (rest.length) modelRows.push(modelRow('Other models', null, rest));

  const due = [...f.datedC, ...f.datedM].filter(x => x.due && fiscalYear(x.due) <= f.fy).sort((a, b) => b.age - a.age);

  return chapter(`
    ${header(ctx, 'Device life cycle · Detailed', 'Age, warranty & replacement',
      `${esc(ctx.orgName)} · ${esc(ctx.whereLabel)} · ${fmt(total)} ${plural(total, 'device')} · ${REFRESH_YEARS}-year refresh cycle`)}
    <section class="block">${h2('1. By model')}
      ${table([{ label: 'Model', bold: true }, { label: 'Devices', right: true }, { label: 'Avg age', right: true }, { label: 'Under warranty', right: true },
        { label: 'Newest OS supported', nw: true }, { label: 'Refresh due', nw: true }], modelRows)}
    </section>
    <section class="block">${h2(`2. Due for replacement in FY${f.fy}`, `${fmt(due.length)} ${plural(due.length, 'device')} · oldest first`)}
      ${table([{ label: 'Device', bold: true, nw: true }, { label: 'Model' }, { label: 'Age counted from', nw: true }, { label: 'Age', right: true }, { label: 'Warranty', nw: true }, { label: 'Site' }],
        due.map(x => [x.d.name || '(unnamed)', x.d.hardwareModel || x.d.model || '—',
          ageSince(ctx, x.d), ageText(x.age), warrantyText(x.d, f.now), ctx.siteName(F.siteKey(x.d))]),
        { empty: `No device reaches ${REFRESH_YEARS} years by the end of FY${f.fy}.` })}
      <p class="foot-note">${fyRange(f.fy)}. ${esc(f.ageNote)}</p>
    </section>`);
}

/* ══════════════════════════════════════════════════════════════
   FILEVAULT
══════════════════════════════════════════════════════════════ */
function fileVaultOverview(ctx) {
  const n = fileVaultCounts(ctx.C);
  requireDevices(ctx.C.filter(c => c.mdmManaged), 'managed Macs');
  const siteRow = (name, list) => {
    const s = fileVaultCounts(list);
    return [name, fmt(s.managed), fmt(s.encrypted), fmt(s.encrypting), fmt(s.off), miniBar(ratio(s.encrypted, s.known), K.ok)];
  };
  const keys = ctx.site === 'all' ? ctx.siteKeys.filter(k => F.bySite(ctx.C, k).some(c => c.mdmManaged)) : [];
  const perSite = keys.map(k => ({ name: ctx.siteName(k), s: fileVaultCounts(F.bySite(ctx.C, k)) }));
  const siteRows = [...keys.map(k => siteRow(ctx.siteName(k), F.bySite(ctx.C, k))), siteRow(ctx.whereLabel, ctx.C)];
  const worstOff = [...perSite].sort((a, b) => b.s.off - a.s.off)[0];
  const least = perSite.filter(x => x.s.known >= 3).sort((a, b) => a.s.encrypted / a.s.known - b.s.encrypted / b.s.known)[0];
  const unmanaged = ctx.C.length - n.managed;

  return chapter(`
    ${header(ctx, 'FileVault report · Overview', 'Disk encryption status', `${esc(ctx.orgName)} · ${esc(ctx.whereLabel)} · ${fmt(n.managed)} managed ${plural(n.managed, 'Mac')}`)}
    <div class="fv-hero keep">
      <div class="fv-big"><span>${pct(n.encrypted, n.known, 1)}</span><span>of managed Macs encrypted</span></div>
      <div class="fv-bar">${stacked([
        { label: 'encrypted', count: n.encrypted, color: K.ok },
        { label: 'encrypting', count: n.encrypting, color: K.cobalt },
        { label: 'not enabled', count: n.off, color: K.danger },
        { label: 'status not reported', count: n.unknown, color: K.line },
      ].filter((p, i) => i < 3 || p.count), { tall: true })}</div>
    </div>
    ${kpis([
      { label: 'Recovery key escrowed', value: fmt(n.keyEscrowed), sub: `${pct(n.keyEscrowed, n.encrypted, 1)} of encrypted Macs` },
      { label: 'Key not confirmed', value: fmt(n.keyMissing), sub: 'Encrypted, no valid key in Jamf Pro' },
      { label: 'Unmanaged Macs', value: fmt(unmanaged), sub: 'Not included in this report' },
    ])}
    <section class="block keep">${h2('By site')}
      ${table([{ label: 'Site' }, { label: 'Managed Macs', right: true }, { label: 'Encrypted', right: true }, { label: 'Encrypting', right: true },
        { label: 'Not enabled', right: true }, { label: 'Encrypted %', width: '150px' }], siteRows, { total: true })}
    </section>
    ${keyPoints([
      n.off ? `${fmt(n.off)} managed ${plural(n.off, 'Mac')} ${n.off === 1 ? 'does' : 'do'} not have FileVault turned on${worstOff && worstOff.s.off && perSite.length > 1 ? `; ${worstOff.name} has the most (${fmt(worstOff.s.off)})` : ''}.` : 'Every managed Mac that reported a status has FileVault turned on.',
      n.keyMissing ? `${fmt(n.keyMissing)} encrypted ${plural(n.keyMissing, 'Mac')} ${n.keyMissing === 1 ? 'has' : 'have'} no valid personal recovery key recorded in Jamf Pro.` : null,
      least && perSite.length > 1 && least.s.encrypted < least.s.known ? `${least.name} is the least protected at ${pct(least.s.encrypted, least.s.known)} encrypted.` : null,
    ])}`);
}

function fileVaultDetailed(ctx) {
  const managed = ctx.C.filter(c => c.mdmManaged);
  requireDevices(managed, 'managed Macs');
  const n = fileVaultCounts(ctx.C);
  const rank = c => {
    const s = F.fvState(c);
    if (s === 'off') return 0;
    if (s === 'encrypting') return 1;
    if (s === 'unknown') return 2;
    return F.recoveryKeyState(c) === 'escrowed' ? 4 : 3;
  };
  const rows = [...managed].sort((a, b) => rank(a) - rank(b) || ctx.siteName(F.siteKey(a)).localeCompare(ctx.siteName(F.siteKey(b))) || byName(a, b)).map(c => {
    const s = F.fvState(c), key = F.recoveryKeyState(c);
    const fv = { off: ['Not enabled', K.danger, 700], encrypting: ['Encrypting', K.cobalt, 700], encrypted: ['Encrypted', K.ok, 600], unknown: ['Not reported', K.muted, 600] }[s];
    const keyText = s === 'off' || s === 'unknown' ? '—' : (s === 'encrypting' ? 'Pending' : { escrowed: 'Escrowed', invalid: 'Invalid', unknown: 'Not verified', none: 'Not escrowed' }[key]);
    return [c.name || '(unnamed)', c.user || c.username || 'No user assigned', c.email || '—',
      { html: `<span style="color:${fv[1]};font-weight:${fv[2]}">${fv[0]}</span>` }, keyText, ctx.siteName(F.siteKey(c))];
  });

  return chapter(`
    ${header(ctx, 'FileVault report · Detailed', 'Encryption status by device & user', `${esc(ctx.orgName)} · ${esc(ctx.whereLabel)} · ${fmt(n.managed)} managed ${plural(n.managed, 'Mac')}`)}
    <div class="confidential">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2"></rect><path d="M8 11V8a4 4 0 0 1 8 0v3"></path></svg>
      <span>Confidential: contains user names and email addresses. Share only with authorized staff.</span>
    </div>
    <div class="summary">
      <span><strong>${fmt(n.encrypted)}</strong> encrypted</span>
      <span><strong>${fmt(n.encrypting)}</strong> encrypting</span>
      <span><strong>${fmt(n.off)}</strong> not enabled</span>
      <span><strong>${fmt(n.keyMissing)}</strong> encrypted without a confirmed key</span>
      <span class="muted">Sorted: not enabled first, then by site and computer name</span>
    </div>
    ${table([{ label: 'Computer', bold: true }, { label: 'User' }, { label: 'Email' }, { label: 'FileVault', nw: true }, { label: 'Recovery key', nw: true }, { label: 'Site' }], rows)}`);
}

/* ══════════════════════════════════════════════════════════════
   TRENDS
   Built from the daily per-site snapshots (see recordSnapshot in server.js).
   Each day's counts were measured against the patching target and the
   stale-device threshold in force that day.
══════════════════════════════════════════════════════════════ */
const DAY_MS = 86400000;
const TREND_PERIODS = { 30: 'last 30 days', 90: 'last 90 days', 365: 'last 12 months' };
const utcDay = (t, year) => new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', ...(year ? { year: 'numeric' } : {}) }).format(new Date(t));
const trendValue = (m, v) => (v === null || v === undefined ? '—' : (m.count ? fmt(Math.round(v)) : v.toFixed(1) + '%'));
const trendFlat = (m, diff) => Math.abs(diff) < (m.count ? 0.5 : 0.05);
// "+1.2 pts" for shares, "+3" for counts.
const trendChange = (m, diff) => (trendFlat(m, diff) ? 'No change' : `${diff > 0 ? '+' : '−'}${m.count ? fmt(Math.abs(Math.round(diff))) : Math.abs(diff).toFixed(1) + ' pts'}`);
const trendTone = (m, diff) => (trendFlat(m, diff) ? 'muted' : ((m.lowerIsBetter ? diff < 0 : diff > 0) ? 'up' : 'down'));

// One measure over a list of { t, counts } rows; null when there are not two days to compare.
function trendSeries(m, rows) {
  const pts = rows.map(r => ({ t: r.t, v: m.value(r.counts) })).filter(p => p.v !== null && isFinite(p.v));
  if (pts.length < 2) return null;
  const first = pts[0], last = pts[pts.length - 1];
  return { m, pts, first, last, able: F.ableTrend(m, rows), diff: last.v - first.v, lo: pts.reduce((a, p) => (p.v < a.v ? p : a)), hi: pts.reduce((a, p) => (p.v > a.v ? p : a)) };
}

function trendFacts(ctx, fixedDays) {
  const days = fixedDays || (TREND_PERIODS[ctx.trendDays] ? Number(ctx.trendDays) : 90);
  const fail = text => { const err = new Error(text); err.userError = true; throw err; };
  const all = (ctx.history || []).filter(d => d && /^\d{4}-\d{2}-\d{2}$/.test(d.date)).sort((a, b) => (a.date < b.date ? -1 : 1));
  if (!all.length) fail('No history yet. One snapshot of the fleet is saved each day; trends need at least two.');
  if (all.length < 2) fail(`Tracking started on ${utcDay(Date.parse(all[0].date), true)}. Trends need at least two daily snapshots, so try again tomorrow.`);
  const since = ctx.now.getTime() - days * DAY_MS;
  const inPeriod = all.filter(d => Date.parse(d.date) >= since);
  if (inPeriod.length < 2) fail(`There are fewer than two daily snapshots in the ${TREND_PERIODS[days]}. Choose a longer period.`);

  const rowsFor = site => inPeriod.map(d => ({ t: Date.parse(d.date), counts: F.dayCounts(d, site) }));
  const rows = rowsFor(ctx.site);
  const staleDays = Number(ctx.staleDays) || 30;
  const metrics = F.TREND_METRICS.map(m => (m.id === 'stale' ? { ...m, label: `Devices not seen for ${staleDays}+ days`, short: 'Not seen' } : m));
  const series = metrics.map(m => trendSeries(m, rows)).filter(Boolean);
  if (!series.length) fail('This selection has no devices in the saved snapshots.');
  const t0 = rows[0].t, t1 = rows[rows.length - 1].t;
  const span = Math.round((t1 - t0) / DAY_MS) + 1;
  return {
    days, rows, rowsFor, metrics, series, t0, t1, span,
    missing: span - rows.length,                                   // days in the span with no snapshot
    short: Math.round((t0 - since) / DAY_MS) > 1,                  // history starts after the period does
    periodLabel: `${utcDay(t0, new Date(t0).getUTCFullYear() !== new Date(t1).getUTCFullYear())} – ${utcDay(t1, true)}`,
    devices: r => r.counts.c + r.counts.m,
  };
}

function trendSub(ctx, f) {
  return `${esc(ctx.orgName)} · ${esc(ctx.whereLabel)} · ${esc(f.periodLabel)} · ${fmt(f.rows.length)} daily ${plural(f.rows.length, 'snapshot')}`;
}

// A line on a real time axis: a missing day shows as wider spacing, never as a made-up value.
function trendTile(s, f) {
  const { m, pts, first, last, diff } = s;
  const lo = s.lo.v, hi = s.hi.v;
  const X = p => (f.t1 > f.t0 ? (p.t - f.t0) / (f.t1 - f.t0) * 100 : 50);
  const Y = p => (hi > lo ? 10 + (1 - (p.v - lo) / (hi - lo)) * 80 : 50);
  const flat = hi === lo;
  const dots = pts.length <= 14 ? pts.slice(0, -1).map(p => `<span class="t-dot" style="left:${X(p).toFixed(2)}%;top:${Y(p).toFixed(2)}%"></span>`).join('') : '';
  const tone = trendTone(m, diff);
  // The second number (OS measures): the share among hardware that can run it, and how it moved.
  const ab = s.able;
  const second = ab ? `<span class="t-second"><b>${esc(trendValue(m, ab.last.v))}</b> of hardware that can run it${ab.days > 1 && !trendFlat(m, ab.diff) ? ` (${esc(trendChange(m, ab.diff))} since ${esc(utcDay(ab.first.t))})` : ''}</span>` : '';
  return `<div class="trend">
      <span class="k-label">${esc(m.label)}</span>
      <div class="t-top"><span class="t-value">${esc(trendValue(m, last.v))}</span>
        <span class="t-delta ${tone}">${esc(trendChange(m, diff))} <span class="muted">from ${esc(trendValue(m, first.v))}</span></span></div>${second}
      <div class="t-chart">
        <div class="t-y">${flat ? `<span style="top:50%">${esc(trendValue(m, hi))}</span>` : `<span style="top:10%">${esc(trendValue(m, hi))}</span><span style="top:90%">${esc(trendValue(m, lo))}</span>`}</div>
        <div class="t-plot">
          ${flat ? '<span class="t-grid" style="top:50%"></span>' : '<span class="t-grid" style="top:10%"></span><span class="t-grid" style="top:90%"></span>'}
          <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"><path d="${pts.map((p, i) => `${i ? 'L' : 'M'}${X(p).toFixed(2)} ${Y(p).toFixed(2)}`).join(' ')}"></path></svg>
          ${dots}<span class="t-dot end" style="left:${X(last).toFixed(2)}%;top:${Y(last).toFixed(2)}%"></span>
        </div>
        <div class="t-x"><span>${esc(utcDay(first.t))}</span><span>${esc(utcDay(last.t))}</span></div>
      </div>
    </div>`;
}

function trendKpis(f) {
  const a = f.rows[0].counts, b = f.rows[f.rows.length - 1].counts;
  const moved = (now, then) => (now === then ? `No change since ${utcDay(f.t0)}` : `${now > then ? '+' : '−'}${fmt(Math.abs(now - then))} since ${utcDay(f.t0)}`);
  return kpis([
    { label: 'Computers', value: fmt(b.c), sub: moved(b.c, a.c) },
    { label: 'Mobile devices', value: fmt(b.m), sub: moved(b.m, a.m) },
    { label: 'Days covered', value: fmt(f.span), sub: f.missing ? `${fmt(f.missing)} ${plural(f.missing, 'day')} without a snapshot` : 'A snapshot every day' },
  ], { compact: true });
}

function trendPoints(ctx, f) {
  const shares = f.series.filter(s => !s.m.count && !trendFlat(s.m, s.diff));
  const best = [...shares].filter(s => s.diff > 0).sort((x, y) => y.diff - x.diff)[0];
  const worst = [...shares].filter(s => s.diff < 0).sort((x, y) => x.diff - y.diff)[0];
  const stale = f.series.find(s => s.m.id === 'stale');
  const say = s => `${s.m.label}: ${trendValue(s.m, s.first.v)} on ${utcDay(s.first.t)} to ${trendValue(s.m, s.last.v)} on ${utcDay(s.last.t)} (${trendChange(s.m, s.diff)})`;
  return keyPoints([
    best ? `Biggest improvement. ${say(best)}.` : null,
    worst ? `Biggest decline. ${say(worst)}.` : null,
    !best && !worst ? 'None of the measured shares moved over this period.' : null,
    stale && !trendFlat(stale.m, stale.diff) ? `${stale.m.label} went from ${trendValue(stale.m, stale.first.v)} to ${trendValue(stale.m, stale.last.v)}.` : null,
    f.short ? `Daily tracking began on ${utcDay(f.t0, true)}, so this report covers ${fmt(f.span)} ${plural(f.span, 'day')} rather than the full ${TREND_PERIODS[f.days].replace('last ', '')}.` : null,
    f.missing ? `${fmt(f.missing)} of the ${fmt(f.span)} days ${f.missing === 1 ? 'has' : 'have'} no snapshot (the dashboard was off or could not reach Jamf Pro); the charts space those days out rather than filling them in.` : null,
  ]);
}

const TREND_NOTE = 'Each day is measured against the patching target and stale-device threshold that were set on that day. Chart scales run from the lowest to the highest value in the period, so compare the printed figures rather than the slopes.';

function trendsOverview(ctx) {
  const f = trendFacts(ctx);
  return chapter(`
    ${header(ctx, 'Trends report · Overview', 'Fleet trends', trendSub(ctx, f))}
    ${trendKpis(f)}
    <div class="trend-grid">${f.series.map(s => trendTile(s, f)).join('')}</div>
    ${trendPoints(ctx, f)}
    <p class="foot-note">${esc(TREND_NOTE)}</p>`);
}

function trendsDetailed(ctx) {
  const f = trendFacts(ctx);
  const chg = (m, diff) => `<span class="chg ${trendTone(m, diff)}">${esc(trendChange(m, diff))}</span>`;
  const at = (m, p) => `${trendValue(m, p.v)} · ${utcDay(p.t)}`;
  const summary = f.series.map(s => [s.m.label, trendValue(s.m, s.first.v), trendValue(s.m, s.last.v),
    { html: `<span class="${trendTone(s.m, s.diff)}" style="font-weight:600">${esc(trendChange(s.m, s.diff))}</span>` }, at(s.m, s.lo), at(s.m, s.hi)]);

  // By site: where each measure ended and how far it moved.
  const shown = f.series.map(s => s.m);
  const keys = ctx.site === 'all' ? ctx.siteKeys.filter(k => f.rowsFor(k).some(r => r.counts.c + r.counts.m > 0)) : [];
  const siteRow = (name, rows) => [name, fmt(f.devices(rows[rows.length - 1])), ...shown.map(m => {
    const s = trendSeries(m, rows);
    return s ? { html: `${esc(trendValue(m, s.last.v))}${trendFlat(m, s.diff) ? '' : chg(m, s.diff)}` } : '—';
  })];
  const shortLabel = m => m.short || { mac: 'macOS on target', ios: 'iOS on target', mgd: 'Managed', fv: 'FileVault on', apps: 'Apps on target' }[m.id];
  const bySite = keys.length > 1 ? `<section class="block">${h2('By site', `Latest value, with the change since ${utcDay(f.t0)}`)}
      ${table([{ label: 'Site' }, { label: 'Devices', right: true }, ...shown.map(m => ({ label: shortLabel(m), right: true }))],
        [...keys.map(k => siteRow(ctx.siteName(k), f.rowsFor(k))), siteRow(ctx.whereLabel, f.rows)], { total: true })}
    </section>` : '';

  // The figures behind the charts: every day, or the last snapshot of each week when there are many.
  const weekly = f.rows.length > 45;
  const picked = weekly ? f.rows.filter((r, i) => i === f.rows.length - 1 || Math.floor((f.t1 - r.t) / (7 * DAY_MS)) !== Math.floor((f.t1 - f.rows[i + 1].t) / (7 * DAY_MS))) : f.rows;
  const dataRows = [...picked].reverse().map(r => [utcDay(r.t, true), fmt(r.counts.c), fmt(r.counts.m), ...shown.map(m => trendValue(m, m.value(r.counts)))]);

  return chapter(`
    ${header(ctx, 'Trends report · Detailed', 'Trends in detail', trendSub(ctx, f))}
    ${trendKpis(f)}
    <section class="block keep">${h2('By measure', `${utcDay(f.t0)} compared with ${utcDay(f.t1)}`)}
      ${table([{ label: 'Measure', bold: true }, { label: 'Start', right: true }, { label: 'Latest', right: true }, { label: 'Change', right: true }, { label: 'Lowest', right: true }, { label: 'Highest', right: true }], summary)}
    </section>
    ${bySite}
    ${trendPoints(ctx, f)}
    <section class="block">${h2(weekly ? 'Weekly figures' : 'Daily figures', weekly ? 'The last snapshot of each week, newest first' : 'Every snapshot, newest first')}
      ${table([{ label: 'Date', nw: true }, { label: 'Computers', right: true }, { label: 'Mobile', right: true }, ...shown.map(m => ({ label: shortLabel(m), right: true }))], dataRows)}
    </section>
    <p class="foot-note">${esc(TREND_NOTE)}</p>`);
}

/* ══════════════════════════════════════════════════════════════
   SHARED BY THE REPORTS BELOW
══════════════════════════════════════════════════════════════ */
function userFail(text) { const err = new Error(text); err.userError = true; throw err; }
const signed = n => (n === 0 ? '0' : `${n > 0 ? '+' : '−'}${fmt(Math.abs(n))}`);
const monthLabel = t => new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', year: 'numeric' }).format(new Date(t));
const everySite = ctx => ({ ...ctx, site: 'all', whereLabel: 'All sites', C: ctx.allC, M: ctx.allM });
const staleDaysOf = ctx => Number(ctx.staleDays) || 30;
const shareBar = v => miniBar(v, v === null ? K.line : (v >= 95 ? K.ok : (v >= 80 ? K.cobalt : K.warn)));

// Sites as { name, C, M }, biggest first. Past `cap` sites the rest are merged
// into one "N other sites" row so an overview stays on its page.
function siteGroups(ctx, cap = Infinity) {
  if (ctx.site !== 'all' || ctx.siteKeys.length < 2) return [];
  const all = ctx.siteKeys.map(k => ({ name: ctx.siteName(k), C: F.bySite(ctx.allC, k), M: F.bySite(ctx.allM, k) }))
    .sort((a, b) => (b.C.length + b.M.length) - (a.C.length + a.M.length));
  if (all.length <= cap + 1) return all;
  const rest = all.slice(cap);
  return [...all.slice(0, cap), { name: `${fmt(rest.length)} other sites`, C: rest.flatMap(x => x.C), M: rest.flatMap(x => x.M) }];
}
// The site holding most of a list of devices, as "Name (12)"; '' when one site is selected.
function mostAt(ctx, list) {
  if (ctx.site !== 'all' || ctx.siteKeys.length < 2 || !list.length) return '';
  const n = new Map();
  list.forEach(d => { const k = F.siteKey(d); n.set(k, (n.get(k) || 0) + 1); });
  const [k, count] = [...n].sort((a, b) => b[1] - a[1])[0];
  return `${ctx.siteName(k)} (${fmt(count)})`;
}

// Snapshots grouped by calendar month, oldest first; each month is judged by its last snapshot.
function monthBuckets(rows) {
  const out = [];
  for (const r of rows) {
    const key = new Date(r.t).toISOString().slice(0, 7);
    if (!out.length || out[out.length - 1].key !== key) out.push({ key, rows: [] });
    out[out.length - 1].rows.push(r);
  }
  out.forEach((b, i) => {
    b.end = b.rows[b.rows.length - 1];
    b.prev = i ? out[i - 1].end : null;
    const last = new Date(b.end.t), monthEnd = new Date(Date.UTC(last.getUTCFullYear(), last.getUTCMonth() + 1, 0)).getUTCDate();
    b.partial = i === out.length - 1 && last.getUTCDate() < monthEnd;
    b.label = monthLabel(b.end.t) + (b.partial ? ` (to ${utcDay(b.end.t)})` : '');
  });
  return out;
}

/* ══════════════════════════════════════════════════════════════
   SITE COMPARISON OVER TIME
══════════════════════════════════════════════════════════════ */
function siteTrendFacts(ctx0) {
  const ctx = everySite(ctx0);
  const f = trendFacts(ctx);
  const sites = ctx.siteKeys.map(k => ({ name: ctx.siteName(k), rows: f.rowsFor(k) })).filter(x => x.rows.some(r => f.devices(r) > 0));
  if (sites.length < 2) userFail('Comparing sites needs at least two sites with devices.');
  const gain = x => (x.s.m.lowerIsBetter ? -x.s.diff : x.s.diff);
  const ranks = f.series.map(fleet => ({
    m: fleet.m, fleet,
    list: sites.map(site => ({ site, s: trendSeries(fleet.m, site.rows) })).filter(x => x.s).sort((a, b) => gain(b) - gain(a) || a.site.name.localeCompare(b.site.name)),
  })).filter(r => r.list.length > 1);
  if (!ranks.length) userFail('No measure has two sites to compare in this period.');
  // Per site: on how many measures it moved the right and the wrong way.
  const tally = new Map(sites.map(s => [s.name, { name: s.name, up: 0, down: 0 }]));
  ranks.forEach(r => r.list.forEach(x => { if (!trendFlat(r.m, x.s.diff)) tally.get(x.site.name)[gain(x) > 0 ? 'up' : 'down']++; }));
  return { ctx, f, sites, ranks, gain, tally: [...tally.values()] };
}

function siteTrendPoints(t) {
  const best = [...t.tally].sort((a, b) => (b.up - b.down) - (a.up - a.down))[0];
  const worst = [...t.tally].sort((a, b) => (b.down - b.up) - (a.down - a.up))[0];
  const still = t.tally.filter(x => !x.up && !x.down).length;
  return keyPoints([
    best && best.up ? `${best.name} improved on the most measures: ${best.up} of ${t.ranks.length}${best.down ? `, slipping on ${best.down}` : ''}.` : 'No site improved on any measure in this period.',
    worst && worst.down && worst !== best ? `${worst.name} slipped on the most measures: ${worst.down} of ${t.ranks.length}${worst.up ? `, improving on ${worst.up}` : ''}.` : null,
    still ? `${fmt(still)} ${plural(still, 'site')} did not move on any measure.` : null,
    t.f.short ? `Daily tracking began on ${utcDay(t.f.t0, true)}, so this compares ${fmt(t.f.span)} ${plural(t.f.span, 'day')}.` : null,
  ]);
}

function siteTrendsOverview(ctx0) {
  const t = siteTrendFacts(ctx0), { ctx, f } = t;
  const line = x => `<div class="rank-row"><span>${esc(x.site.name)}</span><span class="num">${esc(trendValue(x.s.m, x.s.last.v))}</span><span class="num ${trendTone(x.s.m, x.s.diff)}">${esc(trendChange(x.s.m, x.s.diff))}</span></div>`;
  const card = r => {
    const moved = r.list.filter(x => !trendFlat(r.m, x.s.diff));
    const up = moved.filter(x => t.gain(x) > 0).slice(0, 3), down = moved.filter(x => t.gain(x) < 0).reverse().slice(0, 3);
    return `<div class="trend">
      <span class="k-label">${esc(r.m.label)}</span>
      <div class="t-top"><span class="t-value">${esc(trendValue(r.m, r.fleet.last.v))}</span><span class="t-delta ${trendTone(r.m, r.fleet.diff)}">${esc(trendChange(r.m, r.fleet.diff))} <span class="muted">all sites</span></span></div>
      <span class="rank-head">Most improved</span>${up.length ? up.map(line).join('') : '<span class="muted">No site improved.</span>'}
      <span class="rank-head">Slipping most</span>${down.length ? down.map(line).join('') : '<span class="muted">No site slipped.</span>'}
    </div>`;
  };
  return chapter(`
    ${header(ctx, 'Site comparison · Overview', 'Sites over time', `${esc(ctx.orgName)} · ${fmt(t.sites.length)} sites · ${esc(f.periodLabel)}`)}
    <div class="trend-grid">${t.ranks.map(card).join('')}</div>
    ${siteTrendPoints(t)}
    <p class="foot-note">Each line shows a site's latest value and how far it moved since ${esc(utcDay(f.t0))}.</p>`);
}

function siteTrendsDetailed(ctx0) {
  const t = siteTrendFacts(ctx0), { ctx, f } = t;
  const section = r => `<section class="block">${h2(r.m.label, `All sites: ${trendValue(r.m, r.fleet.last.v)} (${trendChange(r.m, r.fleet.diff)})`)}
      ${table([{ label: '#', right: true, width: '28px' }, { label: 'Site', bold: true }, { label: 'Devices', right: true }, { label: `Start · ${utcDay(f.t0)}`, right: true }, { label: `Latest · ${utcDay(f.t1)}`, right: true }, { label: 'Change', right: true }],
        r.list.map((x, i) => [String(i + 1), x.site.name, fmt(f.devices(x.site.rows[x.site.rows.length - 1])), trendValue(r.m, x.s.first.v), trendValue(r.m, x.s.last.v),
          { html: `<span class="${trendTone(r.m, x.s.diff)}" style="font-weight:600">${esc(trendChange(r.m, x.s.diff))}</span>` }]))}
    </section>`;
  return chapter(`
    ${header(ctx, 'Site comparison · Detailed', 'Every site, ranked by measure', `${esc(ctx.orgName)} · ${fmt(t.sites.length)} sites · ${esc(f.periodLabel)}`)}
    ${siteTrendPoints(t)}
    ${t.ranks.map(section).join('')}
    <p class="foot-note">Sites are ranked from most improved to most slipped. ${esc(TREND_NOTE.split('. ')[0])}.</p>`);
}

/* ══════════════════════════════════════════════════════════════
   MONTH-OVER-MONTH SUMMARY
══════════════════════════════════════════════════════════════ */
function monthlyFacts(ctx) {
  const f = trendFacts(ctx, 365);
  const months = monthBuckets(f.rows);
  const shown = f.series.map(s => s.m);
  return { f, months, shown, sub: `${esc(ctx.orgName)} · ${esc(ctx.whereLabel)} · ${esc(monthLabel(f.t0))} – ${esc(monthLabel(f.t1))} · ${fmt(months.length)} ${plural(months.length, 'month')}` };
}
const TREND_SHORT = { mac: 'macOS on target', ios: 'iOS on target', mgd: 'Managed', fv: 'FileVault on', apps: 'Apps on target', stale: 'Not seen' };

function monthlyPoints(ctx, x) {
  const last = x.months[x.months.length - 1];
  if (!last.prev) return keyPoints([`History covers one month so far (from ${utcDay(x.f.t0, true)}), so there is no earlier month to compare with yet.`]);
  const moves = x.shown.map(m => ({ m, a: m.value(last.prev.counts), b: m.value(last.end.counts) })).filter(y => y.a !== null && y.b !== null && !trendFlat(y.m, y.b - y.a))
    .map(y => ({ ...y, diff: y.b - y.a, good: y.m.lowerIsBetter ? y.b < y.a : y.b > y.a }));
  const say = y => `${y.m.label}: ${trendValue(y.m, y.a)} to ${trendValue(y.m, y.b)} (${trendChange(y.m, y.diff)})`;
  const better = moves.filter(y => y.good), worse = moves.filter(y => !y.good);
  return keyPoints([
    better.length ? `Improved since the end of ${monthLabel(last.prev.t)}. ${better.map(say).join('; ')}.` : null,
    worse.length ? `Declined since the end of ${monthLabel(last.prev.t)}. ${worse.map(say).join('; ')}.` : null,
    !moves.length ? `No measure moved since the end of ${monthLabel(last.prev.t)}.` : null,
  ]);
}

function monthlyOverview(ctx) {
  const x = monthlyFacts(ctx);
  const cell = (m, b) => {
    const v = m.value(b.end.counts), p = b.prev ? m.value(b.prev.counts) : null;
    if (v === null) return '—';
    return { html: `${esc(trendValue(m, v))}${p === null || trendFlat(m, v - p) ? '' : `<span class="chg ${trendTone(m, v - p)}">${esc(trendChange(m, v - p).replace(' pts', ''))}</span>`}` };
  };
  return chapter(`
    ${header(ctx, 'Monthly summary · Overview', 'Month over month', x.sub)}
    <section class="block tight">${h2('Month-end figures', 'Change is against the previous month end, in points or devices')}
      ${table([{ label: 'Month', bold: true, nw: true }, { label: 'Computers', right: true }, { label: 'Mobile', right: true }, ...x.shown.map(m => ({ label: m.short || TREND_SHORT[m.id], right: true }))],
        [...x.months].reverse().map(b => [monthLabel(b.end.t) + (b.partial ? '*' : ''), fmt(b.end.counts.c), fmt(b.end.counts.m), ...x.shown.map(m => cell(m, b))]))}
    </section>
    ${monthlyPoints(ctx, x)}
    <p class="foot-note">${x.months[x.months.length - 1].partial ? `* Month to date, as of ${esc(utcDay(x.f.t1))}. ` : ''}Each month is represented by its last daily snapshot. ${esc(TREND_NOTE.split('. ')[0])}.</p>`);
}

function monthlyDetailed(ctx) {
  const x = monthlyFacts(ctx);
  const section = m => {
    const rows = [...x.months].reverse().map(b => {
      const vals = b.rows.map(r => m.value(r.counts)).filter(v => v !== null);
      const v = m.value(b.end.counts), p = b.prev ? m.value(b.prev.counts) : null;
      return [b.label, trendValue(m, v), v === null || p === null ? '—' : { html: `<span class="${trendTone(m, v - p)}" style="font-weight:600">${esc(trendChange(m, v - p))}</span>` },
        vals.length ? trendValue(m, Math.min(...vals)) : '—', vals.length ? trendValue(m, Math.max(...vals)) : '—', fmt(b.rows.length)];
    });
    return `<section class="block keep">${h2(m.label)}
      ${table([{ label: 'Month', bold: true, nw: true }, { label: 'Month end', right: true }, { label: 'Change', right: true }, { label: 'Lowest', right: true }, { label: 'Highest', right: true }, { label: 'Snapshots', right: true }], rows)}
    </section>`;
  };
  return chapter(`
    ${header(ctx, 'Monthly summary · Detailed', 'Month over month, by measure', x.sub)}
    ${monthlyPoints(ctx, x)}
    ${x.shown.map(section).join('')}
    <p class="foot-note">Change is against the previous month end. Lowest and highest are the extremes among that month's daily snapshots. ${esc(TREND_NOTE.split('. ')[0])}.</p>`);
}

/* ══════════════════════════════════════════════════════════════
   FLEET GROWTH
   Snapshots hold counts, not device identities, so this is NET change:
   ten devices added and ten retired in a month read as zero.
══════════════════════════════════════════════════════════════ */
const GROWTH_NOTE = 'Figures are net change in the number of devices in Jamf Pro: devices added minus devices removed. A month with equal numbers added and removed shows as 0.';

function growthFacts(ctx) {
  const f = trendFacts(ctx, 365);
  const months = monthBuckets(f.rows);
  // The first month has no earlier month end, so it is measured from its own first snapshot.
  const base = b => (b.prev || b.rows[0]).counts;
  const a = f.rows[0].counts, z = f.rows[f.rows.length - 1].counts;
  return { f, months, base, a, z, sub: `${esc(ctx.orgName)} · ${esc(ctx.whereLabel)} · ${esc(f.periodLabel)}` };
}

function growthKpis(g) {
  const since = `since ${utcDay(g.f.t0)}`;
  return kpis([
    { label: 'Computers', value: fmt(g.z.c), sub: `${signed(g.z.c - g.a.c)} ${since}` },
    { label: 'Mobile devices', value: fmt(g.z.m), sub: `${signed(g.z.m - g.a.m)} ${since}` },
    { label: 'All devices', value: fmt(g.z.c + g.z.m), sub: `${signed(g.z.c + g.z.m - g.a.c - g.a.m)} ${since}` },
  ]);
}

function growthBySite(ctx, g) {
  if (ctx.site !== 'all') return [];
  return ctx.siteKeys.map(k => {
    const rows = g.f.rowsFor(k), a = rows[0].counts, z = rows[rows.length - 1].counts;
    return { key: k, name: ctx.siteName(k), rows, a, z, net: z.c + z.m - a.c - a.m };
  }).filter(s => s.a.c + s.a.m + s.z.c + s.z.m > 0).sort((x, y) => y.net - x.net || x.name.localeCompare(y.name));
}

function growthOverview(ctx) {
  const g = growthFacts(ctx);
  const rows = [...g.months].reverse().map(b => {
    const e = b.end.counts, p = g.base(b);
    return [b.label, fmt(e.c), signed(e.c - p.c), fmt(e.m), signed(e.m - p.m), fmt(e.c + e.m), { html: `<b>${esc(signed(e.c + e.m - p.c - p.m))}</b>` }];
  });
  const net = g.months.map(b => ({ b, n: b.end.counts.c + b.end.counts.m - g.base(b).c - g.base(b).m }));
  const up = [...net].sort((x, y) => y.n - x.n)[0], down = [...net].sort((x, y) => x.n - y.n)[0];
  const sites = growthBySite(ctx, g);
  return chapter(`
    ${header(ctx, 'Fleet growth · Overview', 'Devices added and lost', g.sub)}
    ${growthKpis(g)}
    <section class="block">${h2('By month', 'Month-end count and net change in the month')}
      ${table([{ label: 'Month', bold: true, nw: true }, { label: 'Computers', right: true }, { label: 'Net', right: true }, { label: 'Mobile devices', right: true }, { label: 'Net', right: true }, { label: 'All devices', right: true }, { label: 'Net', right: true }], rows)}
    </section>
    ${keyPoints([
      up && up.n > 0 ? `Largest net gain: ${signed(up.n)} ${plural(up.n, 'device')} in ${monthLabel(up.b.end.t)}.` : null,
      down && down.n < 0 ? `Largest net loss: ${signed(down.n)} ${plural(Math.abs(down.n), 'device')} in ${monthLabel(down.b.end.t)}.` : null,
      net.every(x => x.n === 0) ? 'The number of devices did not change in this period.' : null,
      sites.length > 1 && sites[0].net > 0 ? `${sites[0].name} grew the most (${signed(sites[0].net)}).` : null,
      sites.length > 1 && sites[sites.length - 1].net < 0 ? `${sites[sites.length - 1].name} shrank the most (${signed(sites[sites.length - 1].net)}).` : null,
      g.f.short ? `Daily tracking began on ${utcDay(g.f.t0, true)}; earlier months are not available.` : null,
    ])}
    <p class="foot-note">${esc(GROWTH_NOTE)}</p>`);
}

function growthDetailed(ctx) {
  const g = growthFacts(ctx);
  const sites = growthBySite(ctx, g);
  if (sites.length < 2) userFail('The detailed fleet growth report compares sites: choose All sites, or use the Overview for one site.');
  const total = { a: g.a, z: g.z };
  const row = (name, s) => [name, fmt(s.a.c), fmt(s.z.c), signed(s.z.c - s.a.c), fmt(s.a.m), fmt(s.z.m), signed(s.z.m - s.a.m), { html: `<b>${esc(signed(s.z.c + s.z.m - s.a.c - s.a.m))}</b>` }];
  const recent = g.months.slice(-6);
  const monthNet = (rows, b) => {
    const inMonth = rows.filter(r => new Date(r.t).toISOString().slice(0, 7) === b.key);
    if (!inMonth.length) return 0;
    const before = rows.filter(r => r.t < inMonth[0].t).pop() || inMonth[0], e = inMonth[inMonth.length - 1].counts;
    return e.c + e.m - before.counts.c - before.counts.m;
  };
  return chapter(`
    ${header(ctx, 'Fleet growth · Detailed', 'Growth by site', g.sub)}
    ${growthKpis(g)}
    <section class="block">${h2('By site', `${utcDay(g.f.t0)} compared with ${utcDay(g.f.t1)}, largest net gain first`)}
      ${table([{ label: 'Site', bold: true }, { label: 'Computers then', right: true }, { label: 'Now', right: true }, { label: 'Net', right: true }, { label: 'Mobile then', right: true }, { label: 'Now', right: true }, { label: 'Net', right: true }, { label: 'All net', right: true }],
        [...sites.map(s => row(s.name, s)), row(ctx.whereLabel, total)], { total: true })}
    </section>
    <section class="block">${h2('Net change by month', 'All devices, most recent months')}
      ${table([{ label: 'Site', bold: true }, ...recent.map(b => ({ label: monthLabel(b.end.t), right: true }))],
        [...sites.map(s => [s.name, ...recent.map(b => signed(monthNet(s.rows, b)))]), [ctx.whereLabel, ...recent.map(b => signed(monthNet(g.f.rows, b)))]], { total: true })}
    </section>
    <p class="foot-note">${esc(GROWTH_NOTE)}</p>`);
}

/* ══════════════════════════════════════════════════════════════
   OS ADOPTION
   Needs the per-version counts (`cv`, `mv`) that snapshots carry from the
   release that added this report; older snapshots have none and are skipped.
══════════════════════════════════════════════════════════════ */
function adoptionFacts(ctx) {
  const days = TREND_PERIODS[ctx.trendDays] ? Number(ctx.trendDays) : 90;
  const since = ctx.now.getTime() - days * DAY_MS;
  const all = (ctx.history || []).filter(d => d && /^\d{4}-\d{2}-\d{2}$/.test(d.date) && Object.values(d.sites || {}).some(s => s && (s.cv || s.mv)))
    .sort((a, b) => (a.date < b.date ? -1 : 1));
  if (!all.length) userFail('OS version history starts with this version of MDMLens. One snapshot is saved each day and the first comparison needs two, so try again tomorrow.');
  if (all.length < 2) userFail(`OS version history started on ${utcDay(Date.parse(all[0].date), true)}. It needs at least two daily snapshots, so try again tomorrow.`);
  const inPeriod = all.filter(d => Date.parse(d.date) >= since);
  if (inPeriod.length < 2) userFail(`There are fewer than two daily snapshots in the ${TREND_PERIODS[days]}. Choose a longer period.`);
  const t0 = Date.parse(inPeriod[0].date), t1 = Date.parse(inPeriod[inPeriod.length - 1].date);

  const platform = (field, ord, name, title) => {
    const rows = inPeriod.map(d => { const v = F.dayVersions(d, ctx.site, field); return { t: Date.parse(d.date), v, total: sum(Object.values(v), n => n) }; }).filter(r => r.total > 0);
    if (rows.length < 2) return null;
    const majors = [...new Set(rows.flatMap(r => Object.keys(r.v)))].filter(k => ord(k) >= 0).sort((a, b) => ord(b) - ord(a));
    const top = majors.slice(0, 4);
    const parts = [...top.map((k, i) => ({ label: name(k), color: K.mix[i], count: r => r.v[k] || 0 })),
      { label: majors.length > 4 ? 'Older or unknown' : 'Unknown', color: K.line, count: r => r.total - sum(top, k => r.v[k] || 0) }];
    const used = parts.filter(p => rows.some(r => p.count(r) > 0));
    const newest = top[0], share = r => ratio(r.v[newest] || 0, r.total);
    const firstSeen = rows.find(r => (r.v[newest] || 0) > 0);
    return { title, rows, parts: used, newestName: name(newest), share, first: rows[0], last: rows[rows.length - 1], arrived: firstSeen && firstSeen !== rows[0] ? firstSeen : null };
  };
  const list = [platform('cv', F.macOrd, k => `macOS ${k}`, 'macOS'), platform('mv', F.iosOrd, k => `Version ${k}`, 'iOS, iPadOS & tvOS')].filter(Boolean);
  if (!list.length) userFail('This selection has no devices in the saved OS version snapshots.');
  const span = Math.round((t1 - t0) / DAY_MS) + 1;
  return { list, t0, t1, span, sub: `${esc(ctx.orgName)} · ${esc(ctx.whereLabel)} · ${esc(utcDay(t0))} – ${esc(utcDay(t1, true))}` };
}

function adoptionPoints(a) {
  return keyPoints(a.list.flatMap(p => {
    const s0 = p.share(p.first), s1 = p.share(p.last);
    return [
      `${p.newestName} went from ${s0.toFixed(1)}% to ${s1.toFixed(1)}% of ${p.title} devices between ${utcDay(p.first.t)} and ${utcDay(p.last.t)}.`,
      p.arrived ? `${p.newestName} first appeared on ${utcDay(p.arrived.t)} and reached ${s1.toFixed(1)}% in ${fmt(Math.round((p.last.t - p.arrived.t) / DAY_MS))} days.` : null,
    ];
  }));
}

function adoptionOverview(ctx) {
  const a = adoptionFacts(ctx);
  const block = p => {
    // Up to ten evenly spaced days, always including the first and the last.
    const n = Math.min(10, p.rows.length);
    const picked = [...new Set(Array.from({ length: n }, (_, i) => Math.round(i * (p.rows.length - 1) / (n - 1))))].map(i => p.rows[i]);
    return `<section class="block keep">${h2(`${p.title}: share by major version`, `${p.newestName} share at right`, { rule: true })}
      ${picked.map(r => `<div class="ad-row"><span>${esc(utcDay(r.t))}</span>
        <span class="stack">${p.parts.filter(x => x.count(r) > 0).map(x => `<span style="flex:${x.count(r)} 0 2px;background:${x.color}"></span>`).join('')}</span>
        <span class="num"><b>${p.share(r).toFixed(1)}%</b></span></div>`).join('')}
      ${legend(p.parts.map(x => [x.color, x.label]))}
    </section>`;
  };
  return chapter(`
    ${header(ctx, 'OS adoption · Overview', 'How quickly new versions are taken up', a.sub)}
    ${a.list.map(block).join('')}
    ${adoptionPoints(a)}
    <p class="foot-note">Each bar is one daily snapshot of every device in the selection, split by the major OS version it was running that day.</p>`);
}

function adoptionDetailed(ctx) {
  const a = adoptionFacts(ctx);
  const section = p => {
    const weekly = p.rows.length > 45, t1 = p.last.t;
    const picked = weekly ? p.rows.filter((r, i) => i === p.rows.length - 1 || Math.floor((t1 - r.t) / (7 * DAY_MS)) !== Math.floor((t1 - p.rows[i + 1].t) / (7 * DAY_MS))) : p.rows;
    return `<section class="block">${h2(p.title, weekly ? 'The last snapshot of each week, newest first' : 'Every snapshot, newest first')}
      ${table([{ label: 'Date', nw: true }, { label: 'Devices', right: true }, ...p.parts.map(x => ({ label: x.label, right: true }))],
        [...picked].reverse().map(r => [utcDay(r.t, true), fmt(r.total), ...p.parts.map(x => pct(x.count(r), r.total, 1))]))}
    </section>`;
  };
  return chapter(`
    ${header(ctx, 'OS adoption · Detailed', 'Version share over time', a.sub)}
    ${adoptionPoints(a)}
    ${a.list.map(section).join('')}`);
}

/* ══════════════════════════════════════════════════════════════
   EXECUTIVE SUMMARY
══════════════════════════════════════════════════════════════ */
// Everything worth someone's attention, biggest first: [{ n, title, note, where }].
function attentionItems(ctx) {
  const days = staleDaysOf(ctx), now = ctx.now;
  const managedC = ctx.C.filter(c => c.mdmManaged);
  const items = [
    ['Unmanaged computers', 'In inventory but not under management', ctx.C.filter(c => !c.mdmManaged)],
    ['Unmanaged mobile devices', 'In inventory but not under management', ctx.M.filter(d => !d.managed)],
    ['Managed Macs without FileVault', 'Disk encryption is not turned on', managedC.filter(c => F.fvState(c) === 'off')],
    ['Encrypted Macs without a confirmed recovery key', 'No valid personal recovery key in Jamf Pro', managedC.filter(c => F.fvState(c) === 'encrypted' && F.recoveryKeyState(c) !== 'escrowed')],
    ['Macs without an escrowed bootstrap token', 'Reported as not escrowed', managedC.filter(c => F.tokenState(c) === 'warn')],
    ['Computers two or more major versions behind', `Newest in the fleet is macOS ${ctx.L.mac.latestMajor}`, ctx.C.filter(c => (ctx.macBehind(c) ?? 0) >= 2)],
    ['Mobile devices two or more major versions behind', `Newest in the fleet is version ${ctx.L.ios.latestMajor}`, ctx.M.filter(d => (ctx.iosBehind(d) ?? 0) >= 2)],
    [`Computers not seen for ${days}+ days`, 'No check-in with Jamf Pro', ctx.C.filter(c => F.isStale(c, days, now))],
    [`Mobile devices not seen for ${days}+ days`, 'No inventory update', ctx.M.filter(d => F.isStale(d, days, now))],
    [`Devices older than ${REFRESH_YEARS} years`, 'Past the hardware refresh cycle', [...ctx.C, ...ctx.M].filter(d => (F.ageYears(d, now) ?? 0) >= REFRESH_YEARS)],
    ...(ctx.trackedApps || []).map(spec => { const s = F.appStats(spec, appDevs(ctx, spec), appAll(ctx, spec)); return [`${s.name} on an older version`, `Target is ${s.targetLabel}`, s.outdated.map(r => r.device)]; }),
  ];
  return items.filter(x => x[2].length).map(([title, note, list]) => ({ n: list.length, title, note, where: mostAt(ctx, list) })).sort((a, b) => b.n - a.n);
}

function execFacts(ctx) {
  requireDevices([...ctx.C, ...ctx.M], 'devices');
  const { C, M, L } = ctx, days = staleDaysOf(ctx);
  const n = {
    cManaged: C.filter(c => c.mdmManaged).length, mManaged: M.filter(d => d.managed).length,
    cLatest: C.filter(c => F.meetsMacTarget(c, L)).length, mLatest: M.filter(d => F.meetsIOSTarget(d, L)).length,
    stale: [...C, ...M].filter(d => F.isStale(d, days, ctx.now)).length, fv: fileVaultCounts(C),
  };
  const apps = (ctx.trackedApps || []).map(spec => F.appStats(spec, F.appDevices(spec, C, M), appAll(ctx, spec)));
  n.appInstalled = sum(apps, a => a.installed); n.appOk = sum(apps, a => a.installed - a.outdated.length);
  // How each measure moved over the last 30 days, when there is history to say.
  let moved = {}, since = null;
  try {
    const f = trendFacts({ ...ctx, trendDays: 30 });
    since = f.t0;
    f.series.forEach(s => { moved[s.m.id] = trendFlat(s.m, s.diff) ? 'No change' : trendChange(s.m, s.diff); });
  } catch { /* not enough history yet */ }
  const delta = (id, fallback) => (moved[id] ? `${moved[id]} since ${utcDay(since)}` : fallback);
  return { n, apps, delta, days, total: C.length + M.length };
}

function execKpis(ctx, e) {
  const { n } = e, { C, M } = ctx;
  return kpis([
    { label: 'Computers', value: fmt(C.length), sub: `${fmt(n.cManaged)} managed` },
    { label: 'Mobile devices', value: fmt(M.length), sub: `${fmt(n.mManaged)} managed` },
    { label: 'Under management', value: pct(n.cManaged + n.mManaged, e.total, 1), sub: e.delta('mgd', `${fmt(e.total - n.cManaged - n.mManaged)} unmanaged`) },
    { label: `Not seen ${e.days}+ days`, value: fmt(n.stale), sub: e.delta('stale', `${pct(n.stale, e.total, 1)} of devices`) },
  ], { compact: true }) + kpis([
    { label: 'macOS on target', value: pct(n.cLatest, C.length, 1), sub: e.delta('mac', ctx.macName) },
    { label: 'iOS on target', value: pct(n.mLatest, M.length, 1), sub: e.delta('ios', ctx.iosName) },
    { label: 'FileVault on', value: pct(n.fv.encrypted, n.fv.known, 1), sub: e.delta('fv', 'Of managed Macs') },
    e.apps.length ? { label: 'Apps on target', value: pct(n.appOk, n.appInstalled, 1), sub: e.delta('apps', `${fmt(e.apps.length)} ${plural(e.apps.length, 'app')}`) }
      : { label: 'Recovery keys escrowed', value: pct(n.fv.keyEscrowed, n.fv.encrypted, 1), sub: 'Of encrypted Macs' },
  ], { compact: true });
}

function execSiteTable(ctx, groups) {
  const days = staleDaysOf(ctx);
  const row = (name, C, M) => {
    const fv = fileVaultCounts(C);
    return [name, fmt(C.length), fmt(M.length), pct(C.filter(c => c.mdmManaged).length + M.filter(d => d.managed).length, C.length + M.length),
      pct(C.filter(c => F.meetsMacTarget(c, ctx.L)).length, C.length), pct(M.filter(d => F.meetsIOSTarget(d, ctx.L)).length, M.length),
      pct(fv.encrypted, fv.known), fmt([...C, ...M].filter(d => F.isStale(d, days, ctx.now)).length)];
  };
  return table([{ label: 'Site', bold: true, nw: true }, { label: 'Computers', right: true }, { label: 'Mobile', right: true }, { label: 'Managed', right: true }, { label: 'macOS target', right: true },
    { label: 'iOS target', right: true }, { label: 'FileVault', right: true }, { label: 'Not seen', right: true }],
  [...groups.map(g => row(g.name, g.C, g.M)), row(ctx.whereLabel, ctx.C, ctx.M)], { total: true });
}

// compact: no Detail column, so each item stays on one line of the one-page overview.
function attentionTable(ctx, items, compact) {
  const where = ctx.site === 'all' && ctx.siteKeys.length > 1;
  return table([{ label: 'Devices', right: true, bold: true, width: '64px' }, { label: 'What', bold: true }, ...(compact ? [] : [{ label: 'Detail' }]), ...(where ? [{ label: 'Most at', nw: true }] : [])],
    items.map(i => [fmt(i.n), i.title, ...(compact ? [] : [i.note]), ...(where ? [i.where] : [])]), { empty: 'Nothing needs attention.' });
}

function execOverview(ctx) {
  const e = execFacts(ctx), items = attentionItems(ctx), groups = siteGroups(ctx, 6);
  return chapter(`
    ${header(ctx, 'Executive summary', 'Fleet at a glance', `${esc(ctx.orgName)} · ${esc(ctx.whereLabel)} · ${fmt(e.total)} ${plural(e.total, 'device')}`)}
    ${policyNote(ctx, ['mac', 'ios'])}
    ${execKpis(ctx, e)}
    <section class="block keep">${h2('Needs attention', items.length > 6 ? `Top 6 of ${items.length}; the detailed version lists them all` : '')}
      ${attentionTable(ctx, items.slice(0, 6), true)}
    </section>
    ${groups.length ? `<section class="block keep">${h2('By site', groups.length < ctx.siteKeys.length ? 'Largest sites first' : '')}${execSiteTable(ctx, groups)}</section>` : ''}`);
}

function execDetailed(ctx) {
  const e = execFacts(ctx), items = attentionItems(ctx), groups = siteGroups(ctx);
  let trend = '';
  try {
    const f = trendFacts({ ...ctx, trendDays: 90 });
    trend = `<section class="block keep">${h2('Change over time', `${utcDay(f.t0)} compared with ${utcDay(f.t1)}`)}
      ${table([{ label: 'Measure', bold: true }, { label: 'Then', right: true }, { label: 'Now', right: true }, { label: 'Change', right: true }],
        f.series.map(s => [s.m.label, trendValue(s.m, s.first.v), trendValue(s.m, s.last.v), { html: `<span class="${trendTone(s.m, s.diff)}" style="font-weight:600">${esc(trendChange(s.m, s.diff))}</span>` }]))}
    </section>`;
  } catch { /* not enough history yet */ }
  const ages = [...ctx.C, ...ctx.M].map(d => F.ageYears(d, ctx.now)).filter(y => y !== null);
  const warranty = ctx.C.filter(c => warrantyState(c, ctx.now) === 'expired').length;
  return chapter(`
    ${header(ctx, 'Executive summary · Detailed', 'Fleet at a glance', `${esc(ctx.orgName)} · ${esc(ctx.whereLabel)} · ${fmt(e.total)} ${plural(e.total, 'device')}`)}
    ${policyNote(ctx, ['mac', 'ios'])}
    ${execKpis(ctx, e)}
    <section class="block">${h2('Needs attention', `${fmt(items.length)} ${plural(items.length, 'item')}`)}${attentionTable(ctx, items)}</section>
    ${trend}
    <section class="block keep">${h2('Hardware')}
      ${table([{ label: 'Measure', bold: true }, { label: 'Value', right: true }], [
        ['Average device age', ageText(avg(ages))],
        [`Devices older than ${REFRESH_YEARS} years`, `${fmt(ages.filter(y => y >= REFRESH_YEARS).length)} (${pct(ages.filter(y => y >= REFRESH_YEARS).length, ages.length)})`],
        ['Macs with an expired warranty', fmt(warranty)],
        ['Macs that cannot run the newest macOS', fmt(ctx.C.filter(c => cappedAt(c, 'computer')).length)],
        ['Mobile devices that cannot run the newest OS', fmt(ctx.M.filter(d => cappedAt(d, 'mobile')).length)],
      ])}
    </section>
    ${groups.length ? `<section class="block">${h2('By site', 'Largest sites first')}${execSiteTable(ctx, groups)}</section>` : ''}`);
}

/* ══════════════════════════════════════════════════════════════
   SECURITY POSTURE
══════════════════════════════════════════════════════════════ */
function securityFacts(ctx, C = ctx.C, M = ctx.M) {
  const managed = C.filter(c => c.mdmManaged), fv = fileVaultCounts(C);
  return {
    C, M, fv, cManaged: managed.length, tokenOk: managed.filter(c => F.tokenState(c) === 'ok').length,
    cTarget: C.filter(c => F.meetsMacTarget(c, ctx.L)).length, mTarget: M.filter(d => F.meetsIOSTarget(d, ctx.L)).length,
    mManaged: M.filter(d => d.managed).length, supervised: M.filter(d => d.supervised).length,
    ...macSettingCounts(managed), ...updateCounts(managed, M.filter(d => d.managed)),
  };
}
// Managed Macs reporting each security setting, and those with it on.
function macSettingCounts(managed) {
  const of = fn => ({ known: managed.filter(c => fn(c) !== 'unknown').length, on: managed.filter(c => fn(c) === 'on').length });
  return { fw: of(F.firewallState), sip: of(F.sipState), gk: of(F.gatekeeperState) };
}
// Managed devices the Apple security feed covers, those with every update, and those missing a fix
// for an actively exploited flaw. null without the feed.
function updateCounts(C, M) {
  if (!F.securityFeed()) return { upd: null };
  const all = [...C, ...M].map(d => F.osExposure(d)).filter(e => e && e.state !== 'unknown');
  return { upd: { counted: all.length, current: all.filter(e => e.state === 'current').length,
    exploited: all.filter(e => e.state === 'missing' && e.exploited.length).length, ended: all.filter(e => e.state === 'ended').length } };
}
// What the Apple security feed says is missing, in words.
function updateGaps(d) {
  const e = F.osExposure(d);
  if (!e) return [];
  if (e.state === 'ended') return ['OS no longer patched by Apple'];
  if (e.state === 'missing' && e.exploited.length) return [`Missing a fix for ${e.exploited.length} actively exploited ${plural(e.exploited.length, 'flaw')}`];
  return [];
}
// What is wrong with one device, in words; [] when nothing is.
function securityGaps(ctx, d, mac) {
  const out = [];
  if (mac) {
    if (!d.mdmManaged) out.push('Unmanaged');
    else {
      const fv = F.fvState(d);
      if (fv === 'off') out.push('FileVault off');
      if (fv === 'encrypted' && F.recoveryKeyState(d) !== 'escrowed') out.push('Recovery key not confirmed');
      if (F.tokenState(d) === 'warn') out.push('Bootstrap token not escrowed');
      if (F.sipState(d) === 'off') out.push('SIP off');
      if (F.firewallState(d) === 'off') out.push('Firewall off');
      if (F.gatekeeperState(d) === 'off') out.push('Gatekeeper off');
      out.push(...updateGaps(d));
    }
    if (!F.meetsMacTarget(d, ctx.L)) out.push(d.operatingSystemVersion ? `macOS ${d.operatingSystemVersion} is below target` : 'macOS version unknown');
  } else {
    if (!d.managed) out.push('Unmanaged');
    else out.push(...updateGaps(d));
    if (!d.supervised) out.push('Not supervised');
    if (!F.meetsIOSTarget(d, ctx.L)) out.push(d.osVersion ? `${F.osLabel(d)} is below target` : 'OS version unknown');
  }
  return out;
}

function securityOverview(ctx) {
  requireDevices([...ctx.C, ...ctx.M], 'devices');
  const s = securityFacts(ctx);
  const controls = [
    ['Computers managed by Jamf Pro', s.C.length, s.cManaged],
    ['FileVault on (managed Macs reporting a status)', s.fv.known, s.fv.encrypted],
    ['Recovery key escrowed (encrypted Macs)', s.fv.encrypted, s.fv.keyEscrowed],
    ['Bootstrap token escrowed (managed Macs)', s.cManaged, s.tokenOk],
    ['Firewall on (managed Macs reporting it)', s.fw.known, s.fw.on],
    ['System Integrity Protection on (managed Macs reporting it)', s.sip.known, s.sip.on],
    ['Gatekeeper on (managed Macs reporting it)', s.gk.known, s.gk.on],
    ...(s.upd ? [
      ['Every Apple security update installed (managed devices)', s.upd.counted, s.upd.current],
      ['No unfixed actively exploited flaw (managed devices)', s.upd.counted, s.upd.counted - s.upd.exploited],
    ] : []),
    [`macOS on the patching target (${ctx.macName})`, s.C.length, s.cTarget],
    ['Mobile devices managed by Jamf Pro', s.M.length, s.mManaged],
    ['Mobile devices supervised', s.M.length, s.supervised],
    [`Mobile OS on the patching target (${ctx.iosName})`, s.M.length, s.mTarget],
  ].filter(c => c[1] > 0);
  const worst = [...controls].sort((a, b) => (b[1] - b[2]) - (a[1] - a[2]))[0];
  const groups = siteGroups(ctx, 4);
  const siteRow = (name, C, M) => {
    const x = securityFacts(ctx, C, M);
    return [name, pct(x.cManaged + x.mManaged, C.length + M.length), pct(x.fv.encrypted, x.fv.known), pct(x.fv.keyEscrowed, x.fv.encrypted), pct(x.tokenOk, x.cManaged), pct(x.supervised, M.length), pct(x.cTarget + x.mTarget, C.length + M.length)];
  };
  const gapCount = (g) => g.C.filter(c => securityGaps(ctx, c, true).length).length + g.M.filter(d => securityGaps(ctx, d, false).length).length;
  const weakest = groups.filter(g => g.C.length + g.M.length >= 5).map(g => ({ name: g.name, share: ratio(gapCount(g), g.C.length + g.M.length) })).sort((a, b) => b.share - a.share)[0];
  const anyGap = gapCount({ C: s.C, M: s.M });
  return chapter(`
    ${header(ctx, 'Security posture · Overview', 'Security controls', `${esc(ctx.orgName)} · ${esc(ctx.whereLabel)} · ${fmt(s.C.length)} ${plural(s.C.length, 'computer')}, ${fmt(s.M.length)} mobile ${plural(s.M.length, 'device')}`)}
    ${kpis([
      { label: 'FileVault on', value: pct(s.fv.encrypted, s.fv.known, 1), sub: `${fmt(s.fv.off)} ${plural(s.fv.off, 'Mac')} without it` },
      { label: 'Keys escrowed', value: pct(s.fv.keyEscrowed, s.fv.encrypted, 1), sub: `Recovery keys · ${fmt(s.fv.keyMissing)} missing` },
      { label: 'Tokens escrowed', value: pct(s.tokenOk, s.cManaged, 1), sub: 'Bootstrap tokens' },
      { label: 'Supervised', value: pct(s.supervised, s.M.length, 1), sub: `Mobile · ${fmt(s.M.length - s.supervised)} are not` },
    ], { compact: true })}
    <section class="block keep">${h2('Controls', 'Share of the devices each control applies to')}
      ${table([{ label: 'Control', bold: true }, { label: 'In scope', right: true }, { label: 'Meets', right: true }, { label: 'Gap', right: true }, { label: 'Share', width: '150px' }],
        controls.map(([label, scope, ok]) => [label, fmt(scope), fmt(ok), fmt(scope - ok), shareBar(ratio(ok, scope))]))}
    </section>
    ${groups.length ? `<section class="block keep">${h2('By site', groups.length < ctx.siteKeys.length ? 'Largest sites first' : '')}
      ${table([{ label: 'Site', bold: true, nw: true }, { label: 'Managed', right: true }, { label: 'FileVault', right: true }, { label: 'Recovery key', right: true }, { label: 'Bootstrap token', right: true }, { label: 'Supervised', right: true }, { label: 'OS on target', right: true }],
        [...groups.map(g => siteRow(g.name, g.C, g.M)), siteRow(ctx.whereLabel, s.C, s.M)], { total: true })}
    </section>` : ''}
    ${keyPoints([
      `${fmt(anyGap)} of ${fmt(s.C.length + s.M.length)} devices (${pct(anyGap, s.C.length + s.M.length)}) have at least one gap; the detailed version lists them.`,
      s.upd && s.upd.exploited ? `${fmt(s.upd.exploited)} managed ${plural(s.upd.exploited, 'device is', 'devices are')} missing an Apple security update that fixes an actively exploited flaw (from SOFA, the Mac admins community feed of Apple security releases).` : null,
      worst && worst[1] > worst[2] ? `Largest gap: ${worst[0].replace(/ \(.*$/, '')}, ${fmt(worst[1] - worst[2])} ${plural(worst[1] - worst[2], 'device')} short.` : 'Every control is met on every device it applies to.',
      weakest && weakest.share > 0 && groups.length > 1 ? `${weakest.name} has the highest share of devices with a gap (${weakest.share.toFixed(0)}%).` : null,
    ])}`);
}

function securityDetailed(ctx) {
  requireDevices([...ctx.C, ...ctx.M], 'devices');
  const rows = [...ctx.C.map(d => ({ d, mac: true })), ...ctx.M.map(d => ({ d, mac: false }))].map(x => ({ ...x, gaps: securityGaps(ctx, x.d, x.mac) })).filter(x => x.gaps.length)
    .sort((a, b) => b.gaps.length - a.gaps.length || ctx.siteName(F.siteKey(a.d)).localeCompare(ctx.siteName(F.siteKey(b.d))) || byName(a.d, b.d));
  const total = ctx.C.length + ctx.M.length;
  const count = text => rows.filter(x => x.gaps.some(g => g.startsWith(text))).length;
  return chapter(`
    ${header(ctx, 'Security posture · Detailed', 'Every device with a security gap', `${esc(ctx.orgName)} · ${esc(ctx.whereLabel)} · ${fmt(rows.length)} of ${fmt(total)} devices`)}
    ${policyNote(ctx, ['mac', 'ios'])}
    <div class="summary">
      <span><strong>${fmt(count('Unmanaged'))}</strong> unmanaged</span>
      <span><strong>${fmt(count('FileVault off'))}</strong> without FileVault</span>
      <span><strong>${fmt(count('Recovery key'))}</strong> without a confirmed recovery key</span>
      <span><strong>${fmt(count('Bootstrap'))}</strong> without an escrowed bootstrap token</span>
      <span><strong>${fmt(count('Not supervised'))}</strong> not supervised</span>
      <span><strong>${fmt(count('Missing a fix'))}</strong> missing a fix for an actively exploited flaw</span>
      <span><strong>${fmt(count('OS no longer patched'))}</strong> on an OS Apple no longer patches</span>
      <span><strong>${fmt(rows.filter(x => x.gaps.some(g => /^(SIP|Firewall|Gatekeeper) off$/.test(g))).length)}</strong> with a Mac security setting off</span>
      <span><strong>${fmt(rows.filter(x => x.gaps.some(g => /below target|unknown/.test(g))).length)}</strong> below the OS target</span>
      <span class="muted">Sorted: most gaps first, then by site and name</span>
    </div>
    ${table([{ label: 'Device', bold: true }, { label: 'Type', nw: true }, { label: 'Site' }, { label: 'Gaps' }],
      rows.map(x => [x.d.name || '(unnamed)', x.mac ? 'Mac' : F.mobileType(x.d), ctx.siteName(F.siteKey(x.d)), x.gaps.join(' · ')]), { empty: 'No device has a security gap.' })}`);
}

/* ══════════════════════════════════════════════════════════════
   OS UPGRADE ELIGIBILITY
   Measured against the NEWEST major version in the fleet, whatever the
   patching target is: this report is about what the hardware allows.
══════════════════════════════════════════════════════════════ */
// 'current' | 'eligible' (behind, hardware supports the newest) | 'capped' (hardware stops at `cap`) | 'unknown'
function upgradeState(ctx, d, mac) {
  const behind = (mac ? ctx.macBehind : ctx.iosBehind)(d);
  if (behind === null) return { state: 'unknown' };
  if (behind === 0) return { state: 'current' };
  const cap = cappedAt(d, mac ? 'computer' : 'mobile');
  if (!cap) return { state: 'eligible' };
  const capMajor = parseInt(/(\d+)/.exec(cap)[1], 10), major = parseInt(F.normalizeVersion(String((mac ? d.operatingSystemVersion : d.osVersion) || '')), 10);
  return { state: 'capped', cap, belowCap: !isNaN(major) && major < capMajor };
}

function eligibilityFacts(ctx) {
  requireDevices([...ctx.C, ...ctx.M], 'devices');
  const tag = (list, mac) => list.map(d => ({ d, mac, ...upgradeState(ctx, d, mac) }));
  const all = [...tag(ctx.C, true), ...tag(ctx.M, false)];
  const n = state => all.filter(x => x.state === state).length;
  return { all, n, mac: all.filter(x => x.mac), mob: all.filter(x => !x.mac), newestMac: `macOS ${ctx.L.mac.latestMajor ?? '—'}`, newestIos: `version ${ctx.L.ios.latestMajor ?? '—'}` };
}
const modelOf = x => String((x.mac ? x.d.hardwareModel : x.d.model) || '').trim() || 'Unknown model';
const osOf = x => (x.mac ? (x.d.operatingSystemVersion ? `macOS ${x.d.operatingSystemVersion}` : '—') : F.osLabel(x.d));

function eligibilityOverview(ctx) {
  const e = eligibilityFacts(ctx);
  const bar = (list, title, newest) => (list.length ? `<section class="block keep">${h2(title, `Newest in the fleet: ${newest}`, { rule: true })}
      ${stacked([
        { label: 'on the newest version', count: list.filter(x => x.state === 'current').length, color: K.cobalt },
        { label: 'can upgrade now', count: list.filter(x => x.state === 'eligible').length, color: K.warn },
        { label: 'limited by hardware', count: list.filter(x => x.state === 'capped').length, color: K.muted },
        { label: 'version not reported', count: list.filter(x => x.state === 'unknown').length, color: K.line },
      ].filter((p, i) => i < 3 || p.count), { tall: true })}</section>` : '');
  const family = x => (x.mac ? F.extractComputerFamily : F.extractMobileFamily)(modelOf(x)) || modelOf(x);
  const group = (list, keyFn) => { const m = new Map(); list.forEach(x => { const k = keyFn(x); (m.get(k) || m.set(k, []).get(k)).push(x); }); return [...m].sort((a, b) => b[1].length - a[1].length); };
  const eligible = e.all.filter(x => x.state === 'eligible'), capped = e.all.filter(x => x.state === 'capped');
  const topRows = (groups, fn) => { const rows = groups.slice(0, 7).map(fn); const rest = sum(groups.slice(7), g => g[1].length); if (rest) rows.push([`${fmt(groups.length - 7)} other models`, ...Array(rows[0].length - 2).fill(''), fmt(rest)]); return rows; };
  const belowCap = capped.filter(x => x.belowCap).length;
  return chapter(`
    ${header(ctx, 'OS upgrade eligibility · Overview', 'Upgrade eligibility', `${esc(ctx.orgName)} · ${esc(ctx.whereLabel)} · ${fmt(e.all.length)} ${plural(e.all.length, 'device')}`)}
    ${kpis([
      { label: 'On the newest OS', value: fmt(e.n('current')), sub: `${pct(e.n('current'), e.all.length, 1)} of devices` },
      { label: 'Can upgrade now', value: fmt(eligible.length), sub: 'Hardware supports it' },
      { label: 'Limited by hardware', value: fmt(capped.length), sub: 'Cannot run the newest OS' },
      { label: 'Below own limit', value: fmt(belowCap), sub: 'Limited, update available' },
    ], { compact: true })}
    ${bar(e.mac, 'Computers', e.newestMac)}
    ${bar(e.mob, 'Mobile devices', e.newestIos)}
    <div class="two">
      <section class="block">${h2('Can upgrade now, by model')}
        ${table([{ label: 'Model' }, { label: 'Devices', right: true }], topRows(group(eligible, family), g => [g[0], fmt(g[1].length)]), { empty: 'No device is waiting on an upgrade it can take.' })}</section>
      <section class="block">${h2('Limited by hardware, by model')}
        ${table([{ label: 'Model' }, { label: 'Newest OS', nw: true }, { label: 'Devices', right: true }], topRows(group(capped, x => `${family(x)}\u0000${x.cap}`), g => [g[0].split('\u0000')[0], g[0].split('\u0000')[1], fmt(g[1].length)]), { empty: 'No device is limited by its hardware.' })}</section>
    </div>
    ${keyPoints([
      eligible.length ? `${fmt(eligible.length)} ${plural(eligible.length, 'device')} could move to the newest OS today; this is the backlog that updating alone can clear.` : 'Every device that can run the newest OS already does.',
      capped.length ? `${fmt(capped.length)} ${plural(capped.length, 'device')} cannot run the newest OS on their hardware; only replacement changes that.` : null,
      belowCap ? `${fmt(belowCap)} of those are not yet on the newest version their hardware supports.` : null,
    ])}
    <p class="foot-note">Measured against the newest major version found in the fleet, not the patching target. Hardware limits come from the Apple product database bundled with MDMLens.</p>`);
}

function eligibilityDetailed(ctx) {
  const e = eligibilityFacts(ctx);
  const order = (a, b) => ctx.siteName(F.siteKey(a.d)).localeCompare(ctx.siteName(F.siteKey(b.d))) || byName(a.d, b.d);
  const eligible = e.all.filter(x => x.state === 'eligible').sort(order), capped = e.all.filter(x => x.state === 'capped').sort(order);
  const seen = d => { const t = F.lastSeen(d); return t ? ctx.dateOnly(t) : '—'; };
  const groups = siteGroups(ctx);
  const siteRow = (name, C, M) => {
    const keys = new Set([...C, ...M]);
    const cnt = (mac, state) => e.all.filter(x => x.mac === mac && x.state === state && keys.has(x.d)).length;
    return [name, fmt(cnt(true, 'eligible')), fmt(cnt(true, 'capped')), fmt(cnt(false, 'eligible')), fmt(cnt(false, 'capped'))];
  };
  return chapter(`
    ${header(ctx, 'OS upgrade eligibility · Detailed', 'Upgrade eligibility by device', `${esc(ctx.orgName)} · ${esc(ctx.whereLabel)} · ${fmt(eligible.length)} can upgrade, ${fmt(capped.length)} limited by hardware`)}
    ${groups.length ? `<section class="block">${h2('By site', 'Largest sites first')}
      ${table([{ label: 'Site', bold: true }, { label: 'Macs that can upgrade', right: true }, { label: 'Macs limited', right: true }, { label: 'Mobile that can upgrade', right: true }, { label: 'Mobile limited', right: true }],
        [...groups.map(g => siteRow(g.name, g.C, g.M)), siteRow(ctx.whereLabel, ctx.C, ctx.M)], { total: true })}</section>` : ''}
    <section class="block">${h2('Can upgrade now', `Hardware supports ${e.newestMac} / ${e.newestIos}`)}
      ${table([{ label: 'Device', bold: true }, { label: 'Model' }, { label: 'Running', nw: true }, { label: 'Site' }, { label: 'Last seen', nw: true }],
        eligible.map(x => [x.d.name || '(unnamed)', modelOf(x), osOf(x), ctx.siteName(F.siteKey(x.d)), seen(x.d)]), { empty: 'No device is waiting on an upgrade it can take.' })}
    </section>
    <section class="block">${h2('Limited by hardware', 'Cannot run the newest OS; replacement is the only way forward')}
      ${table([{ label: 'Device', bold: true }, { label: 'Model' }, { label: 'Running', nw: true }, { label: 'Newest supported', nw: true }, { label: 'Site' }],
        capped.map(x => [x.d.name || '(unnamed)', modelOf(x), osOf(x), x.belowCap ? { html: `${esc(x.cap)} <span class="chg down">update available</span>` } : x.cap, ctx.siteName(F.siteKey(x.d))]), { empty: 'No device is limited by its hardware.' })}
    </section>`);
}

/* ══════════════════════════════════════════════════════════════
   HARDWARE INVENTORY
══════════════════════════════════════════════════════════════ */
// Jamf reports usable megabytes; round up to the size the device was sold as.
const STORAGE_SIZES = [8, 16, 32, 64, 128, 256, 512, 1000, 2000, 4000, 8000];
function storageLabel(mb) {
  const gb = Number(mb) / 1024;
  if (!(gb > 0)) return 'Not reported';
  const size = STORAGE_SIZES.find(s => s >= gb * 0.93) || Math.round(gb / 1000) * 1000;
  return size >= 1000 ? `${size / 1000} TB` : `${size} GB`;
}
const storageOrder = label => (label === 'Not reported' ? Infinity : parseFloat(label) * (/TB/.test(label) ? 1000 : 1));
const storageOf = (d, mac) => storageLabel(mac ? d.storageMb : d.capacityMb);
const hwType = (d, mac) => (mac ? F.computerKind(d) : F.mobileType(d));
const HW_TYPES = ['Mac laptops', 'Mac desktops', 'iPhone', 'iPad', 'Apple TV', 'iPod touch', 'Other'];

function hardwareFacts(ctx) {
  requireDevices([...ctx.C, ...ctx.M], 'devices');
  const items = [...ctx.C.map(d => ({ d, mac: true })), ...ctx.M.map(d => ({ d, mac: false }))]
    .map(x => ({ ...x, model: String((x.mac ? x.d.hardwareModel : x.d.model) || '').trim() || 'Unknown model', storage: storageOf(x.d, x.mac), type: hwType(x.d, x.mac) }));
  const count = (list, keyFn) => { const m = new Map(); list.forEach(x => m.set(keyFn(x), (m.get(keyFn(x)) || 0) + 1)); return [...m].map(([key, n]) => ({ key, n })).sort((a, b) => b.n - a.n || String(a.key).localeCompare(String(b.key))); };
  return { items, count, mac: items.filter(x => x.mac), mob: items.filter(x => !x.mac), types: HW_TYPES.filter(t => items.some(x => x.type === t)) };
}
const storageMix = (h, list) => h.count(list, x => x.storage).sort((a, b) => storageOrder(a.key) - storageOrder(b.key));

function hardwareOverview(ctx) {
  const h = hardwareFacts(ctx);
  const models = (list, mac) => {
    const fam = h.count(list, x => (mac ? F.extractComputerFamily : F.extractMobileFamily)(x.model) || x.model);
    const rows = fam.slice(0, 8).map(f => ({ label: f.key, count: f.n, share: pct(f.n, list.length), latest: true }));
    const rest = sum(fam.slice(8), f => f.n);
    if (rest) rows.push({ label: 'Other models', count: rest, share: pct(rest, list.length), latest: false });
    return `<div class="model-bars narrow">${barRows(rows)}</div>`;
  };
  const storage = list => stacked(storageMix(h, list).map((s, i) => ({ label: s.key, count: s.n, color: s.key === 'Not reported' ? K.line : K.mix[i % 5] })), { tall: true, keyColumns: 3 });
  const groups = siteGroups(ctx, 6);
  const siteRow = (name, C, M) => { const set = new Set([...C, ...M]); const mine = h.items.filter(x => set.has(x.d)); return [name, ...h.types.map(t => fmt(mine.filter(x => x.type === t).length)), fmt(mine.length)]; };
  const unreported = h.items.filter(x => x.storage === 'Not reported').length;
  return chapter(`
    ${header(ctx, 'Hardware inventory · Overview', 'What the fleet is made of', `${esc(ctx.orgName)} · ${esc(ctx.whereLabel)} · ${fmt(h.items.length)} ${plural(h.items.length, 'device')}`)}
    ${kpis([
      { label: 'Computers', value: fmt(h.mac.length), sub: `${fmt(h.mac.filter(x => x.type === 'Mac laptops').length)} laptops, ${fmt(h.mac.filter(x => x.type === 'Mac desktops').length)} desktops` },
      { label: 'Mobile devices', value: fmt(h.mob.length), sub: h.count(h.mob, x => x.type).slice(0, 2).map(t => `${fmt(t.n)} ${t.key}`).join(', ') || '—' },
      { label: 'Distinct models', value: fmt(h.count(h.items, x => x.model).length), sub: 'As named by Jamf Pro' },
      { label: 'Sites', value: fmt(ctx.site === 'all' ? ctx.siteKeys.length : 1), sub: ctx.site === 'all' ? 'With devices' : ctx.whereLabel },
    ])}
    <div class="two">
      ${h.mac.length ? `<section class="block">${h2('Computer models', '', { rule: true })}${models(h.mac, true)}</section>` : ''}
      ${h.mob.length ? `<section class="block">${h2('Mobile device models', '', { rule: true })}${models(h.mob, false)}</section>` : ''}
    </div>
    <div class="two keep">
      ${h.mac.length ? `<section class="block">${h2('Computer storage', 'Startup disk', { rule: true })}${storage(h.mac)}</section>` : ''}
      ${h.mob.length ? `<section class="block">${h2('Mobile device storage', 'Capacity', { rule: true })}${storage(h.mob)}</section>` : ''}
    </div>
    ${groups.length ? `<section class="block keep">${h2('By site', groups.length < ctx.siteKeys.length ? 'Largest sites first' : '')}
      ${table([{ label: 'Site', bold: true, nw: true }, ...h.types.map(t => ({ label: t, right: true })), { label: 'Total', right: true }], [...groups.map(g => siteRow(g.name, g.C, g.M)), siteRow(ctx.whereLabel, ctx.C, ctx.M)], { total: true })}</section>` : ''}
    ${unreported ? `<p class="foot-note">Storage is not reported for ${fmt(unreported)} ${plural(unreported, 'device')} (no inventory yet, or Jamf Pro did not return it).</p>` : ''}`);
}

function hardwareDetailed(ctx) {
  const h = hardwareFacts(ctx);
  const modelTable = list => table([{ label: 'Model', bold: true }, { label: 'Type', nw: true }, { label: 'Storage' }, { label: 'Devices', right: true }, { label: 'Share', right: true }],
    h.count(list, x => x.model).map(m => { const mine = list.filter(x => x.model === m.key); return [m.key, mine[0].type, storageMix(h, mine).map(s => `${s.key} × ${fmt(s.n)}`).join(', '), fmt(m.n), pct(m.n, list.length, 1)]; }));
  const keys = ctx.site === 'all' ? ctx.siteKeys : [ctx.site];
  const siteBlock = k => {
    const mine = h.items.filter(x => F.siteKey(x.d) === k);
    if (!mine.length) return '';
    const rows = h.count(mine, x => `${x.model}\u0000${x.storage}`).map(r => { const [model, storage] = r.key.split('\u0000'); return [model, mine.find(x => x.model === model).type, storage, fmt(r.n)]; });
    return `<section class="block">${h2(ctx.siteName(k), `${fmt(mine.length)} ${plural(mine.length, 'device')}`, { rule: true })}
      ${table([{ label: 'Model', bold: true }, { label: 'Type', nw: true }, { label: 'Storage', nw: true }, { label: 'Devices', right: true }], [...rows, ['Total', '', '', fmt(mine.length)]], { total: true })}</section>`;
  };
  return chapter(`
    ${header(ctx, 'Hardware inventory · Detailed', 'Models and storage', `${esc(ctx.orgName)} · ${esc(ctx.whereLabel)} · ${fmt(h.items.length)} ${plural(h.items.length, 'device')}`)}
    ${h.mac.length ? `<section class="block">${h2('Computers', `${fmt(h.mac.length)} in ${fmt(h.count(h.mac, x => x.model).length)} models`)}${modelTable(h.mac)}</section>` : ''}
    ${h.mob.length ? `<section class="block">${h2('Mobile devices', `${fmt(h.mob.length)} in ${fmt(h.count(h.mob, x => x.model).length)} models`)}${modelTable(h.mob)}</section>` : ''}`)
    + (keys.length ? chapter(`
    ${header(ctx, 'Hardware inventory · Detailed', 'Counts by site', `${esc(ctx.orgName)} · ${esc(ctx.whereLabel)} · model and storage at each site`)}
    ${keys.map(siteBlock).join('')}`) : '');
}

/* ══════════════════════════════════════════════════════════════
   PEOPLE WITH MORE THAN ONE DEVICE
   Uses the assigned user's name and username, which viewers already see in
   the device lists. Email addresses are not used.
══════════════════════════════════════════════════════════════ */
function assignmentFacts(ctx) {
  const people = new Map();
  let unassigned = 0;
  const add = (d, mac) => {
    const username = String(d.username || '').trim(), name = String((mac ? d.user : d.realName) || '').trim();
    const key = (username || name).toLowerCase();
    if (!key) { unassigned++; return; }
    const p = people.get(key) || people.set(key, { username, name, C: [], M: [] }).get(key);
    if (!p.name) p.name = name;
    if (!p.username) p.username = username;
    (mac ? p.C : p.M).push(d);
  };
  ctx.C.forEach(d => add(d, true));
  ctx.M.forEach(d => add(d, false));
  const total = ctx.C.length + ctx.M.length;
  if (!people.size) userFail('No device in this selection has a user assigned in Jamf Pro.');
  const multi = [...people.values()].map(p => ({ ...p, n: p.C.length + p.M.length, label: p.name || p.username })).filter(p => p.n >= 2)
    .sort((a, b) => b.n - a.n || a.label.localeCompare(b.label));
  return { multi, people: people.size, unassigned, assigned: total - unassigned, total, held: sum(multi, p => p.n) };
}
const USERS_NOTICE = `<div class="confidential">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2"></rect><path d="M8 11V8a4 4 0 0 1 8 0v3"></path></svg>
      <span>Contains names and usernames. Share only with authorized staff.</span>
    </div>`;

function assignmentOverview(ctx) {
  const a = assignmentFacts(ctx);
  const sitesOf = p => { const s = [...new Set([...p.C, ...p.M].map(d => ctx.siteName(F.siteKey(d))))]; return s.length > 2 ? `${s.slice(0, 2).join(', ')} +${s.length - 2}` : s.join(', '); };
  const band = (label, test) => { const list = a.multi.filter(test); return [label, fmt(list.length), fmt(sum(list, p => p.n))]; };
  const top = a.multi[0];
  return chapter(`
    ${header(ctx, 'Device assignments · Overview', 'Multiple devices per person', `${esc(ctx.orgName)} · ${esc(ctx.whereLabel)} · ${fmt(a.people)} ${plural(a.people, 'person', 'people')} with a device`)}
    ${USERS_NOTICE}
    ${kpis([
      { label: 'People with 2+', value: fmt(a.multi.length), sub: `${pct(a.multi.length, a.people, 1)} of device holders` },
      { label: 'Devices they hold', value: fmt(a.held), sub: `${pct(a.held, a.assigned, 1)} of assigned` },
      { label: 'Most with one person', value: top ? fmt(top.n) : '—', sub: top ? top.label : 'Nobody has two' },
      { label: 'No user assigned', value: fmt(a.unassigned), sub: `${pct(a.unassigned, a.total, 1)} of devices` },
    ], { compact: true })}
    <div class="two">
      <section class="block">${h2('By number of devices')}
        ${table([{ label: 'Devices held' }, { label: 'People', right: true }, { label: 'Devices', right: true }], [band('2', p => p.n === 2), band('3', p => p.n === 3), band('4', p => p.n === 4), band('5 or more', p => p.n >= 5)])}</section>
      <section class="block">${h2('By mix')}
        ${table([{ label: 'What they hold' }, { label: 'People', right: true }, { label: 'Devices', right: true }], [band('Computers and mobile devices', p => p.C.length && p.M.length), band('Computers only', p => !p.M.length), band('Mobile devices only', p => !p.C.length)])}</section>
    </div>
    <section class="block">${h2('Most devices', `${a.multi.length > 8 ? `Top 8 of ${fmt(a.multi.length)} · ` : ''}Matched by username, or full name when there is none`)}
      ${table([{ label: 'Name', bold: true }, { label: 'Username' }, { label: 'Computers', right: true }, { label: 'Mobile', right: true }, { label: 'Total', right: true, bold: true }, { label: 'Sites' }],
        a.multi.slice(0, 8).map(p => [p.name || '—', p.username || '—', fmt(p.C.length), fmt(p.M.length), fmt(p.n), sitesOf(p)]), { empty: 'Nobody in this selection has more than one device.' })}
    </section>
    ${keyPoints([
      top && top.n >= 5 ? `${top.label} holds ${fmt(top.n)} devices. Very high counts usually mean a shared or service account rather than one person.` : null,
      a.multi.length ? `${fmt(a.multi.filter(p => p.C.length >= 2).length)} ${plural(a.multi.filter(p => p.C.length >= 2).length, 'person has', 'people have')} two or more computers.` : null,
      a.unassigned ? `${fmt(a.unassigned)} ${plural(a.unassigned, 'device has', 'devices have')} no user in Jamf Pro and cannot be matched to anyone.` : null,
    ])}`);
}

function assignmentDetailed(ctx) {
  const a = assignmentFacts(ctx);
  const seen = d => { const t = F.lastSeen(d); return t ? ctx.dateOnly(t) : '—'; };
  const rows = a.multi.flatMap(p => [...p.C.map(d => ({ d, mac: true })), ...p.M.map(d => ({ d, mac: false }))].sort((x, y) => byName(x.d, y.d)).map((x, i) => [
    i ? '' : { html: `<b>${esc(p.name || p.username)}</b>${p.name && p.username ? `<br><span class="muted">${esc(p.username)}</span>` : ''}<br><span class="muted">${fmt(p.n)} devices</span>` },
    x.d.name || '(unnamed)', (x.mac ? x.d.hardwareModel : x.d.model) || '—', x.d.serialNumber || '—', ctx.siteName(F.siteKey(x.d)), seen(x.d)]));
  return chapter(`
    ${header(ctx, 'Device assignments · Detailed', 'Every person with more than one device', `${esc(ctx.orgName)} · ${esc(ctx.whereLabel)} · ${fmt(a.multi.length)} ${plural(a.multi.length, 'person', 'people')}, ${fmt(a.held)} devices`)}
    ${USERS_NOTICE}
    <div class="summary"><span><strong>${fmt(a.multi.length)}</strong> ${plural(a.multi.length, 'person', 'people')} with 2+ devices</span><span><strong>${fmt(a.held)}</strong> devices held</span><span class="muted">Sorted: most devices first, then by name</span></div>
    ${table([{ label: 'Person', width: '150px' }, { label: 'Device', bold: true }, { label: 'Model' }, { label: 'Serial', mono: true }, { label: 'Site' }, { label: 'Last seen', nw: true }], rows, { empty: 'Nobody in this selection has more than one device.' })}`);
}

/* ══════════════════════════════════════════════════════════════
   ROLES — Jamf Setup, or an in-house tool like it
   The role a device was given comes from one mobile device extension
   attribute (Admin settings); ctx.roleTool.name is what the tool is called here.
══════════════════════════════════════════════════════════════ */
const NO_ROLE = 'No role set';
function roleFacts(ctx) {
  const tool = ctx.roleTool || {};
  if (!tool.enabled || !tool.attribute) userFail('Roles are not turned on. An admin can enable them under Admin settings.');
  if (!ctx.M.length) userFail('No mobile devices in this selection.');
  const stats = F.roleStats(ctx.M, ctx.L, ctx.staleDays || 30);
  const roles = stats.filter(r => r.role), none = stats.find(r => !r.role) || { count: 0 };
  return { tool, stats, roles, none: none.count, withRole: ctx.M.length - none.count, total: ctx.M.length };
}
const roleRow = (r, f, ctx) => [r.role || NO_ROLE, fmt(r.count), pct(r.count, f.total, 1), pct(r.managed, r.count), pct(r.onTarget, r.count), fmt(r.stale)];
const roleCols = ctx => [{ label: 'Role', bold: true }, { label: 'Devices', right: true }, { label: 'Share', right: true }, { label: 'Managed', right: true }, { label: ctx.osKpi, right: true }, { label: `Not seen ${ctx.staleDays || 30}+ days`, right: true }];

function rolesOverview(ctx) {
  const f = roleFacts(ctx), CAP = 16;
  const shown = f.stats.length > CAP ? [...f.roles.slice(0, CAP - 1), ...f.stats.filter(r => !r.role)] : f.stats;
  const top = f.roles[0], worst = f.roles.filter(r => r.count >= 5).sort((a, b) => a.onTarget / a.count - b.onTarget / b.count)[0];
  return chapter(`
    ${header(ctx, `${f.tool.name} roles · Overview`, 'Devices by role', `${esc(ctx.orgName)} · ${esc(ctx.whereLabel)} · ${fmt(f.total)} mobile ${plural(f.total, 'device')}`)}
    ${kpis([
      { label: 'Mobile devices', value: fmt(f.total), sub: ctx.whereLabel },
      { label: 'With a role', value: pct(f.withRole, f.total), sub: `${fmt(f.withRole)} ${plural(f.withRole, 'device')}` },
      { label: 'Roles in use', value: fmt(f.roles.length), sub: top ? `Largest: ${top.role}` : 'None yet' },
      { label: 'No role set', value: fmt(f.none), sub: `${pct(f.none, f.total, 1)} of devices` },
    ], { compact: true })}
    <section class="block">${h2('Roles', `${f.roles.length > shown.filter(r => r.role).length ? `Largest ${shown.filter(r => r.role).length} of ${fmt(f.roles.length)} roles · ` : ''}Role read from the extension attribute “${f.tool.attribute}”`)}
      ${table(roleCols(ctx), shown.map(r => roleRow(r, f, ctx)))}
    </section>
    ${policyNote(ctx, ['ios'])}
    ${keyPoints([
      top ? `${top.role} is the most common role: ${fmt(top.count)} ${plural(top.count, 'device')}, ${pct(top.count, f.total, 1)} of mobile devices.` : `No device has a role yet. Roles appear after ${f.tool.name} has run on a device and it has sent inventory.`,
      f.none ? `${fmt(f.none)} ${plural(f.none, 'device has', 'devices have')} no role set: ${f.tool.name} has not been run on them, or the role was cleared.` : 'Every mobile device has a role.',
      worst && worst.onTarget < worst.count ? `${worst.role} has the lowest share ${ctx.osKpi === 'On latest OS' ? 'on the latest OS' : 'meeting the OS target'}: ${pct(worst.onTarget, worst.count)} of ${fmt(worst.count)}.` : null,
    ])}`);
}

function rolesDetailed(ctx) {
  const f = roleFacts(ctx);
  const seen = d => { const t = F.lastSeen(d); return t ? ctx.dateOnly(t) : '—'; };
  // Role × site, with the smaller roles folded together so the table fits the page.
  const sites = ctx.site === 'all' ? ctx.siteKeys.filter(k => ctx.M.some(d => F.siteKey(d) === k)) : [];
  const lead = f.roles.slice(0, 6).map(r => r.role), rest = f.roles.length > lead.length;
  const cell = (k, test) => fmt(ctx.M.filter(d => F.siteKey(d) === k && test(F.roleOf(d))).length);
  const bySite = sites.length > 1 ? `<section class="block">${h2('Roles by site', rest ? `The ${lead.length} largest roles; the others are counted together` : '')}
      ${table([{ label: 'Site', bold: true }, ...lead.map(r => ({ label: r, right: true })), ...(rest ? [{ label: 'Other roles', right: true }] : []), { label: NO_ROLE, right: true }, { label: 'Total', right: true, bold: true }],
        sites.map(k => [ctx.siteName(k), ...lead.map(r => cell(k, x => x === r)), ...(rest ? [cell(k, x => x && !lead.includes(x))] : []), cell(k, x => !x), cell(k, () => true)]))}
    </section>` : '';
  const rows = f.stats.flatMap(r => ctx.M.filter(d => F.roleOf(d) === r.role).sort(byName).map((d, i) => [
    i ? '' : { html: `<b>${esc(r.role || NO_ROLE)}</b><br><span class="muted">${fmt(r.count)} ${plural(r.count, 'device')}</span>` },
    d.name || '(unnamed)', d.model || '—', d.serialNumber || '—', F.osLabel(d), ctx.siteName(F.siteKey(d)), seen(d)]));
  return chapter(`
    ${header(ctx, `${f.tool.name} roles · Detailed`, 'Every device by role', `${esc(ctx.orgName)} · ${esc(ctx.whereLabel)} · ${fmt(f.total)} mobile ${plural(f.total, 'device')}, ${fmt(f.roles.length)} ${plural(f.roles.length, 'role')}`)}
    <div class="summary"><span><strong>${fmt(f.withRole)}</strong> with a role</span><span><strong>${fmt(f.none)}</strong> with no role set</span><span class="muted">Sorted: largest role first, then by device name</span></div>
    <section class="block">${h2('Roles')}${table(roleCols(ctx), f.stats.map(r => roleRow(r, f, ctx)))}</section>
    ${bySite}
    <section class="block">${h2('Devices')}
      ${table([{ label: 'Role', width: '130px' }, { label: 'Device', bold: true }, { label: 'Model' }, { label: 'Serial', mono: true }, { label: 'OS' }, { label: 'Site' }, { label: 'Last seen', nw: true }], rows)}
    </section>`);
}

/* ══════════════════════════════════════════════════════════════
   ENTRY POINT
══════════════════════════════════════════════════════════════ */
const BUILDERS = {
  computers: { overview: c => platformOverview(c, true), detailed: c => platformDetailed(c, true), slug: 'Computer-Report', source: 'Jamf Pro computer inventory', fit: [-0.1, 25.5] },
  mobile:    { overview: c => platformOverview(c, false), detailed: c => platformDetailed(c, false), slug: 'Mobile-Device-Report', source: 'Jamf Pro mobile device inventory', fit: [0.3, 32.0] },
  apps:      { overview: appsOverview, detailed: appsDetailed, slug: 'Tracked-Apps-Report', source: 'Jamf Pro inventory · Apps matched by bundle ID', fit: [-0.4, 19.0] },
  compliance: { overview: complianceOverview, detailed: complianceDetailed, slug: 'Compliance-Report', source: 'Jamf Pro inventory (apps, configuration profiles, extension attributes)', fit: [0.2, 16.0] },
  site:      { overview: c => siteChapters(c, siteOverview), detailed: c => siteChapters(c, siteDetailed), slug: 'Site-Report', source: 'Jamf Pro inventory', fit: [0.1, 26.5] },
  lifecycle: { overview: lifecycleOverview, detailed: lifecycleDetailed, slug: 'Device-Life-Cycle-Report', source: 'Jamf Pro inventory (purchasing)', fit: [1.1, 25.5] },
  filevault: { overview: fileVaultOverview, detailed: fileVaultDetailed, slug: 'FileVault-Report', source: 'Jamf Pro inventory (disk encryption)', fit: [-0.2, 23.0] },
  trends:    { overview: trendsOverview, detailed: trendsDetailed, slug: 'Trends-Report', source: 'MDMLens daily snapshots of Jamf Pro inventory', fit: [-0.3, 15.5] },
  sitetrends: { overview: siteTrendsOverview, detailed: siteTrendsDetailed, slug: 'Site-Comparison-Report', source: 'MDMLens daily snapshots of Jamf Pro inventory', fit: [-1.0, 16.0] },
  monthly:   { overview: monthlyOverview, detailed: monthlyDetailed, slug: 'Monthly-Summary-Report', source: 'MDMLens daily snapshots of Jamf Pro inventory', fit: [-1.0, 14.5] },
  growth:    { overview: growthOverview, detailed: growthDetailed, slug: 'Fleet-Growth-Report', source: 'MDMLens daily snapshots of Jamf Pro inventory', fit: [-1.0, 10.0] },
  adoption:  { overview: adoptionOverview, detailed: adoptionDetailed, slug: 'OS-Adoption-Report', source: 'MDMLens daily snapshots of Jamf Pro inventory', fit: [-1.0, 10.0] },
  executive: { overview: execOverview, detailed: execDetailed, slug: 'Executive-Summary', source: 'Jamf Pro inventory · MDMLens daily snapshots', fit: [-0.7, 14.5] },
  security:  { overview: securityOverview, detailed: securityDetailed, slug: 'Security-Posture-Report', source: 'Jamf Pro inventory (management, disk encryption, OS versions)', fit: [-1.0, 18.5] },
  eligibility: { overview: eligibilityOverview, detailed: eligibilityDetailed, slug: 'OS-Upgrade-Eligibility-Report', source: 'Jamf Pro inventory · Apple product database', fit: [-1.0, 19.5] },
  hardware:  { overview: hardwareOverview, detailed: hardwareDetailed, slug: 'Hardware-Inventory-Report', source: 'Jamf Pro inventory (hardware and storage)', fit: [0.4, 32.0] },
  assignments: { overview: assignmentOverview, detailed: assignmentDetailed, slug: 'Device-Assignments-Report', source: 'Jamf Pro inventory (user and location)', fit: [1.2, 19.0] },
  roles:     { overview: rolesOverview, detailed: rolesDetailed, slug: 'Device-Roles-Report', source: 'Jamf Pro mobile device inventory (extension attribute)', fit: [0, 19.1] },
};

// Roughly how many Letter pages the document prints on, without running the
// browser: each chapter starts a page, and table rows fill the rest. `fit` is
// [lead-in pages, rows per page] per report, measured against printed PDFs
// (rows are taller where cells wrap). Overviews are laid out to fit one page
// per chapter.
function estimatePages(body, variant, fit) {
  const chapters = body.split('<section class="chapter">').slice(1);
  if (variant !== 'detailed' || !fit) return Math.max(1, chapters.length);
  return chapters.reduce((n, c) => n + Math.max(1, Math.ceil(fit[0] + (c.match(/<tr/g) || []).length / fit[1])), 0) || 1;
}

/**
 * @returns {{ html: string, footer: string, slug: string, pages: number }}  (pages is an estimate)
 * Throws an Error with `userError = true` when the selection has nothing to report.
 */
// The report's fonts travel inside the document (Latin subsets, SIL Open Font
// License, see fonts/README.md), so printing needs nothing from the network.
// The printer (render-doc.py) runs with JavaScript off and every request but
// the document refused; this policy says the same from inside the document.
const REPORT_CSP = "default-src 'none'; style-src 'unsafe-inline'; font-src data:; img-src data:";
const FONTS_CSS = (() => {
  const face = (family, file, weights) => {
    const data = fs.readFileSync(path.join(__dirname, 'fonts', file)).toString('base64');
    return `@font-face{font-family:'${family}';font-style:normal;font-weight:${weights};font-display:block;`
      + `src:url(data:font/woff2;base64,${data}) format('woff2');`
      + 'unicode-range:U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD}';
  };
  return face('Inter', 'Inter-latin.woff2', '400 700')
    + face('JetBrains Mono', 'JetBrainsMono-latin.woff2', '400 500')
    + face('Plus Jakarta Sans', 'PlusJakartaSans-latin.woff2', '700 800');
})();

function buildReport(options) {
  const b = BUILDERS[options.type];
  if (!b) throw new Error(`Unknown report type: ${options.type}`);
  const variant = options.variant === 'detailed' ? 'detailed' : 'overview';
  const m = Number(options.fiscalYearStartMonth);
  fiscalStart = Number.isInteger(m) && m >= 1 && m <= 12 ? m - 1 : 6;
  const ctx = makeContext(options);
  const body = b[variant](ctx);
  const version = !options.version || options.version === 'dev' ? 'dev build' : 'v' + String(options.version).slice(0, 7);
  return {
    pages: estimatePages(body, variant, b.fit),
    slug: `${b.slug}-${variant === 'detailed' ? 'Detailed' : 'Overview'}`,
    footer: `MDMLens ${version} · Source: ${b.source}`,
    html: `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>MDMLens report</title>
<meta http-equiv="Content-Security-Policy" content="${REPORT_CSP}">
<style>${FONTS_CSS}${CSS}</style>
</head>
<body>
${body}
</body>
</html>`,
  };
}

module.exports = { buildReport, REPORT_TYPES };
