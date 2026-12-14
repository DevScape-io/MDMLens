/* Compliance: #/compliance (every requirement) and #/compliance/:id (one).

   A requirement is something every managed Mac, or every managed iPhone and
   iPad, at its sites must have: an app (optionally at a version, optionally
   "running" by an extension attribute), a configuration profile, or an
   extension attribute value. The figures come from fleet.reqStats and
   fleet.complianceRows, the same ones the alerts and the PDF report use.
   Shares are of the devices that can be judged: a device whose inventory
   doesn't say is counted apart, as "can't be judged". */
import { h, bar, chip, emptyState, downloadCsv, icon, setChildren, pagerBar } from '../ui.js';
import { fleet } from '../fleet.js';
import { state, can } from '../state.js';
import { loadFleet, settings, scope } from '../data.js';
import { fmt, pct, plural, count, fmtDay } from '../format.js';
import { href } from '../pages.js';
import { pageHead, clearPageHead, notConnected, fleetBanners, ensureStyle as detailStyle } from './detail-common.js';
import { seenOnly, seenNote } from './lists-common.js';

const PER_PAGE = 25;
const PLATFORMS = [['all', 'All devices'], ['mac', 'Macs'], ['mobile', 'iPhone and iPad']];
const platformWord = p => (p === 'mac' ? 'Macs' : 'iPhone and iPad');
const STATE_CHIPS = { met: ['Met', 'ok'], failed: ['Not met', 'bad'], unknown: ["Can't be judged", ''] };

/* ── Styles beyond theme.css ── */
const CSS = `
.mdm .cmp-tools { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; padding: 4px 20px 14px; }
.mdm .cmp-search { position: relative; flex: 1 1 240px; max-width: 340px; min-width: 0; }
.mdm .cmp-search > svg { position: absolute; left: 12px; top: 50%; transform: translateY(-50%); color: var(--text-3); pointer-events: none; }
.mdm .cmp-search > .field { padding-left: 36px; }
.mdm .cmp-clear { margin-left: auto; padding: 0; border: 0; background: none; font: inherit; font-size: 13px; font-weight: 500; color: var(--accent-text); cursor: pointer; min-height: 32px; }
.mdm .cmp-clear:hover { text-decoration: underline; }
.mdm .cmp-tools .btn[aria-expanded="true"] { background: var(--surface-2); }
.mdm .cmp-badge { display: inline-flex; align-items: center; justify-content: center; min-width: 18px; height: 18px; padding: 0 5px; border-radius: 999px; background: var(--accent); color: var(--on-accent); font-size: 11px; font-weight: 700; }
.mdm .cmp-badge[hidden] { display: none; }
.mdm .cmp-panel { display: grid; grid-template-columns: repeat(auto-fill, minmax(180px, 1fr)); gap: 12px 14px; margin: 0 20px 14px; padding: 14px; border-radius: 10px; background: var(--surface-2); }
.mdm .cmp-panel[hidden] { display: none; }
.mdm .cmp-field { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.mdm .cmp-field .field { width: 100%; }
.mdm .cmp-field-seen { grid-column: span 2; }
.mdm .cmp-seen { display: flex; align-items: center; gap: 8px; }
.mdm .cmp-seen > select { flex: 0 1 220px; min-width: 0; }
.mdm .cmp-days { display: inline-flex; align-items: center; gap: 6px; flex: none; }
.mdm .cmp-days[hidden] { display: none; }
.mdm .cmp-days .field { width: 80px; }
.mdm .cmp-sort { display: inline-flex; align-items: center; gap: 4px; margin: 0; padding: 0; border: 0; background: none; font: inherit; font-size: 12px; font-weight: 600; color: var(--text-3); cursor: pointer; white-space: nowrap; text-align: left; }
.mdm .cmp-sort:hover, .mdm th[aria-sort] .cmp-sort { color: var(--text); }
.mdm .cmp-arrow { font-size: 11px; opacity: .45; }
.mdm th[aria-sort] .cmp-arrow { opacity: 1; }
.mdm .cmp-tabs { display: flex; flex-wrap: wrap; gap: 8px; padding: 0 20px 14px; }
.mdm .cmp-tabs .pill { flex: none; }
.mdm .cmp-tabs .pill .dot { width: 8px; height: 8px; border-radius: 50%; background: currentColor; opacity: .8; }
.mdm .cmp-tabs .pill.tone-bad:not([aria-pressed="true"]) .dot { color: var(--bad); }
.mdm .cmp-tabs .pill.tone-ok:not([aria-pressed="true"]) .dot { color: var(--ok); }
.mdm .cmp-tabs .pill.tone-none .dot { display: none; }
.mdm .cmp-table { border-top: var(--bw) solid var(--border); overflow-x: auto; }
.mdm .cmp-table td { vertical-align: top; }
.mdm .cmp-table td[data-col="name"], .mdm .cmp-table td[data-col="site"], .mdm .cmp-table td[data-col="os"], .mdm .cmp-table td[data-col="seen"], .mdm .cmp-table td[data-col="status"] { white-space: nowrap; }
.mdm .cmp-table td[data-col="detail"] { min-width: 200px; max-width: 340px; }
.mdm .cmp-table td[data-col="model"] { min-width: 150px; }
.mdm .cmp-chips { display: flex; flex-wrap: wrap; gap: 6px; }
.mdm .cmp-chips .chip { white-space: normal; overflow-wrap: anywhere; cursor: default; }
.mdm .cmp-none { padding: 28px 20px; border-top: var(--bw) solid var(--border); text-align: center; display: flex; flex-direction: column; align-items: center; gap: 8px; }
.mdm button.stat-card { font: inherit; text-align: left; cursor: pointer; background: var(--surface); }
.mdm button.stat-card:hover { border-color: var(--border-strong); }
.mdm button.stat-card .go { font-size: 12px; font-weight: 500; color: var(--accent-text); margin-top: 2px; }
.mdm .cmp-count { padding: 0; border: 0; background: none; font: inherit; font-variant-numeric: tabular-nums; color: inherit; cursor: pointer; text-decoration: underline; text-underline-offset: 3px; text-decoration-color: color-mix(in srgb, currentColor 40%, transparent); }
.mdm .cmp-count:hover { text-decoration-color: currentColor; }
.mdm button.ver { width: 100%; padding: 6px 8px; margin: -6px -8px; box-sizing: content-box; border: 0; border-radius: 8px; background: none; font: inherit; color: inherit; text-align: left; cursor: pointer; }
.mdm button.ver:hover, .mdm button.ver[aria-pressed="true"] { background: var(--surface-2); }
.mdm .cmp-item { display: flex; flex-direction: column; gap: 6px; padding: 14px 16px; border-top: 1px solid var(--border); text-decoration: none; color: inherit; }
.mdm .cmp-item-top { display: flex; align-items: baseline; gap: 8px; }
.mdm .cmp-item-name { flex: 1 1 auto; min-width: 0; font-weight: 600; overflow-wrap: anywhere; }
@media (max-width: 1023.98px) {
  .mdm .cmp-tools { padding: 4px 16px 12px; }
  .mdm .cmp-panel { margin: 0 16px 12px; }
  .mdm .cmp-tabs { padding: 0 16px 12px; }
}
@media (max-width: 599.98px) {
  .mdm .cmp-tools { flex-direction: column; align-items: stretch; }
  .mdm .cmp-search { max-width: none; flex: none; }
  .mdm .cmp-panel { grid-template-columns: minmax(0, 1fr); }
  .mdm .cmp-field-seen { grid-column: auto; }
  .mdm .cmp-seen > select { flex: 1 1 auto; }
  .mdm .cmp-clear { margin-left: 0; align-self: flex-start; }
  .mdm .cmp-tabs { flex-wrap: nowrap; overflow-x: auto; padding: 0 16px 12px; }
}`;
function ensureStyle() {
  if (document.getElementById('compliance-style')) return;
  document.head.append(h('style', { id: 'compliance-style' }, CSS));
}

export default { render };

async function render(ctx) {
  ensureStyle();
  detailStyle();
  if (!settings.configured()) {
    clearPageHead();
    ctx.setHeader({ title: 'Compliance', sub: '', refresh: false, actions: null });
    return notConnected();
  }
  const f = await loadFleet();
  const reqs = settings.requirements();
  const manage = can('configure') ? h('a', { class: 'link', href: '#/settings/compliance', dataset: { act: 'manage-requirements' } }, 'Manage requirements') : null;
  if (!reqs.length) {
    clearPageHead();
    ctx.setHeader({ title: 'Compliance', sub: ctx.bp === 'phone' ? '' : 'Apps, profiles and settings every device must have.', refresh: true, actions: null });
    return h('div', { class: 'stack', dataset: { page: 'compliance' } }, fleetBanners(f, ctx), emptyState({
      title: 'No compliance requirements yet',
      text: can('configure')
        ? 'Add what every Mac, iPhone or iPad must have, such as a security agent that is installed and running or a configuration profile, under Settings → Compliance baseline.'
        : 'An administrator can add compliance requirements under Settings → Compliance baseline.',
      action: can('configure') ? { label: 'Add requirements', href: '#/settings/compliance', primary: true } : null,
    }));
  }
  if (ctx.params.id) return requirementPage(ctx, f, reqs, manage);
  return summaryPage(ctx, f, reqs, manage);
}

/* ── Shared pieces ── */
const siteNameOf = f => k => scope.name(k, f.sites);
const modelOf = d => d.model || d.hardwareModel || '';
const pageOf = d => (fleet.isComputer(d) ? 'computers' : 'mobile');
const byName = (a, b) => String(a.name || '').localeCompare(String(b.name || ''), undefined, { numeric: true });
function sitesText(r, siteName) {
  const sites = Array.isArray(r.sites) ? r.sites : [];
  if (!sites.length) return 'all sites';
  return sites.length > 2 ? `${sites.length} sites` : sites.map(siteName).join(', ');
}
// A figure on top. go: a function that shows those devices in the list below.
function stat(phone, key, label, value, foot, tone, go) {
  const body = [h('span', { class: 'label' }, label), h('span', { class: ['num', tone && `t-${tone}`], style: 'overflow-wrap: anywhere' }, value),
    foot ? h('span', { class: phone ? 'label' : 'sub' }, foot) : null];
  return go
    ? h('button', { type: 'button', class: 'card stat-card', dataset: { stat: key }, onclick: go }, body, h('span', { class: 'go' }, 'Show these devices'))
    : h('div', { class: 'card stat-card', dataset: { stat: key } }, body);
}
// One row per site: of the judged items there, how many pass.
function siteCard(ctx, { id, title, rows, siteName, empty, bad = 'not compliant', good = 'compliant' }) {
  const desktop = ctx.bp === 'desktop';
  const groups = new Map();
  rows.forEach(x => { const k = fleet.siteKey(x.device); const g = groups.get(k) || groups.set(k, { ok: 0, bad: 0 }).get(k); if (x.ok === true) g.ok++; else if (x.ok === false) g.bad++; });
  const list = [...groups].map(([k, g]) => ({ key: k, name: siteName(k), ...g, n: g.ok + g.bad, share: g.ok + g.bad ? g.ok / (g.ok + g.bad) * 100 : 0 }))
    .filter(s => s.n).sort((a, b) => a.share - b.share || b.n - a.n);
  return h('section', { class: 'card card-pad', 'aria-labelledby': id },
    h('h2', { class: 'h2', id, style: 'margin-bottom: 14px' }, title),
    list.length ? h('div', { class: 'ver-list' }, list.map(s => {
      const note = s.bad ? `${fmt(s.bad)} of ${fmt(s.n)} ${bad}` : `All ${fmt(s.n)} ${good}`;
      const text = pct(s.ok, s.n), fill = bar(s.share, { label: `${text} ${good} at ${s.name}`, tone: s.bad ? (s.share < 90 ? 'bad' : 'warn') : 'ok' });
      return h('div', { class: 'ver', dataset: { site: s.key } }, desktop
        ? [h('div', { class: 'ver-top' }, h('span', { class: 'ver-name' }, s.name), h('span', { class: 'label' }, note), h('span', { style: 'min-width: 44px; text-align: right' }, text)), fill]
        : [h('div', { class: 'ver-top' }, h('span', { class: 'ver-name' }, s.name), h('span', text)), fill, h('span', { class: 'label' }, note)]);
    })) : h('div', { class: 'sub' }, empty));
}
/* ── The device list ──────────────────────────────────────────
   One card: a search, filters, status tabs with counts, a table whose columns
   sort (a sort menu on a phone), paging, and a CSV of everything that matches,
   in the order shown.
   cfg: {
     id, title, sub, order: words for the default order ("most requirements missed first"),
     rows:    [{ device, state, … }], already in the default order,
     tabs:    [{ id, label, tone, mixed?, test(row) }], the first is the default,
     filters: [{ id, label, all, options: [{ value, label }], test(row, value, tabId) }],
     statusHead, status(row) → node, statusKey(row) → number: the status column, on a tab that mixes states,
     detailHead, detail(row) → node, detailKey(row), detailType: 'text' | 'num',
     empty(tabId) → text, when nothing is filtered and the tab has no device,
     csv(rows, tab) → { name, kind, header, rows } }
   What the list shows is kept for the page (ctx.keep[id]); showInList() sets
   the tab and filters from outside (a figure on top, a count) and scrolls here. */
const searchOf = d => [d.name, d.serialNumber, d.model, d.hardwareModel, d.user, d.username, d.realName];
const DAY = 86400000;
const SEEN = [['', 'Any time'], ['within', 'Seen in the last'], ['over', 'Not seen in the last']];
const collate = (a, b) => String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
function listState(ctx, id, first) {
  return ctx.keep[id] || (ctx.keep[id] = { tab: first, q: '', page: 0, pick: {}, seen: '', days: 30, sort: null, open: ctx.bp !== 'phone' });
}
function showInList(ctx, id, { tab, pick } = {}) {
  const ui = ctx.keep[id];
  if (!ui) return;
  if (tab) ui.tab = tab;
  if (pick) { ui.pick = { ...pick }; ui.seen = ''; ui.q = ''; }
  ui.page = 0;
  Promise.resolve(ctx.rerender()).then(() => {
    const box = document.getElementById(id);
    if (box) { box.scrollIntoView({ behavior: 'smooth', block: 'start' }); box.focus({ preventScroll: true }); }
  });
}
function deviceList(ctx, cfg) {
  const phone = ctx.bp === 'phone', desktop = ctx.bp === 'desktop', touch = !desktop, siteName = siteNameOf(ctx.f);
  const ui = listState(ctx, cfg.id, cfg.tabs[0].id);
  if (!cfg.tabs.some(t => t.id === ui.tab)) ui.tab = cfg.tabs[0].id;
  const tabOf = () => cfg.tabs.find(t => t.id === ui.tab);
  const showStatus = () => !!tabOf().mixed;
  const osOf = d => { const t = fleet.osLabel(d); return t === '—' ? '' : t; };
  const seenAt = d => fleet.lastSeen(d) || null;

  /* Filters: the page's own, then site, model and OS when the devices differ in them. */
  const filters = [...(cfg.filters || [])];
  const distinct = (get, label) => {
    const n = new Map();
    cfg.rows.forEach(x => { const v = get(x.device); if (v) n.set(v, (n.get(v) || 0) + 1); });
    return [...n].map(([value, c]) => ({ value, label: `${label ? label(value) : value} (${fmt(c)})` }));
  };
  const sites = distinct(d => fleet.siteKey(d), siteName).sort((a, b) => collate(a.label, b.label));
  if (sites.length > 1) filters.push({ id: 'site', label: 'Site', all: 'All sites', options: sites, test: (x, v) => fleet.siteKey(x.device) === v });
  const models = distinct(modelOf).sort((a, b) => collate(a.value, b.value));
  if (models.length > 1) filters.push({ id: 'model', label: 'Model', all: 'All models', options: models, test: (x, v) => modelOf(x.device) === v });
  const systems = distinct(osOf).sort((a, b) => collate(b.value, a.value));
  if (systems.length > 1) filters.push({ id: 'os', label: 'OS version', all: 'All versions', options: systems, test: (x, v) => osOf(x.device) === v });
  filters.forEach(f => { if (ui.pick[f.id] != null && !f.options.some(o => o.value === ui.pick[f.id])) delete ui.pick[f.id]; });

  const seenTest = x => {
    if (!ui.seen) return true;
    const t = seenAt(x.device), cut = Date.now() - ui.days * DAY;
    return ui.seen === 'within' ? !!t && t >= cut : !t || t < cut;
  };
  const filtersOn = () => filters.filter(f => ui.pick[f.id] != null).length + (ui.seen ? 1 : 0);
  const active = () => !!ui.q.trim() || filtersOn() > 0;

  /* Columns, and how each sorts. first: the direction of the first press. */
  const COLS = [
    { id: 'name', label: 'Device', key: x => x.device.name || '', type: 'text' },
    { id: 'status', label: cfg.statusHead, key: cfg.statusKey, type: 'num', first: 'asc', when: showStatus },
    { id: 'detail', label: cfg.detailHead, key: cfg.detailKey, type: cfg.detailType || 'text' },
    { id: 'model', label: 'Model', key: x => modelOf(x.device), type: 'text' },
    { id: 'os', label: 'OS', key: x => osOf(x.device), type: 'text', first: 'desc' },
    { id: 'site', label: 'Site', key: x => siteName(fleet.siteKey(x.device)), type: 'text' },
    { id: 'seen', label: 'Last seen', key: x => seenAt(x.device), type: 'num', first: 'asc', words: ['oldest first', 'newest first'] },
  ];
  const shownCols = () => COLS.filter(c => !c.when || c.when());
  const firstDir = c => c.first || (c.type === 'num' ? 'desc' : 'asc');
  const dirWords = (c, dir) => (c.words ? c.words[dir === 'asc' ? 0 : 1] : c.type === 'num' ? (dir === 'asc' ? 'lowest first' : 'highest first') : (dir === 'asc' ? 'A to Z' : 'Z to A'));
  function sorted(rows) {
    const c = ui.sort && shownCols().find(x => x.id === ui.sort.by);
    if (!c) return rows;
    const sign = ui.sort.dir === 'asc' ? 1 : -1;
    const blank = v => v === null || v === undefined || v === '';
    return rows.map((x, i) => [x, c.key(x), i]).sort((a, b) => {
      if (blank(a[1]) || blank(b[1])) return blank(a[1]) - blank(b[1]) || a[2] - b[2];      // no value: always last
      const d = c.type === 'num' ? a[1] - b[1] : collate(a[1], b[1]);
      return d * sign || a[2] - b[2];
    }).map(x => x[0]);
  }
  // Press a heading: its first direction, then the other, then back to the list's own order.
  function pressSort(c) {
    if (!ui.sort || ui.sort.by !== c.id) ui.sort = { by: c.id, dir: firstDir(c) };
    else if (ui.sort.dir === firstDir(c)) ui.sort.dir = firstDir(c) === 'asc' ? 'desc' : 'asc';
    else ui.sort = null;
    ui.page = 0;
    drawBody();
    body.querySelector(`[data-sort="${c.id}"]`)?.focus();
  }

  // The rows on one tab, searched and filtered (a filter may read the tab: see the requirement filter).
  const onTab = t => {
    const q = ui.q.trim().toLowerCase();
    return cfg.rows.filter(x => t.test(x) && seenTest(x) && filters.every(f => ui.pick[f.id] == null || f.test(x, ui.pick[f.id], t.id))
      && (!q || searchOf(x.device).some(v => String(v || '').toLowerCase().includes(q))));
  };
  const current = () => sorted(onTab(tabOf()));

  /* Tabs */
  const tabsBox = h('div', { class: 'cmp-tabs', role: 'group', 'aria-label': 'Show devices that are' });
  function drawTabs() {
    setChildren(tabsBox, cfg.tabs.map(t => h('button', { type: 'button', class: ['pill', touch && 'pill-touch', `tone-${t.tone || 'none'}`], 'aria-pressed': String(t.id === ui.tab), dataset: { tab: t.id },
      onclick: () => { ui.tab = t.id; ui.page = 0; drawTabs(); drawBody(); tabsBox.querySelector('[aria-pressed="true"]')?.focus(); } },
    h('span', { class: 'dot', 'aria-hidden': 'true' }), t.label, ' ', h('b', fmt(onTab(t).length)))));
  }

  /* Search */
  const searchId = `${cfg.id}-search`;
  const hadFocus = document.activeElement && document.activeElement.id === searchId;
  const search = h('input', { class: ['field', touch && 'btn-touch'], id: searchId, type: 'search', value: ui.q, autocomplete: 'off',
    'aria-label': 'Search these devices', placeholder: 'Search name, serial, model or user',
    oninput: e => { ui.q = e.currentTarget.value; ui.page = 0; changed(); } });
  if (hadFocus) requestAnimationFrame(() => { if (search.isConnected) { search.focus(); search.setSelectionRange(search.value.length, search.value.length); } });

  /* The filter panel */
  const field = (id, label, control) => h('div', { class: 'cmp-field' }, h('label', { class: 'label', for: id }, label), control);
  const selects = filters.map(f => {
    const id = `${cfg.id}-f-${f.id}`;
    return field(id, f.label, h('select', { class: ['field', touch && 'btn-touch'], id, dataset: { filter: f.id },
      onchange: e => { const v = e.currentTarget.value; if (v === '') delete ui.pick[f.id]; else ui.pick[f.id] = v; ui.page = 0; changed(); } },
    h('option', { value: '', selected: ui.pick[f.id] == null }, f.all),
    f.options.map(o => h('option', { value: o.value, selected: ui.pick[f.id] === o.value }, o.label))));
  });
  const daysId = `${cfg.id}-days`;
  const days = h('input', { class: ['field', touch && 'btn-touch'], id: daysId, type: 'number', min: '1', max: '3650', step: '1', inputmode: 'numeric', value: String(ui.days),
    'aria-label': 'Number of days', dataset: { filter: 'days' },
    oninput: e => {
      const n = Number(e.currentTarget.value), ok = Number.isInteger(n) && n >= 1 && n <= 3650;
      e.currentTarget.classList.toggle('is-bad', !ok);
      if (ok) { ui.days = n; ui.page = 0; changed(); }
    } });
  const daysBox = h('span', { class: 'cmp-days' }, days, h('span', { class: 'sub' }, 'days'));
  const seenSel = h('select', { class: ['field', touch && 'btn-touch'], id: `${cfg.id}-f-seen`, dataset: { filter: 'seen' },
    onchange: e => { ui.seen = e.currentTarget.value; daysBox.hidden = !ui.seen; ui.page = 0; changed(); if (ui.seen) days.focus(); } },
  SEEN.map(([v, label]) => h('option', { value: v, selected: ui.seen === v }, label)));
  daysBox.hidden = !ui.seen;
  const seenField = h('div', { class: 'cmp-field cmp-field-seen' }, h('label', { class: 'label', for: `${cfg.id}-f-seen` }, 'Last seen'), h('div', { class: 'cmp-seen' }, seenSel, daysBox));

  // On a phone there are no headings to press, so the sort is a menu here.
  const sortSel = phone ? h('select', { class: 'field btn-touch', id: `${cfg.id}-sort`, dataset: { filter: 'sort' }, onchange: e => {
    const v = e.currentTarget.value;
    ui.sort = v ? { by: v.split('|')[0], dir: v.split('|')[1] } : null; ui.page = 0; drawBody();
  } }) : null;
  function drawSortSel() {
    if (!sortSel) return;
    const now = ui.sort ? `${ui.sort.by}|${ui.sort.dir}` : '';
    setChildren(sortSel, h('option', { value: '', selected: !now }, cfg.order ? `Default: ${cfg.order}` : 'Default order'),
      shownCols().flatMap(c => [firstDir(c), firstDir(c) === 'asc' ? 'desc' : 'asc'].map(dir => {
        const v = `${c.id}|${dir}`;
        return h('option', { value: v, selected: v === now }, `${c.label}: ${dirWords(c, dir)}`);
      })));
  }
  const panel = h('div', { class: 'cmp-panel', id: `${cfg.id}-filters`, role: 'group', 'aria-label': 'Filters' },
    selects, seenField, sortSel ? field(`${cfg.id}-sort`, 'Sort by', sortSel) : null);
  panel.hidden = !ui.open;

  const clearAll = () => {
    ui.q = ''; ui.pick = {}; ui.seen = ''; ui.page = 0;
    search.value = ''; panel.querySelectorAll('select[data-filter]:not([data-filter="sort"])').forEach(sel => { sel.value = ''; });
    daysBox.hidden = true; changed();
  };
  const clearBtn = h('button', { type: 'button', class: 'cmp-clear', dataset: { act: 'clear-filters' }, onclick: clearAll }, 'Clear filters');
  const badge = h('span', { class: 'cmp-badge' });
  const filterBtn = h('button', { type: 'button', class: ['btn', touch && 'btn-touch'], 'aria-expanded': String(ui.open), 'aria-controls': `${cfg.id}-filters`, dataset: { act: 'filters' },
    onclick: e => { ui.open = !ui.open; panel.hidden = !ui.open; e.currentTarget.setAttribute('aria-expanded', String(ui.open)); } },
  filterIcon(), 'Filters', badge);
  function changed() {
    const n = filtersOn();
    badge.textContent = n ? fmt(n) : ''; badge.hidden = !n;
    filterBtn.setAttribute('aria-label', n ? `Filters, ${n} on` : 'Filters');
    clearBtn.hidden = !active();
    drawTabs(); drawBody();
  }

  /* Rows */
  const dash = () => h('span', { class: 'muted' }, '—');
  function head(c) {
    const on = ui.sort && ui.sort.by === c.id;
    return h('th', { scope: 'col', 'aria-sort': on ? (ui.sort.dir === 'asc' ? 'ascending' : 'descending') : null },
      h('button', { type: 'button', class: 'cmp-sort', dataset: { sort: c.id }, title: on ? `Sorted ${dirWords(c, ui.sort.dir)}. Press to ${ui.sort.dir === firstDir(c) ? 'reverse' : 'go back to the default order'}.` : `Sort by ${c.label}`,
        onclick: () => pressSort(c) }, c.label,
      h('span', { class: 'cmp-arrow', 'aria-hidden': 'true' }, on ? (ui.sort.dir === 'asc' ? '↑' : '↓') : '↕')));
  }
  const cell = {
    name: x => h('td', { dataset: { col: 'name' } }, h('a', { class: 'link', style: 'font-weight: 500', href: href(pageOf(x.device), x.device.id) }, x.device.name || '(unnamed)'),
      x.device.serialNumber ? h('div', { class: 'label mono' }, x.device.serialNumber) : null),
    status: x => h('td', { dataset: { col: 'status' } }, cfg.status(x)),
    detail: x => h('td', { dataset: { col: 'detail' } }, cfg.detail(x)),
    model: x => h('td', { dataset: { col: 'model' } }, modelOf(x.device) || dash()),
    os: x => h('td', { dataset: { col: 'os' } }, osOf(x.device) || dash()),
    site: x => h('td', { dataset: { col: 'site' } }, siteName(fleet.siteKey(x.device))),
    seen: x => { const t = seenAt(x.device); return h('td', { dataset: { col: 'seen' } }, t ? fmtDay(t) : dash(), t ? h('div', { class: 'label' }, agoWords(t)) : null); },
  };
  function table(slice) {
    const cols = shownCols();
    return h('div', { class: 'cmp-table' }, h('table', { class: ['tbl', !desktop && 'tight'], style: 'min-width: 820px' },
      h('thead', h('tr', cols.map(head))),
      h('tbody', slice.map(x => h('tr', { dataset: { device: x.device.id } }, cols.map(c => cell[c.id](x)))))));
  }
  function items(slice) {
    return slice.map(x => { const d = x.device, t = seenAt(d); return h('a', { class: 'cmp-item', href: href(pageOf(d), d.id), dataset: { device: d.id } },
      h('div', { class: 'cmp-item-top' }, h('span', { class: 'cmp-item-name' }, d.name || '(unnamed)'), showStatus() ? cfg.status(x) : null),
      cfg.detail(x),
      h('div', { class: 'label', style: 'overflow-wrap: anywhere' }, [modelOf(d), osOf(d), siteName(fleet.siteKey(d)), t ? `seen ${agoWords(t)}` : 'never seen'].filter(Boolean).join(' · '))); });
  }
  function nothing() {
    if (active()) {
      return h('div', { class: 'cmp-none' }, h('div', { style: 'font-weight: 600' }, 'No device matches'),
        h('div', { class: 'sub' }, ui.q.trim() ? 'Check the spelling, or search by serial number or user.' : 'No device on this tab fits these filters.'),
        h('button', { type: 'button', class: ['btn', touch && 'btn-touch'], onclick: clearAll }, 'Clear filters'));
    }
    return h('div', { class: 'cmp-none sub' }, cfg.empty(ui.tab));
  }

  const subLine = h('div', { class: 'sub', style: 'margin-top: 2px' });
  const body = h('div');
  function drawBody() {
    if (ui.sort && !shownCols().some(c => c.id === ui.sort.by)) ui.sort = null;
    const rows = current();
    ui.page = Math.min(Math.max(0, ui.page), Math.max(0, Math.ceil(rows.length / PER_PAGE) - 1));
    const slice = rows.slice(ui.page * PER_PAGE, ui.page * PER_PAGE + PER_PAGE);
    const c = ui.sort && COLS.find(x => x.id === ui.sort.by);
    const order = c ? `sorted by ${c.label.toLowerCase()}, ${dirWords(c, ui.sort.dir)}` : cfg.order;
    setChildren(subLine, [cfg.sub, order].filter(Boolean).join(' · '));
    subLine.hidden = !subLine.textContent;
    drawSortSel();
    setChildren(body, slice.length ? (phone ? items(slice) : table(slice)) : nothing(),
      rows.length ? pagerBar({ page: ui.page, per: PER_PAGE, total: rows.length, noun: ['device', 'devices'], touch: phone,
        move: by => { ui.page += by; drawBody(); if (box.getBoundingClientRect().top < 0) box.scrollIntoView({ block: 'start' }); } }) : null);
  }

  const csvBtn = h('button', { type: 'button', class: ['btn', touch && 'btn-touch'], dataset: { act: 'csv' }, title: 'Download every device that matches, on all pages, in this order',
    onclick: () => { const rows = current(); if (rows.length) downloadCsv(cfg.csv(rows, ui.tab)); } }, icon('download', 16), phone ? 'CSV' : 'Export CSV');
  const box = h('section', { class: 'card', id: cfg.id, tabindex: '-1', 'aria-labelledby': `${cfg.id}-h`, dataset: { part: cfg.id }, style: 'outline: none' },
    h('div', { style: `display: flex; flex-wrap: wrap; align-items: center; gap: 10px; padding: ${phone ? '16px 16px 12px' : '18px 20px 12px'}` },
      h('div', { style: 'flex: 1 1 200px; min-width: 0' }, h('h2', { class: 'h2', id: `${cfg.id}-h` }, cfg.title), subLine),
      csvBtn),
    h('div', { class: 'cmp-tools' }, h('div', { class: 'cmp-search' }, icon('search', 16, 2), search), filterBtn, clearBtn),
    panel, tabsBox, body);
  changed();
  return box;
}
function filterIcon() {
  return h('svg', { viewBox: '0 0 24 24', width: 16, height: 16, fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'aria-hidden': 'true' },
    h('path', { d: 'M4 6h16 M7 12h10 M10 18h4' }));
}
// "today", "3 days ago", "5 weeks ago"
function agoWords(t) {
  const d = Math.floor((Date.now() - t) / DAY);
  if (d <= 0) return 'today';
  if (d === 1) return 'yesterday';
  if (d < 14) return `${d} days ago`;
  if (d < 60) return `${Math.floor(d / 7)} weeks ago`;
  return `${Math.floor(d / 30)} months ago`;
}
// "3 devices can't be judged: Extension attributes were not read from Jamf Pro (3)"
function unknownNote(list, noun = 'device') {
  if (!list.length) return null;
  const why = new Map();
  list.forEach(x => why.set(x.reason, (why.get(x.reason) || 0) + 1));
  return h('div', { class: 'banner', role: 'note', dataset: { part: 'unknown' } }, h('span', { style: 'flex: 1 1 260px' },
    `${count(list.length, noun)} can't be judged from the stored inventory: ${[...why].map(([w, n]) => `${w[0].toLowerCase()}${w.slice(1)} (${fmt(n)})`).join('; ')}. `,
    "They aren't counted in the shares. Check the API role's privileges, then refresh."));
}

/* ── #/compliance ── */
function summaryPage(ctx, f, reqs, manage) {
  const phone = ctx.bp === 'phone', desktop = ctx.bp === 'desktop', ui = ctx.keep, siteName = siteNameOf(f);
  ctx.f = f;
  const has = p => reqs.some(r => fleet.reqPlatform(r) === p);
  const both = has('mac') && has('mobile');
  const asked = String(ctx.query.platform || '');
  if (asked && PLATFORMS.some(([k]) => k === asked) && asked !== ui.askedPlatform) { ui.platform = asked; ui.askedPlatform = asked; }
  const platform = both ? (ui.platform || 'all') : (has('mac') ? 'mac' : 'mobile');
  const C = scope.computers(f.computers), M = scope.mobile(f.mobile);
  const shown = reqs.filter(r => platform === 'all' || fleet.reqPlatform(r) === platform);
  const rows = fleet.complianceRows(shown, C, M, platform);
  const n = fleet.complianceCounts(rows);
  const stats = shown.map(r => fleet.reqStats(r, fleet.reqDevices(r, C, M)));
  const unknown = rows.filter(x => x.state === 'unknown');
  // Not compliant first (most requirements missed first), then can't be judged, then compliant; by name within.
  const order = { failing: 0, unknown: 1, compliant: 2 };
  const listed = [...rows].sort((a, b) => order[a.state] - order[b.state] || b.failed.length - a.failed.length || byName(a.device, b.device));

  // ?status=failing|unknown|compliant|all and ?req=<id> open the list that way (links from elsewhere).
  const LIST = 'devices';
  listState(ctx, LIST, 'failing');
  const askedList = `${ctx.query.status || ''}|${ctx.query.req || ''}`;
  if (askedList !== '|' && askedList !== ui.askedList) {
    ui.askedList = askedList;
    if (['failing', 'unknown', 'compliant', 'all'].includes(ctx.query.status)) ui[LIST].tab = ctx.query.status;
    if (ctx.query.req && shown.some(r => r.id === ctx.query.req)) ui[LIST].pick = { req: ctx.query.req };
  }
  const go = (tab, pick) => () => showInList(ctx, LIST, { tab, pick });

  ctx.setHeader({
    title: 'Compliance',
    sub: phone ? '' : 'Apps, profiles and settings every device must have, checked against the inventory from the last refresh.',
    refresh: true,
    actions: phone ? null : h('a', { class: 'btn', href: href('reports', { type: 'compliance' }) }, icon('download', 16), 'Compliance report'),
  });
  clearPageHead();

  const pills = both ? h('div', { role: 'group', 'aria-label': 'Devices', class: 'pills', dataset: { part: 'platform' }, style: 'flex-wrap: wrap; gap: 8px' },
    PLATFORMS.map(([k, label]) => h('button', { type: 'button', class: ['pill', !desktop && 'pill-touch'], 'aria-pressed': String(k === platform),
      onclick: () => { ui.platform = k; ctx.rerender(); } }, label))) : null;
  const pickRow = pills || manage ? h('div', { style: 'display: flex; flex-wrap: wrap; align-items: center; gap: 12px' }, pills, h('span', { style: 'flex-grow: 1' }), manage) : null;

  const devNoun = platform === 'mac' ? 'Mac' : platform === 'mobile' ? 'device' : 'device';
  const cards = h('section', { class: 'grid-cards', 'aria-label': 'Compliance at a glance' },
    stat(phone, 'compliant', 'Compliant', pct(n.compliant, n.judged), n.judged ? `${fmt(n.compliant)} of ${fmt(n.judged)} managed ${plural(n.judged, devNoun)}` : 'No device to judge yet', n.judged && n.compliant < n.judged ? null : 'ok',
      n.compliant ? go('compliant', {}) : null),
    stat(phone, 'failing', 'Not compliant', fmt(n.failing), n.failing ? 'Missing one or more requirements' : 'Every device meets its requirements', n.failing ? 'bad' : null,
      n.failing ? go('failing', {}) : null),
    stat(phone, 'unknown', "Can't be judged", fmt(n.unknown), n.unknown ? 'The inventory does not say' : 'Every device could be checked', null,
      n.unknown ? go('unknown', {}) : null),
    stat(phone, 'requirements', 'Requirements', fmt(shown.length), both && platform === 'all'
      ? `${fmt(reqs.filter(r => fleet.reqPlatform(r) === 'mac').length)} for Macs · ${fmt(reqs.filter(r => fleet.reqPlatform(r) === 'mobile').length)} for iPhone and iPad`
      : platformWord(platform)));

  /* ── The requirements ── */
  const reqTable = h('section', { class: 'card', 'aria-labelledby': 'h-reqs', dataset: { part: 'requirements' } },
    h('div', { style: phone ? 'padding: 16px 16px 10px' : 'padding: 18px 20px 6px' }, h('h2', { class: 'h2', id: 'h-reqs' }, 'Requirements'),
      h('div', { class: 'sub', style: 'margin-top: 2px' }, 'Lowest share met first. Open one for its details, or press a Not met count to list those devices.')),
    (() => {
      const sorted = [...stats].sort((a, b) => (a.judged ? a.met / a.judged : 2) - (b.judged ? b.met / b.judged : 2) || a.name.localeCompare(b.name));
      if (phone) {
        return sorted.map(s => h('a', { class: 'detail-rowlink', href: href('compliance', s.id), dataset: { req: s.id } },
          h('div', { class: 'row-main' }, h('div', { style: 'font-weight: 600; overflow-wrap: anywhere' }, s.name),
            h('div', { class: 'label', style: 'overflow-wrap: anywhere' }, `${platformWord(s.platform)} · ${s.describe}`),
            h('div', { class: 'label' }, s.judged ? `${fmt(s.met)} of ${fmt(s.judged)} met${s.unknown.length ? ` · ${fmt(s.unknown.length)} can't be judged` : ''}` : 'No device to judge')),
          s.failed.length ? chip(`${fmt(s.failed.length)} not met`, 'bad') : (s.judged ? chip('All met', 'ok') : chip('—'))));
      }
      return h('div', { class: 'scroll-x' }, h('table', { class: ['tbl', !desktop && 'tight'], style: 'min-width: 680px' },
        h('thead', h('tr', h('th', { scope: 'col' }, 'Requirement'), h('th', { scope: 'col' }, 'On'), h('th', { scope: 'col', style: 'width: 28%' }, 'Met'), h('th', { scope: 'col', class: 'r' }, 'Not met'), h('th', { scope: 'col', class: 'r' }, "Can't judge"))),
        h('tbody', sorted.map(s => h('tr', { dataset: { req: s.id } },
          h('td', h('a', { class: 'link detail-name', href: href('compliance', s.id) }, s.name), h('div', { class: 'label', style: 'overflow-wrap: anywhere' }, s.describe)),
          h('td', { style: 'white-space: nowrap' }, platformWord(s.platform), h('div', { class: 'label' }, sitesText(s, siteName))),
          h('td', s.judged ? [bar(s.met / s.judged * 100, { label: `${pct(s.met, s.judged)} met`, tone: s.failed.length ? 'bad' : 'ok' }), h('div', { class: 'label', style: 'margin-top: 4px' }, `${pct(s.met, s.judged)} · ${fmt(s.met)} of ${fmt(s.judged)}`)] : h('span', { class: 'muted' }, 'No device to judge')),
          h('td', { class: ['r', s.failed.length && 't-bad'] }, s.failed.length
            ? h('button', { type: 'button', class: 'cmp-count', dataset: { act: 'show-failing' }, title: `Show the devices that don't meet ${s.name}`, 'aria-label': `${fmt(s.failed.length)} not met: show these devices`,
              onclick: go('failing', { req: s.id }) }, fmt(s.failed.length))
            : fmt(0)),
          h('td', { class: 'r' }, fmt(s.unknown.length)))))));
    })());

  const bySite = siteCard(ctx, { id: 'h-site', title: 'Compliant devices by site', siteName, empty: 'No device to judge in this selection.',
    rows: rows.map(x => ({ device: x.device, ok: x.state === 'compliant' ? true : x.state === 'failing' ? false : null })) });

  const reqWords = x => x.failed.map(r => r.req.name).join(', ');
  const STATUS = { failing: ['Not compliant', 'bad'], unknown: ["Can't be judged", ''], compliant: ['Compliant', 'ok'] };
  const list = deviceList(ctx, {
    id: LIST, title: 'Devices',
    sub: n.failing ? `${count(n.failing, 'device')} not compliant` : (n.devices ? 'Every device that could be judged meets all of its requirements' : null),
    order: 'most requirements missed first',
    rows: listed,
    tabs: [
      { id: 'failing', label: 'Not compliant', tone: 'bad', test: x => x.state === 'failing' },
      { id: 'unknown', label: "Can't be judged", test: x => x.state === 'unknown' },
      { id: 'compliant', label: 'Compliant', tone: 'ok', test: x => x.state === 'compliant' },
      { id: 'all', label: 'All', mixed: true, test: () => true },
    ],
    filters: [{
      id: 'req', label: 'Requirement', all: 'Any requirement',
      options: shown.map(r => ({ value: r.id, label: r.name })),
      // Not compliant: devices that miss this one. Can't be judged: devices where this one can't be. Otherwise: devices it applies to.
      test: (x, id, tab) => x.results.some(r => r.req.id === id && (tab === 'failing' ? r.state === 'failed' : tab === 'unknown' ? r.state === 'unknown' : true)),
    }],
    statusHead: 'Status', status: x => chip(...STATUS[x.state]), statusKey: x => order[x.state],
    detailHead: 'Requirements not met', detailType: 'num', detailKey: x => x.failed.length,
    detail: x => {
      const pick = ui[LIST].pick.req;
      if (x.state === 'failing') {
        return h('div', { class: 'cmp-chips' }, x.failed.map(r => h('span', { class: ['chip', 'st-bad'], title: `${r.req.name}: ${r.reason}`, style: pick && pick !== r.req.id ? 'opacity: .55' : null }, r.req.name)));
      }
      if (x.state === 'unknown') {
        const u = x.results.filter(r => r.state === 'unknown');
        return h('div', { class: 'label', style: 'overflow-wrap: anywhere' }, `Can't judge ${u.map(r => r.req.name).join(', ')}: ${u[0].reason[0].toLowerCase()}${u[0].reason.slice(1)}`);
      }
      return h('span', { class: 'label t-ok' }, `All ${fmt(x.results.length)} met`);
    },
    empty: tab => (!n.devices ? 'No managed device in this selection has a requirement.'
      : tab === 'failing' ? 'Every device that could be judged meets all of its requirements.'
        : tab === 'unknown' ? 'Every device could be checked.' : 'No device meets all of its requirements yet.'),
    csv: (out, tab) => ({
      name: `compliance-${platform}-${tab === 'failing' ? 'not-compliant' : tab === 'unknown' ? 'cannot-judge' : tab}`, kind: 'compliance-csv',
      header: ['Device', 'Serial number', 'Platform', 'Status', 'Requirements not met', 'Why', 'Model', 'OS', 'Site', 'Last seen'],
      rows: out.map(x => [x.device.name || '', x.device.serialNumber || '', x.platform === 'mac' ? 'Mac' : 'iPhone or iPad', STATUS[x.state][0], reqWords(x),
        (x.state === 'unknown' ? x.results.filter(r => r.state === 'unknown') : x.failed).map(r => `${r.req.name}: ${r.reason}`).join('; '),
        modelOf(x.device), fleet.osLabel(x.device), siteName(fleet.siteKey(x.device)),
        fleet.lastSeen(x.device) ? new Date(fleet.lastSeen(x.device)).toISOString().slice(0, 10) : '']),
    }),
  });

  return h('div', { class: 'stack', dataset: { page: 'compliance', platform } },
    fleetBanners(f, ctx, platform === 'mac' ? ['computers'] : platform === 'mobile' ? ['mobile'] : ['computers', 'mobile']),
    pickRow,
    cards,
    unknownNote(unknown.flatMap(x => x.results.filter(r => r.state === 'unknown').slice(0, 1))),
    list,
    reqTable,
    bySite);
}

/* ── #/compliance/:id ── */
function requirementPage(ctx, f, reqs, manage) {
  const phone = ctx.bp === 'phone', desktop = ctx.bp === 'desktop', siteName = siteNameOf(f);
  ctx.f = f;
  const r = reqs.find(x => x.id === ctx.params.id);
  const picker = h('div', { role: 'group', 'aria-label': 'Requirements', class: 'pills', dataset: { part: 'picker' },
    style: phone ? 'overflow-x: auto; margin: 0 -16px; padding: 2px 16px 6px; gap: 8px' : 'flex-wrap: wrap; gap: 8px' },
  reqs.map(x => h('button', { type: 'button', class: ['pill', !desktop && 'pill-touch'], style: 'flex: none', 'aria-pressed': String(x === r),
    onclick: () => ctx.navigate(href('compliance', x.id)) }, x.name)));
  const pickRow = phone ? [picker, manage ? h('div', manage) : null]
    : h('div', { style: 'display: flex; flex-wrap: wrap; align-items: center; gap: 12px' }, picker, h('span', { style: 'flex-grow: 1' }), manage);
  if (!r) {
    clearPageHead();
    ctx.setHeader({ title: 'Compliance', sub: '', refresh: true, actions: null });
    return h('div', { class: 'stack', dataset: { page: 'compliance' } }, pickRow, emptyState({
      title: 'This requirement no longer exists',
      text: `No compliance requirement has the address ${ctx.params.id}${scope.limit() ? ', or it does not apply at your sites' : ''}.`,
      action: { label: 'View all requirements', href: '#/compliance', primary: true },
    }));
  }
  const mac = fleet.reqPlatform(r) === 'mac';
  const all = mac ? f.computers : f.mobile, list = seenOnly(ctx, scope.devices(all));
  const s = fleet.reqStats(r, list);
  const offSite = state.site !== 'all' && s.sites && !s.sites.includes(state.site);
  const about = `${mac ? 'Macs' : 'iPhone and iPad'} · ${s.kindWord} · at ${sitesText(r, siteName)}`;
  ctx.setHeader({
    title: phone ? 'Compliance' : r.name, sub: phone ? '' : `${s.describe} · ${about}`, refresh: true,
    actions: phone ? null : h('a', { class: 'btn', href: href('reports', { type: 'compliance' }) }, icon('download', 16), 'Compliance report'),
  });
  pageHead(ctx, { crumbs: [{ label: 'Insights', href: '#/insights' }, { label: 'Compliance', href: '#/compliance' }, { label: r.name }] });
  const nameBlock = phone ? h('div', h('div', { style: 'font-size: 18px; font-weight: 600; overflow-wrap: anywhere' }, r.name),
    h('div', { class: 'sub', style: 'margin-top: 2px; overflow-wrap: anywhere' }, s.describe), h('div', { class: 'label', style: 'margin-top: 2px' }, about)) : null;
  const noun = mac ? 'Mac' : 'device';
  const LIST = `devices-${r.id}`, ui = ctx.keep;
  listState(ctx, LIST, 'failed');
  const asked = String(ctx.query.status || '');
  if (asked && asked !== ui.askedStatus) { ui.askedStatus = asked; if (['failed', 'unknown', 'met', 'all'].includes(asked)) ui[LIST].tab = asked; }
  const go = (tab, pick) => () => showInList(ctx, LIST, { tab, pick });
  const cards = h('section', { class: 'grid-cards', 'aria-label': `${r.name} at a glance` },
    stat(phone, 'met', 'Met', pct(s.met, s.judged), s.judged ? `${fmt(s.met)} of ${fmt(s.judged)} ${plural(s.judged, noun)}` : 'No device to judge', s.judged && !s.failed.length ? 'ok' : null,
      s.met ? go('met', {}) : null),
    stat(phone, 'failed', 'Not met', fmt(s.failed.length), s.failed.length ? 'Devices missing it' : 'None', s.failed.length ? 'bad' : null,
      s.failed.length ? go('failed', {}) : null),
    stat(phone, 'unknown', "Can't be judged", fmt(s.unknown.length), s.unknown.length ? 'The inventory does not say' : 'Every device could be checked', null,
      s.unknown.length ? go('unknown', {}) : null),
    stat(phone, 'applies', 'Applies to', fmt(s.applies), `Managed ${plural(s.applies, noun)} at ${sitesText(r, siteName)}`));

  // Why devices fail, most common first. Each line lists those devices below.
  const whyOf = x => x.why || x.reason;
  const why = new Map();
  s.failed.forEach(x => why.set(whyOf(x), (why.get(whyOf(x)) || 0) + 1));
  const pickedWhy = ui[LIST].tab === 'failed' ? ui[LIST].pick.why : null;
  const reasons = h('section', { class: 'card card-pad', 'aria-labelledby': 'h-why' },
    h('h2', { class: 'h2', id: 'h-why' }, 'Why devices fail it'),
    s.failed.length ? h('div', { class: 'sub', style: 'margin: 2px 0 14px' }, 'Press a reason to list those devices.') : h('div', { style: 'height: 12px' }),
    s.failed.length ? h('div', { class: 'ver-list' }, [...why].sort((a, b) => b[1] - a[1]).map(([text, n]) => h('button', { type: 'button', class: 'ver', 'aria-pressed': String(pickedWhy === text),
      title: 'Show these devices', dataset: { why: text }, onclick: go('failed', { why: text }) },
      h('div', { class: 'ver-top' }, h('span', { class: 'ver-name', style: 'overflow-wrap: anywhere' }, text), h('span', { style: 'white-space: nowrap' }, `${fmt(n)} · ${pct(n, s.failed.length)}`)),
      bar(n / s.failed.length * 100, { label: `${fmt(n)} ${plural(n, 'device')}: ${text}`, tone: 'bad' }))))
      : h('div', { class: 'sub' }, offSite ? `${r.name} doesn't apply at ${siteName(state.site)}.` : (s.judged ? 'Every device it applies to meets it.' : 'No device to judge in this selection.')));
  const bySite = siteCard(ctx, { id: 'h-site', title: 'Met, by site', siteName, bad: 'not met', good: 'met', empty: offSite ? `${r.name} doesn't apply at ${siteName(state.site)}.` : 'No device to judge in this selection.',
    rows: s.rows.map(x => ({ device: x.device, ok: x.state === 'met' ? true : x.state === 'failed' ? false : null })) });

  const order = { failed: 0, unknown: 1, met: 2 };
  const listed = [...s.rows].sort((a, b) => order[a.state] - order[b.state] || siteName(fleet.siteKey(a.device)).localeCompare(siteName(fleet.siteKey(b.device))) || byName(a.device, b.device));
  const reasons2 = [...new Set(s.rows.filter(x => x.state !== 'met').map(whyOf))].sort();
  const list2 = deviceList(ctx, {
    id: LIST, title: 'Devices',
    sub: offSite ? null : (s.failed.length ? `${count(s.failed.length, 'device')} ${s.failed.length === 1 ? "doesn't" : "don't"} meet it` : null),
    order: 'by site, then name',
    rows: listed,
    tabs: [
      { id: 'failed', label: 'Not met', tone: 'bad', test: x => x.state === 'failed' },
      { id: 'unknown', label: "Can't be judged", test: x => x.state === 'unknown' },
      { id: 'met', label: 'Met', tone: 'ok', test: x => x.state === 'met' },
      { id: 'all', label: 'All', mixed: true, test: () => true },
    ],
    filters: reasons2.length > 1 ? [{ id: 'why', label: 'Reason', all: 'Any reason', options: reasons2.map(w => ({ value: w, label: w })), test: (x, w) => whyOf(x) === w }] : [],
    statusHead: 'Status', status: x => chip(...STATE_CHIPS[x.state]), statusKey: x => order[x.state],
    detailHead: 'Result', detailKey: x => x.reason,
    detail: x => h('span', { class: x.state === 'failed' ? 't-bad' : 'label', style: 'overflow-wrap: anywhere' }, x.reason),
    empty: tab => (offSite ? `${r.name} doesn't apply at ${siteName(state.site)}.`
      : tab === 'failed' ? 'Every device it applies to meets it.' : tab === 'unknown' ? 'Every device could be checked.' : 'No device meets it yet.'),
    csv: (out, tab) => ({
      name: `compliance-${r.id}-${tab === 'failed' ? 'not-met' : tab === 'unknown' ? 'cannot-judge' : tab}`, kind: 'compliance-csv',
      header: ['Device', 'Serial number', 'Requirement', 'Status', 'Result', 'Model', 'OS', 'Site', 'Last seen'],
      rows: out.map(x => [x.device.name || '', x.device.serialNumber || '', r.name, STATE_CHIPS[x.state][0], x.reason, modelOf(x.device), fleet.osLabel(x.device), siteName(fleet.siteKey(x.device)),
        fleet.lastSeen(x.device) ? new Date(fleet.lastSeen(x.device)).toISOString().slice(0, 10) : '']),
    }),
  });

  return h('div', { class: 'stack', dataset: { page: 'compliance', req: r.id } },
    seenNote(ctx, { phone }), fleetBanners(f, ctx, [mac ? 'computers' : 'mobile']),
    reqs.length > 1 ? pickRow : (manage ? h('div', manage) : null),
    nameBlock,
    cards,
    unknownNote(s.unknown),
    list2,
    phone ? [reasons, bySite] : h('div', { class: 'grid-2', style: 'align-items: start' }, reasons, bySite));
}

/** The compliance card on a device page: each requirement that applies to the
    device, from the stored inventory. null when none applies. */
export function complianceCard(record, { phone } = {}) {
  const reqs = settings.requirements();
  if (!record || !reqs.length) return null;
  const c = fleet.deviceCompliance(record, reqs);
  if (!c.results.length) return null;
  const managed = fleet.isComputer(record) ? record.mdmManaged : record.managed;
  const head = { compliant: ['Compliant', 'ok'], failing: ['Not compliant', 'bad'], unknown: ["Can't be judged", ''] }[c.state];
  return h('section', { class: 'card', 'aria-labelledby': 'h-compliance', dataset: { part: 'compliance' } },
    h('div', { style: `display: flex; flex-wrap: wrap; align-items: center; gap: 10px; padding: ${phone ? '16px 16px 10px' : '18px 20px 6px'}` },
      h('div', { style: 'flex: 1 1 200px; min-width: 0' }, h('h2', { class: 'h2', id: 'h-compliance' }, 'Compliance'),
        h('div', { class: 'label', style: 'margin-top: 2px' }, managed ? 'From the inventory stored at the last refresh' : 'Not managed, so not counted on the Compliance page')),
      chip(head[0], head[1])),
    c.results.map(x => h('a', { class: 'detail-rowlink', href: href('compliance', x.req.id), dataset: { req: x.req.id } },
      h('div', { class: 'row-main' }, h('div', { style: 'font-weight: 500; overflow-wrap: anywhere' }, x.req.name),
        h('div', { class: 'label', style: 'overflow-wrap: anywhere' }, x.reason)),
      chip(...STATE_CHIPS[x.state]))));
}
