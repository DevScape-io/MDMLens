/* Replacement planning: #/replacement. The devices whose hardware cannot run an
   OS that meets the patching target, by model and by site, with the list to
   budget against. No update will bring these into line; only new hardware will.

   The list is fleet.replacementList(): the same test as the "can run it"
   figure on the Overview, so the counts agree.
   Addresses: #/replacement?model=<model name>, #/replacement?type=computers | mobile */
import { h, chip, emptyState, bar, icon } from '../ui.js';
import { fleet } from '../fleet.js';
import { state, can, setSite } from '../state.js';
import { loadFleet, settings, scope } from '../data.js';
import { fmt, pct, count, fmtDay, fmtDate } from '../format.js';
import { href } from '../pages.js';
import { ensureStyle, statCard, deviceList, seenText, arriveWith, forgetQuery } from './lists-common.js';
import { fleetBanners } from './detail-common.js';

const MODEL_ROWS = 8;         // models listed before "Show all"

export default { render };

async function render(ctx) {
  ensureStyle();
  if (!settings.configured()) {
    ctx.setHeader({ sub: '', refresh: false, actions: null });
    return emptyState({
      title: 'No fleet data yet',
      text: 'MDMLens is not connected to Jamf Pro. An administrator can add the connection in Admin settings.',
      action: can('readSettings') ? { label: 'Open Admin settings', href: '#/settings', primary: true } : null,
    });
  }
  const f = await loadFleet();
  const ui = ctx.keep;
  if (!ui.expand) Object.assign(ui, { expand: {}, q: '', filter: 'all', sortBy: 'name', sortDir: 'asc', page: 0, model: null });
  const arrived = arriveWith(ctx, q => {
    if (!q.model && !['computers', 'mobile'].includes(q.type)) return false;
    Object.assign(ui, { filter: q.type || 'all', model: q.model || null, q: '', page: 0 });
    return true;
  });

  const phone = ctx.bp === 'phone', desktop = ctx.bp === 'desktop';
  const site = state.site, L = f.targets, stale = settings.staleDays();
  const siteName = k => scope.name(k, f.sites);
  const C = scope.computers(f.computers), M = scope.mobile(f.mobile);
  const total = C.length + M.length;
  // One row per device, in the shape the shared list draws.
  const rowOf = x => ({ ...x, name: x.d.name, id: x.d.id, key: fleet.siteKey(x.d) });
  const rows = fleet.replacementList(C, M, L).map(rowOf);
  const macs = rows.filter(x => x.mac), mobs = rows.filter(x => !x.mac);
  const macTarget = L.mac.target.label, iosTarget = L.ios.target.label;

  ctx.setHeader({
    sub: desktop ? `${siteName(site)} · ${count(rows.length, 'device')} cannot run the target OS` : `${count(rows.length, 'device')} cannot run the target OS`,
    refresh: true,
    actions: desktop ? h('a', { class: 'btn', href: href('reports', { type: 'eligibility' }) }, icon('download', 16), 'Upgrade eligibility report') : null,
  });

  const banners = fleetBanners(f, ctx);
  if (!total) {
    return h('div', { class: 'stack' }, banners, emptyState(site === 'all'
      ? { title: 'No devices yet', text: 'Jamf Pro has no devices in its inventory, or none that your account may see.' }
      : { title: 'No devices at this site', text: `${siteName(site)} has no devices in Jamf Pro. Pick another site to see more.` }));
  }

  /* ── Headline cards ── */
  const sitesHit = new Set(rows.map(x => x.key)).size;
  const cards = h('section', { class: 'grid-cards', 'aria-label': 'Replacement planning at a glance' },
    statCard(ctx, phone ? 'Cannot run target OS' : 'Cannot run the target OS', fmt(rows.length), phone ? `${pct(rows.length, total)} of devices` : `${pct(rows.length, total)} of ${count(total, 'device')}`, rows.length ? 'warn' : ''),
    statCard(ctx, 'Computers', fmt(macs.length), C.length ? (phone ? `of ${fmt(C.length)}` : `of ${fmt(C.length)} · target ${macTarget}`) : 'No computers'),
    statCard(ctx, 'Mobile devices', fmt(mobs.length), M.length ? (phone ? `of ${fmt(M.length)}` : `of ${fmt(M.length)} · target ${iosTarget}`) : 'No mobile devices'),
    site === 'all'
      ? statCard(ctx, 'Sites affected', fmt(sitesHit), phone ? 'with such devices' : 'with at least one such device')
      : statCard(ctx, 'Models affected', fmt(new Set(rows.map(x => x.model)).size), phone ? 'to replace' : 'different models to replace'));

  const policy = h('div', { class: 'sub' },
    `Measured against the patching target: ${macTarget} for computers and ${iosTarget} for mobile devices. A device is listed when its model cannot run a version that meets it. `,
    can('configure') ? h('a', { class: 'link', href: '#/settings' }, 'Change the target in Admin settings') : null);

  if (!rows.length) {
    return h('div', { class: 'stack', dataset: { page: 'replacement' } }, banners, cards,
      h('section', { class: 'card card-pad' }, h('div', { style: 'font-weight: 500' }, `Every device${site === 'all' ? '' : ` at ${siteName(site)}`} can run an OS that meets the patching target.`),
        h('div', { class: 'sub', style: 'margin-top: 4px' }, 'Nothing needs replacing for the sake of the operating system.')),
      policy);
  }

  /* ── The list (built first: the tables above it filter it) ── */
  const seenAt = x => (x.mac ? x.d.lastContactTime : x.d.lastInventory);
  const osOf = x => (x.mac ? (x.d.operatingSystemVersion ? `macOS ${x.d.operatingSystemVersion}` : '') : (x.d.osVersion ? fleet.osLabel(x.d) : ''));
  const day = v => (fleet.parseFleetDate(v) ? fmtDay(v) : '');
  const ageOf = x => fleet.ageYears(x.d, Date.now());
  const models = [...new Set(rows.map(x => x.model))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  if (ui.model && !models.includes(ui.model)) ui.model = null;
  const columns = [
    { id: 'serial', label: 'Serial', mono: true, text: x => x.d.serialNumber },
    { id: 'type', label: 'Type', on: true, phone: 'chip', text: x => x.type, phoneCell: x => chip(x.type) },
    { id: 'model', label: 'Model', on: true, text: x => x.model },
    { id: 'os', label: 'OS now', on: true, type: 'version', nowrap: true, phone: 'main', text: osOf, sort: x => fleet.normalizeVersion(String((x.mac ? x.d.operatingSystemVersion : x.d.osVersion) || '').trim()) },
    { id: 'cap', label: 'Newest it can run', on: true, text: x => x.cap, phoneText: x => (x.cap ? `runs up to ${x.cap}` : '') },
    { id: 'user', label: 'Assigned to', text: x => x.d.user || x.d.username },
    { id: 'age', label: 'Age', on: true, type: 'number', nowrap: true, text: x => { const a = ageOf(x); return a === null ? '' : `${a.toFixed(1)} ${a.toFixed(1) === '1.0' ? 'year' : 'years'}`; }, sort: ageOf,
      csv: x => { const a = ageOf(x); return a === null ? '' : a.toFixed(1); } },
    { id: 'purchased', label: 'Purchased', type: 'date', nowrap: true, text: x => day(x.d.purchaseDate), sort: x => x.d.purchaseDate, phoneText: x => (day(x.d.purchaseDate) ? `Purchased ${day(x.d.purchaseDate)}` : '') },
    { id: 'seen', label: 'Last seen', on: true, type: 'date', nowrap: true, phone: 'seen', text: x => day(seenAt(x)), sort: seenAt,
      cell: x => { const t = fleet.parseFleetDate(seenAt(x)); return t ? h('span', { class: fleet.isStale(x.d, stale) ? 't-warn' : null, title: fmtDate(seenAt(x)) }, seenText(t)) : null; } },
    { id: 'site', label: 'Site', on: true, text: x => siteName(x.key) },
  ];
  const filters = [{ id: 'all', label: 'All', count: rows.length }];
  if (macs.length && mobs.length) {
    filters.push({ id: 'computers', label: 'Computers', count: macs.length, test: x => x.mac }, { id: 'mobile', label: 'Mobile devices', count: mobs.length, test: x => !x.mac });
  }
  const list = deviceList(ctx, {
    kind: 'r', id: 'replace-list', label: 'Devices to replace', title: 'Devices to replace', showTitle: true, plural: 'Devices', noun: 'device',
    rows, columns, filters,
    defaults: { tablet: ['model', 'os', 'cap', 'site'], phone: ['type', 'model', 'cap', 'site', 'os', 'seen'] },
    select: models.length > 1 ? { label: 'Model', all: 'All models', options: models.map(m => ({ value: m, label: m })),
      get: () => ui.model, set: v => { ui.model = v || null; }, test: (x, v) => x.model === v } : null,
    // A tablet folds the serial and the assigned person under the name.
    layout(bp, shown) {
      const has = id => shown.some(c => c.id === id);
      const fold = bp === 'tablet' ? ['serial', 'user'] : [];
      return {
        nameSub: bp === 'tablet' ? x => [has('user') && (x.d.user || x.d.username), has('serial') && x.d.serialNumber].filter(Boolean).join(' · ') : null,
        columns: shown.filter(c => !fold.includes(c.id)).map(col => ({ col })),
      };
    },
    search: x => [x.name, x.d.serialNumber, x.model, x.d.user, x.d.username],
    placeholder: 'Search name, serial, user or model', searchLabel: 'Search devices to replace',
    link: x => href(x.mac ? 'computers' : 'mobile', x.id),
    csv: { name: 'replacement-planning', kind: 'replacement-csv' },
    onUserChange: () => forgetQuery(ctx),
  });
  if (arrived && ui.drawn) setTimeout(() => { if (ctx.alive()) list.reveal(); }, 0);
  ui.drawn = true;
  const showModel = m => { forgetQuery(ctx); ui.model = m; ui.q = ''; ui.page = 0; list.setFilter('all'); };

  /* ── By model: most devices first ── */
  function byModel() {
    const groups = new Map();
    rows.forEach(x => { const g = groups.get(x.model) || groups.set(x.model, { model: x.model, type: x.type, cap: x.cap, n: 0, sites: new Set() }).get(x.model); g.n++; g.sites.add(x.key); });
    const all = [...groups.values()].sort((a, b) => b.n - a.n || a.model.localeCompare(b.model));
    const expanded = !!ui.expand.models, shown = expanded ? all : all.slice(0, MODEL_ROWS);
    const more = all.length > MODEL_ROWS ? h('div', { style: `padding: 10px ${phone ? 16 : 20}px 14px` }, h('button', { type: 'button', class: 'link link-btn', 'aria-expanded': String(expanded),
      onclick: () => { ui.expand.models = !expanded; ctx.rerender(); } }, expanded ? 'Show fewer' : `Show all ${fmt(all.length)} models`)) : null;
    const pick = g => h('button', { type: 'button', class: 'link link-btn link-plain', style: 'text-align: left', title: `Show the ${count(g.n, 'device')} in the list below`, onclick: () => showModel(g.model) }, g.model);
    const head = h('div', { class: 'card-head card-head-table' }, h('div', h('h2', { class: 'h2', id: 'rp-model' }, 'By model'),
      h('div', { class: 'label', style: 'margin-top: 2px' }, phone ? 'Select a model to list its devices' : 'Most devices first. Select a model to list its devices below.')));
    if (phone) {
      return h('section', { class: 'card', 'aria-labelledby': 'rp-model', dataset: { part: 'by-model' } }, head, shown.map(g => h('div', { class: 'site-item' },
        h('div', { class: 'site-item-top' }, h('span', { style: 'flex-grow: 1; font-weight: 500; min-width: 0' }, pick(g)), h('span', { style: 'white-space: nowrap; font-weight: 600' }, fmt(g.n))),
        h('div', { class: 'label' }, [g.type, g.cap && `runs up to ${g.cap}`, site === 'all' && count(g.sites.size, 'site')].filter(Boolean).join(' · ')))), more);
    }
    return h('section', { class: 'card card-scroll', 'aria-labelledby': 'rp-model', dataset: { part: 'by-model' } }, head,
      h('table', { class: 'tbl' },
        h('thead', h('tr', h('th', { scope: 'col' }, 'Model'), h('th', { scope: 'col' }, 'Type'), h('th', { scope: 'col' }, 'Newest it can run'),
          site === 'all' ? h('th', { scope: 'col', class: 'r' }, 'Sites') : null, h('th', { scope: 'col', class: 'r' }, 'Devices'))),
        h('tbody', shown.map(g => h('tr', h('th', { scope: 'row' }, pick(g)), h('td', g.type), h('td', g.cap || h('span', { class: 'muted' }, '—')),
          site === 'all' ? h('td', { class: 'r' }, fmt(g.sites.size)) : null, h('td', { class: 'r', style: 'font-weight: 600' }, fmt(g.n)))),
        all.length > 1 ? h('tr', { class: 'total' }, h('td', 'All models'), h('td'), h('td'), site === 'all' ? h('td') : null, h('td', { class: 'r' }, fmt(rows.length))) : null)),
      more);
  }

  /* ── By site: always the whole fleet, so the picked site can be compared ── */
  function bySite() {
    const whole = fleet.replacementList(f.computers, f.mobile, L).map(rowOf);
    const keys = scope.keys(f.computers, f.mobile, f.sites);
    if (keys.length < 2) return null;
    const numbers = k => {
      const of = fleet.bySite(f.computers, k).length + fleet.bySite(f.mobile, k).length;
      const mine = k === 'all' ? whole : whole.filter(x => x.key === k);
      return { c: mine.filter(x => x.mac).length, m: mine.filter(x => !x.mac).length, n: mine.length, of };
    };
    const share = n => h('div', { class: 'share' }, bar(n.of ? n.n / n.of * 100 : 0, { label: n.of ? `${pct(n.n, n.of)} of this site's devices` : 'No devices', tone: n.n ? 'warn' : null }),
      h('span', { class: 'share-num' }, pct(n.n, n.of)));
    const pick = k => h('button', { type: 'button', class: 'link link-btn link-plain', title: `Show only ${siteName(k)}`, onclick: () => setSite(k) }, siteName(k));
    const head = h('div', { class: 'card-head card-head-table' }, h('div', h('h2', { class: 'h2', id: 'rp-site' }, 'By site'),
      h('div', { class: 'label', style: 'margin-top: 2px' }, phone ? "Bar shows the share of the site's devices" : "Devices to replace at each site, and their share of the site's devices")));
    const ordered = [...keys].sort((a, b) => numbers(b).n - numbers(a).n);
    if (phone) {
      return h('section', { class: 'card', 'aria-labelledby': 'rp-site', dataset: { part: 'by-site' } }, head, ordered.map(k => {
        const n = numbers(k);
        return h('div', { class: ['site-item', k === site && 'is-here'], 'aria-current': k === site ? 'true' : null },
          h('div', { class: 'site-item-top' }, h('span', { style: 'flex-grow: 1; font-weight: 500' }, pick(k)), h('span', { class: 'label' }, `${count(n.c, 'computer')} · ${fmt(n.m)} mobile`)),
          share(n));
      }));
    }
    const line = (k, label, cls) => {
      const n = numbers(k);
      return h('tr', { class: [cls, k === site && k !== 'all' && 'is-here'], 'aria-current': k === site && k !== 'all' ? 'true' : null },
        h(cls ? 'td' : 'th', { scope: cls ? null : 'row' }, label), h('td', { class: 'r' }, fmt(n.c)), h('td', { class: 'r' }, fmt(n.m)), h('td', { class: 'r', style: 'font-weight: 600' }, fmt(n.n)), h('td', share(n)));
    };
    return h('section', { class: 'card card-scroll', 'aria-labelledby': 'rp-site', dataset: { part: 'by-site' } }, head,
      h('table', { class: 'tbl' },
        h('thead', h('tr', h('th', { scope: 'col' }, 'Site'), h('th', { scope: 'col', class: 'r' }, 'Computers'), h('th', { scope: 'col', class: 'r' }, 'Mobile'), h('th', { scope: 'col', class: 'r' }, 'To replace'),
          h('th', { scope: 'col', style: 'width: 30%' }, 'Share of site'))),
        h('tbody', ordered.map(k => line(k, pick(k))), line('all', 'All sites', 'total'))));
  }

  const site2 = bySite(), model = byModel();
  return h('div', { class: 'stack', dataset: { page: 'replacement' } },
    banners, cards,
    desktop && site2 ? h('div', { class: 'grid-2' }, model, site2) : [model, site2],
    list.node,
    policy);
}
