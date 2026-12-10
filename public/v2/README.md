# The MDMLens page (`public/v2/`)

The page MDMLens serves at `/` (and at `/v2/`, for older links and bookmarks).
Plain ES modules and DOM, no build step, no outside requests. It loads
`/shared/fleet.js` (the calculations, shared with the PDF reports) and the logos
in `/brand/`.

## Files

| File | What it holds |
|---|---|
| `index.html`, `boot.js` | The page; `boot.js` applies the saved scheme and text size before first paint. |
| `theme.css` | The design's tokens and components (top), then the app's layout (below the marked line). |
| `app.js` | Start-up: setup → sign in → choose password → set up two-step sign-in (when required) → the app. Session endings. |
| `auth.js` | The sign-in (password, then the code for accounts with two-step sign-in), choose-password, required two-step set-up and first-time-setup screens. |
| `shell.js` | Navigation, site picker, page heading with Refresh, profile menu. |
| `search.js` | Search every device from any page (the dialog behind the Search button and the `/` key). |
| `pages.js` | **The list of pages.** `matchRoute`, `href`. |
| `router.js` | Draws the page for the address; "not built yet" and "no access" screens. |
| `state.js` | Who is signed in, `can()`, the picked site, appearance, breakpoints, events. |
| `api.js` | `api.get/post/put/del`, `ApiError`. |
| `data.js` | Cached loaders, Refresh, the site scope. |
| `fleet.js` | `shared/fleet.js` as a module. **Every number comes from it.** |
| `format.js` | Numbers, percentages, dates, relative times. |
| `ui.js` | `h()`, icons, states, toast, menus, dialogs, CSV. |
| `pages/overview.js` | Home (the Overview). Read it as the worked example. |
| `pages/insights.js` | Insights: a card for each page listed under Insights in the sidebar. |
| `dashboard-view.js` | The stats dashboard's tiles, shared by `pages/dashboard.js` and the shared view `share.html` / `share.js` (`/share/<token>`). |

## Adding a page

1. Create `pages/<name>.js`.
2. In `pages.js`, on your route's line, replace `page: null` with
   `page: () => import('./pages/<name>.js')`. Every planned address already has a
   line; a new address is one new line. That is the only change outside your file.

Until then the address shows a "not built yet" screen inside the shell.

```js
// pages/computers.js
import { h, emptyState } from '../ui.js';
import { loadFleet, scope } from '../data.js';
import { fmt } from '../format.js';

export default {
  async render(ctx) {
    const f = await loadFleet();
    const list = scope.computers(f.computers);
    ctx.setHeader({ sub: `${scope.name(ctx.site, f.sites)} · ${fmt(list.length)} computers` });
    if (!list.length) return emptyState({ title: 'No computers at this site' });
    return h('div', { class: 'card' }, list.map(c => h('div', { class: 'row' }, c.name)));
  },
};
```

`render(ctx)` returns a node (or a promise of one). It is called again, from the
top, whenever the site picker changes, Refresh finishes, the status is re-read or
the layout crosses a breakpoint — so read everything through the cached loaders
and keep interface state (search text, open panels, page number) in `ctx.keep`.
Throw an `ApiError` and the router shows it with "Try again" (or the No access
screen when the server said `forbidden`).

`ctx`:

| | |
|---|---|
| `params`, `query`, `path` | `#/computers/12?filter=stale` → `{ id: '12' }`, `{ filter: 'stale' }`, `'computers/12'` |
| `bp` | `'desktop'` (≥1024), `'tablet'` (600–1023) or `'phone'` |
| `site` | the picked site (`'all'`, a site id, `'-1'` = no site) |
| `keep` | an object that survives re-draws of this address (not a reload) |
| `setHeader({ title, sub, refresh, actions })` | the heading; `refresh: true` shows "Updated … · Refresh"; `actions` are nodes beside it |
| `rerender()` | draw this page again |
| `navigate('#/…')` | go to an address |
| `show(node)` | put something on screen before `render` returns |
| `alive()` | false once the person has moved on (check after a slow `await` before touching the page) |

A route in `pages.js` can carry `allow: can => can('viewUsers')`; an account that
fails it gets the No access screen and the module is never loaded. Every page
needs `can('viewDevices')` too unless its line says `devices: false` (the
dashboard and the profile pages): an Executive, who sees no devices, gets the
No access screen everywhere else, starts on `#/dashboard` and has no Search.

### Addresses the Overview already links to

- `#/computers?filter=unmanaged | token | stale`
- `#/mobile?filter=unmanaged | behind | stale`, `#/mobile?role=<role name>`, `#/mobile?norole=1`
- `#/replacement?model=<model name>`, `#/replacement?type=computers | mobile`
- `#/apps/<bundleId>`, `#/roles`, `#/reports`, `#/reports?type=trends`, `#/settings`, `#/profile`

## Rules

- **Permissions:** `can('configure')` and friends, from `state.js`. Never compare role names.
- **Numbers:** from `fleet` (`fleet.js`). If the maths is missing, add it to `shared/fleet.js`.
- **HTML:** build with `h()`. Text is always a text node; there is no way to pass markup, by design.
- **Status:** a word, with colour as an extra (`chip('Warning', 'warn')`). No shapes.
- **Server messages** (`err.message`) are written for people: show them as they are.
- No outside requests of any kind.

## Helpers

### `state.js`
- `can(name)` → boolean. Names: `viewDevices`, `viewDashboard`, `editDashboard`, `configure`, `readSettings`, `viewUsers`, `manageUsers`, `seeAlerts`, `actOnAlerts`, `viewAccessHistory`, `exportLogs`, `fileVaultDetail`.
- `state.status` (the `/api/status` answer), `state.site`, `state.prefs`. `state.status.twoStep` is `{ on, since, recoveryLeft, required }` for the signed-in account.
- `user()` → `{ username, name, role, sites, … }`; `roleLabel()` → `'Owner'` (for display only); `siteLimit()` → `null` or site keys.
- `setSite(key)`, `setPrefs({ scheme, textSize })`, `bp()`.
- `on(event, fn)` → unsubscribe function. Events: `'site'`, `'status'`, `'data'` (Refresh finished), `'refreshing'` (true/false), `'prefs'`, `'bp'`. A page rarely needs these: it is redrawn anyway.

### `api.js`
- `api.get(url, opts?)`, `api.post(url, body?, opts?)`, `api.put(url, body?, opts?)`, `api.del(url, body?, opts?)` → the JSON answer.
- Failure throws `ApiError`: `status` (0 = unreachable), `message` (the server's), `data`, `offline`, `signInRequired`, `mustChangePassword`, `mustSetUpTwoStep`, `forbidden`, `notConfigured`.
- A 401 `signInRequired` from any call returns the person to sign-in with the session-ended message; pages do nothing.
- `opts`: `{ signal, quiet (skip that handling), raw (answer with the Response, for files) }`.

### `data.js`
- `loadFleet({ force? })` → `{ computers, mobile, sites, cachedAt, errors: { computers, mobile }, targets }` — `targets` is `fleet.fleetTargets()` for the whole fleet.
- `loadComputers()`, `loadMobile()` → `{ list, cachedAt }`; `loadSites()` → `{ id: name }`; `loadHistory()` → days; `loadAlerts()` → `{ marks, disabled }`; `loadStatus()`; `loadProducts()`. Each has `.peek()` for the value already in memory.
- `setAlerts(answer)` after `POST /api/admin/alerts`.
- `cached(name, loader, { perSite?, keepOnRefresh? })` → your own loader with the same behaviour (`perSite` keeps one answer per picked site; the loader receives the site key). `invalidate(name?)`.
- `refreshAll()` — what the Refresh button does: re-fetch from Jamf Pro, drop every other cached answer, emit `'data'`. `isRefreshing()`, `cacheTime()`.
- `scope.site()`, `scope.computers(list)`, `scope.mobile(list)`, `scope.devices(list)` (filter by the picked site via `fleet.siteKey`), `scope.name(key, sites?)`, `scope.keys(computers, mobile, sites?)`, `scope.limit()`.
- `settings.staleDays()`, `.trackedApps()`, `.patchPolicy()`, `.configured()`, `.orgName()`, `.roleTool()` → `{ enabled, name, attribute }`.
- The lists hold every device the account may see; the picked site is applied in the browser, so a site change fetches nothing. Use `cached(…, { perSite: true })` for anything you do fetch per site.

### `format.js`
`fmt(n)` "1,284" · `pct(a, b, digits?)` "98%" / "—" · `plural(n, one, many?)` · `count(n, 'device')` "3 devices" · `fmtDate(v)` date and time · `fmtDay(v)` date · `fmtTime(v)` · `shortDay(v)` "Nov 25" · `agoText(ts)` "Updated 4 min ago" · `relTime(v)` "3 days ago" · `fmtStorage(mb)` · `humanize('ALL_ENCRYPTED')` · `initials(name)`.

### `ui.js`
- `h(tag, attrs?, ...children)` — `class` (string or array), `style` (string, or object with CSS property names such as `'min-width'`), `dataset`, `on…` listeners, other attributes; children are text, nodes or arrays. `setChildren(el, ...children)`, `frag(...children)`.
- `icon(name, size?)`, `dotsIcon()`, `logo(height?)`.
- `chip(text, tone?)`, `bar(percent, { label, tone })`, `card({ title, id, link, pad }, ...children)` — tones `'ok' | 'warn' | 'bad'`.
- States: `loadingState('cards' | 'rows' | 'detail')`, `emptyState({ title, text, action: { label, href | onClick, primary } })`, `errorState(err, { retry, what })`.
- Messages: `message('error' | 'warn' | 'info', text)` inline; `toast(text, { action: { label, onClick }, ms })`.
- Menus: `popover(button, content | close => content, { align, width, host })` (keyboard: arrows, Home/End, Escape, Tab; closes on an outside click) — wrap the button in `anchor(button)`. `actionMenu(button, { title, sub, items: [{ label, hint?, href? , onSelect? } | 'divider'] })` is a popover on desktop/tablet and a bottom sheet on a phone.
- Dialogs: `modal({ title, sub, body, actions, width, onClose })` → `{ close(result), el, closed }` — a centred panel on desktop/tablet, a bottom sheet on a phone, focus kept inside. `confirmDialog({ title, text, confirm, cancel, danger })` → `Promise<boolean>`.
- `busy(button, 'Saving…', asyncFn)` — disables the button while it runs.
- `downloadCsv({ name, kind, header, rows, site? })` — writes `mdmlens-<name>-<date>.csv` and notes it with `POST /api/log/download`. `kind`: `computers-csv`, `mobile-csv`, `apps-csv`, `roles-csv`, `trends-csv`, `replacement-csv`.

### `router.js` / `pages.js`
`navigate(hash)`, `rerender()`, `noAccess(what)` (the screen, if a page needs to show it itself); `href('computers', 12, { filter: 'stale' })` → `'#/computers/12?filter=stale'`.

### CSS worth knowing (`theme.css`)
Design classes: `card`, `btn` (`btn-primary`, `btn-icon`, `btn-touch`, `btn-danger`), `field`, `field-label`, `field-help`, `chip`, `pill`, `tbl` (`r`, `tight`, `total`), `row`, `menu`, `menu-item`, `banner`, `alert`, `toast`, `kv`, `sect`, `skel`, `empty`, `label`, `sub`, `h1`, `h2`, `num`, `mono`, `link`, `caption`.
App classes: `stack` (a column with the page gap), `grid-cards`, `grid-2`, `card-pad`, `card-head`, `row-main`, `scroll-x`, `pills`, `form-grid`, `link-btn` (a button that looks like a link), `sr-only`, `share`.
Breakpoints: `@media (max-width: 1023.98px)` tablet and below, `@media (max-width: 599.98px)` phone. Pages must not scroll sideways at 320 px: put wide tables in `scroll-x`.

## Testing

`~/.cache/mdmlens-test-browsers/ui/v2-run.sh` runs the browser test
(`v2-foundation.js` there): it starts a stand-in Jamf and this server on scratch
data, walks through setup, sign-in, the roles, alerts, appearance and the three
layouts, and saves screenshots. `v2-twostep.js <repo-dir>` beside it does the
same for two-step sign-in (ports 3211 and 3212). The server side is covered in
`test/server-accounts.test.js`.
