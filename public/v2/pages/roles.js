/* Device roles: #/roles. The role each mobile device was given by Jamf Setup
   (or the in-house tool named in Settings → Device roles), read from one extension
   attribute. Read-only: nothing is written to Jamf Pro.

   The figures are fleet.roleStats(), the same ones the Overview card, the
   mobile list and the roles report use. */
import { h, bar, downloadCsv, icon } from '../ui.js';
import { fleet } from '../fleet.js';
import { state, can, setSite } from '../state.js';
import { loadFleet, settings, scope } from '../data.js';
import { fmt, pct, count } from '../format.js';
import { href } from '../pages.js';
import { pageHead, clearPageHead, notConnected, notice, fleetBanners, NO_ROLE } from './detail-common.js';

// A table that scrolls inside its card holds text for screen readers (the "0" behind a dash).
// That text is placed absolutely, so the scrolling box must be its anchor or it widens the page.
const HOLD = 'position: relative';
const ROLE_COLS = 8;          // roles with their own column in "Roles by site"; smaller ones fold into "Other roles"

export default { render };

async function render(ctx) {
  const rt = settings.roleTool();
  const title = `${rt.name} roles`;
  if (!settings.configured()) {
    clearPageHead();
    ctx.setHeader({ title, sub: '', refresh: false, actions: null });
    return notConnected();
  }
  if (!rt.enabled) {
    clearPageHead();
    ctx.setHeader({ title, sub: 'The role each shared iPad or iPhone was given.', refresh: false, actions: null });
    return notice('Roles are not turned on', [
      'An administrator can turn them on and choose the extension attribute that holds the role under Settings → Device roles.',
    ], [
      can('configure') ? h('a', { class: 'btn btn-primary', href: '#/settings/roles', dataset: { act: 'roles-settings' } }, 'Open Settings') : null,
      h('a', { class: ['btn', !can('configure') && 'btn-primary'], href: '#/' }, 'Back to Overview'),
    ]);
  }

  const f = await loadFleet();
  const phone = ctx.bp === 'phone', desktop = ctx.bp === 'desktop';
  const site = state.site, L = f.targets, stale = settings.staleDays();
  const siteName = k => scope.name(k, f.sites);
  const M = scope.mobile(f.mobile);
  const stats = fleet.roleStats(M, L, stale);
  const roles = stats.filter(x => x.role), none = (stats.find(x => !x.role) || { count: 0 }).count, withRole = M.length - none;
  const osHead = L.ios.target.isDefault ? 'On latest OS' : 'Meeting OS target';
  const linkOf = x => (x.role ? href('mobile', { role: x.role }) : href('mobile', { norole: 1 }));

  ctx.setHeader({
    title,
    sub: `${siteName(site)} · ${fmt(M.length)} mobile ${M.length === 1 ? 'device' : 'devices'} · role read from the extension attribute “${rt.attribute}”`,
    refresh: true,
    actions: phone ? null : h('a', { class: 'btn', href: href('reports', { type: 'roles' }), dataset: { act: 'roles-report' } }, icon('download', 16), `${rt.name} roles report`),
  });
  pageHead(ctx, { crumbs: [{ label: 'Insights', href: '#/insights' }, { label: rt.name }] });

  /* ── Headline cards ── */
  const stat = (key, label, value, foot, tone) => h('div', { class: 'card stat-card', dataset: { stat: key }, style: phone ? 'padding: 12px; gap: 2px' : null },
    h('span', { class: 'label' }, label), h('span', { class: ['num', tone && `t-${tone}`], style: phone ? 'font-size: 22px' : null }, value),
    foot && !phone ? h('span', { class: 'sub' }, foot) : null);
  const cards = h('section', { 'aria-label': 'Roles at a glance', class: phone ? null : 'grid-cards',
    style: phone ? 'display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px' : 'grid-template-columns: repeat(3, minmax(0, 1fr))' },
    stat('with', 'With a role', pct(withRole, M.length), `${fmt(withRole)} of ${count(M.length, 'mobile device')}`),
    stat('roles', 'Roles in use', fmt(roles.length), roles[0] ? `Largest: ${roles[0].role}` : 'None yet'),
    stat('none', NO_ROLE, fmt(none), none ? `${rt.name} not run, or the role was cleared` : 'Every device has a role', none ? 'warn' : null));

  /* ── Devices by role ── */
  function byRole() {
    const csv = M.length ? h('button', { type: 'button', class: ['btn', phone && 'btn-touch'], dataset: { act: 'csv' }, onclick: () => downloadCsv({
      name: 'device-roles', kind: 'roles-csv',
      header: ['Role', 'Devices', 'Share of devices', 'Managed', 'Managed share', osHead, `${osHead} share`, `Not seen ${stale}+ days`],
      rows: stats.map(x => [x.role || NO_ROLE, x.count, pct(x.count, M.length), x.managed, pct(x.managed, x.count), x.onTarget, pct(x.onTarget, x.count), x.stale]),
    }) }, icon('download', 16), 'CSV') : null;
    const head = h('div', { style: `display: flex; flex-wrap: wrap; align-items: center; gap: 10px; padding: ${phone ? '16px 16px 8px' : '18px 20px 6px'}` },
      h('div', { style: 'flex: 1 1 200px; min-width: 0' }, h('h2', { class: 'h2', id: 'h-role' }, 'Devices by role'),
        phone ? null : h('div', { class: 'sub', style: 'margin-top: 2px' }, 'Select a role to see its devices. Most devices first.')),
      csv);
    const share = x => Math.max(x.count / Math.max(1, M.length) * 100, 1);
    if (!M.length) return h('section', { class: 'card', 'aria-labelledby': 'h-role' }, head, h('div', { class: 'sub', style: `padding: 4px ${phone ? 16 : 20}px 18px` }, 'No mobile devices.'));
    if (phone) {
      return h('section', { class: 'card', 'aria-labelledby': 'h-role', dataset: { part: 'by-role' } }, head, stats.map(x =>
        h('a', { class: 'detail-rowlink', style: 'flex-direction: column; align-items: stretch; gap: 6px', href: linkOf(x), dataset: { role: x.role } },
          h('div', { style: 'display: flex; gap: 8px' }, h('span', { style: 'flex: 1 1 auto; min-width: 0; font-weight: 600; overflow-wrap: anywhere' }, x.role || NO_ROLE),
            h('span', { style: 'white-space: nowrap' }, `${fmt(x.count)} · ${pct(x.count, M.length)}`)),
          h('div', { class: 'bar' }, h('span', { class: x.role ? null : 'f-neutral', style: { width: `${share(x).toFixed(1)}%` } })),
          h('div', { class: 'label' }, `${pct(x.managed, x.count)} managed · ${pct(x.onTarget, x.count)} ${osHead.charAt(0).toLowerCase() + osHead.slice(1)} · `,
            h('span', { class: x.stale ? 't-warn' : null }, `${fmt(x.stale)} not seen ${stale}+ days`)))));
    }
    const wrap = desktop ? null : 'white-space: normal';
    return h('section', { class: 'card', 'aria-labelledby': 'h-role', dataset: { part: 'by-role' } }, head,
      h('div', { class: 'scroll-x', style: HOLD }, h('table', { class: ['tbl', !desktop && 'tight'], style: desktop ? 'min-width: 860px' : 'min-width: 600px' },
        h('thead', h('tr', h('th', { scope: 'col' }, 'Role'), h('th', { scope: 'col', style: `width: ${desktop ? 22 : 18}%` }, 'Share of devices'),
          h('th', { scope: 'col', class: 'r' }, 'Devices'), h('th', { scope: 'col', class: 'r' }, 'Share'), h('th', { scope: 'col', class: 'r' }, 'Managed'),
          h('th', { scope: 'col', class: 'r', style: wrap }, osHead), h('th', { scope: 'col', class: 'r', style: wrap }, `Not seen ${stale}+ days`))),
        h('tbody', stats.map(x => h('tr', { dataset: { role: x.role } },
          h('td', h('a', { class: 'link detail-name', href: linkOf(x) }, x.role || NO_ROLE)),
          h('td', h('div', { class: 'bar', role: 'img', 'aria-label': `${pct(x.count, M.length)} of devices` }, h('span', { class: x.role ? null : 'f-neutral', style: { width: `${share(x).toFixed(1)}%` } }))),
          h('td', { class: 'r' }, fmt(x.count)), h('td', { class: 'r' }, pct(x.count, M.length)),
          h('td', { class: 'r' }, pct(x.managed, x.count)), h('td', { class: 'r' }, pct(x.onTarget, x.count)),
          h('td', { class: 'r' }, x.stale ? h('span', { class: 't-warn' }, fmt(x.stale)) : [h('span', { class: 'muted', 'aria-hidden': 'true' }, '–'), h('span', { class: 'sr-only' }, '0')])))))));
  }

  /* ── Roles by site: always the whole fleet, one row per site, the picked site marked ── */
  function bySite() {
    const all = f.mobile;
    if (!all.length) return null;
    const whole = fleet.roleStats(all, L, stale);
    const names = whole.filter(x => x.role).map(x => x.role);
    const lead = names.slice(0, ROLE_COLS), folded = names.length - lead.length;
    // Columns: label, where a count links to (null = no list for it), test
    const cols = lead.map(x => ({ label: x, query: { role: x }, test: y => y === x }));
    if (folded > 0) cols.push({ label: `Other roles (${fmt(folded)})`, query: null, test: y => !!y && !lead.includes(y) });
    if (whole.some(x => !x.role)) cols.push({ label: phone ? 'No role' : NO_ROLE, query: { norole: 1 }, test: y => !y });
    const keys = scope.keys([], all, f.sites);
    const line = (k, label, isTotal) => {
      const devices = fleet.bySite(all, k);
      return h('tr', { class: [isTotal && 'total', k === site && !isTotal && 'is-here'], 'aria-current': k === site && !isTotal ? 'true' : null, dataset: { site: k } },
        h(isTotal ? 'td' : 'th', { scope: isTotal ? null : 'row', style: isTotal ? null : 'font-weight: 500' }, label),
        cols.map(c => {
          const n = devices.filter(d => c.test(fleet.roleOf(d))).length;
          if (!n) return h('td', { class: 'r muted' }, h('span', { 'aria-hidden': 'true' }, '–'), h('span', { class: 'sr-only' }, '0'));
          return h('td', { class: 'r' }, c.query && !isTotal
            ? h('a', { class: 'link link-plain', href: href('mobile', c.query), title: `${label} · ${c.label}`, onclick: () => setSite(k) }, fmt(n)) : fmt(n));
        }),
        h('td', { class: 'r', style: 'font-weight: 600' }, fmt(devices.length)));
    };
    return h('section', { class: 'card', 'aria-labelledby': 'h-grid', dataset: { part: 'by-site' } },
      h('div', { style: `padding: ${phone ? '16px 16px 6px' : '18px 20px 6px'}` }, h('h2', { class: 'h2', id: 'h-grid' }, 'Roles by site'),
        h('div', { class: phone ? 'label' : 'sub', style: 'margin-top: 2px' }, phone ? 'Scroll sideways for more roles'
          : `Always the whole fleet${site === 'all' ? '' : `, with ${siteName(site)} marked`}. Select a number to see those devices at that site.`)),
      h('div', { class: 'scroll-x', style: HOLD, tabindex: '0', role: 'region', 'aria-label': 'Roles by site' }, h('table', { class: 'tbl', style: { 'min-width': `${Math.max(360, 150 + (cols.length + 1) * 78)}px` } },
        h('thead', h('tr', h('th', { scope: 'col' }, 'Site'), cols.map(c => h('th', { scope: 'col', class: 'r' }, c.label)), h('th', { scope: 'col', class: 'r' }, 'Devices'))),
        h('tbody', keys.map(k => line(k, siteName(k), false)), keys.length > 1 ? line('all', 'All sites', true) : null))));
  }

  return h('div', { class: 'stack', dataset: { page: 'roles' } },
    fleetBanners(f, ctx, ['mobile']),
    cards,
    byRole(),
    bySite());
}
