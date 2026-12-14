/* Computers (one half of the Devices section): a line of headline figures, the
   list of every computer at the picked site, and behind "Show charts" the macOS
   versions, models and Bootstrap token.

   Every number comes from shared/fleet.js. Addresses: #/computers?filter=unmanaged | token | stale | behind | mdm-expiring | exploited | os-ended
   | sip-off | firewall-off | gatekeeper-off | low-disk */
import { h, chip, emptyState, errorState, icon } from '../ui.js';
import { fleet } from '../fleet.js';
import { can } from '../state.js';
import { loadFleet, settings, scope } from '../data.js';
import { fmt, pct, plural, count, fmtDay, fmtDate } from '../format.js';
import { href } from '../pages.js';
import { ensureStyle, versionsCard, modelsCard, deviceList, seenText, arriveWith, forgetQuery, seenOnly, seenNote, securityColumns, freeColumn, typeSwitch, summaryStrip, chartsToggle } from './lists-common.js';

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
  if (!ui.expand) Object.assign(ui, { expand: {}, q: '', filter: 'all', sortBy: 'name', sortDir: 'asc', page: 0 });
  const arrived = arriveWith(ctx, q => {
    if (!['unmanaged', 'token', 'stale', 'behind', 'managed', 'mdm-expiring', 'exploited', 'os-ended', 'sip-off', 'firewall-off', 'gatekeeper-off', 'low-disk', 'all'].includes(q.filter)) return false;
    Object.assign(ui, { filter: q.filter, q: '', page: 0 });
    return true;
  });

  const phone = ctx.bp === 'phone', desktop = ctx.bp === 'desktop';
  const L = f.targets, stale = settings.staleDays();
  const C = seenOnly(ctx, scope.computers(f.computers));
  const siteName = k => scope.name(k, f.sites);
  const managed = C.filter(c => c.mdmManaged);
  const unmanaged = C.length - managed.length;
  const escrowed = managed.filter(c => fleet.tokenState(c) === 'ok').length;
  const notEscrowed = managed.filter(c => fleet.tokenState(c) === 'warn').length;
  const unknown = managed.length - escrowed - notEscrowed;
  const onTarget = C.filter(c => fleet.meetsMacTarget(c, L)).length, behind = C.length - onTarget;
  const staleN = C.filter(c => fleet.isStale(c, stale)).length;

  const numbers = `${count(C.length, 'computer')} · ${fmt(managed.length)} managed`;
  ctx.setHeader({
    sub: desktop ? `${siteName(ctx.site)} · ${numbers}` : numbers,
    refresh: true,
    actions: desktop ? h('a', { class: 'btn', href: href('reports', { type: 'computers' }) }, icon('download', 16), 'Computer report') : null,
  });

  const banner = f.errors.computers ? errorState({ message: f.errors.computers }, { what: "Couldn't load computers", retry: () => ctx.rerender() }) : null;
  if (!C.length) {
    return h('div', { class: 'stack' }, h('div', { class: 'lists-head' }, typeSwitch('computers', { computers: 0, mobile: scope.mobile(f.mobile).length })), banner, f.errors.computers ? null : emptyState(ctx.site === 'all'
      ? { title: 'No computers yet', text: 'Jamf Pro has no computers in its inventory, or none that your account may see.' }
      : { title: 'No computers at this site', text: `${siteName(ctx.site)} has no computers in Jamf Pro. Pick another site to see more.` }));
  }

  /* ── The list ── */
  const token = c => fleet.tokenState(c);
  const TOKEN_WORD = { ok: 'Escrowed', warn: 'Not escrowed', unknown: 'Unknown' };
  const FV_WORD = { encrypted: 'On', encrypting: 'Encrypting', off: 'Off', unknown: 'Unknown' };
  const muted = text => h('span', { class: 'lists-muted' }, text);
  const tokenCell = (c, long) => {
    const t = token(c);
    if (t === 'ok') return chip(long ? 'Token escrowed' : 'Escrowed', 'ok');
    if (t === 'warn') return chip(long ? 'Token not escrowed' : 'Not escrowed', 'bad');
    return t === 'unknown' ? (long ? chip('Token unknown') : muted('Unknown')) : null;
  };
  const fvCell = (c, long) => {
    const s = fleet.fvState(c), pre = long ? 'FileVault ' : '';
    if (s === 'encrypted') return chip(long ? 'FileVault on' : 'On', 'ok');
    if (s === 'encrypting') return chip(long ? 'FileVault encrypting' : 'Encrypting');
    if (s === 'off') return chip(long ? 'FileVault off' : 'Off', 'warn');
    return long ? chip(`${pre}unknown`) : muted('Unknown');
  };
  const seenCell = c => {
    const t = fleet.parseFleetDate(c.lastContactTime);
    if (!t) return null;
    return h('span', { class: fleet.isStale(c, stale) ? 't-warn' : null, title: fmtDate(c.lastContactTime) }, seenText(t));
  };
  const ON_WORD = { on: 'On', off: 'Off', unknown: 'Unknown' };
  const onCell = (state, name, long, offTone = 'warn') => (state === 'on' ? chip(long ? `${name} on` : 'On', 'ok')
    : state === 'off' ? chip(long ? `${name} off` : 'Off', offTone) : (long ? null : muted('Unknown')));
  const day = v => (fleet.parseFleetDate(v) ? fmtDay(v) : '');
  const dated = (label, field) => ({ type: 'date', nowrap: true, text: c => day(c[field]), sort: c => c[field], phoneText: c => (day(c[field]) ? `${label} ${day(c[field])}` : '') });
  // The columns, under fixed ids (the browser remembers the choice by id).
  const columns = [
    { id: 'serial', label: 'Serial', on: true, mono: true, text: c => c.serialNumber },
    { id: 'fullName', label: 'Full name', text: c => c.user },
    { id: 'username', label: 'Username', text: c => c.username },
    { id: 'model', label: 'Model', on: true, text: c => c.hardwareModel },
    { id: 'os', label: 'macOS', on: true, type: 'version', nowrap: true, phone: 'main', text: c => (c.operatingSystemVersion ? `macOS ${c.operatingSystemVersion}` : ''),
      sort: c => fleet.normalizeVersion(String(c.operatingSystemVersion || '').trim()), csv: c => c.operatingSystemVersion },
    { id: 'site', label: 'Site', on: true, text: c => siteName(fleet.siteKey(c)) },
    { id: 'managed', label: 'Management', on: true, phone: 'chip', text: c => (c.mdmManaged ? 'Managed' : 'Unmanaged'), cell: c => (c.mdmManaged ? chip('Managed', 'ok') : chip('Unmanaged', 'bad')) },
    { id: 'token', label: 'Bootstrap token', on: true, phone: 'chip', text: c => TOKEN_WORD[token(c)] || '', cell: c => tokenCell(c, false), phoneCell: c => tokenCell(c, true) },
    { id: 'filevault', label: 'FileVault', phone: 'chip', text: c => FV_WORD[fleet.fvState(c)] || 'Unknown', cell: c => fvCell(c, false), phoneCell: c => fvCell(c, true) },
    { id: 'checkin', label: 'Last check-in', on: true, type: 'date', nowrap: true, phone: 'seen', text: c => day(c.lastContactTime), sort: c => c.lastContactTime, cell: seenCell },
    { id: 'unseen', label: 'Days since seen', type: 'number', text: c => { const n = fleet.daysSinceSeen(c); return n === null ? '' : fmt(n); }, sort: c => fleet.daysSinceSeen(c),
      cell: c => { const n = fleet.daysSinceSeen(c); return n === null ? null : (n >= stale ? h('span', { class: 't-warn' }, fmt(n)) : fmt(n)); },
      csv: c => { const n = fleet.daysSinceSeen(c); return n === null ? '' : String(n); },
      phoneText: c => { const n = fleet.daysSinceSeen(c); return n === null ? '' : `${count(n, 'day')} since seen`; } },
    { id: 'enrolled', label: 'Enrolled', ...dated('Enrolled', 'enrolledDate') },
    { id: 'purchased', label: 'Purchased', ...dated('Purchased', 'purchaseDate') },
    { id: 'warranty', label: 'Warranty ends', ...dated('Warranty ends', 'warrantyDate') },
    { id: 'mdmexpires', label: 'MDM profile expires', ...dated('MDM profile expires', 'mdmProfileExpires') },
    ...securityColumns(fleet, { chip, h, fmt, count, muted }),
    { id: 'firewall', label: 'Firewall', phone: 'chip', text: c => ON_WORD[fleet.firewallState(c)], cell: c => onCell(fleet.firewallState(c), 'Firewall', false), phoneCell: c => onCell(fleet.firewallState(c), 'Firewall', true) },
    { id: 'sip', label: 'SIP', phone: 'chip', text: c => ON_WORD[fleet.sipState(c)], cell: c => onCell(fleet.sipState(c), 'SIP', false, 'bad'), phoneCell: c => onCell(fleet.sipState(c), 'SIP', true, 'bad') },
    { id: 'gatekeeper', label: 'Gatekeeper', phone: 'chip', text: c => ON_WORD[fleet.gatekeeperState(c)], cell: c => onCell(fleet.gatekeeperState(c), 'Gatekeeper', false), phoneCell: c => onCell(fleet.gatekeeperState(c), 'Gatekeeper', true) },
    { id: 'xprotect', label: 'XProtect', mono: true, text: c => c.xprotectVersion || '',
      cell: c => (!c.xprotectVersion ? null : fleet.xprotectBehind(c) ? h('span', { class: 't-warn', title: `Older than the newest XProtect, ${fleet.securityFeed().xprotect.version}` }, c.xprotectVersion) : c.xprotectVersion) },
    freeColumn(fleet, { h, fmt }),
  ];
  const user = c => c.user || 'Unassigned';
  // Filters that would list nothing are left out.
  const filters = [{ id: 'all', label: 'All', count: C.length }, { id: 'managed', label: 'Managed', count: managed.length, test: c => c.mdmManaged }];
  if (unmanaged) filters.push({ id: 'unmanaged', label: 'Unmanaged', count: unmanaged, test: c => !c.mdmManaged });
  if (notEscrowed) filters.push({ id: 'token', label: 'No Bootstrap token', count: notEscrowed, test: c => token(c) === 'warn' });
  if (staleN) filters.push({ id: 'stale', label: `Not seen ${stale}+ days`, count: staleN, test: c => fleet.isStale(c, stale) });
  if (behind) filters.push({ id: 'behind', label: L.mac.target.isDefault ? 'Behind on macOS' : 'Below macOS target', count: behind, test: c => !fleet.meetsMacTarget(c, L) });
  const mdmSoon = c => fleet.mdmProfileExpiring(c), mdmN = C.filter(mdmSoon).length;
  if (mdmN) filters.push({ id: 'mdm-expiring', label: 'MDM profile expiring', count: mdmN, test: mdmSoon });
  const more = [
    ['exploited', 'Missing exploited-flaw fix', c => c.mdmManaged && fleet.exploitedExposed(c)],
    ['os-ended', 'macOS no longer patched', c => c.mdmManaged && fleet.osLineEnded(c)],
    ['sip-off', 'SIP off', c => c.mdmManaged && fleet.sipState(c) === 'off'],
    ['firewall-off', 'Firewall off', c => c.mdmManaged && fleet.firewallState(c) === 'off'],
    ['gatekeeper-off', 'Gatekeeper off', c => c.mdmManaged && fleet.gatekeeperState(c) === 'off'],
    ['low-disk', `Under ${fleet.LOW_DISK_GB.mac} GB free`, c => fleet.lowOnSpace(c)],
  ];
  for (const [id, label, test] of more) { const n = C.filter(test).length; if (n) filters.push({ id, label, count: n, test }); }

  const list = deviceList(ctx, {
    kind: 'c', id: 'computer-list', label: 'Computer list', title: 'All computers', plural: 'Computers', noun: 'computer',
    rows: C, columns, filters,
    defaults: { tablet: ['model', 'os', 'managed', 'checkin', 'site'], phone: ['fullName', 'model', 'site', 'os', 'managed', 'checkin'] },
    // As drawn: Site sits last; the assigned user rides under the name; a tablet folds the other identity columns in with it.
    layout(bp, shown) {
      const has = id => shown.some(c => c.id === id);
      const fold = bp === 'tablet' ? ['fullName', 'username', 'model', 'serial'] : [];
      const rest = shown.filter(c => !fold.includes(c.id));
      const ordered = [...rest.filter(c => c.id !== 'site'), ...rest.filter(c => c.id === 'site')];
      const join = parts => parts.filter(Boolean).join(' · ');
      return {
        nameSub: bp === 'tablet'
          ? c => join([user(c), has('username') && c.username, has('model') && c.hardwareModel, has('serial') && c.serialNumber])
          : (has('fullName') ? null : c => user(c)),
        columns: ordered.map(col => ({ col })),
      };
    },
    search: c => [c.name, c.serialNumber, c.hardwareModel, c.user, c.username],
    placeholder: 'Search name, serial, user or model', searchLabel: 'Search computers',
    link: c => href('computers', c.id),
    csv: { name: 'computers', kind: 'computers-csv' },
    onUserChange: () => forgetQuery(ctx),
  });
  if (arrived && ui.drawn) setTimeout(() => { if (ctx.alive()) list.reveal(); }, 0);
  ui.drawn = true;

  /* ── Bootstrap token ── */
  const share = n => `${(managed.length ? n / managed.length * 100 : 0).toFixed(2)}%`;
  const tokenBar = managed.length ? h('div', { class: 'bar', role: 'img', style: 'height: 12px',
    'aria-label': `${fmt(escrowed)} escrowed, ${fmt(notEscrowed)} not escrowed${unknown ? `, ${fmt(unknown)} unknown` : ''}` },
  h('span', { class: 'f-ok', style: { width: share(escrowed) } }),
  notEscrowed ? h('span', { class: 'f-bad', style: { width: share(notEscrowed) } }) : null,
  unknown ? h('span', { class: 'f-neutral', style: { width: share(unknown) } }) : null) : null;
  const showBtn = notEscrowed ? h('button', { type: 'button', class: ['btn', !desktop && 'btn-touch'], dataset: { act: 'show-token' },
    onclick: () => { forgetQuery(ctx); list.setFilter('token'); } }, `Show the ${count(notEscrowed, 'computer')}`) : null;
  const unknownLabel = 'Unknown or not supported';
  const tokenCard = ctx.bp === 'tablet'
    ? h('section', { class: 'card card-pad', 'aria-labelledby': 'c-tok', style: 'display: flex; flex-direction: column; gap: 12px' },
      h('h2', { class: 'h2', id: 'c-tok' }, 'Bootstrap token ', h('span', { class: 'label' }, '· managed computers only')),
      tokenBar,
      h('div', { class: 'lists-token-line' }, h('span', 'Escrowed ', h('b', fmt(escrowed))), h('span', { class: notEscrowed ? 't-bad' : null }, 'Not escrowed ', h('b', fmt(notEscrowed))),
        unknown ? h('span', `${unknownLabel} `, h('b', fmt(unknown))) : null, showBtn ? h('span', { style: 'margin-left: auto' }, showBtn) : null))
    : h('section', { class: 'card card-pad', 'aria-labelledby': 'c-tok', style: 'display: flex; flex-direction: column; gap: 14px' },
      h('div', h('h2', { class: 'h2', id: 'c-tok' }, 'Bootstrap token'), h('div', { class: 'label', style: 'margin-top: 2px' }, `Managed computers only (${fmt(managed.length)})`)),
      tokenBar,
      h('dl', { class: 'kv' }, h('dt', 'Escrowed'), h('dd', fmt(escrowed)), h('dt', 'Not escrowed'), h('dd', { class: notEscrowed ? 't-bad' : null }, fmt(notEscrowed)),
        unknown ? [h('dt', unknownLabel), h('dd', fmt(unknown))] : null),
      showBtn ? (phone ? showBtn : h('div', showBtn)) : null);

  const versions = versionsCard(ctx, { id: 'c-ver', title: 'macOS versions', list: C, field: 'operatingSystemVersion', kind: 'mac', target: L.mac, nameOf: v => `macOS ${v}`,
    sub: L.mac.target.isDefault ? (L.mac.latestMajor ? `Latest major is ${L.mac.latestMajor}` : '') : `Target: ${L.mac.target.label}` });
  const models = modelsCard(ctx, { id: 'c-mod', list: C, kind: 'computer', latestMajor: L.mac.latestMajor });

  /* ── Headline figures: one line, each that has a list filter applies it ── */
  const charts = chartsToggle(ctx.bp === 'tablet' ? [h('div', { class: 'lists-grid3' }, versions, models), tokenCard] : h('div', { class: 'lists-grid3' }, versions, models, tokenCard));
  const strip = summaryStrip('Computers at a glance', [
    { value: fmt(managed.length), label: `of ${fmt(C.length)} managed`, filter: unmanaged ? 'unmanaged' : null, title: unmanaged ? `Show the ${count(unmanaged, 'unmanaged computer')}` : null },
    { value: pct(onTarget, C.length), label: L.mac.target.isDefault ? `on ${L.mac.target.label}` : 'meeting the macOS target', filter: behind ? 'behind' : null, title: behind ? `Show the ${fmt(behind)} below the target` : null },
    notEscrowed ? { value: fmt(notEscrowed), label: 'no Bootstrap token', tone: 'bad', filter: 'token' } : null,
    staleN ? { value: fmt(staleN), label: `not seen ${stale}+ days`, tone: 'warn', filter: 'stale' } : null,
  ], { onFilter: id => { forgetQuery(ctx); list.setFilter(id); }, charts: charts.button });

  return h('div', { class: 'stack computers' },
    h('div', { class: 'lists-head' }, typeSwitch('computers', { computers: C.length, mobile: scope.mobile(f.mobile).length })),
    seenNote(ctx, { phone }), banner, strip, charts.panel,
    list.node);
}
