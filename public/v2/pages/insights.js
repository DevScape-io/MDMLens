/* Insights: the pages that each look at one topic across the fleet (tracked
   apps, compliance, device roles, management health, replacement planning).
   The sidebar lists them under Insights; on the icon rail and the phone tab bar
   this page is how they are reached. One card per page, with its headline figure
   where one is cheap to work out from the cached lists. */
import { h, icon } from '../ui.js';
import { fleet } from '../fleet.js';
import { can } from '../state.js';
import { loadFleet, settings, scope } from '../data.js';
import { fmt, pct, count } from '../format.js';
import { ROUTES, routeAllowed } from '../pages.js';
import { ensureStyle } from './lists-common.js';
import { notConnected, fleetBanners } from './detail-common.js';

export default { render };

const ABOUT = {
  apps: 'Which devices run an old version of the apps you track.',
  compliance: 'Apps, profiles and settings every device must have, and which devices miss them.',
  roles: 'Mobile devices by the role they were given, by site.',
  health: 'What keeps Jamf Pro managing your devices: tokens, certificates, MDM profiles and updates.',
  replacement: 'Devices that cannot run the target OS, by model and site.',
};

async function render(ctx) {
  ensureStyle();
  const pages = ROUTES.filter(r => r.nav && r.nav.group === 'insights' && routeAllowed(r, can) && (!r.nav.show || r.nav.show()));
  ctx.setHeader({ sub: ctx.bp === 'phone' ? '' : 'Pages that each look at one topic across the fleet', refresh: settings.configured(), actions: null });
  if (!settings.configured()) return h('div', { class: 'stack' }, notConnected(), cards(pages, {}));

  const f = await loadFleet();
  const C = scope.computers(f.computers), M = scope.mobile(f.mobile), L = f.targets, stale = settings.staleDays();
  const figure = {};
  const safely = (id, fn) => { try { figure[id] = fn(); } catch { /* the card shows without a figure */ } };

  safely('apps', () => {
    const specs = settings.trackedApps();
    if (!specs.length) return { value: '0', text: 'apps tracked' };
    let behind = 0;
    for (const spec of specs) {
      const mac = fleet.appPlatform(spec) === 'mac', all = mac ? f.computers : f.mobile;
      behind += fleet.appStats(spec, mac ? scope.computers(all) : scope.mobile(all), all).outdated.length;
    }
    return behind ? { value: fmt(behind), text: `out-of-date installs across ${count(specs.length, 'tracked app')}`, tone: 'warn' } : { value: fmt(specs.length), text: `tracked ${specs.length === 1 ? 'app' : 'apps'}, all up to date` };
  });
  safely('compliance', () => {
    const n = settings.requirements().length;
    return { value: fmt(n), text: n === 1 ? 'requirement' : 'requirements' };
  });
  safely('roles', () => {
    const stats = fleet.roleStats(M, L, stale), withRole = stats.filter(x => x.role).reduce((s, x) => s + x.count, 0);
    return { value: pct(withRole, M.length), text: `of ${count(M.length, 'mobile device')} have a role` };
  });
  safely('replacement', () => {
    const n = fleet.replacementList(C, M, L).length;
    return { value: fmt(n), text: n === 1 ? 'device cannot run the target OS' : 'devices cannot run the target OS', tone: n ? 'warn' : null };
  });

  return h('div', { class: 'stack' }, fleetBanners(f, ctx), cards(pages, figure));
}

function cards(pages, figure) {
  return h('div', { class: 'lists-apps', role: 'list', 'aria-label': 'Insights' }, pages.map(r => {
    const label = typeof r.nav.label === 'function' ? r.nav.label() : r.title;
    const fig = figure[r.path];
    return h('a', { class: 'card lists-linkcard', role: 'listitem', href: '#/' + r.path, dataset: { insight: r.path } },
      h('div', { style: 'display: flex; align-items: center; gap: 8px; font-weight: 600' }, icon(r.nav.icon), label),
      fig ? h('div', { style: 'display: flex; align-items: baseline; gap: 6px; margin-top: 4px' }, h('span', { class: ['num', fig.tone && `t-${fig.tone}`], style: 'font-size: 22px' }, fig.value), h('span', { class: 'sub' }, fig.text)) : null,
      h('div', { class: 'sub' }, ABOUT[r.path] || ''));
  }));
}
