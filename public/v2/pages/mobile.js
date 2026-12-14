/* Mobile devices (one half of the Devices section): a line of headline figures,
   the list of every mobile device at the picked site, and behind "Show charts"
   device types, OS versions, models, roles by site (when the roles feature is
   on) and tracked apps.

   Every number comes from shared/fleet.js. Addresses: #/mobile?filter=unmanaged | behind | stale | mdm-expiring
   | exploited | os-ended | low-disk,
   #/mobile?role=<role name>, #/mobile?norole=1 */
import { h, chip, emptyState, errorState, icon } from '../ui.js';
import { fleet } from '../fleet.js';
import { can, setSite } from '../state.js';
import { loadFleet, settings, scope } from '../data.js';
import { fmt, pct, count, fmtDay, fmtDate } from '../format.js';
import { href } from '../pages.js';
import { ensureStyle, statCard, versionsCard, modelsCard, deviceList, seenText, arriveWith, forgetQuery, seenOnly, seenNote, securityColumns, freeColumn, typeSwitch, summaryStrip, chartsToggle } from './lists-common.js';

const NO_ROLE = 'No role set';
const ROLE_COLS = 8;          // roles with their own column; smaller ones fold into "Other roles"

export default { render };

async function render(ctx) {
  ensureStyle();
  if (!settings.configured()) {
    ctx.setHeader({ sub: '', refresh: false, actions: null });
    return emptyState({
      title: 'No fleet data yet',
      text: 'MDMLens is not connected to Jamf Pro. An administrator can add the connection in Settings.',
      action: can('readSettings') ? { label: 'Open Settings', href: '#/settings/jamf', primary: true } : null,
    });
  }
  const f = await loadFleet();
  const ui = ctx.keep;
  if (!ui.expand) Object.assign(ui, { expand: {}, q: '', filter: 'all', role: null, sortBy: 'name', sortDir: 'asc', page: 0 });
  const rt = settings.roleTool();
  const arrived = arriveWith(ctx, q => {
    if (['unmanaged', 'behind', 'stale', 'mdm-expiring', 'exploited', 'os-ended', 'low-disk', 'all'].includes(q.filter)) Object.assign(ui, { filter: q.filter, role: null, q: '', page: 0 });
    else if (rt.enabled && (q.role || q.norole)) Object.assign(ui, { filter: 'all', role: q.role ? String(q.role).trim() : '', q: '', page: 0 });
    else return false;
    return true;
  });

  const phone = ctx.bp === 'phone', desktop = ctx.bp === 'desktop';
  const L = f.targets, stale = settings.staleDays(), site = ctx.site;
  const M = seenOnly(ctx, scope.mobile(f.mobile));
  const siteName = k => scope.name(k, f.sites);
  const managed = M.filter(d => d.managed).length, unmanaged = M.length - managed;
  const behind = M.filter(d => fleet.isBehind(d, L)).length;
  const staleN = M.filter(d => fleet.isStale(d, stale)).length;
  const typeCounts = fleet.countField(M.map(d => ({ t: fleet.mobileType(d) })), 't');
  const hasTV = typeCounts.some(t => t.value === 'Apple TV');

  const numbers = `${count(M.length, 'device')} · ${fmt(managed)} managed · ${fmt(unmanaged)} unmanaged`;
  ctx.setHeader({
    sub: desktop ? `${siteName(site)} · ${numbers}` : numbers,
    refresh: true,
    actions: desktop ? h('a', { class: 'btn', href: href('reports', { type: 'mobile' }) }, icon('download', 16), 'Mobile device report') : null,
  });

  const banner = f.errors.mobile ? errorState({ message: f.errors.mobile }, { what: "Couldn't load mobile devices", retry: () => ctx.rerender() }) : null;
  if (!M.length) {
    return h('div', { class: 'stack' }, h('div', { class: 'lists-head' }, typeSwitch('mobile', { computers: scope.computers(f.computers).length, mobile: 0 })), banner, f.errors.mobile ? null : emptyState(site === 'all'
      ? { title: 'No mobile devices yet', text: 'Jamf Pro has no mobile devices in its inventory, or none that your account may see.' }
      : { title: 'No mobile devices at this site', text: `${siteName(site)} has no mobile devices in Jamf Pro. Pick another site to see more.` }));
  }

  /* ── Device types ── */
  const types = h('section', { class: 'lists-types', 'aria-label': 'Device types' }, typeCounts.map(t =>
    statCard(ctx, t.value, fmt(t.count), phone ? pct(t.count, M.length) : `${pct(t.count, M.length)} of mobile devices`)));

  /* ── Versions and models ── */
  const versions = versionsCard(ctx, { id: 'm-ver', title: hasTV ? 'iOS, iPadOS and tvOS versions' : 'iOS and iPadOS versions', list: M, field: 'osVersion', kind: 'ios', target: L.ios,
    nameOf: v => (hasTV ? `Version ${v}` : `iOS/iPadOS ${v}`), inline: !phone,
    sub: `Bars show share of all ${count(M.length, 'device')} · ${L.ios.target.isDefault ? (L.ios.latestMajor ? `latest major is ${L.ios.latestMajor}` : 'no version reported') : `target: ${L.ios.target.label}`}` });
  const models = modelsCard(ctx, { id: 'm-mod', list: M, kind: 'mobile', latestMajor: L.ios.latestMajor, inline: !phone });

  /* ── Roles by site: the whole fleet, one row per site (as on the Overview) ── */
  const roleList = rt.enabled ? fleet.roleStats(M, L, stale) : [];
  function rolesCard() {
    const all = f.mobile;
    if (!rt.enabled || !all.length) return null;
    if (phone) {
      const named = roleList.filter(x => x.role).length, none = roleList.find(x => !x.role);
      return h('a', { class: 'card lists-linkcard', href: '#/roles' },
        h('span', { class: 'h2' }, `${rt.name} roles`),
        h('span', { class: 'sub' }, `${count(named, 'role')} in use · ${none ? `${count(none.count, 'device')} with no role set` : 'every device has a role'}`),
        h('span', { class: 'link' }, 'View roles by site'));
    }
    const stats = fleet.roleStats(all, L, stale);
    const names = stats.filter(x => x.role).map(x => x.role);
    const lead = names.slice(0, ROLE_COLS), folded = names.length - lead.length;
    // Columns: label, where a count links to (null = no list for it), test
    const cols = lead.map(x => ({ label: x, query: { role: x }, test: y => y === x }));
    if (folded > 0) cols.push({ label: `Other roles (${fmt(folded)})`, query: null, test: y => !!y && !lead.includes(y) });
    if (stats.some(x => !x.role)) cols.push({ label: NO_ROLE, query: { norole: 1 }, test: y => !y });
    const keys = scope.keys([], all, f.sites);
    const line = (k, label, isTotal) => {
      const devices = fleet.bySite(all, k);
      return h('tr', { class: [isTotal && 'total', k === site && !isTotal && 'is-here'], 'aria-current': k === site && !isTotal ? 'true' : null },
        h(isTotal ? 'td' : 'th', { scope: isTotal ? null : 'row' }, label),
        cols.map(c => {
          const n = devices.filter(d => c.test(fleet.roleOf(d))).length;
          if (!n) return h('td', { class: 'r lists-muted' }, h('span', { 'aria-hidden': 'true' }, '–'), h('span', { class: 'sr-only' }, '0'));
          return h('td', { class: 'r' }, c.query && !isTotal
            ? h('a', { class: 'link link-plain', href: href('mobile', c.query), title: `${label} · ${c.label}`, onclick: () => setSite(k) }, fmt(n)) : fmt(n));
        }),
        h('td', { class: 'r', style: 'font-weight: 600' }, fmt(devices.length)));
    };
    return h('section', { class: 'card', 'aria-labelledby': 'm-roles-h' },
      h('div', { class: 'card-head card-head-table', style: 'align-items: baseline' },
        h('h2', { class: 'h2', id: 'm-roles-h', style: 'flex-grow: 1' }, `${rt.name} roles by site`),
        h('a', { class: 'link', href: '#/roles' }, folded > 0 ? `View all ${fmt(names.length)} roles` : 'View roles')),
      h('div', { class: 'scroll-x', tabindex: '0', role: 'region', 'aria-label': `${rt.name} roles by site` }, h('table', { class: 'tbl', style: { 'min-width': `${Math.max(360, 150 + (cols.length + 1) * 78)}px` } },
        h('thead', h('tr', h('th', { scope: 'col' }, 'Site'), cols.map(c => h('th', { scope: 'col', class: 'r' }, c.label)), h('th', { scope: 'col', class: 'r' }, 'Devices'))),
        h('tbody', keys.map(k => line(k, siteName(k), false)), keys.length > 1 ? line('all', 'All sites', true) : null))));
  }

  /* ── Tracked apps ── */
  function appsSection() {
    const apps = settings.trackedApps().filter(spec => fleet.appPlatform(spec) === 'mobile').map(spec => fleet.appStats(spec, M, f.mobile));
    const manage = can('configure') && !phone ? h('a', { class: 'link', href: '#/settings/apps' }, 'Manage tracked apps') : null;
    return h('section', { 'aria-labelledby': 'm-apps-h', style: `display: flex; flex-direction: column; gap: ${phone ? 10 : 12}px` },
      h('div', { style: 'display: flex; align-items: baseline; gap: 10px' }, h('h2', { class: 'h2', id: 'm-apps-h', style: 'flex-grow: 1' }, 'Tracked apps'), manage),
      apps.length ? h('div', { class: 'lists-apps' }, apps.map(a => {
        const share = pct(a.latestCount, a.installed);
        const on = a.targetSet ? a.targetLabel : `latest${a.highest ? ` (${a.highest})` : ''}`;
        return h('a', { class: 'card lists-app', href: href('apps', a.bundleId), dataset: { app: a.bundleId } },
          h('div', { class: 'lists-app-top' }, h('span', a.name), h('span', share)),
          phone ? null : h('div', { class: 'mono', style: 'overflow-wrap: anywhere' }, a.bundleId),
          h('div', { class: 'bar', role: 'img', 'aria-label': a.installed ? `${share} on ${on}` : 'Not installed here' },
            h('span', { style: { width: `${(a.installed ? a.latestCount / a.installed * 100 : 0).toFixed(1)}%` } })),
          h('div', { class: 'label' }, a.installed ? `On ${on} · ${fmt(a.installed)} installed` : 'Not installed here'));
      })) : h('div', { class: 'card card-pad sub' }, can('configure')
        ? 'No iPhone or iPad apps are tracked yet. Add apps by bundle ID under Settings → Tracked apps.'
        : 'No iPhone or iPad apps are tracked yet. An administrator can add apps by bundle ID under Settings → Tracked apps.'));
  }

  /* ── The list ── */
  const muted = text => h('span', { class: 'lists-muted' }, text);
  const seenCell = d => {
    const t = fleet.parseFleetDate(d.lastInventory);
    if (!t) return null;
    return h('span', { class: fleet.isStale(d, stale) ? 't-warn' : null, title: fmtDate(d.lastInventory) }, seenText(t));
  };
  const day = v => (fleet.parseFleetDate(v) ? fmtDay(v) : '');
  const dated = (label, field) => ({ type: 'date', nowrap: true, text: d => day(d[field]), sort: d => d[field], phoneText: d => (day(d[field]) ? `${label} ${day(d[field])}` : '') });
  const osText = d => (d.osVersion ? fleet.osLabel(d) : '');
  const supervised = d => (typeof d.supervised === 'boolean' ? (d.supervised ? 'Yes' : 'No') : '');
  // The columns, under fixed ids (the browser remembers the choice by id).
  const columns = [
    { id: 'serial', label: 'Serial', on: true, mono: true, text: d => d.serialNumber },
    { id: 'fullName', label: 'Full name', text: d => d.realName },
    { id: 'username', label: 'Username', text: d => d.username },
    { id: 'type', label: 'Type', on: true, text: d => fleet.mobileType(d) },
    { id: 'model', label: 'Model', on: true, text: d => d.model },
    { id: 'os', label: 'OS', on: true, type: 'version', nowrap: true, phone: 'main', text: osText, sort: d => fleet.normalizeVersion(String(d.osVersion || '').trim()) },
    { id: 'site', label: 'Site', on: true, text: d => siteName(fleet.siteKey(d)) },
    { id: 'managed', label: 'Management', on: true, phone: 'chip', text: d => (d.managed ? 'Managed' : 'Unmanaged'), cell: d => (d.managed ? chip('Managed', 'ok') : chip('Unmanaged', 'bad')) },
    rt.enabled ? { id: 'role', label: 'Role', on: true, text: d => fleet.roleOf(d), cell: d => fleet.roleOf(d) || muted(NO_ROLE), phoneText: d => fleet.roleOf(d) || NO_ROLE } : null,
    { id: 'supervised', label: 'Supervised', text: supervised, phoneText: d => (supervised(d) ? (d.supervised ? 'Supervised' : 'Not supervised') : '') },
    { id: 'inventory', label: 'Last inventory', type: 'date', nowrap: true, phone: 'seen', text: d => day(d.lastInventory), sort: d => d.lastInventory, cell: seenCell },
    { id: 'unseen', label: 'Days since seen', type: 'number', text: d => { const n = fleet.daysSinceSeen(d); return n === null ? '' : fmt(n); }, sort: d => fleet.daysSinceSeen(d),
      cell: d => { const n = fleet.daysSinceSeen(d); return n === null ? null : (n >= stale ? h('span', { class: 't-warn' }, fmt(n)) : fmt(n)); },
      csv: d => { const n = fleet.daysSinceSeen(d); return n === null ? '' : String(n); },
      phoneText: d => { const n = fleet.daysSinceSeen(d); return n === null ? '' : `${count(n, 'day')} since seen`; } },
    { id: 'enrolled', label: 'Enrolled', ...dated('Enrolled', 'enrolledDate') },
    { id: 'purchased', label: 'Purchased', ...dated('Purchased', 'purchaseDate') },
    { id: 'warranty', label: 'Warranty ends', ...dated('Warranty ends', 'warrantyDate') },
    { id: 'mdmexpires', label: 'MDM profile expires', ...dated('MDM profile expires', 'mdmProfileExpires') },
    ...securityColumns(fleet, { chip, h, fmt, count, muted }),
    freeColumn(fleet, { h, fmt }),
  ].filter(Boolean);

  // Filters that would list nothing are left out.
  const filters = [{ id: 'all', label: 'All', count: M.length }, ...typeCounts.map(t => ({ id: `type:${t.value}`, label: t.value, count: t.count, test: d => fleet.mobileType(d) === t.value }))];
  if (unmanaged) filters.push({ id: 'unmanaged', label: 'Unmanaged', count: unmanaged, test: d => !d.managed });
  if (behind) filters.push({ id: 'behind', label: '2+ majors behind', count: behind, test: d => fleet.isBehind(d, L) });
  if (staleN) filters.push({ id: 'stale', label: `Not seen ${stale}+ days`, count: staleN, test: d => fleet.isStale(d, stale) });
  const mdmSoon = d => fleet.mdmProfileExpiring(d), mdmN = M.filter(mdmSoon).length;
  if (mdmN) filters.push({ id: 'mdm-expiring', label: 'MDM profile expiring', count: mdmN, test: mdmSoon });
  const more = [
    ['exploited', 'Missing exploited-flaw fix', d => d.managed && fleet.exploitedExposed(d)],
    ['os-ended', 'OS no longer patched', d => d.managed && fleet.osLineEnded(d)],
    ['low-disk', `Under ${fleet.LOW_DISK_GB.mobile} GB free`, d => fleet.lowOnSpace(d)],
  ];
  for (const [id, label, test] of more) { const n = M.filter(test).length; if (n) filters.push({ id, label, count: n, test }); }
  // The role filter: every role in this selection, then "no role".
  if (ui.role !== null && !roleList.some(x => x.role === ui.role)) ui.role = null;

  const list = deviceList(ctx, {
    kind: 'm', id: 'mobile-list', label: 'Mobile device list', title: 'All mobile devices', showTitle: true, plural: 'Mobile devices', noun: 'mobile device',
    rows: M, columns, filters,
    defaults: { phone: ['os', 'managed'] },
    // A tablet folds the serial under the name and the model under the type, as drawn.
    layout(bp, shown) {
      if (bp !== 'tablet') return { columns: shown.map(col => ({ col })) };
      const has = id => shown.some(c => c.id === id);
      const pair = has('type') && has('model');
      const fold = ['serial', 'fullName', 'username', pair && 'model'];
      return {
        nameLabel: has('serial') ? 'Name and serial' : 'Name',
        nameSub: d => [has('serial') && d.serialNumber ? h('div', { class: 'mono' }, d.serialNumber) : null,
          [has('fullName') && d.realName, has('username') && d.username].filter(Boolean).join(' · ') || null],
        columns: shown.filter(c => !fold.includes(c.id)).map(col => (pair && col.id === 'type' ? { col, label: 'Type and model', sub: d => d.model } : { col })),
      };
    },
    select: roleList.length ? {
      label: `${rt.name} role`, all: 'All roles',
      options: roleList.map(x => ({ value: x.role, label: `${x.role || NO_ROLE} · ${fmt(x.count)}` })),
      get: () => ui.role, set: v => { ui.role = v; }, test: (d, v) => fleet.roleOf(d) === v,
    } : null,
    search: d => [d.name, d.serialNumber, d.model, d.realName, d.username, d.role],
    placeholder: rt.enabled ? 'Name, serial, model, user or role' : 'Name, serial, model or user', searchLabel: 'Search mobile devices',
    link: d => href('mobile', d.id),
    csv: { name: 'mobile-devices', kind: 'mobile-csv' },
    phoneNote: 'On a phone the list starts with name, OS and management. Use Columns to show more.',
    onUserChange: () => forgetQuery(ctx),
  });
  if (arrived && ui.drawn) setTimeout(() => { if (ctx.alive()) list.reveal(); }, 0);
  ui.drawn = true;

  /* ── Headline figures: one line, each that has a list filter applies it ── */
  const onTarget = M.filter(d => fleet.meetsIOSTarget(d, L)).length;
  const charts = chartsToggle([types,
    desktop ? h('div', { class: 'grid-2' }, versions, models) : [versions, models],     // one under the other on a tablet and a phone, as drawn
    rolesCard(), appsSection()]);
  const strip = summaryStrip('Mobile devices at a glance', [
    { value: fmt(managed), label: `of ${fmt(M.length)} managed`, filter: unmanaged ? 'unmanaged' : null, title: unmanaged ? `Show the ${count(unmanaged, 'unmanaged device')}` : null },
    { value: pct(onTarget, M.length), label: L.ios.target.isDefault ? (L.ios.latestMajor ? `on version ${L.ios.latestMajor}` : 'on the latest version') : 'meeting the OS target' },
    behind ? { value: fmt(behind), label: '2+ major versions behind', tone: 'warn', filter: 'behind' } : null,
    staleN ? { value: fmt(staleN), label: `not seen ${stale}+ days`, tone: 'warn', filter: 'stale' } : null,
  ], { onFilter: id => { forgetQuery(ctx); list.setFilter(id); }, charts: charts.button });

  return h('div', { class: 'stack mobile-devices' },
    h('div', { class: 'lists-head' }, typeSwitch('mobile', { computers: scope.computers(f.computers).length, mobile: M.length })),
    seenNote(ctx, { phone }), banner, strip, charts.panel, list.node);
}
