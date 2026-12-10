/* Shared by the administration and personal pages (settings, access history,
   profile, your access history): a little CSS, form pieces, how a moment and a
   list of sites are written, and the access-history list both history pages
   draw. Nothing here decides who may do what: that is can() and the server. */
import { h, chip, setChildren, errorState, busy } from '../ui.js';
import { api } from '../api.js';
import { user } from '../state.js';
import { fmt, fmtTime, fmtDay } from '../format.js';
import { scope } from '../data.js';

/* ── CSS these pages need beyond theme.css (tokens only, no colours) ── */
const CSS = `
.mdm .admin-card { padding: 20px 24px 24px; display: flex; flex-direction: column; gap: 18px; min-width: 0; }
.mdm .admin-head { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; padding: 20px 24px 14px; }
.mdm .admin-head > :first-child { flex: 1 1 280px; min-width: 0; }
.mdm .admin-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(240px, 100%), 1fr)); gap: 16px; }
.mdm .admin-grid > *, .mdm .admin-pair > * { min-width: 0; }
.mdm .admin-pair { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; }
.mdm .admin-inline { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
.mdm .admin-check { display: flex; align-items: center; gap: 10px; min-height: 28px; cursor: pointer; }
.mdm .admin-check input { width: 16px; height: 16px; margin: 0; flex: none; accent-color: var(--accent); }
.mdm .admin-check:has(input:disabled) { cursor: not-allowed; }
.mdm .admin-sites { display: flex; flex-direction: column; gap: 2px; max-height: 232px; overflow-y: auto; padding: 8px 12px; border: var(--bw) solid var(--border-strong); border-radius: 8px; margin: 0; min-width: 0; }
.mdm .admin-roles { border: 0; padding: 0; margin: 0; display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.mdm .admin-roles legend, .mdm .admin-sites-set legend { padding: 0; }
.mdm .admin-sites-set { border: 0; padding: 0; margin: 0; min-width: 0; }
.mdm .admin-row { display: flex; align-items: center; gap: 10px; width: 100%; min-height: 44px; padding: 12px 24px; border: 0; border-top: 1px solid var(--border); background: none; color: inherit; font: inherit; text-align: left; }
.mdm button.admin-row { cursor: pointer; }
.mdm button.admin-row:hover { background: var(--surface-2); }
.mdm .admin-entry { display: flex; flex-direction: column; gap: 6px; padding: 12px 16px; border-bottom: 1px solid var(--border); overflow-wrap: anywhere; }
.mdm .admin-filters { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 12px; padding: 16px 20px; }
.mdm .admin-filters .label { display: block; margin-bottom: 6px; }
.mdm .admin-foot { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; padding: 12px 20px; border-top: var(--bw) solid var(--border); }
.mdm .admin-bad { color: var(--bad); }
.mdm .admin-ro { background: var(--accent-soft); color: var(--accent-text); }
.mdm .admin-sec { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; padding-top: 16px; border-top: var(--bw) solid var(--border); }
.mdm .admin-sec > :first-child { flex: 1 1 260px; min-width: 0; }
.mdm .admin-who { display: flex; align-items: center; gap: 12px; }
.mdm .admin-avatar { width: 44px; height: 44px; font-size: 16px; }
.mdm .admin-list { margin: 0; padding: 0 0 0 18px; display: flex; flex-direction: column; gap: 4px; }
.mdm .admin-wrap { overflow-wrap: anywhere; }
.mdm .admin-slot:empty { display: none; }
.mdm .admin-acct { padding: 24px; display: flex; flex-wrap: wrap; align-items: center; gap: 20px; }
.mdm .admin-avatar-lg { width: 64px; height: 64px; font-size: 22px; }
.mdm .admin-schemes { display: grid; grid-template-columns: repeat(auto-fit, minmax(230px, 1fr)); gap: 12px; }
.mdm .set-layout { display: flex; align-items: flex-start; gap: 24px; min-width: 0; }
.mdm .set-nav { flex: 0 0 236px; box-sizing: border-box; position: sticky; top: 16px; display: flex; flex-direction: column; gap: 16px; padding: 16px 12px; }
.mdm .set-main { flex: 1 1 0; min-width: 0; }
.mdm .set-group { display: flex; flex-direction: column; gap: 2px; }
.mdm .set-group-h { padding: 0 10px 4px; font-size: 12px; font-weight: 600; letter-spacing: 0.04em; text-transform: uppercase; color: var(--text-3); }
.mdm .set-item { display: flex; align-items: center; gap: 8px; min-height: 36px; padding: 6px 10px; border-radius: 8px; color: var(--text); text-decoration: none; font-weight: 500; }
.mdm .set-item > :first-child { flex: 1 1 auto; min-width: 0; }
.mdm .set-item:hover { background: var(--surface-2); color: var(--text); }
.mdm .set-item[aria-current="page"] { background: var(--accent-soft); color: var(--accent-text); }
.mdm .set-state { font-size: 12px; font-weight: 500; color: var(--text-3); }
.mdm .set-item[aria-current="page"] .set-state { color: inherit; }
.mdm .set-state.ok { color: var(--ok); }
.mdm .set-state.warn { color: var(--warn); }
.mdm .set-back { display: inline-flex; align-items: center; gap: 4px; align-self: flex-start; min-height: 44px; }
.mdm .tbl .admin-first { padding-left: 24px; }
.mdm .tbl .admin-last { padding-right: 24px; }
@media (max-width: 1023.98px) {
  .mdm .set-nav { flex-basis: 204px; padding: 12px 8px; }
  .mdm .admin-row { padding-left: 20px; padding-right: 20px; }
}
@media (max-width: 599.98px) {
  .mdm .set-nav { position: static; padding: 12px; }
  .mdm .set-item { min-height: 48px; padding: 10px 12px; }
  .mdm .admin-card { padding: 16px; gap: 14px; }
  .mdm .admin-head { padding: 16px 16px 12px; }
  .mdm .admin-pair { grid-template-columns: minmax(0, 1fr); }
  .mdm .admin-check { min-height: 44px; gap: 12px; }
  .mdm .admin-check input { width: 20px; height: 20px; }
  .mdm .admin-row { padding: 12px 16px; }
  .mdm .admin-foot { padding: 12px 16px; }
  .mdm .admin-filters { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; padding: 0; }
  .mdm .admin-filters .admin-wide { grid-column: 1 / -1; }
  .mdm .admin-acct { padding: 16px; flex-direction: column; align-items: stretch; gap: 14px; }
  .mdm .admin-avatar-lg { width: 52px; height: 52px; font-size: 18px; }
  .mdm .admin-schemes { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
  .mdm .admin-schemes .scheme-opt { padding: 12px; }
  .mdm .admin-touch { font-size: 16px; }
}`;
/** Adds the CSS above to the page, once. */
export function useAdminCss() {
  if (document.getElementById('admin-pages-css')) return;
  document.head.append(h('style', { id: 'admin-pages-css' }, CSS));
}

/* ── Form pieces ───────────────────────────────────────────────── */
let seq = 0;
export const nextId = prefix => `${prefix}-${++seq}`;
/** A labelled input. field({ label, help, type, value, mono, touch, ...attributes }) → { el, input, help }
    `touch` gives the 44 px height the phone layout uses. */
export function field({ label, help, type = 'text', value, mono, touch, id = nextId('f'), tag = 'input', children, ...attrs }) {
  const helpEl = help === undefined ? null : h('div', { class: 'field-help', id: `${id}-help` }, help);
  const input = h(tag, { id, class: ['field', mono && 'mono', touch && 'btn-touch admin-touch'], type: tag === 'input' ? type : null,
    value: tag === 'input' && value !== undefined && value !== null ? String(value) : null,
    'aria-describedby': helpEl ? `${id}-help` : null, ...attrs }, children || null);
  return { input, help: helpEl, el: h('div', h('label', { class: 'field-label', for: id }, label), input, helpEl) };
}
/** A tick box with its words. */
export function checkbox(label, { checked, disabled, onchange, value } = {}) {
  const input = h('input', { type: 'checkbox', checked: !!checked, disabled: !!disabled, value: value ?? null, onchange });
  input.checked = !!checked;
  return { input, el: h('label', { class: 'admin-check' }, input, h('span', { class: 'admin-wrap' }, label)) };
}

/** A Copy button for `text`. When the clipboard is not available the text in `input` (if any) is selected to copy by hand. */
export function copyButton(text, input, label = 'Copy') {
  const btn = h('button', { type: 'button', class: 'btn', onclick: async () => {
    try { await navigator.clipboard.writeText(text); } catch { input?.select(); try { document.execCommand('copy'); } catch { /* the text stays selected to copy by hand */ } }
    btn.textContent = 'Copied';
    setTimeout(() => { btn.textContent = label; }, 2000);
  } }, label);
  return btn;
}

/* ── Words ─────────────────────────────────────────────────────── */
const DAY = 24 * 60 * 60 * 1000;
/** "Today, 9:14 AM" · "Yesterday, 2:40 PM" · "Nov 23, 5:30 PM" (the year when it is not this one).
    dateOnly: older days are written as the date alone. */
export function whenText(v, { dateOnly = false } = {}) {
  if (v === null || v === undefined || v === '') return '';
  const d = new Date(v), now = new Date();
  if (isNaN(d)) return '';
  const day = x => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const back = Math.round((day(now) - day(d)) / DAY);
  if (back === 0) return `Today, ${fmtTime(d)}`;
  if (back === 1) return `Yesterday, ${fmtTime(d)}`;
  if (dateOnly) return fmtDay(d);
  const opts = { month: 'short', day: 'numeric' };
  if (d.getFullYear() !== now.getFullYear()) opts.year = 'numeric';
  return `${d.toLocaleDateString([], opts)}, ${fmtTime(d)}`;
}
/** A site limit in words: null → "All sites"; otherwise the names, or "5 sites" past three. */
export function sitesText(sites, names) {
  if (!Array.isArray(sites)) return 'All sites';
  const list = sites.map(k => scope.name(String(k), names)).sort((a, b) => a.localeCompare(b));
  return list.length > 3 ? `${list.length} sites` : list.join(', ');
}
/** "A, B and C" */
export function listText(items) {
  if (items.length < 2) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}
export const aOrAn = word => (/^[aeiou]/i.test(word) ? 'an' : 'a');

/* ── Access history ────────────────────────────────────────────── */
// The entry types the server records (TYPES in lib/access-log.js), in its order.
export const ENTRY_TYPES = [
  ['sign-in', 'Sign-in', ''], ['failed-sign-in', 'Failed sign-in', 'bad'], ['sign-out', 'Sign-out', ''], ['viewed', 'Viewed', ''],
  ['downloaded', 'Downloaded', ''], ['changed', 'Changed', 'warn'], ['denied', 'Refused', 'bad'],
];
export function typeChip(type) {
  const t = ENTRY_TYPES.find(x => x[0] === type);
  return chip(t ? t[1] : type, t ? t[2] : '');
}
const PERIODS = [['today', 'Today', 'today'], ['7d', 'Last 7 days', 'in the last 7 days'], ['30d', 'Last 30 days', 'in the last 30 days'],
  ['12m', 'Last 12 months', 'in the last 12 months'], ['custom', 'Custom range', 'in the chosen range']];
const localDay = (text, end) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text || '');
  if (!m) return null;
  return end ? new Date(+m[1], +m[2] - 1, +m[3], 23, 59, 59, 999).getTime() : new Date(+m[1], +m[2] - 1, +m[3]).getTime();
};
/** The filters as the query string both history routes understand. */
export function historyQuery(f, { own, paging = true } = {}) {
  const p = new URLSearchParams(), now = new Date();
  if (f.search.trim()) p.set('search', f.search.trim());
  if (!own && f.user) p.set('user', f.user);
  if (f.type) p.set('type', f.type);
  let since = null, until = null;
  if (f.period === 'today') since = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  else if (f.period === '7d') since = now.getTime() - 7 * DAY;
  else if (f.period === '30d') since = now.getTime() - 30 * DAY;
  else if (f.period === '12m') since = now.getTime() - 365 * DAY;
  else { since = localDay(f.from, false); until = localDay(f.to, true); }
  if (since !== null) p.set('since', String(since));
  if (until !== null) p.set('until', String(until));
  if (paging) { p.set('limit', String(f.limit)); p.set('offset', String(f.offset)); }
  return p.toString();
}

const PAGE = 50, PHONE_PAGE = 20, MOST = 500;      // the server hands out at most 500 entries per call

/** The access-history list with its filters and paging.
      own: true  → the signed-in account's entries (GET /api/me/access-history)
      own: false → everyone's (GET /api/admin/access-history), with the Account filter
    opts.accounts: [{ username, name }] for the Account filter; opts.user: the account to filter to (from the address).
    opts.onFilters(f): called when a filter changes (the page keeps the address in step).
    Keeps its filters in ctx.keep.f. Returns { el, filters, reload, setUser, ready }. */
export function historyList(ctx, { own, accounts = [], user: asked, onFilters } = {}) {
  useAdminCss();
  const phone = ctx.bp === 'phone', tablet = ctx.bp === 'tablet';
  const ui = ctx.keep;
  if (!ui.f) ui.f = { search: '', user: '', type: '', period: own ? '30d' : '7d', from: '', to: '', offset: 0, limit: PAGE };
  const f = ui.f;
  if (asked !== undefined && asked !== f.user) { f.user = asked; f.offset = 0; }
  if (phone) { f.offset = 0; f.limit = Math.min(MOST, Math.max(PHONE_PAGE, f.shown || PHONE_PAGE)); }
  else { f.limit = PAGE; f.offset = Math.floor(f.offset / PAGE) * PAGE; }
  const base = own ? '/api/me/access-history' : '/api/admin/access-history';
  const touch = phone && 'btn-touch admin-touch';
  let turn = 0, timer = null;

  const results = h('div', { 'aria-live': 'polite' });
  const changed = () => { f.offset = 0; if (phone) f.limit = f.shown = PHONE_PAGE; onFilters?.(f); load(); };

  /* Filters */
  const lab = (id, text) => (phone ? null : h('label', { class: 'label', for: id }, text));
  const ids = { q: nextId('ah-q'), u: nextId('ah-u'), t: nextId('ah-t'), p: nextId('ah-p'), a: nextId('ah-a'), b: nextId('ah-b') };
  const search = h('input', { id: ids.q, class: ['field', touch], type: 'search', placeholder: 'Device, report or detail', value: f.search || null,
    'aria-label': phone ? `Search ${own ? 'your ' : ''}access history` : null, autocomplete: 'off',
    oninput: e => { f.search = e.target.value; clearTimeout(timer); timer = setTimeout(changed, 350); },
    onkeydown: e => { if (e.key === 'Enter') { clearTimeout(timer); changed(); } } });
  const names = new Map(accounts.map(a => [a.username, a.name]));
  const accountOptions = () => {
    const list = accounts.map(a => [a.username, a.name && a.name !== a.username ? `${a.name} (${a.username})` : a.username]);
    if (f.user && !names.has(f.user)) list.push([f.user, f.user]);      // deleted, out of sight, or a name that was only tried
    return [h('option', { value: '' }, 'All accounts'), ...list.map(([v, t]) => h('option', { value: v, selected: v === f.user }, t))];
  };
  const account = own ? null : h('select', { id: ids.u, class: ['field', touch], 'aria-label': phone ? 'Account' : null,
    onchange: e => { f.user = e.target.value; changed(); } }, accountOptions());
  if (account) account.value = f.user;
  const type = h('select', { id: ids.t, class: ['field', touch], 'aria-label': phone ? 'Type' : null, onchange: e => { f.type = e.target.value; changed(); } },
    h('option', { value: '' }, 'All types'), ENTRY_TYPES.map(([v, t]) => h('option', { value: v, selected: v === f.type }, t)));
  const period = h('select', { id: ids.p, class: ['field', touch], 'aria-label': phone ? 'Period' : null,
    onchange: e => { f.period = e.target.value; range.hidden = f.period !== 'custom'; changed(); } },
    PERIODS.map(([v, t]) => h('option', { value: v, selected: v === f.period }, t)));
  const dateField = (id, key, text) => h('div', { style: phone ? null : 'flex: 0 1 170px' },
    h('label', { class: 'label', for: id }, text),
    h('input', { id, class: ['field', touch], type: 'date', value: f[key] || null, onchange: e => { f[key] = e.target.value; changed(); } }));
  const range = h('div', { class: 'admin-wide', style: 'display: flex; flex-wrap: wrap; gap: 12px; flex: 1 1 100%', hidden: f.period !== 'custom', role: 'group', 'aria-label': 'Custom range' },
    dateField(ids.a, 'from', 'From'), dateField(ids.b, 'to', 'To'));
  const filters = h('div', { class: 'admin-filters' },
    own && phone ? null : h('div', { class: 'admin-wide', style: phone ? null : 'flex: 1 1 240px; max-width: 340px' }, lab(ids.q, 'Search'), search),
    account ? h('div', { style: phone ? null : 'flex: 0 1 200px' }, lab(ids.u, 'Account'), account) : null,
    h('div', { style: phone ? null : 'flex: 0 1 180px' }, lab(ids.t, 'Type'), type),
    h('div', { class: !own && phone ? 'admin-wide' : null, style: phone ? null : 'flex: 0 1 180px' }, lab(ids.p, 'Period'), period),
    range);

  /* Rows */
  const where = e => [e.site, e.client].filter(Boolean).join(' · ');
  function table(entries) {
    const cols = own
      ? ['When', 'Type', 'What', 'Device', 'IP address']
      : (tablet ? ['When', 'Account', 'Type', 'What and where', 'IP address'] : ['When', 'Account', 'Type', 'What', 'Site', 'Device', 'IP address']);
    const who = e => h('td', h('span', { style: 'font-weight: 500; white-space: nowrap' }, e.name || 'Unknown'), h('div', { class: 'mono' }, e.user));
    const row = e => h('tr',
      h('td', { style: 'white-space: nowrap' }, whenText(e.at)),
      own ? null : who(e),
      h('td', typeChip(e.type)),
      own ? h('td', { class: 'admin-wrap' }, e.what, e.site ? h('div', { class: 'label' }, e.site) : null)
        : (tablet ? h('td', { class: 'admin-wrap' }, e.what, where(e) ? h('div', { class: 'label' }, where(e)) : null) : h('td', { class: 'admin-wrap' }, e.what)),
      !own && !tablet ? h('td', e.site) : null,
      own || !tablet ? h('td', { class: 'muted' }, e.client) : null,
      h('td', { class: 'mono' }, e.ip));
    return h('div', { class: 'scroll-x', style: 'border-top: var(--bw) solid var(--border)' },
      h('table', { class: ['tbl', tablet && 'tight'], style: !own && !tablet ? 'min-width: 960px' : (tablet ? null : 'min-width: 640px') },
        h('thead', h('tr', cols.map(c => h('th', { scope: 'col' }, c)))),
        h('tbody', entries.map(row))));
  }
  const stacked = entries => entries.map(e => h('div', { class: 'admin-entry' },
    h('div', { style: 'display: flex; align-items: center; gap: 8px' },
      h('span', { style: `flex: 1 1 auto; min-width: 0; font-weight: ${own ? 500 : 600}` }, own ? e.what : (e.name || 'Unknown')), typeChip(e.type)),
    own ? null : h('div', e.what),
    h('div', { class: 'label' }, [whenText(e.at), e.site, e.client, own ? null : e.ip].filter(Boolean).join(' · '))));

  function draw(data) {
    const { total, entries } = data;
    const span = PERIODS.find(x => x[0] === f.period)[2];
    if (!entries.length) {
      return setChildren(results, h('div', { class: 'sub', style: phone ? 'padding: 16px' : 'padding: 20px; border-top: var(--bw) solid var(--border)' },
        total ? 'No entries on this page.' : `No entries ${span} match these filters.`));
    }
    if (phone) {
      const more = entries.length < total && f.limit < MOST;
      return setChildren(results, stacked(entries),
        h('div', { style: 'display: flex; align-items: center; gap: 12px; padding: 12px 16px' },
          h('span', { class: 'sub', style: 'flex-grow: 1' }, own ? `${fmt(entries.length)} of ${fmt(total)} entries` : `${fmt(entries.length)} of ${fmt(total)}`,
            entries.length < total && !more ? '. Narrow the period to see older entries.' : ''),
          more ? h('button', { type: 'button', class: 'btn btn-touch', onclick: e => { f.limit = f.shown = Math.min(MOST, f.limit + PHONE_PAGE); busy(e.currentTarget, 'Loading…', load); } }, 'Show more') : null));
    }
    const first = f.offset + 1, last = f.offset + entries.length;
    return setChildren(results, table(entries),
      h('div', { class: 'admin-foot' },
        h('span', { class: 'sub', style: 'flex-grow: 1' }, `Showing ${fmt(first)}–${fmt(last)} of ${fmt(total)} ${total === 1 ? 'entry' : 'entries'} ${span}`),
        own ? h('span', { class: 'label' }, "See something you don't recognise? Change your password and tell an administrator.") : null,
        total > PAGE ? [
          h('button', { type: 'button', class: 'btn', disabled: f.offset === 0, onclick: () => { f.offset = Math.max(0, f.offset - PAGE); load(); } }, 'Previous'),
          h('button', { type: 'button', class: 'btn', disabled: last >= total, onclick: () => { f.offset += PAGE; load(); } }, 'Next'),
        ] : null));
  }
  async function load() {
    const mine = ++turn;
    try {
      let data = await api.get(`${base}?${historyQuery(f, { own })}`);
      // The last page emptied while it was open (entries only ever get added, so this is a period that moved on).
      if (!data.entries.length && data.total && f.offset) { f.offset = Math.floor((data.total - 1) / PAGE) * PAGE; data = await api.get(`${base}?${historyQuery(f, { own })}`); }
      if (mine === turn) draw(data);
    } catch (err) {
      if (mine !== turn || err.signInRequired || err.mustChangePassword) return;
      setChildren(results, h('div', { style: 'padding: 16px 20px' }, errorState(err, { what: 'The access history could not be loaded', retry: load })));
    }
  }

  const el = phone
    ? h('div', { class: 'stack', style: '--gap: 14px' }, filters, h('section', { class: 'card', 'aria-label': 'Entries' }, results),
      own ? h('div', { class: 'label' }, "See something you don't recognise? Change your password and tell an administrator.") : null)
    : h('section', { class: 'card', 'aria-label': own ? 'Your access history' : 'Access history' }, filters, results);
  /** Show another account (or '' for all) in the list that is already on screen. */
  const setUser = name => {
    f.user = name || ''; f.offset = 0;
    if (phone) f.limit = f.shown = PHONE_PAGE;
    if (account) { setChildren(account, accountOptions()); account.value = f.user; }
    return load();
  };
  return { el, filters: f, reload: load, setUser, ready: load() };
}

/** The account the page is for, in case a page wants the username in words. */
export const myUsername = () => user()?.username || '';
