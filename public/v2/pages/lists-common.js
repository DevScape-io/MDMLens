/* Shared by the two device lists (computers.js and mobile.js): the summary
   cards with bars (OS versions, models) and the list itself — search, quick
   filters, the column picker, sortable headers, paging and the CSV file.

   No numbers are worked out here: the pages hand over devices and what to show
   about them, all of it from shared/fleet.js. */
import { h, icon, setChildren, popover, anchor, modal, downloadCsv, pagerBar } from '../ui.js';
import { fleet } from '../fleet.js';
import { fmt, pct, plural, relTime } from '../format.js';
import { rememberDevices } from '../pages.js';

export const PER_PAGE = 25;
const NUMBER_WORDS = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine'];

/* ── Styles the theme has no class for (tokens only) ─────────────── */
const CSS = `
.mdm .lists-head { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; }
.mdm .lists-switch { display: inline-flex; gap: 2px; padding: 3px; border: var(--bw) solid var(--border); border-radius: 10px; background: var(--surface); }
.mdm .lists-switch a { display: inline-flex; align-items: center; gap: 6px; min-height: 32px; padding: 0 12px; border-radius: 7px; color: var(--text-2); font-weight: 500; text-decoration: none; white-space: nowrap; }
.mdm .lists-switch a:hover { color: var(--text); background: var(--surface-2); }
.mdm .lists-switch a[aria-current="page"] { background: var(--accent); color: var(--on-accent); font-weight: 600; }
@media (max-width: 399.98px) { .mdm .lists-switch-long { display: none; } .mdm .lists-switch a { padding: 0 10px; } }
.mdm .lists-summary { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; padding: 10px 12px; }
.mdm .lists-fig { display: inline-flex; align-items: baseline; gap: 6px; min-height: 36px; padding: 4px 10px; border: 0; border-radius: 8px; background: none; font: inherit; color: var(--text-2); text-align: left; }
.mdm .lists-fig b { font-size: 18px; font-weight: 600; color: var(--text); }
.mdm .lists-fig b.t-warn { color: var(--warn); }
.mdm .lists-fig b.t-bad { color: var(--bad); }
.mdm button.lists-fig { cursor: pointer; }
.mdm button.lists-fig:hover { background: var(--surface-2); color: var(--text); }
.mdm .lists-charts-btn { margin-left: auto; }
.mdm .lists-charts[hidden] { display: none; }
@media (max-width: 599.98px) {
  .mdm .lists-summary { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); padding: 8px; }
  .mdm .lists-fig { flex-direction: column; align-items: flex-start; gap: 0; padding: 6px 8px; font-size: 13px; }
  .mdm .lists-charts-btn { grid-column: 1 / -1; margin-left: 0; min-height: 44px; }
}
.mdm .lists-grid3 { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 16px; align-items: start; }
.mdm .lists-grid3 > * { min-width: 0; }
.mdm .lists-types { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 16px; }
.mdm .lists-apps { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 16px; }
.mdm .lists-app { padding: 16px 18px; display: flex; flex-direction: column; gap: 8px; text-decoration: none; color: inherit; min-width: 0; }
.mdm a.lists-app:hover, .mdm a.lists-linkcard:hover { border-color: var(--border-strong); }
.mdm .lists-app-top { display: flex; align-items: baseline; gap: 8px; font-weight: 600; }
.mdm .lists-app-top > :first-child { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }
.mdm .lists-linkcard { padding: 16px; display: flex; flex-direction: column; gap: 4px; text-decoration: none; color: inherit; }
.mdm .lists-bars { display: flex; flex-direction: column; gap: 14px; }
.mdm .lists-bar-item { display: flex; flex-direction: column; gap: 6px; }
.mdm .lists-bar-top { display: flex; align-items: center; gap: 8px; }
.mdm .lists-bar-name { flex: 1 1 auto; min-width: 0; font-weight: 500; overflow-wrap: anywhere; }
.mdm .lists-bar-num { text-align: right; white-space: nowrap; }
.mdm .lists-note { font-size: 12px; color: var(--text-3); }
.mdm .lists-note.t-bad { color: var(--bad); }
.mdm .lists-token-line { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 16px; }
.mdm .lists-tools { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; padding: 16px 20px; }
.mdm .lists-search { position: relative; flex: 1 1 240px; max-width: 360px; min-width: 0; }
.mdm .lists-search > svg { position: absolute; left: 12px; top: 50%; transform: translateY(-50%); color: var(--text-3); pointer-events: none; }
.mdm .lists-search > svg + .field { padding-left: 36px; }
.mdm .lists-pills { display: flex; flex-wrap: wrap; gap: 8px; padding: 0 20px 16px; }
.mdm .lists-pills .pill { flex: none; }
.mdm .lists-table { border-top: var(--bw) solid var(--border); overflow-x: auto; }
.mdm .lists-table td { overflow-wrap: break-word; }
.mdm .lists-table td.mono { white-space: nowrap; }
.mdm .lists-nowrap { white-space: nowrap; }
.mdm .lists-name { color: inherit; font-weight: 600; }
.mdm .lists-muted { color: var(--text-3); }
.mdm .lists-sort { display: inline-flex; align-items: center; gap: 4px; min-height: 24px; margin: 0; padding: 0; border: 0; background: none; font: inherit; font-size: 12px; font-weight: 600; color: var(--text-3); cursor: pointer; white-space: nowrap; }
.mdm .lists-sort:hover { color: var(--text); }
.mdm th[aria-sort="ascending"] .lists-sort, .mdm th[aria-sort="descending"] .lists-sort { color: var(--text); font-weight: 700; }
.mdm .lists-sort .label { font-weight: 500; }
.mdm .lists-cols { padding: 12px 14px; display: flex; flex-direction: column; gap: 2px; }
.mdm .lists-col { min-height: 32px; padding: 0 4px; }
.mdm .lists-box { width: 16px; height: 16px; margin: 0; flex: none; accent-color: var(--accent); pointer-events: none; }
.mdm .lists-reset { min-height: 32px; padding: 0 4px; color: var(--accent-text); font-weight: 500; }
.mdm .lists-sheet-row { display: flex; align-items: center; gap: 12px; min-height: 44px; border-top: 1px solid var(--border); cursor: pointer; }
.mdm .lists-sheet-row input { width: 20px; height: 20px; margin: 0; flex: none; accent-color: var(--accent); }
.mdm .lists-phone { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
.mdm .lists-phone-head { display: flex; align-items: center; gap: 8px; margin-top: 6px; }
.mdm .lists-phone-pills { display: flex; gap: 8px; overflow-x: auto; margin: 0 -16px; padding: 2px 16px 6px; }
.mdm .lists-phone-pills .pill { flex: none; }
.mdm .lists-item { display: flex; flex-direction: column; gap: 8px; padding: 14px 16px; border-bottom: 1px solid var(--border); text-decoration: none; color: inherit; min-height: 44px; }
.mdm .lists-item-top { display: flex; align-items: baseline; gap: 8px; }
.mdm .lists-item-name { flex: 1 1 auto; min-width: 0; font-weight: 600; overflow-wrap: anywhere; }
.mdm .lists-item-seen { font-size: 12px; white-space: nowrap; }
.mdm .lists-item-meta { overflow-wrap: anywhere; }
.mdm .lists-item-main { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; font-size: 13px; }
.mdm .lists-item-chips { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 6px; margin-left: auto; }
@media (max-width: 1023.98px) {
  .mdm .lists-grid3 { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
  .mdm .lists-types, .mdm .lists-apps { gap: 12px; }
  .mdm .lists-bars { gap: 12px; }
  .mdm .lists-tools { gap: 10px; padding: 14px 16px; }
  .mdm .lists-search { max-width: none; }
  .mdm .lists-pills { padding: 0 16px 14px; }
  .mdm .lists-col { min-height: 44px; }
  .mdm .lists-table th { white-space: normal; }
  .mdm .lists-sort { white-space: normal; text-align: left; }
  .mdm .lists-table td .label { overflow-wrap: anywhere; }
  .mdm .lists-table td .label .mono { overflow-wrap: normal; white-space: nowrap; }
}
@media (max-width: 599.98px) {
  .mdm .lists-grid3 { grid-template-columns: minmax(0, 1fr); }
  .mdm .lists-types { grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }
  .mdm .lists-types .stat-card { padding: 12px; gap: 2px; }
  .mdm .lists-types .stat-card .num { font-size: 22px; }
  .mdm .lists-apps { grid-template-columns: minmax(0, 1fr); gap: 10px; }
  .mdm .lists-app { padding: 14px 16px; }
}`;
export function ensureStyle() {
  if (document.getElementById('lists-style')) return;
  document.head.append(h('style', { id: 'lists-style' }, CSS));
}

const arrow = up => h('svg', { width: 12, height: 12, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 2.4,
  'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', focusable: 'false' }, h('path', { d: up ? 'M6 14l6-6 6 6' : 'M6 10l6 6 6-6' }));
const columnsIcon = () => h('svg', { width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.8,
  'stroke-linecap': 'round', 'aria-hidden': 'true', focusable: 'false' }, h('rect', { x: 3, y: 4, width: 18, height: 16, rx: 2 }), h('path', { d: 'M9 4v16M15 4v16' }));

/* ── Summary cards ───────────────────────────────────────────────── */
/** One line of a bar list: name, an optional tag or note, the count and a bar. */
function barItem({ name, n, total, tone, tag, note, inline }) {
  const numbers = h('span', { class: 'lists-bar-num' }, `${fmt(n)} · ${pct(n, total)}`);
  const noteEl = note ? h('span', { class: ['lists-note', note.bad && 't-bad'], title: note.title || null }, note.text) : null;
  return h('div', { class: 'lists-bar-item' },
    h('div', { class: 'lists-bar-top' }, h('span', { class: 'lists-bar-name' }, name),
      inline && tag ? h('span', { class: 'label' }, tag) : null, inline ? noteEl : null, numbers),
    h('div', { class: 'bar' }, h('span', { class: `f-${tone}`, style: { width: `${Math.max(total ? n / total * 100 : 0, 1).toFixed(1)}%` } })),
    !inline && tag ? h('span', { class: 'label' }, tag) : null, !inline ? noteEl : null);
}
const moreButton = (expanded, text, toggle) => h('div', h('button', { type: 'button', class: 'link link-btn', 'aria-expanded': String(expanded), onclick: toggle }, expanded ? 'Show fewer' : text));

/** OS versions: the five most common (newest first) and the rest as "Other";
    "Show all N versions" opens the full list. `target` is L.mac or L.ios.
    inline: the words for a version sit on its line (a wide card) instead of under the bar. */
export function versionsCard(ctx, { id, title, list, field, kind, target, nameOf, sub, inline = ctx.bp === 'desktop' }) {
  const mac = kind === 'mac', ui = ctx.keep;
  const stats = fleet.versionStats(list, field, kind, target.target);
  const ord = mac ? fleet.macOrd : fleet.iosOrd, majorOf = mac ? fleet.getMacMajor : fleet.getIOSMajor;
  // What a version is, in words: the colour only repeats it.
  const tagOf = r => {
    if (r.label === 'Unknown') return ['Version not reported', 'neutral'];
    if (!target.target.isDefault) return r.latest ? ['Meets target', 'ok'] : ['Below target', 'warn'];
    if (r.latest) return ['Latest major', 'ok'];
    const behind = Math.floor(target.latestOrd) - Math.floor(ord(majorOf(r.label)));
    return behind <= 1 ? ['One behind', 'warn'] : [`${NUMBER_WORDS[behind] || behind} behind`, 'bad'];
  };
  const expanded = !!ui.expand[id], collapsible = stats.all.length > 6;
  let rows = stats.all, other = 0, otherKinds = 0;
  if (collapsible && !expanded) {
    const top = new Set([...stats.all].sort((a, b) => b.count - a.count).slice(0, 5));
    rows = stats.all.filter(r => top.has(r));
    other = stats.all.reduce((n, r) => n + (top.has(r) ? 0 : r.count), 0);
    otherKinds = stats.all.length - rows.length;
  }
  const item = (name, n, tag, tone) => barItem({ name, n, total: stats.total, tone, tag, inline });
  return h('section', { class: 'card card-pad', 'aria-labelledby': `${id}-h` },
    h('h2', { class: 'h2', id: `${id}-h` }, title),
    h('div', { class: 'label', style: 'margin: 2px 0 14px' }, sub || (stats.total ? `Bars show share of all ${fmt(stats.total)} ${plural(stats.total, 'device')}` : '')),
    !stats.total ? h('div', { class: 'sub' }, 'No devices.') : h('div', { class: 'lists-bars' },
      rows.map(r => item(r.label === 'Unknown' ? 'Unknown' : nameOf(r.label), r.count, ...tagOf(r))),
      other ? item('Other', other, `${fmt(otherKinds)} more ${plural(otherKinds, 'version')}`, 'neutral') : null,
      collapsible ? moreButton(expanded, `Show all ${fmt(stats.all.length)} versions`, () => { ui.expand[id] = !expanded; ctx.rerender(); }) : null));
}

/** A model family's OS ceiling, in words: red only when
    it can't run the newest major in the fleet. */
function ceilingNote(maxOS, newest) {
  if (!maxOS) return null;
  if (maxOS === 'Varies') return { text: 'OS support varies', title: "Some models in this family can't run the newest version" };
  const top = parseInt((/(\d+)/.exec(maxOS) || [])[1], 10);
  return newest && top < newest
    ? { text: `Stops at ${maxOS}`, bad: true, title: `Can't run version ${newest}, the newest in this fleet` }
    : { text: `${maxOS} is its last`, title: "Runs the current version, but won't get the next major version" };
}
/** Models by family, most common first; six, then "Show all N models". kind: 'computer' | 'mobile'.
    inline: the note sits on the line with the name (a wide card) instead of under the bar. */
export function modelsCard(ctx, { id, list, kind, latestMajor, inline }) {
  const ui = ctx.keep, computer = kind === 'computer';
  const models = fleet.countField(list, computer ? 'hardwareModel' : 'model', computer ? fleet.extractComputerFamily : fleet.extractMobileFamily);
  const ceilings = fleet.familyCeilings(list, kind);
  const newest = parseInt(latestMajor, 10) || 0;
  const expanded = !!ui.expand[id], collapsible = models.length > 6;
  const rows = collapsible && !expanded ? models.slice(0, 6) : models;
  const total = models.reduce((n, m) => n + m.count, 0);
  return h('section', { class: 'card card-pad', 'aria-labelledby': `${id}-h` },
    h('h2', { class: 'h2', id: `${id}-h` }, 'Models'),
    h('div', { class: 'label', style: 'margin: 2px 0 14px' }, 'A note appears where a model cannot run the newest OS'),
    !models.length ? h('div', { class: 'sub' }, 'No devices.') : h('div', { class: 'lists-bars' },
      rows.map(m => barItem({ name: m.value, n: m.count, total, tone: 'neutral', note: ceilingNote(ceilings.get(m.value), newest), inline })),
      collapsible ? moreButton(expanded, `Show all ${fmt(models.length)} models`, () => { ui.expand[id] = !expanded; ctx.rerender(); }) : null));
}

/** A headline card: label, big number, a line under it. tone colours the number. */
export function statCard(ctx, label, value, foot, tone) {
  return h('div', { class: 'card stat-card' },
    h('span', { class: 'label' }, label), h('span', { class: ['num', tone && `t-${tone}`] }, value),
    h('span', { class: ctx.bp === 'phone' ? 'label' : 'sub' }, foot));
}

/* ── The Devices page: one section, two lists ─────────────────────────
   Computers and Mobile devices are one Devices section with a switch between
   them. The last one opened is where the Devices link goes next time
   (devicesHome in pages.js). */
/** The Computers | Mobile devices switch, with each list's count at the picked site. */
export function typeSwitch(current, { computers, mobile }) {
  rememberDevices(current);
  const link = (id, label, n) => h('a', { href: `#/${id}`, 'aria-current': id === current ? 'page' : null },
    label, h('span', { class: id === current ? null : 'label' }, fmt(n)));
  return h('nav', { class: 'lists-switch', 'aria-label': 'Device type' },
    link('computers', 'Computers', computers), link('mobile', ['Mobile', h('span', { class: 'lists-switch-long' }, ' devices')], mobile));
}
/** One line of headline figures in place of a row of cards. items: [{ value, label, tone?, filter?, title? }];
    an item with a filter is a button that applies it to the list below. */
export function summaryStrip(label, items, { onFilter, charts } = {}) {
  return h('section', { class: 'card lists-summary', 'aria-label': label },
    items.filter(Boolean).map(it => h(it.filter && onFilter ? 'button' : 'span', {
      type: it.filter && onFilter ? 'button' : null, class: 'lists-fig', title: it.title || null,
      onclick: it.filter && onFilter ? () => onFilter(it.filter) : null, dataset: it.filter ? { filter: it.filter } : null },
    h('b', { class: it.tone ? `t-${it.tone}` : null }, it.value), it.label)),
    charts || null);
}
/** The charts behind a "Show charts" button, closed until opened; the choice is remembered in this browser.
    Returns { button, panel }. */
export function chartsToggle(nodes) {
  const KEY = 'mdmlens.charts';
  let open = false;
  try { open = localStorage.getItem(KEY) === 'open'; } catch { /* private mode */ }
  const panel = h('div', { class: 'stack lists-charts', id: 'lists-charts', hidden: !open || null }, nodes);
  const button = h('button', { type: 'button', class: 'btn lists-charts-btn', 'aria-expanded': String(open), 'aria-controls': 'lists-charts', dataset: { act: 'charts' },
    onclick: () => {
      open = !open;
      panel.hidden = !open;
      button.setAttribute('aria-expanded', String(open));
      button.textContent = open ? 'Hide charts' : 'Show charts';
      try { localStorage.setItem(KEY, open ? 'open' : 'closed'); } catch { /* private mode */ }
    } }, open ? 'Hide charts' : 'Show charts');
  return { button, panel };
}

/** When a device was last heard from, as the lists word it: "3 hours ago",
    "yesterday", and a count of days however long ago ("112 days ago"). */
export function seenText(t) {
  const days = Math.round((Date.now() - t.getTime()) / 86400000);
  return days >= 31 ? `${fmt(days)} days ago` : relTime(t);
}

/* ── Columns shared by both lists ────────────────────────────────────
   From the Apple security feed (fleet.osExposure): whether the device has every
   security update for its OS line, the actively exploited flaws the missing ones
   fix, and how long it has gone without. Empty when the feed isn't loaded. */
export function securityColumns(fleet, { chip, h, fmt, count, muted }) {
  const ex = d => fleet.osExposure(d);
  const WORD = { current: 'Up to date', missing: 'Update missing', ended: 'OS no longer patched', unknown: 'Unknown' };
  const cell = (d, long) => {
    const e = ex(d);
    if (!e) return null;
    if (e.state === 'current') return chip('Up to date', 'ok');
    if (e.state === 'missing') return chip(e.exploited.length ? (long ? `Missing fix for ${count(e.exploited.length, 'exploited flaw')}` : 'Exploited flaw') : 'Update missing', e.exploited.length ? 'bad' : 'warn');
    if (e.state === 'ended') return chip('OS no longer patched', 'warn');
    return long ? null : muted('Unknown');
  };
  const days = d => fleet.daysMissingUpdate(d);
  return [
    { id: 'secupdates', label: 'Security updates', phone: 'chip', text: d => (ex(d) ? WORD[ex(d).state] : ''),
      sort: d => { const e = ex(d); return !e ? null : { current: 0, unknown: 1, missing: 2, ended: 3 }[e.state] + (e.exploited ? e.exploited.length / 1000 : 0); }, type: 'number',
      cell: d => cell(d, false), phoneCell: d => cell(d, true), csv: d => (ex(d) ? WORD[ex(d).state] : '') },
    { id: 'exploited', label: 'Exploited flaws unfixed', type: 'number', text: d => { const e = ex(d); return e && e.exploited ? fmt(e.exploited.length) : ''; },
      sort: d => { const e = ex(d); return e && e.exploited ? e.exploited.length : null; },
      cell: d => { const e = ex(d); if (!e || !e.exploited) return null; return e.exploited.length ? h('span', { class: 't-bad', title: e.exploited.join(', ') }, fmt(e.exploited.length)) : '0'; },
      csv: d => { const e = ex(d); return e && e.exploited ? e.exploited.join(' ') : ''; } },
    { id: 'updatemissing', label: 'Update missing for', type: 'number', nowrap: true, text: d => { const n = days(d); return n === null || n === 0 ? '' : count(n, 'day'); },
      sort: d => days(d), csv: d => { const n = days(d); return n === null ? '' : String(n); },
      phoneText: d => { const n = days(d); return n ? `Update missing ${count(n, 'day')}` : ''; } },
  ];
}
// Free space on the startup disk (a Mac) or in storage (a mobile device), in GB.
export function freeColumn(fleet, { h, fmt }) {
  const gb = d => fleet.freeGb(d);
  const text = d => { const n = gb(d); return n === null ? '' : `${fmt(Math.round(n * 10) / 10)} GB`; };
  return { id: 'free', label: 'Free space', type: 'number', nowrap: true, text, sort: gb,
    cell: d => (gb(d) === null ? null : fleet.lowOnSpace(d) ? h('span', { class: 't-warn' }, text(d)) : text(d)),
    csv: d => { const n = gb(d); return n === null ? '' : String(Math.round(n * 10) / 10); },
    phoneText: d => (gb(d) === null ? '' : `${text(d)} free`) };
}

/* ── Which columns are shown ─────────────────────────────────────────
   Kept in the browser: localStorage "mdmlens-columns-c" / "-m" = ["serial", …]. */
const choice = {};
function savedChoice(kind) {
  if (!(kind in choice)) {
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(`mdmlens-columns-${kind}`) || 'null'); } catch { /* use the defaults */ }
    choice[kind] = Array.isArray(saved) ? new Set(saved.map(String)) : null;
  }
  return choice[kind];
}
function saveChoice(kind, set) {
  choice[kind] = set;
  try { localStorage.setItem(`mdmlens-columns-${kind}`, JSON.stringify([...set])); } catch { /* not remembered, still applied */ }
}

/* ── Sorting ─────────────────────────────────────────────────────── */
const collator = new Intl.Collator(undefined, { numeric: true });
const COMPARE = {
  text: (a, b) => collator.compare(String(a), String(b)),
  version: (a, b) => fleet.compareVersions(a, b),
  number: (a, b) => a - b,
  date: (a, b) => a - b,
};
const DIRECTION = {
  text: ['A to Z', 'Z to A'], version: ['oldest first', 'newest first'],
  number: ['lowest first', 'highest first'], date: ['oldest first', 'newest first'],
};
const none = v => v === null || v === undefined || v === '' || (typeof v === 'number' && isNaN(v));
const textOf = (col, d) => { const t = col.text(d); return none(t) ? '' : String(t); };
/** What a column is sorted by: its own `sort(d)`, else its text. Dates as a time, nothing as null. */
function sortKey(col, d) {
  const v = col.sort ? col.sort(d) : col.text(d);
  if (col.type === 'date') { const t = fleet.parseFleetDate(v); return t ? t.getTime() : null; }
  return none(v) ? null : v;
}
/** Rows in order. Devices with nothing in the column come last either way; ties go by name. */
export function sortRows(rows, col, dir) {
  const cmp = COMPARE[col.type || 'text'], sign = dir === 'desc' ? -1 : 1;
  const byName = (a, b) => collator.compare(String(a.name || ''), String(b.name || ''));
  return rows.map(d => [sortKey(col, d), d]).sort((x, y) => {
    const ea = x[0] === null, eb = y[0] === null;
    if (ea || eb) return (ea - eb) || byName(x[1], y[1]);
    return sign * cmp(x[0], y[0]) || byName(x[1], y[1]);
  }).map(x => x[1]);
}

/* ── The list ────────────────────────────────────────────────────────
   deviceList(ctx, cfg) → { node, setFilter(id), reveal() }

   cfg:
     kind         'c' | 'm' — the storage key for the columns
     id           element id of the list (for "show me the list" buttons)
     label        accessible name of the list ("Computer list")
     title        heading ("All computers")
     showTitle    draw the heading in the toolbar on desktop and tablet too
     noun         'computer' (for "Showing 1–25 of 812 computers")
     rows         the devices at the picked site
     columns      [{ id, label, on, type, text(d), cell?(d), sort?(d), csv?(d), mono, phone?, phoneText?(d) }]
                  type: 'text' (default) | 'version' | 'number' | 'date'
                  phone: where it goes in a phone row — 'meta' (default, the grey line),
                         'main' (beside the chips), 'chip', 'seen' (top right)
     defaults     { tablet: [ids], phone: [ids] } — desktop is the columns marked `on`
     layout       (bp, shown) → { nameLabel?, nameSub?(d) → [text…], columns: [{ col, label?, sub?(d) }] }
     filters      [{ id, label, count, test?(d) }] — quick filters; the first is "All"
     select       optional second filter: { label, all, options: [{ value, label }], get() → value | null, set(value), test(d, value) }
     onUserChange called when the person changes the search or a filter by hand
     search       d → the texts the search box looks in
     placeholder, searchLabel
     link         d → the address of its page
     csv          { name, kind } for downloadCsv
     phoneNote    a line under the list on a phone
   State (ctx.keep): q, filter, sortBy, sortDir, page. */
export function deviceList(ctx, cfg) {
  ensureStyle();
  const ui = ctx.keep, bp = ctx.bp, phone = bp === 'phone', desktop = bp === 'desktop', touch = !desktop;
  const kind = cfg.kind, plain = cfg.noun, many = `${cfg.noun}s`;
  const NAME = { id: 'name', label: 'Name', type: 'text', text: d => d.name || '' };
  const byId = new Map(cfg.columns.map(c => [c.id, c]));

  const defaults = () => ((!desktop && cfg.defaults && cfg.defaults[bp]) || cfg.columns.filter(c => c.on).map(c => c.id)).filter(id => byId.has(id));
  const chosen = () => savedChoice(kind) || new Set(defaults());
  const shown = () => { const set = chosen(); return cfg.columns.filter(c => set.has(c.id)); };
  const sortCol = () => (ui.sortBy === 'name' ? NAME : byId.get(ui.sortBy)) || NAME;

  if (!cfg.filters.some(f => f.id === ui.filter)) ui.filter = cfg.filters[0].id;     // a filter that would list nothing is not offered
  if (ui.sortBy !== 'name' && !byId.has(ui.sortBy)) { ui.sortBy = 'name'; ui.sortDir = 'asc'; }

  function current() {
    let rows = cfg.rows;
    const f = cfg.filters.find(x => x.id === ui.filter);
    if (f && f.test) rows = rows.filter(f.test);
    const picked = cfg.select ? cfg.select.get() : null;
    if (picked !== null) rows = rows.filter(d => cfg.select.test(d, picked));
    const s = ui.q.trim().toLowerCase();
    if (s) rows = rows.filter(d => cfg.search(d).some(x => String(x || '').toLowerCase().includes(s)));
    return sortRows(rows, sortCol(), ui.sortDir);
  }

  /* Cells */
  const dash = () => h('span', { class: 'lists-muted' }, '—');
  const cellOf = (col, d) => { const out = col.cell ? col.cell(d) : textOf(col, d); return none(out) ? dash() : out; };
  const nameOf = d => d.name || '(unnamed)';
  const subLine = parts => { const list = (parts || []).filter(x => !none(x) && x !== false); return list.length ? list.join(' · ') : null; };

  function sortBy(id) {
    if (ui.sortBy === id) ui.sortDir = ui.sortDir === 'asc' ? 'desc' : 'asc';
    else { ui.sortBy = id; ui.sortDir = 'asc'; }
    ui.page = 0;
    drawBody(id);
  }
  function header(col, label) {
    const on = ui.sortBy === col.id, words = DIRECTION[col.type || 'text'];
    return h('th', { scope: 'col', 'aria-sort': on ? (ui.sortDir === 'asc' ? 'ascending' : 'descending') : 'none' },
      h('button', { type: 'button', class: 'lists-sort', dataset: { sort: col.id },
        onclick: () => sortBy(col.id) },
      label || col.label, on ? arrow(ui.sortDir === 'asc') : null,
      on && col.type === 'date' ? h('span', { class: 'label' }, words[ui.sortDir === 'asc' ? 0 : 1]) : null));
  }

  function emptyBox() {
    const filtered = ui.filter !== cfg.filters[0].id || (cfg.select && cfg.select.get() !== null);
    return h('div', { class: 'empty', style: 'padding: 32px 20px' },
      h('div', { class: 'empty-title' }, `No ${many} match`),
      h('div', { class: 'sub' }, ui.q.trim() ? 'Check the spelling, or search by serial number or assigned user instead.' : `No ${plain} fits this filter right now.`),
      ui.q.trim() || filtered ? h('button', { type: 'button', class: ['btn', touch && 'btn-touch'], style: 'margin-top: 8px', onclick: () => {
        ui.q = ''; ui.filter = cfg.filters[0].id; ui.page = 0; search.value = '';
        if (select) { cfg.select.set(null); select.value = 'any'; }
        cfg.onUserChange?.(); drawPills(); drawBody(); search.focus();
      } }, `Show all ${many}`) : null);
  }

  function table(slice) {
    const lay = cfg.layout(bp, shown());
    const cols = lay.columns;
    const minWidth = desktop ? (cols.length <= 2 ? null : `${220 + cols.length * 110}px`) : (cols.length > 5 ? `${180 + cols.length * 96}px` : null);
    return h('div', { class: 'lists-table', tabindex: minWidth ? '0' : null, role: minWidth ? 'region' : null, 'aria-label': minWidth ? cfg.label : null },
      h('table', { class: ['tbl', !desktop && 'tight'], style: { 'min-width': minWidth } },
        h('thead', h('tr', header(NAME, lay.nameLabel), cols.map(c => header(c.col, c.label)))),
        h('tbody', slice.length ? slice.map(d => {
          const sub = lay.nameSub ? lay.nameSub(d) : null;
          return h('tr',
            h('td', h('a', { class: 'link lists-name', href: cfg.link(d) }, nameOf(d)), sub ? h('div', { class: 'label' }, sub) : null),
            cols.map(c => {
              const under = c.sub ? subLine([c.sub(d)]) : null;
              return h('td', { class: [c.col.mono && 'mono', desktop && c.col.nowrap && 'lists-nowrap'] }, cellOf(c.col, d), under ? h('div', { class: 'label' }, under) : null);
            }));
        }) : h('tr', h('td', { colspan: cols.length + 1 }, emptyBox())))));
  }

  // A phone row: the name (and when it was last seen), a grey line of details, then the OS and the status chips.
  function phoneRows(slice) {
    const cols = shown(), at = where => cols.filter(c => (c.phone || 'meta') === where);
    if (!slice.length) return emptyBox();
    return slice.map(d => {
      const seen = at('seen').map(c => cellOf(c, d));
      const meta = subLine(at('meta').map(c => (c.phoneText ? c.phoneText(d) : textOf(c, d))));
      const main = at('main').map(c => textOf(c, d)).filter(Boolean), chips = at('chip').map(c => (c.phoneCell ? c.phoneCell(d) : c.cell(d))).filter(x => !none(x));
      return h('a', { class: 'lists-item', href: cfg.link(d) },
        h('div', { class: 'lists-item-top' }, h('span', { class: 'lists-item-name' }, nameOf(d)), seen.length ? h('span', { class: 'lists-item-seen' }, seen) : null),
        meta ? h('div', { class: 'label lists-item-meta' }, meta) : null,
        main.length || chips.length ? h('div', { class: 'lists-item-main' }, main.length ? h('span', main.join(' · ')) : null,
          chips.length ? h('span', { class: 'lists-item-chips' }, chips) : null) : null);
    });
  }

  function footer(total) {
    const move = by => { ui.page += by; drawBody(); if (box.getBoundingClientRect().top < 0) box.scrollIntoView({ block: 'start' }); };
    return pagerBar({ page: ui.page, per: PER_PAGE, total, move, noun: [plain, many], touch: phone, empty: `No ${many} to show` });
  }


  const body = h('div', { class: 'lists-body' });
  /** Draw the rows again. refocus: the id of the sorted column whose header had the keyboard. */
  function drawBody(refocus) {
    const rows = current();
    ui.page = Math.min(Math.max(0, ui.page), Math.max(0, Math.ceil(rows.length / PER_PAGE) - 1));
    const start = ui.page * PER_PAGE, slice = rows.slice(start, start + PER_PAGE);
    setChildren(body, phone ? phoneRows(slice) : table(slice), footer(rows.length));
    if (phone) drawSortSelect();
    if (refocus) body.querySelector(`.lists-sort[data-sort="${refocus}"]`)?.focus();
  }

  /* Quick filters */
  const pills = h('div', { role: 'group', 'aria-label': 'Quick filters', class: phone ? 'lists-phone-pills' : 'lists-pills' });
  function drawPills() {
    setChildren(pills, cfg.filters.map(f => h('button', { type: 'button', class: ['pill', touch && 'pill-touch'], 'aria-pressed': String(f.id === ui.filter), dataset: { filter: f.id },
      onclick: () => { ui.filter = f.id; ui.page = 0; cfg.onUserChange?.(); drawPills(); drawBody(); pills.querySelector('[aria-pressed="true"]')?.focus(); } }, f.label, ' ', h('b', fmt(f.count)))));
  }

  /* Search */
  const searchId = `${cfg.id}-search`;
  const hadFocus = document.activeElement && document.activeElement.id === searchId ? [document.activeElement.selectionStart, document.activeElement.selectionEnd] : null;
  const search = h('input', { class: ['field', touch && 'btn-touch'], id: searchId, type: 'search', 'aria-label': cfg.searchLabel, placeholder: cfg.placeholder, value: ui.q, autocomplete: 'off',
    oninput: e => { ui.q = e.currentTarget.value; ui.page = 0; cfg.onUserChange?.(); drawBody(); } });
  if (hadFocus) requestAnimationFrame(() => { if (search.isConnected) { search.focus(); try { search.setSelectionRange(hadFocus[0], hadFocus[1]); } catch { /* not every browser allows it on a search box */ } } });

  /* Second filter (roles) */
  const select = cfg.select ? h('select', { class: ['field', touch && 'btn-touch'], 'aria-label': cfg.select.label, style: phone ? null : 'width: 190px; flex: none',
    onchange: e => { const v = e.currentTarget.value; cfg.select.set(v === 'any' ? null : v.slice(2)); ui.page = 0; cfg.onUserChange?.(); drawBody(); } },
  h('option', { value: 'any', selected: cfg.select.get() === null }, cfg.select.all),
  cfg.select.options.map(o => h('option', { value: `r:${o.value}`, selected: cfg.select.get() === o.value }, o.label))) : null;

  /* Sort, on a phone (there are no column headings to press) */
  const sortSelect = phone ? h('select', { class: 'field btn-touch', 'aria-label': `Sort ${many}`, onchange: e => {
    const [id, dir] = e.currentTarget.value.split('|'); ui.sortBy = id; ui.sortDir = dir; ui.page = 0; drawBody();
  } }) : null;
  function drawSortSelect() {
    const now = `${ui.sortBy}|${ui.sortDir}`;
    const cols = [NAME, ...shown()];
    if (!cols.includes(sortCol())) cols.push(sortCol());
    setChildren(sortSelect, cols.flatMap(c => ['asc', 'desc'].map((dir, i) => {
      const value = `${c.id}|${dir}`;
      return h('option', { value, selected: value === now }, `Sort by ${c.label}: ${DIRECTION[c.type || 'text'][i]}`);
    })));
  }

  /* Columns */
  function setColumn(id, on) {
    let set;
    if (id === null) set = new Set(defaults());
    else { set = new Set(chosen()); if (on) set.add(id); else set.delete(id); }
    saveChoice(kind, set);
    drawBody();
  }
  function openColumns(button) {
    if (phone) {
      const boxes = new Map();
      modal({
        title: `Columns for ${cfg.plural}`, sub: 'Name is always shown. Saved on this device.',
        body: () => h('div', cfg.columns.map(c => {
          const box = h('input', { type: 'checkbox', value: c.id, checked: chosen().has(c.id), onchange: e => setColumn(c.id, e.currentTarget.checked) });
          boxes.set(c.id, box);
          return h('label', { class: 'lists-sheet-row' }, box, c.label);
        })),
        actions: close => [
          h('button', { type: 'button', class: 'btn btn-touch', style: 'flex: 1 1 0', onclick: () => { setColumn(null); const set = chosen(); boxes.forEach((box, id) => { box.checked = set.has(id); }); } }, 'Reset to default'),
          h('button', { type: 'button', class: 'btn btn-primary btn-touch', style: 'flex: 1 1 0', onclick: () => close() }, 'Done'),
        ],
      });
      return;
    }
    // Each line is a button that acts as a checkbox, so the arrow keys of the menu reach it.
    popover(button, () => {
      const lines = new Map();
      const mark = () => { const set = chosen(); lines.forEach(([btn, box], id) => { btn.setAttribute('aria-checked', String(set.has(id))); box.checked = set.has(id); }); };
      const content = h('div', { class: 'lists-cols' },
        h('div', { class: 'label', style: 'padding: 0 4px 6px' }, 'Show columns · saved on this device · Name is always shown'),
        h('div', { class: 'menu-list' }, cfg.columns.map(c => {
          const box = h('input', { type: 'checkbox', class: 'lists-box', tabindex: '-1', 'aria-hidden': 'true' });
          const btn = h('button', { type: 'button', class: 'menu-item lists-col', role: 'checkbox', dataset: { col: c.id },
            onclick: () => { setColumn(c.id, !chosen().has(c.id)); mark(); } }, box, c.label);
          lines.set(c.id, [btn, box]);
          return btn;
        })),
        h('hr', { class: 'divider', style: 'margin: 8px 0' }),
        h('button', { type: 'button', class: 'menu-item lists-reset', onclick: () => { setColumn(null); mark(); } }, 'Reset to default'));
      mark();
      return content;
    }, { width: 260, label: `Columns for ${cfg.plural}` });
  }
  const columnsBtn = h('button', { type: 'button', class: ['btn', touch && 'btn-touch'], 'aria-haspopup': 'true', 'aria-expanded': phone ? null : 'false', dataset: { act: 'columns' },
    onclick: e => openColumns(e.currentTarget) }, desktop ? columnsIcon() : null, 'Columns');

  /* CSV: everything in the list as filtered, searched and sorted now (every page), Name plus the columns shown. */
  const csvBtn = h('button', { type: 'button', class: ['btn', touch && 'btn-touch'], dataset: { act: 'csv' }, title: 'Download this list (as filtered) with the columns shown',
    onclick: () => {
      const cols = shown();
      downloadCsv({ name: cfg.csv.name, kind: cfg.csv.kind, header: ['Name', ...cols.map(c => c.label)],
        rows: current().map(d => [d.name || '', ...cols.map(c => { const t = c.csv ? c.csv(d) : textOf(c, d); return none(t) || t === '—' ? '' : t; })]) });
    } }, desktop ? 'Export CSV' : (phone ? 'CSV' : 'Export'));

  let box;
  if (phone) {
    box = h('div', { class: 'lists-phone', id: cfg.id },
      h('div', { class: 'lists-phone-head' }, h('h2', { class: 'h2', style: 'flex-grow: 1' }, cfg.title), columnsBtn, csvBtn),
      search, select, sortSelect, pills,
      h('section', { class: 'card', 'aria-label': cfg.label }, body),
      cfg.phoneNote ? h('div', { class: 'label' }, cfg.phoneNote) : null);
  } else {
    box = h('section', { class: 'card', id: cfg.id, 'aria-label': cfg.label },
      h('div', { class: 'lists-tools' },
        cfg.showTitle ? h('h2', { class: 'h2', style: 'flex: 1 1 160px' }, cfg.title) : null,
        h('div', { class: 'lists-search' }, desktop ? icon('search', 16, 2) : null, search),
        select,
        h('div', { style: cfg.showTitle ? 'display: flex; gap: inherit' : 'display: flex; gap: inherit; margin-left: auto' }, anchor(columnsBtn), csvBtn)),
      pills, body);
  }
  drawPills();
  drawBody();

  return {
    node: box,
    /** Show one quick filter (clears the search), and bring the list into view. */
    setFilter(id) {
      ui.filter = cfg.filters.some(f => f.id === id) ? id : cfg.filters[0].id;
      ui.q = ''; search.value = ''; ui.page = 0;
      drawPills(); drawBody();
      this.reveal();
    },
    reveal() { box.scrollIntoView({ block: 'start' }); },
  };
}

/** Read the "?filter=…" style part of the address once per arrival.
    apply(query) sets ctx.keep from it; returns true when it did. After that a
    change the person makes by hand drops the query from the address (see
    forgetQuery), so following the same link again applies it again. */
export function arriveWith(ctx, apply) {
  const sig = new URLSearchParams(ctx.query).toString();
  if (ctx.keep.query === sig) return false;
  ctx.keep.query = sig;
  return sig ? apply(ctx.query) !== false : false;
}
export function forgetQuery(ctx) {
  if (!ctx.keep.query) return;
  // ?seen= stays: it limits the whole page, not the filter that was picked.
  const seen = seenAsked(ctx);
  ctx.keep.query = seen ? `seen=${seen}` : '';
  try { history.replaceState(null, '', `#/${ctx.path}${seen ? `?seen=${seen}` : ''}`); } catch { /* the address keeps its query; nothing else changes */ }
}

/* ?seen=N, from a Needs attention alert while Settings counts only devices seen
   in the last N days: the page shows only those devices (and any with no date to
   judge), so its numbers match the alert, with a note and a way to show them all. */
export const seenAsked = ctx => fleet.seenLimit(ctx.query && ctx.query.seen);
export function seenOnly(ctx, list) {
  const n = seenAsked(ctx);
  return n ? list.filter(d => fleet.seenWithin(d, n)) : list;
}
export function seenNote(ctx, { phone } = {}) {
  const n = seenAsked(ctx);
  if (!n) return null;
  const rest = Object.entries(ctx.query || {}).filter(([k]) => k !== 'seen');
  const all = () => { location.hash = `#/${ctx.path}${rest.length ? `?${new URLSearchParams(rest)}` : ''}`; };
  return h('div', { class: 'banner lists-seen', role: 'note', dataset: { part: 'seen' } },
    h('span', { style: 'flex: 1 1 260px' }, `Only devices seen in the last ${fmt(n)} days, as Needs attention counts them.`),
    h('button', { type: 'button', class: ['btn', phone && 'btn-touch'], onclick: all }, 'Show every device'));
}
