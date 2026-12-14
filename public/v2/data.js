/* Cached loaders. Every page asks here instead of calling the API itself, so
   two pages never fetch the same list twice and Refresh reaches all of them.

   The lists hold every device the account may see (the server applies site
   limits). The site picked in the shell is applied in the browser — use
   scope.computers() / scope.mobile() — so changing site needs no new request.

     const { computers, mobile } = await loadFleet();
     const mine = scope.computers(computers);

   refreshAll() re-fetches from Jamf Pro and emits 'data'; the shell's Refresh
   button calls it. cached() gives a page its own loader with the same rules. */
import { api } from './api.js';
import { fleet } from './fleet.js';
import { state, setStatus, emit, on, can, siteLimit } from './state.js';

const store = new Map();      // key → { promise, value, at }

/** A loader that fetches once and then answers from memory.
      const loadThing = cached('thing', () => api.get('/api/thing'));
      await loadThing();              // fetches the first time
      await loadThing({ force: true })   // fetches again
    opts.perSite: keep one answer per site picked in the shell (the loader gets the site key).
    Everything made with cached() is dropped by invalidate() and on Refresh,
    unless opts.keepOnRefresh. A failed fetch is not remembered. */
export function cached(name, loader, opts = {}) {
  const fn = (args = {}) => {
    const key = opts.perSite ? `${name}|${state.site}` : name;
    const hit = store.get(key);
    if (hit && !args.force) return hit.promise;
    const entry = { name, keepOnRefresh: !!opts.keepOnRefresh };
    entry.promise = Promise.resolve().then(() => loader(opts.perSite ? state.site : undefined, args))
      .then(v => { entry.value = v; entry.at = Date.now(); return v; },
        err => { if (store.get(key) === entry) store.delete(key); throw err; });
    store.set(key, entry);
    return entry.promise;
  };
  fn.peek = () => store.get(opts.perSite ? `${name}|${state.site}` : name)?.value;
  return fn;
}
/** Forget one loader's answers (by name), or everything. */
export function invalidate(name) {
  for (const [key, entry] of store) if (!name || entry.name === name) store.delete(key);
}

/* ── Status ────────────────────────────────────────────────────── */
/** Re-reads /api/status into state.status (and emits 'status'). */
export async function loadStatus() {
  const status = await api.get('/api/status', { quiet: true });
  setStatus(status);
  return status;
}
/** The display settings carried by the status call, with their defaults. */
export const settings = {
  staleDays: () => state.status?.staleDays || 30,
  /** Needs attention counts only devices seen in the last this many days; null: every device. */
  attentionSeenDays: () => state.status?.attentionSeenDays ?? null,
  trackedApps: () => (Array.isArray(state.status?.trackedApps) ? state.status.trackedApps : []),
  /** Compliance requirements (lib/requirements.js), limited to this account's sites. */
  requirements: () => (Array.isArray(state.status?.requirements) ? state.status.requirements : []),
  patchPolicy: () => state.status?.patchPolicy,
  configured: () => !!state.status?.configured,
  orgName: () => state.status?.orgName || '',
  /** Jamf Setup (or a tool like it): { enabled, name, attribute } */
  roleTool: () => {
    const r = state.status?.roleTool || {};
    return { enabled: !!(r.enabled && r.attribute), name: r.name || 'Jamf Setup', attribute: r.attribute || '' };
  },
};

/* ── The lists ─────────────────────────────────────────────────── */
/** Site id → name, for the sites the account may see. {} if Jamf can't be asked. */
export const loadSites = cached('sites', async () => {
  const map = {};
  // An account that sees no devices gets the names with the dashboard's numbers instead.
  if (!can('viewDevices')) {
    try { (await loadDashboard()).sites.forEach(s => { map[s.key] = s.name; }); } catch (err) { if (err.signInRequired) throw err; }
    return map;
  }
  try {
    const { sites } = await api.get('/api/sites');
    (sites || []).forEach(s => { map[String(s.id)] = s.name; });
  } catch (err) { if (err.signInRequired) throw err; console.warn('[sites]', err.message); }
  return map;
});
/** { list, cachedAt } — every computer the account may see. force: re-fetch from Jamf Pro. */
export const loadComputers = cached('computers', async (_site, { force } = {}) => {
  const d = await api.get(force ? '/api/computers?refresh=1' : '/api/computers');
  return { list: d.computers || [], cachedAt: d.cachedAt || Date.now() };
});
/** { list, cachedAt } — every mobile device the account may see. */
export const loadMobile = cached('mobile', async (_site, { force } = {}) => {
  const d = await api.get(force ? '/api/mobile-devices?refresh=1' : '/api/mobile-devices');
  return { list: d.devices || [], cachedAt: d.cachedAt || Date.now() };
});
/** Jamf Pro services' expiry dates: { checks: [{ kind, label, status, note, items: [{ name, expires }] }], cachedAt }.
    Fetched again by the server with every computer refresh. */
export const loadServices = cached('services', async () => api.get('/api/jamf-services'));
/** Managed software update plans, one per device: { status, note, plans: [{ type, id, state, stateText, version, forceBy, reasons }], cachedAt }. */
export const loadUpdatePlans = cached('update-plans', async () => api.get('/api/update-plans'));
/** The stats dashboard for the picked site: counts and percentages only (GET /api/dashboard),
    with the layout, the title and the sites the account may see ({ key, name }, A→Z). */
export const loadDashboard = cached('dashboard', async site => api.get(`/api/dashboard${site && site !== 'all' ? `?site=${encodeURIComponent(site)}` : ''}`), { perSite: true });
/** Daily counts per site, oldest first (see fleet.dayCounts / TREND_METRICS). */
export const loadHistory = cached('history', async () => (await api.get('/api/history?days=400')).days || []);
/** Decisions about the Needs attention alerts: { marks, disabled }. Accounts
    that may not see alerts get an empty answer without asking the server. */
export const loadAlerts = cached('alerts', async () => {
  if (!can('seeAlerts')) return { marks: {}, disabled: [], hidden: true };
  return api.get('/api/alerts');
});
/** After POST /api/admin/alerts: keep its answer as the current decisions. */
export function setAlerts(value) {
  store.set('alerts', { name: 'alerts', promise: Promise.resolve(value), value, at: Date.now() });
  emit('alerts', value);       // the count beside Needs attention in the menu
}
/** The Apple product database, handed to fleet.js once (model → OS support). */
export const loadProducts = cached('products', async () => {
  try {
    const d = await api.get('/api/products');
    fleet.setProductDb(Array.isArray(d) ? d : d.products);
  } catch (err) { if (err.signInRequired) throw err; /* built-in rules stay in effect */ }
  return true;
}, { keepOnRefresh: true });

/** The Apple security feed (GET /api/apple-security): { enabled, feed, error, source },
    handed to fleet.js so the alerts, lists and device pages can say which devices miss a
    security update. Without it those figures read "not loaded". */
export const loadSecurity = cached('apple-security', async () => {
  if (!can('viewDevices')) return { enabled: false, feed: null };
  try {
    const d = await api.get('/api/apple-security');
    fleet.setSecurityFeed(d.feed || null);
    return d;
  } catch (err) {
    if (err.signInRequired || err.mustChangePassword) throw err;
    return { enabled: true, feed: fleet.securityFeed(), error: err.message };
  }
});

/** Everything most pages need, in one call:
      { computers, mobile, sites, cachedAt, errors: { computers, mobile }, targets }
    A list that failed to load is [] with its message in errors; targets is
    fleet.fleetTargets() for the whole fleet, so a site filter doesn't move the goalposts. */
export async function loadFleet(args = {}) {
  await Promise.all([loadProducts(), loadSecurity()]);
  const errors = { computers: null, mobile: null };
  const soft = (p, k) => p.catch(err => {
    if (err.signInRequired || err.mustChangePassword) throw err;
    errors[k] = err.message || 'Request failed';
    return { list: [], cachedAt: null };
  });
  const [sites, c, m] = await Promise.all([loadSites(), soft(loadComputers(args), 'computers'), soft(loadMobile(args), 'mobile')]);
  const times = [c.cachedAt, m.cachedAt].filter(Boolean);
  return {
    computers: c.list, mobile: m.list, sites, errors,
    cachedAt: times.length ? Math.min(...times) : null,
    targets: fleet.fleetTargets(c.list, m.list, settings.patchPolicy()),
  };
}
/** When the fleet lists were last fetched from Jamf Pro (null before the first load). */
export function cacheTime() {
  const t = [loadComputers.peek()?.cachedAt, loadMobile.peek()?.cachedAt].filter(Boolean);
  return t.length ? Math.min(...t) : null;
}

/* ── Refresh ───────────────────────────────────────────────────── */
let refreshing = null;
export const isRefreshing = () => !!refreshing;
/* While a refresh runs, how far the server has got (GET /api/refresh-progress,
   every 1.5 s): { computers, mobile }, each null or { done, total }. 'refresh-progress' is emitted on change. */
let progress = null, progressTimer = null;
export const refreshProgress = () => progress;
function watchProgress(on) {
  clearInterval(progressTimer); progressTimer = null; progress = null;
  if (!on) return;
  progressTimer = setInterval(async () => {
    try { progress = await api.get('/api/refresh-progress', { quiet: true, background: true }); emit('refresh-progress'); } catch { /* the refresh itself reports problems */ }
  }, 1500);
}
/** "3,200 of 6,935 mobile devices" — the list still loading with the most to go, or ''. */
export function progressText(p = progress) {
  if (!p) return '';
  const parts = [['mobile', 'mobile devices'], ['computers', 'computers']].map(([k, noun]) => (p[k] ? { noun, ...p[k] } : null)).filter(Boolean);
  if (!parts.length) return '';
  const fmtN = n => Number(n || 0).toLocaleString('en-US');
  const x = parts.find(q => q.total && q.done < q.total) || parts[0];
  if (!x.total && !x.done) return '';
  return x.total ? `${fmtN(Math.min(x.done, x.total))} of ${fmtN(x.total)} ${x.noun}` : `${fmtN(x.done)} ${x.noun} so far`;
}
/** Re-fetch the fleet from Jamf Pro, then the history and alerts that depend on
    it, forget every other cached answer, and emit 'data'. One at a time. */
export function refreshAll() {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    emit('refreshing', true);
    watchProgress(true);
    try {
      // Decided before the status is read again: a session that has ended reads as "no capabilities",
      // and the lists' 401 is what takes the person back to sign-in.
      const devices = can('viewDevices');
      await loadStatus().catch(() => {});
      // An account that sees no devices cannot fetch the lists; its dashboard is simply read again.
      if (devices) await Promise.allSettled([loadComputers({ force: true }), loadMobile({ force: true })]);
    } finally {
      // After the inventory: a fresh fetch updates today's history snapshot.
      for (const [key, entry] of store) if (!entry.keepOnRefresh && !['computers', 'mobile'].includes(entry.name)) store.delete(key);
      refreshing = null;
      watchProgress(false);
      emit('refreshing', false);
      emit('data');
      startAutoSync();
    }
  })();
  return refreshing;
}
// A tab left open re-fetches once an hour, while someone is using it: a tab
// nobody has touched since the last time must not keep its session going.
let autoSync = null, lastInput = Date.now();
for (const type of ['pointerdown', 'keydown', 'wheel', 'touchstart']) addEventListener(type, () => { lastInput = Date.now(); }, { passive: true, capture: true });
const AUTO_SYNC_MS = 60 * 60 * 1000;
export function startAutoSync() {
  stopAutoSync();
  autoSync = setInterval(() => {
    if (state.status?.signedIn && settings.configured() && Date.now() - lastInput < AUTO_SYNC_MS) refreshAll();
  }, AUTO_SYNC_MS);
}
export function stopAutoSync() { if (autoSync) { clearInterval(autoSync); autoSync = null; } }
/** Sign-out: nothing of the last account's data stays in memory. */
export function clearAll() { store.clear(); stopAutoSync(); watchProgress(false); }

/* ── Site scope ────────────────────────────────────────────────── */
export const scope = {
  /** The site picked in the shell: 'all', a site id, or '-1'. */
  site: () => state.site,
  /** Only the devices at the picked site (fleet.bySite / fleet.siteKey). */
  devices: list => fleet.bySite(list || [], state.site),
  computers: list => fleet.bySite(list || [], state.site),
  mobile: list => fleet.bySite(list || [], state.site),
  /** Name for a site key. `sites` is the map from loadSites(). */
  name: (key, sites = loadSites.peek() || {}) => {
    if (key === 'all') return 'All sites';
    if (key === '-1') return 'Unassigned';
    return sites[key] || `Site ${key}`;
  },
  /** Site keys that have at least one device, named sites A→Z, then Unassigned. */
  keys: (computers, mobile, sites = loadSites.peek() || {}) => {
    const seen = new Set();
    (computers || []).forEach(d => seen.add(fleet.siteKey(d)));
    (mobile || []).forEach(d => seen.add(fleet.siteKey(d)));
    const named = [...seen].filter(k => k !== '-1').sort((a, b) => scope.name(a, sites).localeCompare(scope.name(b, sites)));
    return seen.has('-1') ? [...named, '-1'] : named;
  },
  /** The account's own limit: null (every site) or an array of keys. */
  limit: siteLimit,
};

// A new account's data must never be answered from the last one's cache.
on('status', s => { if (!s || !s.signedIn) clearAll(); });
