/* The stats dashboard's tiles, drawn from the answer of GET /api/dashboard (or
   a share link's). Shared by the page (pages/dashboard.js) and the shared view
   (share.js), so both look the same. Everything shown is a count, a share or a
   trend: the answer holds nothing else. Status is a word, with colour as an
   extra; secondary figures sit in a tip (hover or keyboard focus).

     import { useDashboardCss, dashboardGrid, tileNode, tileInfo } from './dashboard-view.js';
     dashboardGrid(data, tiles, { bp, site }) → the grid of tiles
     tileNode(data, tile, { bp, site })        → one tile's card
     tileInfo(tile)                            → { name, about, options } from fleet.DASHBOARD_TILES */
import { h, chip } from './ui.js';
import { fleet } from './fleet.js';
import { fmt, pct, plural, count, shortDay } from './format.js';

const DAY = 86400000;

/* ── CSS the dashboard needs beyond theme.css (tokens only, no colours) ── */
const CSS = `
.mdm .dash-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 16px; grid-auto-flow: row dense; align-items: stretch; }
.mdm .dash-grid > * { min-width: 0; }
.mdm .dash-wide { grid-column: span 2; }
.mdm .dash-tile { padding: 16px 18px; display: flex; flex-direction: column; gap: 6px; min-width: 0; height: 100%; box-sizing: border-box; }
.mdm .dash-tile.has-tip { position: relative; cursor: help; }
.mdm .dash-tile.has-tip:hover .stat-tip, .mdm .dash-tile.has-tip:focus .stat-tip, .mdm .dash-tile.has-tip:focus-within .stat-tip { visibility: visible; opacity: 1; }
.mdm .dash-top { display: flex; align-items: baseline; gap: 8px; }
.mdm .dash-top > :first-child { flex: 1 1 auto; min-width: 0; }
.mdm .dash-basis { white-space: nowrap; }
.mdm .dash-name { font-size: 13px; font-weight: 600; color: var(--text-2); }
.mdm .dash-foot { overflow-wrap: anywhere; }
.mdm .dash-delta { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; }
.mdm .dash-spark { display: block; width: 100%; height: 44px; margin-top: auto; overflow: visible; }
.mdm .dash-spark polyline { fill: none; stroke: var(--accent); stroke-width: 2; stroke-linejoin: round; stroke-linecap: round; vector-effect: non-scaling-stroke; }
.mdm .dash-spark path { fill: var(--accent); opacity: .1; }
.mdm .dash-stack { height: 14px; margin: 6px 0 4px; }
.mdm .dash-stack > span + span { border-left: 2px solid var(--surface); }
.mdm .dash-legend { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 6px 16px; }
.mdm .dash-legend-item { display: flex; flex-direction: column; min-width: 0; }
.mdm .dash-legend-name { font-weight: 500; display: flex; align-items: baseline; gap: 6px; }
.mdm .dash-legend-name > :first-child { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }
.mdm .dash-sites { margin: 2px -18px -16px; }
.mdm .dash-sites .tbl th, .mdm .dash-sites .tbl td { padding: 8px 18px; }
.mdm .dash-sites .tbl td.dash-share-cell { width: 45%; min-width: 120px; }
.mdm .dash-sites .is-here th, .mdm .dash-sites .is-here td { background: var(--accent-soft); }
.mdm .dash-site-item { padding: 10px 0; border-top: 1px solid var(--border); display: flex; flex-direction: column; gap: 6px; }
.mdm .dash-site-item:first-child { border-top: 0; }
.mdm .dash-empty { margin-top: auto; }
.mdm .dash-slot { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.mdm .dash-slot > .dash-tile { flex: 1 1 auto; height: auto; }
.mdm .dash-tools { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.mdm .dash-tools-name { flex: 1 1 100%; overflow-wrap: anywhere; }
.mdm .dash-tools .btn { min-height: 30px; height: auto; padding: 4px 10px; font-size: 13px; }
@media (max-width: 1023.98px) { .mdm .dash-tools .btn { min-height: 44px; } }
.mdm .dash-edit-bar { position: sticky; top: 0; z-index: 6; }
@media (max-width: 1359.98px) { .mdm .dash-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); } }
@media (max-width: 1023.98px) { .mdm .dash-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; } }
@media (max-width: 599.98px) {
  .mdm .dash-grid { grid-template-columns: minmax(0, 1fr); gap: 10px; }
  .mdm .dash-wide { grid-column: auto; }
  .mdm .dash-tile { padding: 14px; }
  .mdm .dash-tile .num { font-size: 26px; }
  .mdm .dash-sites { margin: 2px -14px -14px; }
  .mdm .dash-sites .tbl th, .mdm .dash-sites .tbl td { padding: 8px 14px; }
}
@media print {
  body.mdm:has(.dash-page) { background: #fff; }
  body.mdm:has(.dash-page) .side, body.mdm:has(.dash-page) .rail, body.mdm:has(.dash-page) .topbar, body.mdm:has(.dash-page) .tabs,
  body.mdm:has(.dash-page) .skip-link, body.mdm:has(.dash-page) .page-actions, body.mdm:has(.dash-page) .head-site,
  body.mdm:has(.dash-page) .head-profile, body.mdm:has(.dash-page) .toasts, .mdm .dash-no-print { display: none !important; }
  body.mdm:has(.dash-page) .page { padding: 0; }
  .mdm .dash-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }
  .mdm .dash-wide { grid-column: span 2; }
  .mdm .dash-tile { break-inside: avoid; box-shadow: none; }
  .mdm .stat-tip { display: none; }
}`;
/** Adds the CSS above to the page, once. */
export function useDashboardCss() {
  if (document.getElementById('dashboard-css')) return;
  document.head.append(h('style', { id: 'dashboard-css' }, CSS));
}

/** The catalogue entry for a tile: { id, name, about, options }. */
export const tileInfo = tile => fleet.DASHBOARD_TILES.find(x => x.id === (tile.tile || tile)) || { id: tile.tile, name: 'Unknown tile', about: '' };
const metricOf = (d, id) => d.trends.metrics.find(m => m.id === id) || null;
const measureName = id => (fleet.DASHBOARD_MEASURES.find(([k]) => k === id) || [id, id])[1];

let tipSeq = 0;
/* One headline number. `tip` is the secondary figure, shown on hover or focus;
   a tile with a tip can be focused so the tip is not hover-only. */
function statTile({ label, basis, value, foot, tip, phone }) {
  const id = tip ? `dash-tip-${++tipSeq}` : null;
  return h('section', { class: ['card dash-tile', tip && 'has-tip'], tabindex: tip ? '0' : null, 'aria-describedby': id },
    h('div', { class: 'dash-top' }, h('span', { class: 'label' }, label), basis ? h('span', { class: 'label dash-basis' }, basis) : null),
    h('span', { class: 'num' }, value),
    h('span', { class: [phone ? 'label' : 'sub', 'dash-foot', tip && 'stat-hint'] }, foot),
    tip ? h('span', { class: 'stat-tip', id, role: 'tooltip' }, tip) : null);
}
// The share of hardware that can run the target, as the Overview's tip says it.
const ableTip = (n, able, of, noun) => (!of ? null : able === of ? `Every ${noun} can run it.`
  : [h('strong', pct(n, able)), ` of the ${fmt(able)} that can run it. ${fmt(of - able)} cannot.`]);

/* ── The tiles ─────────────────────────────────────────────────── */
const TILES = {
  devices: (d, t, o) => statTile({ label: 'Devices', basis: 'Now', value: fmt(d.now.devices), phone: o.phone,
    foot: d.now.devices ? `${pct(d.now.managed, d.now.devices)} managed` : 'No devices',
    tip: d.now.devices ? `${count(d.now.computers, 'computer')} and ${count(d.now.mobile, 'mobile device')}.` : null }),
  computers: (d, t, o) => statTile({ label: 'Computers', basis: 'Now', value: fmt(d.now.computers), phone: o.phone,
    foot: `${fmt(d.now.computersManaged)} managed${d.now.computers ? ` · ${pct(d.now.computersManaged, d.now.computers)}` : ''}`,
    tip: d.now.computers - d.now.computersManaged ? `${count(d.now.computers - d.now.computersManaged, 'computer')} in inventory but not under management.` : null }),
  mobile: (d, t, o) => statTile({ label: 'Mobile devices', basis: 'Now', value: fmt(d.now.mobile), phone: o.phone,
    foot: `${fmt(d.now.mobileManaged)} managed${d.now.mobile ? ` · ${pct(d.now.mobileManaged, d.now.mobile)}` : ''}`,
    tip: d.now.mobile - d.now.mobileManaged ? `${count(d.now.mobile - d.now.mobileManaged, 'mobile device')} in inventory but not under management.` : null }),
  mac: (d, t, o) => statTile({ label: d.targets.mac.isDefault ? 'macOS on latest major' : 'macOS meeting patch target', basis: 'Now', phone: o.phone,
    value: pct(d.now.macOnTarget, d.now.computers),
    foot: d.now.computers ? `${fmt(d.now.macOnTarget)} of ${fmt(d.now.computers)} on ${d.targets.mac.label}` : 'No computers',
    tip: ableTip(d.now.macOnTarget, d.now.macAble, d.now.computers, 'computer') }),
  ios: (d, t, o) => statTile({ label: d.targets.ios.isDefault ? 'iOS and iPadOS on latest major' : 'iOS and iPadOS meeting patch target', basis: 'Now', phone: o.phone,
    value: pct(d.now.iosOnTarget, d.now.mobile),
    foot: d.now.mobile ? `${fmt(d.now.iosOnTarget)} of ${fmt(d.now.mobile)} on ${d.targets.ios.label}` : 'No mobile devices',
    tip: ableTip(d.now.iosOnTarget, d.now.iosAble, d.now.mobile, 'device') }),
  managed: (d, t, o) => statTile({ label: 'Under management', basis: 'Now', value: pct(d.now.managed, d.now.devices), phone: o.phone,
    foot: d.now.devices ? `${fmt(d.now.managed)} of ${count(d.now.devices, 'device')}` : 'No devices',
    tip: d.now.devices ? `Computers ${pct(d.now.computersManaged, d.now.computers)} · mobile devices ${pct(d.now.mobileManaged, d.now.mobile)}.` : null }),
  filevault: (d, t, o) => {
    const missing = d.now.computersManaged - d.now.fvKnown;
    return statTile({ label: 'FileVault on', basis: 'Now', value: pct(d.now.fvOn, d.now.fvKnown), phone: o.phone,
      foot: d.now.fvKnown ? `${fmt(d.now.fvOn)} of ${fmt(d.now.fvKnown)} managed Macs` : 'No managed Macs report it',
      tip: d.now.computersManaged ? (missing ? `${count(missing, 'managed Mac')} ${plural(missing, 'has', 'have')} not reported it and ${plural(missing, 'is', 'are')} not counted.` : 'Every managed Mac reports it.') : null });
  },
  token: (d, t, o) => {
    const unknown = d.now.computersManaged - d.now.tokenEscrowed - d.now.tokenNotEscrowed;
    return statTile({ label: 'Bootstrap token escrowed', basis: 'Now', value: pct(d.now.tokenEscrowed, d.now.computersManaged), phone: o.phone,
      foot: d.now.computersManaged ? `${fmt(d.now.tokenEscrowed)} of ${fmt(d.now.computersManaged)} managed Macs` : 'No managed Macs',
      tip: d.now.computersManaged ? `${fmt(d.now.tokenNotEscrowed)} not escrowed${unknown ? `, ${fmt(unknown)} not reported` : ''}.` : null });
  },
  stale: (d, t, o) => statTile({ label: 'Not seen recently', basis: 'Now', value: fmt(d.now.stale), phone: o.phone,
    foot: `${plural(d.now.stale, 'device')} not seen in ${d.staleDays}+ days`,
    tip: d.now.stale ? `${count(d.now.staleComputers, 'computer')} and ${count(d.now.staleMobile, 'mobile device')}. A Mac's last check-in, a mobile device's last inventory update.` : null }),
  apps: (d, t, o) => statTile({ label: 'Tracked apps on target', basis: 'Now', phone: o.phone,
    value: d.now.appsInstalled ? pct(d.now.appsOnTarget, d.now.appsInstalled) : '—',
    foot: !d.trackedApps ? 'No apps are tracked' : d.now.appsInstalled ? `${fmt(d.now.appsOnTarget)} of ${fmt(d.now.appsInstalled)} installs` : 'Not installed on any device here',
    tip: d.trackedApps ? `${count(d.trackedApps, 'tracked app')}, on managed iPads and iPhones. An install counts as off target only when its version is known to be older.` : null }),
  replace: (d, t, o) => statTile({ label: 'Devices to replace', basis: 'Now', value: fmt(d.now.replace), phone: o.phone,
    foot: d.now.replace ? 'Hardware that cannot run an OS meeting the target' : 'All hardware can run the target',
    tip: d.now.replace ? `${count(d.now.replaceComputers, 'computer')} and ${count(d.now.replaceMobile, 'mobile device')}.` : null }),
  exploited: (d, t, o) => {
    if (d.now.exploited === null) return statTile({ label: 'Exposed to exploited flaws', basis: 'Now', value: '—', phone: o.phone, foot: 'The Apple security feed has not been loaded yet' });
    return statTile({ label: 'Exposed to exploited flaws', basis: 'Now', value: fmt(d.now.exploited), phone: o.phone,
      foot: d.now.exploited ? `${plural(d.now.exploited, 'managed device')} missing the fix` : 'Every managed device has the fixes',
      tip: [`${count(d.now.exploitedComputers, 'computer')} and ${count(d.now.exploitedMobile, 'mobile device')}.`,
        d.now.osEnded ? ` ${count(d.now.osEnded, 'more device')} ${plural(d.now.osEnded, 'is', 'are')} on an OS Apple no longer patches.` : ''].join('') });
  },
  firewall: (d, t, o) => {
    const missing = d.now.computersManaged - d.now.fwKnown;
    return statTile({ label: 'Firewall on', basis: 'Now', value: pct(d.now.fwOn, d.now.fwKnown), phone: o.phone,
      foot: d.now.fwKnown ? `${fmt(d.now.fwOn)} of ${fmt(d.now.fwKnown)} managed Macs` : 'No managed Macs report it',
      tip: d.now.computersManaged && missing ? `${count(missing, 'managed Mac')} ${plural(missing, 'has', 'have')} not reported it and ${plural(missing, 'is', 'are')} not counted.` : null });
  },
  patchspeed: patchSpeedTile,
  trend: trendTile,
  versions: versionsTile,
  sites: sitesTile,
};

/* Time to patch: the middle of the days security updates took to reach the goal
   (over the last six months' releases), with the newest release's progress in the tip. */
function patchSpeedTile(d, t, o) {
  const mac = t.options.platform !== 'ios', ps = d.patchSpeed || {}, x = ps[mac ? 'mac' : 'ios'];
  const label = mac ? 'Time to patch macOS' : 'Time to patch iOS and iPadOS';
  if (!x) return statTile({ label, basis: '6 months', value: '—', phone: o.phone, foot: 'The Apple security feed has not been loaded yet' });
  const l = x.latest;
  const latestText = !l ? 'No security release in the last six months.'
    : l.days !== null ? `${l.versions.join(', ')} (${shortDay(Date.parse(l.day))}) reached ${ps.goal}% in ${l.atMost ? 'at most ' : ''}${count(l.days, 'day')}.`
      : `${l.versions.join(', ')} (${shortDay(Date.parse(l.day))}): ${l.now === null ? 'nothing to count' : `${l.now}%`} after ${count(l.age, 'day')}.`;
  return statTile({ label, basis: '6 months', phone: o.phone,
    value: x.median ? count(x.median.days, 'day') : '—',
    foot: x.median ? `Typical time to reach ${ps.goal}% · ${count(x.median.of, 'release')}` : `No release tracked from its release to ${ps.goal}% yet`,
    tip: latestText });
}

/* A trend: the newest number, how it moved over the period, and a small line. */
function trendTile(d, t, o) {
  const m = metricOf(d, t.options.metric), days = Number(t.options.days) || 90;
  const name = !m ? 'Trend' : m.id === 'stale' ? `Not seen in ${d.staleDays}+ days`
    : m.id === 'mac' && d.targets.mac.isDefault ? 'Computers on latest macOS'
      : m.id === 'ios' && d.targets.ios.isDefault ? 'iOS and iPadOS on latest major' : m.label;
  const period = days === 365 ? 'Last year' : `Last ${days} days`;
  const head = h('div', { class: 'dash-top' }, h('span', { class: 'dash-name' }, name), h('span', { class: 'label dash-basis' }, period));
  const last = d.trends.days.length ? Date.parse(d.trends.days[d.trends.days.length - 1]) : 0;
  const pts = !m ? [] : d.trends.days.map((date, i) => ({ t: Date.parse(date), v: m.values[i], a: m.able ? m.able[i] : null }))
    .filter(p => p.t > last - days * DAY && p.v !== null && isFinite(p.v));
  if (pts.length < 2) {
    return h('section', { class: 'card dash-tile' }, head,
      h('div', { class: 'sub dash-empty' }, pts.length || d.trends.days.length
        ? 'Not enough history yet. One snapshot is saved each day, so the line starts once there are two.'
        : 'One snapshot of the fleet is saved each day. The trend appears once there are two days to compare.'));
  }
  const show = v => (v === null || !isFinite(v) ? '—' : (m.count ? fmt(Math.round(v)) : `${v.toFixed(1)}%`));
  const first = pts[0], end = pts[pts.length - 1], diff = end.v - first.v;
  const flat = Math.abs(diff) < (m.count ? 0.5 : 0.05);
  const amount = m.count ? count(Math.abs(Math.round(diff)), 'device') : `${Math.abs(diff).toFixed(1)} ${plural(Number(Math.abs(diff).toFixed(1)), 'point')}`;
  const better = !flat && (diff > 0) !== m.lowerIsBetter;
  // Scale: counts from zero, percentages with a window of at least 10 points.
  let lo = m.count ? 0 : Math.min(...pts.map(p => p.v)), hi = Math.max(...pts.map(p => p.v), m.count ? 1 : 0);
  if (!m.count && hi - lo < 10) { const mid = (hi + lo) / 2; lo = Math.max(0, mid - 5); hi = Math.min(100, lo + 10); lo = hi - 10; }
  const t0 = first.t, t1 = end.t;
  const X = p => ((p.t - t0) / (t1 - t0 || 1)) * 100, Y = p => (1 - (p.v - lo) / ((hi - lo) || 1)) * 30 + 1;
  const xy = pts.map(p => `${X(p).toFixed(2)},${Y(p).toFixed(2)}`);
  const ableLast = end.a !== null && end.a !== undefined && isFinite(end.a) ? end.a : null;
  const tipId = `dash-tip-${++tipSeq}`;
  const tip = [`${show(first.v)} on ${shortDay(first.t)}, ${show(end.v)} on ${shortDay(end.t)}.`,
    ableLast !== null ? [' ', h('strong', show(ableLast)), ' of hardware that can run it.'] : null];
  return h('section', { class: 'card dash-tile has-tip', tabindex: '0', 'aria-describedby': tipId },
    head,
    h('div', { class: 'dash-delta' }, h('span', { class: 'num' }, show(end.v)), chip(flat ? 'No change' : `${diff > 0 ? 'Up' : 'Down'} ${amount}`, flat ? '' : better ? 'ok' : 'bad')),
    h('span', { class: ['label', 'dash-foot', 'stat-hint'] }, flat ? `since ${shortDay(first.t)}` : `from ${show(first.v)} on ${shortDay(first.t)}`),
    h('svg', { class: 'dash-spark', viewBox: '0 0 100 32', preserveAspectRatio: 'none', role: 'img',
      'aria-label': `${name}: ${show(end.v)}, ${flat ? 'no change' : `${diff > 0 ? 'up' : 'down'} from ${show(first.v)}`} since ${shortDay(first.t)}.` },
    h('path', { d: `M${xy[0]} L${xy.join(' L')} L${X(end).toFixed(2)},32 L0,32 Z` }), h('polyline', { points: xy.join(' ') })),
    h('span', { class: 'stat-tip', id: tipId, role: 'tooltip' }, tip));
}

/* OS versions: one bar for the platform, a segment per major version, with
   its word (the colour only repeats it). Past five versions the rest are "Other". */
function versionsTile(d, t, o) {
  const mac = t.options.platform !== 'ios';
  const rows = mac ? d.versions.mac : d.versions.ios;
  const total = rows.reduce((n, r) => n + r.count, 0);
  const noun = mac ? 'computer' : 'mobile device';
  let shown = rows;
  if (rows.length > 6) {
    const top = new Set([...rows].sort((a, b) => b.count - a.count).slice(0, 5));
    const rest = rows.filter(r => !top.has(r));
    shown = [...rows.filter(r => top.has(r)), { label: 'Other', count: rest.reduce((n, r) => n + r.count, 0), word: `${count(rest.length, 'more version')}`, tone: 'neutral' }];
  }
  const head = h('div', { class: 'dash-top' }, h('h2', { class: 'dash-name' }, mac ? 'macOS versions' : 'iOS and iPadOS versions'),
    h('span', { class: 'label dash-basis' }, `Now · ${count(total, noun)}`));
  if (!total) return h('section', { class: 'card dash-tile' }, head, h('div', { class: 'sub dash-empty' }, `No ${noun}s.`));
  const describe = r => `${r.label}: ${fmt(r.count)}, ${pct(r.count, total)}, ${r.word.toLowerCase()}`;
  return h('section', { class: 'card dash-tile' }, head,
    h('div', { class: 'bar dash-stack', role: 'img', 'aria-label': shown.map(describe).join('; ') },
      shown.map(r => h('span', { class: `f-${r.tone || 'neutral'}`, title: describe(r), style: { width: `${Math.max(r.count / total * 100, 0.8).toFixed(2)}%` } }))),
    h('div', { class: 'dash-legend' }, shown.map(r => h('div', { class: 'dash-legend-item' },
      h('span', { class: 'dash-legend-name' }, h('span', r.label), h('span', { class: 'sub' }, `${fmt(r.count)} · ${pct(r.count, total)}`)),
      h('span', { class: ['label', r.tone && r.tone !== 'neutral' && `t-${r.tone}`] }, r.word)))));
}

/* By site: one row per site the viewer may see, for one measure. */
const SITE_MEASURES = {
  os:        { of: r => r.devices, n: r => r.macOnTarget + r.iosOnTarget, share: true },
  managed:   { of: r => r.devices, n: r => r.managed, share: true },
  mac:       { of: r => r.computers, n: r => r.macOnTarget, share: true },
  ios:       { of: r => r.mobile, n: r => r.iosOnTarget, share: true },
  filevault: { of: r => r.fvKnown, n: r => r.fvOn, share: true },
  token:     { of: r => r.computersManaged, n: r => r.tokenEscrowed, share: true },
  apps:      { of: r => r.appsInstalled, n: r => r.appsOnTarget, share: true },
  stale:     { of: r => r.devices, n: r => r.stale },
  replace:   { of: r => r.devices, n: r => r.replace },
  devices:   { of: r => r.devices, n: r => r.devices },
  exploited: { of: r => r.securityCounted || 0, n: r => r.exploited || 0 },
  firewall:  { of: r => r.fwKnown, n: r => r.fwOn, share: true },
};
function sitesTile(d, t, o) {
  const key = SITE_MEASURES[t.options.measure] ? t.options.measure : 'os';
  const ms = SITE_MEASURES[key], label = measureName(key);
  const rows = d.bySite;
  const head = h('div', { class: 'dash-top' }, h('h2', { class: 'dash-name' }, `By site · ${label}`), h('span', { class: 'label dash-basis' }, `Now · ${count(rows.length, 'site')}`));
  if (!rows.length) return h('section', { class: 'card dash-tile' }, head, h('div', { class: 'sub dash-empty' }, 'No devices.'));
  const sum = f => rows.reduce((n, r) => n + f(r), 0);
  const total = { key: 'all', name: 'All sites', of: sum(ms.of), n: sum(ms.n), devices: sum(r => r.devices) };
  const max = Math.max(1, ...rows.map(ms.n));
  const value = (n, of) => (ms.share ? pct(n, of) : fmt(n));
  const width = (n, of) => (ms.share ? (of ? n / of * 100 : 0) : (key === 'devices' ? n / max * 100 : (of ? n / of * 100 : 0)));
  const words = (n, of) => (ms.share ? (of ? `${pct(n, of)}: ${fmt(n)} of ${fmt(of)}` : 'nothing to count') : `${fmt(n)}${key === 'devices' ? '' : ` of ${count(of, 'device')}`}`);
  const share = (n, of, name) => h('div', { class: 'share' },
    h('div', { class: 'bar', role: 'img', 'aria-label': `${name}, ${label.toLowerCase()}: ${words(n, of)}` }, h('span', { style: { width: `${width(n, of).toFixed(1)}%` } })),
    h('span', { class: 'share-num', style: 'width: 44px' }, of || !ms.share ? value(n, of) : '—'));
  const all = [...rows.map(r => ({ key: r.key, name: r.name, of: ms.of(r), n: ms.n(r), devices: r.devices }))];
  if (o.phone) {
    return h('section', { class: 'card dash-tile' }, head, h('div', all.map(r => h('div', { class: ['dash-site-item', r.key === o.site && 'is-here'] },
      h('div', { class: 'dash-top' }, h('span', { style: 'font-weight: 500' }, r.name), h('span', { class: 'label' }, count(r.devices, 'device'))),
      share(r.n, r.of, r.name)))));
  }
  const line = (r, isTotal) => h('tr', { class: [isTotal && 'total', !isTotal && r.key === o.site && 'is-here'], 'aria-current': !isTotal && r.key === o.site ? 'true' : null },
    h(isTotal ? 'td' : 'th', { scope: isTotal ? null : 'row', style: 'font-weight: 500' }, r.name),
    h('td', { class: 'r' }, fmt(r.devices)),
    h('td', { class: 'dash-share-cell' }, share(r.n, r.of, r.name)));
  return h('section', { class: 'card dash-tile' }, head,
    h('div', { class: 'scroll-x dash-sites' }, h('table', { class: 'tbl' },
      h('thead', h('tr', h('th', { scope: 'col' }, 'Site'), h('th', { scope: 'col', class: 'r' }, 'Devices'), h('th', { scope: 'col' }, label))),
      h('tbody', all.map(r => line(r, false)), all.length > 1 ? line(total, true) : null))));
}

/** One tile's card. o: { bp, site } */
export function tileNode(data, tile, o = {}) {
  const draw = TILES[tile.tile];
  const opts = { phone: o.bp === 'phone', site: o.site || data.site };
  return draw ? draw(data, tile, opts) : h('section', { class: 'card dash-tile' }, h('div', { class: 'sub' }, 'This tile is no longer available.'));
}
/** The grid of tiles. `wrap(node, tile, index)` may put each tile in something (the layout editor does). */
export function dashboardGrid(data, tiles, o = {}) {
  return h('div', { class: 'dash-grid' }, tiles.map((t, i) => {
    const node = tileNode(data, t, o);
    const cell = o.wrap ? o.wrap(node, t, i) : node;
    cell.classList.add(t.size === 'wide' ? 'dash-wide' : 'dash-normal');
    return cell;
  }));
}
