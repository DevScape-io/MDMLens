/* Hash routing: turns the address into a page from pages.js, checks the
   account may open it, and draws it inside the shell. */
import { h, setChildren, loadingState, errorState, closePopover } from './ui.js';
import { matchRoute, sectionOf, routeAllowed, homeHash } from './pages.js';
import { state, on, can, user, roleLabel, bp } from './state.js';
import { settings } from './data.js';

let shell = null, token = 0, lastPath = null, started = false;
const keep = new Map();        // path → the page's own UI state, kept while the app is open
const offs = [];

/** Go to an address: navigate('#/computers'). The same address draws the page again. */
export function navigate(hash) {
  if (location.hash === hash) render(); else location.hash = hash;
}
/** Draw the current page again (after its own data changed, for example). */
export function rerender() { return render(); }

export function startRouter(theShell) {
  shell = theShell; lastPath = null; keep.clear();
  if (!started) { started = true; window.addEventListener('hashchange', () => { if (shell) render(); }); }
  // Whatever a page shows depends on these, so the page is simply drawn again.
  offs.push(on('site', render), on('data', render), on('bp', render), on('status', render));
  return render();
}
export function stopRouter() {
  shell = null; token++;
  offs.splice(0).forEach(off => off());
}

function screen(title, lines, buttons) {
  return h('section', { class: 'card notice' }, h('h2', { class: 'h1' }, title),
    lines.map(l => h('div', { class: 'sub' }, l)),
    h('div', { class: 'notice-actions' }, buttons));
}
const backBtn = () => h('a', { class: 'btn btn-primary', href: homeHash(can) }, can('viewDevices') ? 'Back to Overview' : 'Back to Dashboard');

/** The No access screen. `what` names the page or thing. */
export function noAccess(what) {
  const u = user() || {};
  return screen("You don't have access to this page", [
    [`${what} is not part of your role. Your account, `, h('span', { class: 'mono' }, u.username || ''), `, is ${/^[AEIOU]/.test(roleLabel()) ? 'an' : 'a'} ${roleLabel()}.`],
    'If you need it, ask an MDMLens administrator to change your role.',
  ], [backBtn(), h('a', { class: 'btn', href: '#/profile' }, 'View your profile')]);
}
const notBuilt = title => screen(`${title} is not built yet`, [
  'This part of the new MDMLens is still being made. The rest of the menu works as usual.'], [backBtn()]);
const notFound = () => screen('There is no page at this address', [
  'The link may be out of date. Use the menu, or start again from the overview.'], [backBtn()]);

async function render() {
  if (!shell) return;
  const mine = ++token, sh = shell;
  closePopover();
  let m = matchRoute(location.hash);
  // An account that sees no devices starts on the Dashboard, not the Overview.
  if (m.route && m.route.path === '' && !can('viewDevices')) { history.replaceState(null, '', homeHash(can)); m = matchRoute(location.hash); }
  const route = m.route;
  const fresh = m.path !== lastPath;          // a different page, not the same one drawn again
  const first = lastPath === null;
  lastPath = m.path;
  const title = route ? route.title : 'Page not found';
  sh.setCurrent(sectionOf(route));
  if (fresh) sh.setHeader({ title, sub: '', refresh: !!(route && route.refresh && route.page), actions: null });
  document.title = `${title} · MDMLens${settings.orgName() ? ` — ${settings.orgName()}` : ''}`;
  const show = (...nodes) => { if (mine === token && shell === sh) setChildren(sh.view, nodes); };
  const arrive = () => { if (fresh && !first && mine === token) { window.scrollTo(0, 0); sh.focusHeading(); } };

  if (!route) { show(notFound()); return arrive(); }
  if (!routeAllowed(route, can)) { sh.setHeader({ refresh: false }); show(noAccess(route.title)); return arrive(); }
  if (!route.page) { show(notBuilt(route.title)); return arrive(); }

  // A new page shows its skeleton if the data takes a moment; the same page
  // drawn again keeps what is on screen until the new version is ready.
  const wait = fresh ? setTimeout(() => show(loadingState(route.refresh ? 'cards' : 'rows')), first ? 0 : 150) : null;
  if (!keep.has(m.path)) keep.set(m.path, {});
  const ctx = {
    route, params: m.params, query: m.query, path: m.path,
    bp: bp(), site: state.site,
    keep: keep.get(m.path),
    view: sh.view,
    alive: () => mine === token && shell === sh,
    setHeader: patch => { if (mine === token && shell === sh) sh.setHeader(patch); },
    show, rerender, navigate,
  };
  try {
    const mod = await route.page();
    const page = mod.default || mod;
    const out = await page.render(ctx);
    clearTimeout(wait);
    if (out) show(out);
    arrive();
  } catch (err) {
    clearTimeout(wait);
    if (mine !== token || shell !== sh) return;
    if (err && (err.signInRequired || err.mustChangePassword)) return;      // app.js is already changing screens
    if (err && err.forbidden) { sh.setHeader({ refresh: false }); show(noAccess(title)); return; }
    console.error(`[page ${m.path || 'overview'}]`, err);
    show(errorState(err, { what: `${title} could not be shown`, retry: render }));
  }
}
