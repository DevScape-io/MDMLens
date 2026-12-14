/* Shared state: who is signed in, the site picked in the shell, and this
   browser's appearance choices. Pages read it and listen for changes; only the
   functions here change it. */

export const SCHEMES = [
  // id, name, three swatches (good, warning, critical)
  { id: 'light',            name: 'Light',            dots: ['#2F9E5E', '#D99A1C', '#D14B3F'] },
  { id: 'dark',             name: 'Dark',             dots: ['#3FAE6E', '#D9A130', '#E0655A'] },
  { id: 'red-green-safe',   name: 'Red-green safe',   dots: ['#0072B2', '#E69F00', '#A23B00'] },
  { id: 'blue-yellow-safe', name: 'Blue-yellow safe', dots: ['#1B9E97', '#E88BA4', '#A11D2E'] },
  { id: 'high-contrast',    name: 'High contrast',    dots: ['#00702A', '#C27A00', '#A00000'] },
  { id: 'monochrome',       name: 'Monochrome',       dots: ['#8A919C', '#C4CAD3', '#000000'] },
];
export const TEXT_SIZES = [{ id: 'default', name: 'Default' }, { id: 'large', name: 'Large' }];
export const ROLE_LABELS = { owner: 'Owner', admin: 'Administrator', viewer: 'Viewer', auditor: 'Auditor', executive: 'Executive' };

export const state = {
  status: null,            // the last /api/status answer (see data.js loadStatus)
  site: 'all',             // 'all', a site id, or '-1' (devices with no site)
  prefs: { scheme: 'light', textSize: 'default', fullMenu: false },
};

/* ── Events ──────────────────────────────────────────────────────
   'site'    the site picker changed            (detail: the new key)
   'status'  /api/status was re-read            (detail: the status)
   'data'    the fleet was re-fetched (Refresh) (detail: none)
   'prefs'   scheme or text size changed        (detail: the prefs)
   'bp'      the layout crossed a breakpoint    (detail: 'desktop' | 'tablet' | 'phone') */
const bus = new EventTarget();
export function on(type, fn) {
  const wrapped = e => fn(e.detail);
  bus.addEventListener(type, wrapped);
  return () => bus.removeEventListener(type, wrapped);
}
export function emit(type, detail) { bus.dispatchEvent(new CustomEvent(type, { detail })); }

/* ── Who is signed in ──────────────────────────────────────────── */
export const user = () => (state.status && state.status.user) || null;
export const roleLabel = () => ROLE_LABELS[state.status && state.status.role] || ROLE_LABELS[user()?.role] || '';
/** May this account do `name`? Names are the keys of `can` in /api/status
    (viewDevices, viewDashboard, editDashboard, configure, readSettings, viewUsers,
    manageUsers, seeAlerts, actOnAlerts, viewAccessHistory, exportLogs,
    fileVaultDetail). Never test role names. */
export function can(name) {
  return !!(state.status && state.status.can && state.status.can[name] === true);
}
/** The account's site limit: null (every site) or an array of site keys. */
export function siteLimit() {
  const s = user()?.sites;
  return Array.isArray(s) ? s.map(String) : null;
}

export function setStatus(status) {
  state.status = status;
  const limit = siteLimit();
  // A limited account never keeps a site it may not see; with one site, that is the site.
  if (limit && limit.length === 1) state.site = limit[0];
  else if (limit && state.site !== 'all' && !limit.includes(state.site)) state.site = 'all';
  emit('status', status);
}

/* ── Site picker ───────────────────────────────────────────────── */
const SITE_KEY = 'mdmlens-site';
try { const s = sessionStorage.getItem(SITE_KEY); if (s && /^(all|-?\d{1,10})$/.test(s)) state.site = s; } catch { /* private mode */ }
export function setSite(key) {
  key = String(key);
  if (key === state.site) return;
  state.site = key;
  try { sessionStorage.setItem(SITE_KEY, key); } catch { /* private mode */ }
  emit('site', key);
}

/* ── Appearance: remembered in this browser, per account ───────── */
const PREFS_KEY = 'mdmlens-prefs';
const clean = p => ({
  scheme: SCHEMES.some(s => s.id === p?.scheme) ? p.scheme : 'light',
  textSize: TEXT_SIZES.some(s => s.id === p?.textSize) ? p.textSize : 'default',
  // In Settings the app menu shrinks to icons unless this is on.
  fullMenu: p?.fullMenu === true,
});
function readPrefs(key) {
  try { const raw = localStorage.getItem(key); return raw ? clean(JSON.parse(raw)) : null; } catch { return null; }
}
function applyPrefs() {
  const b = document.body;
  [...b.classList].filter(c => /^(s|t)-/.test(c)).forEach(c => b.classList.remove(c));
  b.classList.add('mdm', `s-${state.prefs.scheme}`);
  if (state.prefs.textSize !== 'default') b.classList.add(`t-${state.prefs.textSize}`);
}
/** Call at start-up and after sign-in: the account's own choices win over the
    browser's last-used ones. */
export function loadPrefs() {
  const name = user()?.username;
  state.prefs = (name && readPrefs(`${PREFS_KEY}:${name}`)) || readPrefs(PREFS_KEY) || clean({});
  applyPrefs();
  emit('prefs', state.prefs);
}
export function setPrefs(patch) {
  state.prefs = clean({ ...state.prefs, ...patch });
  const text = JSON.stringify(state.prefs), name = user()?.username;
  try {
    localStorage.setItem(PREFS_KEY, text);
    if (name) localStorage.setItem(`${PREFS_KEY}:${name}`, text);
  } catch { /* private mode: lasts for this visit */ }
  applyPrefs();
  emit('prefs', state.prefs);
}

/* ── Breakpoints: ≥1024 sidebar, 600–1023 icon rail, <600 phone ── */
const mqDesktop = window.matchMedia('(min-width: 1024px)');
const mqTablet = window.matchMedia('(min-width: 600px)');
/** 'desktop' | 'tablet' | 'phone' */
export const bp = () => (mqDesktop.matches ? 'desktop' : (mqTablet.matches ? 'tablet' : 'phone'));
let lastBp = bp();
// Settled a moment later, so a window that is still being resized draws once.
let bpTimer = null;
const bpChanged = () => {
  clearTimeout(bpTimer);
  bpTimer = setTimeout(() => { const now = bp(); if (now !== lastBp) { lastBp = now; emit('bp', now); } }, 80);
};
mqDesktop.addEventListener('change', bpChanged);
mqTablet.addEventListener('change', bpChanged);
