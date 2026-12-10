/* The pages of the app: one line per address.

   ╔══════════════════════════════════════════════════════════════════════╗
   ║ TO ADD A PAGE: put your module in pages/ and, on your route's line   ║
   ║ below, replace `page: null` with                                      ║
   ║     page: () => import('./pages/<your-file>.js')                      ║
   ║ That one line is the only change outside your own file.              ║
   ╚══════════════════════════════════════════════════════════════════════╝

   A route:
     path    the address after "#/". ":name" matches one segment and arrives
             in ctx.params (e.g. 'computers/:id' → ctx.params.id).
     title   the heading, the browser tab title and the name used on the
             "not built yet" and "no access" screens.
     page    null until the page exists; then a function that imports it.
     allow   optional: (can) => boolean. When it answers false the account sees
             the No access screen instead and the module is never loaded. `can`
             is the function from state.js — test capabilities, never role names.
     devices false for a page that shows no device: the only pages an account
             without can('viewDevices') (the Executive role) may open. Every
             other page needs viewDevices, whether or not it says so.
     nav     optional: where the shell lists it.
               group  'main' (the list) or 'admin' (pinned at the bottom)
               icon   a name from ICONS in ui.js
               label  text in the sidebar (default: title); a function () => text is fine
               tab    short label for the phone tab bar (or () => label | null); leave out to keep it off the bar
               rail   false to keep it off the tablet icon rail
               show   optional () => boolean, e.g. only when a feature is on
     section the nav entry to mark as current (default: the first segment of path)
     refresh true when the page shows fleet data: the header gets "Updated … ·
             Refresh" (a page can also set this itself with ctx.setHeader). */
import { settings } from './data.js';
import { can } from './state.js';

export const ROUTES = [
  // ── ONE LINE PER PAGE ─────────────────────────────────────────────────────
  { path: '',               title: 'Overview',            page: () => import('./pages/overview.js'), refresh: true, nav: { group: 'main', icon: 'overview', tab: 'Overview' } },
  { path: 'dashboard',      title: 'Dashboard',           page: () => import('./pages/dashboard.js'), devices: false, allow: can => can('viewDashboard'), nav: { group: 'main', icon: 'dashboard', tab: () => (can('viewDevices') ? null : 'Dashboard') } },
  { path: 'computers',      title: 'Computers',           page: () => import('./pages/computers.js'), refresh: true, nav: { group: 'main', icon: 'computers', tab: 'Computers' } },
  { path: 'computers/:id',  title: 'Computer',            page: () => import('./pages/computer.js') },
  { path: 'mobile',         title: 'Mobile devices',      page: () => import('./pages/mobile.js'), refresh: true, nav: { group: 'main', icon: 'mobile', tab: 'Mobile' } },
  { path: 'mobile/:id',     title: 'Mobile device',       page: () => import('./pages/mobile-device.js') },
  { path: 'apps',           title: 'Tracked apps',        page: () => import('./pages/apps.js'), refresh: true, nav: { group: 'main', icon: 'apps', tab: 'Apps' } },
  { path: 'apps/:bundleId', title: 'Tracked app',         page: () => import('./pages/apps.js'), refresh: true },
  { path: 'compliance',     title: 'Compliance',          page: () => import('./pages/compliance.js'), refresh: true, nav: { group: 'main', icon: 'compliance', show: () => settings.requirements().length > 0 || can('configure') } },
  { path: 'compliance/:id', title: 'Compliance requirement', page: () => import('./pages/compliance.js'), refresh: true },
  { path: 'roles',          title: 'Device roles',        page: () => import('./pages/roles.js'), refresh: true, nav: { group: 'main', icon: 'roles', label: () => settings.roleTool().name, show: () => settings.roleTool().enabled } },
  { path: 'health',         title: 'Management health',   page: () => import('./pages/health.js'), refresh: true, nav: { group: 'main', icon: 'health', label: 'Health' } },
  { path: 'replacement',    title: 'Replacement planning', page: () => import('./pages/replacement.js'), refresh: true, nav: { group: 'main', icon: 'replace', label: 'Replacement' } },
  { path: 'reports',        title: 'Reports',             page: () => import('./pages/reports.js'), nav: { group: 'main', icon: 'reports' } },
  { path: 'settings',       title: 'Settings',            page: () => import('./pages/settings.js'), allow: can => can('readSettings') || can('viewUsers'), nav: { group: 'admin', icon: 'settings', tab: 'Settings' } },
  { path: 'settings/:section', title: 'Settings',          page: () => import('./pages/settings.js'), allow: can => can('readSettings') || can('viewUsers') || can('viewAccessHistory') },
  { path: 'access-history', title: 'Settings',            page: () => import('./pages/settings.js'), allow: can => can('viewAccessHistory'), section: 'settings' },
  { path: 'profile',        title: 'Profile',             page: () => import('./pages/profile.js'), devices: false },
  { path: 'profile/access', title: 'Your access history', page: () => import('./pages/my-access.js'), devices: false },
  // ──────────────────────────────────────────────────────────────────────────
];

/** May this account open `route`? Pages that show devices need viewDevices (default deny), then the route's own allow. */
export const routeAllowed = (route, can) => (route.devices === false || can('viewDevices')) && (!route.allow || route.allow(can));
/** Where an account starts: the Overview, or the Dashboard for an account that sees no devices. */
export const homeHash = can => (can('viewDevices') ? '#/' : '#/dashboard');

/** '#/computers/12?filter=stale' → { route, params: { id: '12' }, query: { filter: 'stale' }, path: 'computers/12' }
    route is null when no line above matches. '#/overview' is the same page as '#/'. */
export function matchRoute(hash) {
  const [rawPath, rawQuery = ''] = String(hash || '').replace(/^#\/?/, '').split('?');
  const segs = rawPath.split('/').filter(Boolean).map(s => { try { return decodeURIComponent(s); } catch { return s; } });
  if (segs.length === 1 && segs[0] === 'overview') segs.length = 0;
  const query = Object.fromEntries(new URLSearchParams(rawQuery));
  for (const route of ROUTES) {
    const want = route.path.split('/').filter(Boolean);
    if (want.length !== segs.length) continue;
    const params = {};
    if (want.every((w, i) => (w.startsWith(':') ? ((params[w.slice(1)] = segs[i]), true) : w === segs[i]))) {
      return { route, params, query, path: segs.join('/') };
    }
  }
  return { route: null, params: {}, query, path: segs.join('/') };
}
/** The nav entry a route belongs to: 'computers/:id' → 'computers'. */
export const sectionOf = route => (route ? (route.section ?? route.path.split('/')[0]) : null);
/** href('computers', 12) → '#/computers/12'; href('mobile', { filter: 'stale' }) → '#/mobile?filter=stale' */
export function href(...parts) {
  const last = parts[parts.length - 1];
  const query = last && typeof last === 'object' ? parts.pop() : null;
  const q = query ? new URLSearchParams(Object.entries(query).filter(([, v]) => v !== null && v !== undefined && v !== '')).toString() : '';
  return '#/' + parts.map(p => encodeURIComponent(String(p))).join('/') + (q ? `?${q}` : '');
}
