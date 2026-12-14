/* The frame around every page: navigation (sidebar ≥1024, icon rail 600–1023,
   top bar + bottom tabs below 600), the site picker, the page heading, Refresh
   (in the sidebar's footer on a desktop, under the heading below that), and the
   profile menu.

   Four sections: Home, Devices, Insights and Reports, then Settings. The sidebar
   lists the Insights pages under Insights; the rail and the phone tabs reach them
   through the Insights page. The layout switches in theme.css; this file
   builds one set of elements that serves all three. */
import { h, icon, logo, popover, anchor, setChildren } from './ui.js';
import { state, on, can, user, roleLabel, setSite, setPrefs, SCHEMES, TEXT_SIZES, siteLimit, bp } from './state.js';
import { ROUTES, sectionOf, routeAllowed, homeHash, INSIGHT_SECTIONS } from './pages.js';
import { loadFleet, loadDashboard, loadSites, refreshAll, isRefreshing, refreshProgress, progressText, cacheTime, settings, scope } from './data.js';
import { agoText, fmtTime, fmtDate, initials } from './format.js';
import { openSearch, searchShortcut } from './search.js';

const navRoutes = () => ROUTES.filter(r => r.nav && routeAllowed(r, can) && (!r.nav.show || r.nav.show()));
// Search looks through the device lists, so only accounts that may see devices have it.
const homeLabel = () => (can('viewDevices') ? 'MDMLens, home' : 'MDMLens, dashboard');
const canSearch = () => settings.configured() && can('viewDevices');
const tabOf = r => (typeof r.nav.tab === 'function' ? r.nav.tab() : r.nav.tab);
const labelOf = r => (typeof r.nav.label === 'function' ? r.nav.label() : (r.nav.label || r.title));
const hrefOf = r => (r.nav && r.nav.href ? r.nav.href() : '#/' + r.path);
// An entry whose address is worked out (Devices) reads it again when clicked: it may have changed since the nav was drawn.
const follow = r => (r.nav && r.nav.href ? e => { if (e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) { e.preventDefault(); location.hash = r.nav.href(); } } : null);

/** Builds the shell inside `root`. onSignOut: called when Sign out is chosen.
    Returns { view, setHeader(header), setCurrent(section), focusHeading(), destroy() }. */
export function mountShell(root, { onSignOut }) {
  const offs = [];
  let current = null;
  let attnCount = 0;      // open Needs attention alerts, beside it in the menu
  let header = { title: '', sub: '', refresh: false, actions: null };
  let siteKeys = null;     // null until the fleet has loaded

  /* ── Navigation: three presentations of the same list ── */
  const side = h('nav', { class: 'side', 'aria-label': 'Main' });
  const rail = h('nav', { class: 'rail', 'aria-label': 'Main' });
  const tabs = h('nav', { class: 'tabs', 'aria-label': 'Main' });
  const sideSite = h('div', { class: 'side-site' });
  const sideStatus = h('div', { class: 'label side-status' });

  // Search: a field-shaped button in the sidebar, an icon on the rail and in the phone's top bar.
  const searchBtn = (cls, label) => h('button', { type: 'button', class: cls, 'aria-label': label ? null : 'Search devices', title: label ? 'Search devices (press /)' : 'Search devices', 'aria-haspopup': 'dialog',
    hidden: !canSearch() || null, dataset: { act: 'search' }, onclick: () => openSearch() }, icon('search', label ? 16 : 20), label ? [h('span', { style: 'flex-grow: 1; text-align: left' }, label), h('kbd', { class: 'kbd', 'aria-hidden': 'true' }, '/')] : null);

  function drawNav() {
    const list = navRoutes(), main = list.filter(r => r.nav.group === 'main'), admin = list.filter(r => r.nav.group === 'admin');
    const insights = list.filter(r => r.nav.group === 'insights');
    const inInsights = INSIGHT_SECTIONS.includes(current);
    // The sidebar marks the page itself; the rail and the tabs, which have no Insights sub-list, mark Insights for any of its pages.
    const cur = r => (sectionOf(r) === current ? 'page' : null);
    const curSection = r => (sectionOf(r) === current || (r.path === 'insights' && inInsights) ? 'page' : null);
    // Needs attention carries the number of open alerts not yet acknowledged.
    const badge = r => (r.path === 'attention' && attnCount ? h('span', { class: 'nav-badge', 'aria-label': `${attnCount} open` }, attnCount > 99 ? '99+' : String(attnCount)) : null);
    const item = r => h('a', { class: 'nav-item', href: hrefOf(r), 'aria-current': cur(r), onclick: follow(r) }, icon(r.nav.icon), labelOf(r), badge(r));
    const sub = r => h('a', { class: 'nav-item nav-sub', href: hrefOf(r), 'aria-current': cur(r) }, labelOf(r));
    const sideItem = r => (r.path === 'insights'
      ? h('div', { class: ['nav-group', inInsights && 'nav-group-open'] }, item(r), insights.length ? h('div', { class: 'nav-subs', role: 'group', 'aria-label': 'Insights' }, insights.map(sub)) : null)
      : item(r));
    setChildren(side,
      h('a', { class: 'side-logo', href: homeHash(can), 'aria-label': homeLabel() }, logo()),
      sideSite,
      searchBtn('side-search', 'Search devices'),
      h('div', { class: 'nav-list' }, main.map(sideItem)),
      h('div', { class: 'side-foot' }, h('hr', { class: 'divider', style: 'margin: 0 8px 8px' }), admin.map(item),
        h('button', { type: 'button', class: 'nav-item side-slim', onclick: () => setPrefs({ fullMenu: false }) }, icon('chevronLeft'), 'Icons only in Settings'), sideStatus));
    const railItem = r => h('a', { class: 'rail-item', href: hrefOf(r), 'aria-current': curSection(r), 'aria-label': badge(r) ? `${labelOf(r)}, ${attnCount} open` : labelOf(r), title: labelOf(r), onclick: follow(r) },
      icon(r.nav.icon, 20), badge(r) ? h('span', { class: 'rail-badge', 'aria-hidden': 'true' }, attnCount > 99 ? '99+' : String(attnCount)) : null);
    setChildren(rail,
      h('a', { class: 'rail-logo', href: homeHash(can), 'aria-label': homeLabel() }, h('img', { src: '/brand/mdmlens-badge-cobalt.svg', alt: '', width: 40, height: 17 })),
      searchBtn('rail-item rail-search'),
      main.filter(r => r.nav.rail !== false).map(railItem),
      h('span', { style: 'margin-top: auto' }),
      admin.map(railItem),
      h('button', { type: 'button', class: 'rail-item rail-wide', 'aria-label': 'Show the full menu', title: 'Show the full menu', onclick: () => setPrefs({ fullMenu: true }) }, icon('chevronRight', 20)));
    setChildren(tabs, list.filter(r => r.nav.group !== 'insights' && tabOf(r)).map(r =>
      h('a', { class: 'tab-item', href: hrefOf(r), 'aria-current': curSection(r), onclick: follow(r) }, icon(r.nav.icon, 20), tabOf(r))));
  }

  /* ── Site picker: one per layout, all showing state.site ── */
  const sitePickers = [];
  function siteControl({ id, cls, labelled }) {
    const wrap = h('div', { class: cls });
    sitePickers.push({ wrap, id, labelled });
    return wrap;
  }
  function drawSites() {
    const limit = siteLimit(), fixed = limit && limit.length === 1;
    for (const p of sitePickers) {
      if (fixed) {
        // An account limited to one site has nothing to pick.
        setChildren(p.wrap, p.labelled ? h('div', { class: 'label' }, 'Site') : null,
          h('div', { class: 'site-fixed' }, scope.name(limit[0])),
          p.labelled ? h('div', { class: 'label', style: 'margin-top: 2px' }, 'Your account is limited to this site') : null);
        continue;
      }
      const keys = ['all', ...(siteKeys || [])];
      if (!keys.includes(state.site)) keys.push(state.site);
      const select = h('select', { id: p.id, class: 'field btn-touch-sm', 'aria-label': p.labelled ? null : 'Site', onchange: e => setSite(e.target.value) },
        keys.map(k => h('option', { value: k, selected: k === state.site }, scope.name(k))));
      select.value = state.site;
      setChildren(p.wrap, p.labelled ? h('label', { class: 'label', for: p.id, style: 'display: block; margin-bottom: 6px; padding-left: 4px' }, 'Site') : null, select);
    }
  }

  /* ── Profile button and menu ── */
  function profileMenu(close) {
    const u = user() || {};
    const pressed = (group, id) => String(state.prefs[group] === id);
    const schemeBtns = SCHEMES.map(s => h('button', { type: 'button', class: 'menu-item menu-item-touch-sm', 'aria-pressed': pressed('scheme', s.id), dataset: { scheme: s.id },
      onclick: e => { setPrefs({ scheme: s.id }); sync(e.currentTarget.parentNode, 'scheme'); } },
      h('span', { style: 'display: inline-flex; gap: 3px', 'aria-hidden': 'true' }, s.dots.map(c => h('span', { class: 'dot', style: { background: c } }))), s.name));
    const sizeBtns = TEXT_SIZES.map(s => h('button', { type: 'button', class: 'menu-item menu-item-touch-sm', 'aria-pressed': pressed('textSize', s.id), dataset: { textSize: s.id },
      onclick: e => { setPrefs({ textSize: s.id }); sync(e.currentTarget.parentNode, 'textSize'); } }, s.name));
    const sync = (group, key) => group.querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset[key] === state.prefs[key])));
    const go = (label, href) => h('a', { class: 'menu-item menu-item-touch-sm', href, onclick: () => close(false) }, label);
    // Pages the current layout's navigation has no room for.
    const size = bp(), extra = navRoutes().filter(r => r.nav.group === 'main' && (size === 'phone' ? !tabOf(r) : (size === 'tablet' && r.nav.rail === false)));
    const adminRoute = ROUTES.find(r => r.path === 'settings');
    return [
      h('div', { class: 'menu-who' }, h('span', { class: 'avatar', 'aria-hidden': 'true' }, initials(u.name || u.username)),
        h('div', { style: 'min-width: 0' }, h('div', { style: 'font-weight: 600; overflow-wrap: anywhere' }, u.name || u.username), h('div', { class: 'label' }, `${u.username} · ${roleLabel()}`))),
      h('hr', { class: 'divider' }),
      h('div', { style: 'padding: 12px 8px 8px' },
        h('div', { class: 'label', style: 'padding: 0 10px 6px', id: 'pm-scheme' }, 'Preferences · Appearance'),
        h('div', { role: 'group', 'aria-labelledby': 'pm-scheme', class: 'menu-list' }, schemeBtns),
        h('div', { class: 'label', style: 'padding: 12px 10px 6px', id: 'pm-size' }, 'Text size'),
        h('div', { role: 'group', 'aria-labelledby': 'pm-size', class: 'menu-list' }, sizeBtns)),
      h('hr', { class: 'divider' }),
      h('div', { class: 'menu-list', style: 'padding: 8px' },
        go('Profile', '#/profile'),
        extra.map(r => go(labelOf(r), hrefOf(r))),
        adminRoute && adminRoute.allow(can) ? go('Settings', '#/settings') : null,
        h('button', { type: 'button', class: 'menu-item menu-item-touch-sm', onclick: () => { close(false); onSignOut(); } }, 'Sign out')),
    ];
  }
  function profileButton(compact) {
    const u = user() || {};
    const btn = h('button', { type: 'button', class: compact ? 'btn btn-icon btn-touch profile-btn' : 'btn profile-btn', 'aria-haspopup': 'true', 'aria-expanded': 'false',
      'aria-label': compact ? 'Profile and preferences' : null, title: compact ? (u.name || u.username) : null,
      onclick: () => popover(btn, profileMenu, { width: compact ? 300 : 280, label: 'Profile and preferences' }) },
      h('span', { class: 'avatar', 'aria-hidden': 'true' }, initials(u.name || u.username)),
      compact ? null : [h('span', { class: 'profile-name' }, u.name || u.username), icon('chevronDown', 14, 2.2)]);
    return anchor(btn);
  }

  /* ── Page heading ── */
  const h1 = h('h1', { class: 'h1', tabindex: '-1' });
  const sub = h('div', { class: 'sub', style: 'margin-top: 2px' });
  const updated = h('span', { class: 'label head-updated' });
  const refreshBtn = h('button', { type: 'button', class: 'btn head-refresh', onclick: () => refreshAll() }, 'Refresh');
  const extras = h('div', { class: 'head-extras' });
  const actions = h('div', { class: 'page-actions' }, updated, refreshBtn, extras);
  const view = h('div', { id: 'view', class: 'view' });
  const main = h('main', { class: 'page', id: 'main' },
    h('header', { class: 'page-head' },
      h('div', { class: 'page-title' }, h1, sub),
      siteControl({ id: 'site-head', cls: 'head-site' }),
      actions,
      h('div', { class: 'head-profile head-profile-full' }, profileButton(false)),
      h('div', { class: 'head-profile head-profile-compact' }, profileButton(true))),
    view);
  const topSearch = searchBtn('btn btn-icon btn-touch');
  const topbar = h('header', { class: 'topbar' },
    h('div', { class: 'topbar-row' }, h('a', { href: homeHash(can), class: 'topbar-logo', 'aria-label': homeLabel() }, logo()), h('span', { style: 'flex-grow: 1' }), topSearch, profileButton(true)),
    siteControl({ id: 'site-top', cls: 'topbar-site' }));
  sitePickers.push({ wrap: sideSite, id: 'site-side', labelled: true });

  // The sidebar's footer: the connection, how fresh the data is, Refresh, the version.
  const sideFresh = h('span');
  const sideRefresh = h('button', { type: 'button', class: 'btn btn-sm side-refresh', onclick: () => refreshAll() }, icon('refresh', 14), 'Refresh');
  const sideVersion = h('span');
  setChildren(sideStatus, h('span', { class: 'side-conn' }), sideFresh, sideRefresh, sideVersion);

  function drawStatus() {
    const t = cacheTime(), connected = settings.configured();
    const sameDay = t && new Date(t).toDateString() === new Date().toDateString();
    const v = state.status?.version, rel = state.status?.release;
    const busyNow = isRefreshing();
    const far = busyNow ? progressText(refreshProgress()) : '';
    sideStatus.firstChild.textContent = connected ? 'Jamf Pro connected' : 'Jamf Pro not connected';
    setChildren(sideFresh, busyNow ? (far ? `Refreshing: ${far}` : 'Refreshing from Jamf Pro…') : t ? `Data from ${sameDay ? fmtTime(t) : fmtDate(t)}` : '');
    sideFresh.title = t && !busyNow ? (agoText(t) || '') : '';
    sideRefresh.hidden = !connected;
    sideRefresh.disabled = busyNow;
    setChildren(sideRefresh, icon('refresh', 14), busyNow ? 'Refreshing…' : 'Refresh');
    setChildren(sideVersion, v ? `Version ${[rel, v === 'dev' ? 'dev build' : v.slice(0, 7)].filter(Boolean).join(' · ')}` : '');
    // Below 1024 there is no sidebar: the heading carries "Updated … · Refresh" on pages that show fleet data.
    const showRefresh = !!header.refresh && connected;
    actions.hidden = !showRefresh && !extras.childNodes.length;
    updated.hidden = refreshBtn.hidden = !showRefresh;
    setChildren(updated, busyNow ? (far ? `Refreshing: ${far}` : 'Refreshing from Jamf Pro…') : (agoText(t) || 'Not loaded yet'), h('span', { class: 'head-connected' }, ' · Jamf Pro connected'));
    refreshBtn.disabled = busyNow;
    refreshBtn.textContent = busyNow ? 'Refreshing…' : 'Refresh';
  }
  function drawHeader() {
    h1.textContent = header.title || '';
    sub.textContent = header.sub || '';
    sub.hidden = !header.sub;
    setChildren(extras, header.actions || null);
    drawStatus();
  }

  // Worked out the way the Needs attention page does (attention-common.js), loaded only for accounts that see alerts.
  let counting = 0;
  async function countAttention() {
    const mine = ++counting;
    let n = 0;
    try { if (settings.configured() && can('seeAlerts') && can('viewDevices')) n = await (await import('./pages/attention-common.js')).openCount(); } catch { n = attnCount; }
    if (mine === counting && n !== attnCount) { attnCount = n; drawNav(); }
  }

  async function loadSiteList() {
    if (!settings.configured()) { siteKeys = []; drawSites(); return; }
    try {
      if (!can('viewDevices')) { siteKeys = (await loadDashboard()).sites.map(x => x.key); await loadSites(); }      // no device lists for this account
      else {
        const f = await loadFleet();
        siteKeys = scope.keys(f.computers, f.mobile, f.sites);
      }
    } catch { siteKeys = siteKeys || []; }
    drawSites(); drawStatus();
  }

  const app = h('div', { class: 'app' },
    h('a', { class: 'skip-link', href: '#main', onclick: e => { e.preventDefault(); h1.focus(); } }, 'Skip to content'),
    side, rail, h('div', { class: 'col' }, topbar, main, tabs));
  setChildren(root, app);
  drawNav(); drawSites(); drawHeader(); loadSiteList(); countAttention();
  // Settings, on a desktop, gives the room to its own menu: the app menu shrinks to icons there unless the full one is asked for.
  const slim = () => { app.classList.toggle('app-settings', current === 'settings'); app.classList.toggle('app-slim', current === 'settings' && !state.prefs.fullMenu); };
  slim();
  offs.push(on('prefs', slim));

  offs.push(on('site', () => { drawSites(); }));
  offs.push(on('status', () => { drawNav(); drawSites(); drawStatus(); topSearch.hidden = !canSearch(); countAttention(); }));
  document.addEventListener('keydown', searchShortcut);
  offs.push(() => document.removeEventListener('keydown', searchShortcut));
  offs.push(on('data', () => { loadSiteList(); countAttention(); }));
  offs.push(on('alerts', () => countAttention()));
  offs.push(on('site', () => countAttention()));
  offs.push(on('refreshing', drawStatus));
  offs.push(on('refresh-progress', drawStatus));
  const tick = setInterval(drawStatus, 30000);

  return {
    view,
    /** header: { title, sub, refresh, actions (node or array) } — missing keys keep their value. */
    setHeader(patch) { header = { ...header, ...patch }; drawHeader(); },
    setCurrent(section) { if (section !== current) { current = section; drawNav(); slim(); } },
    focusHeading() { h1.focus({ preventScroll: true }); },
    destroy() { offs.forEach(off => off()); clearInterval(tick); },
  };
}
