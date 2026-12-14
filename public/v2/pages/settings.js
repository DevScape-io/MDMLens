/* Settings (#/settings and #/settings/<section>).

   A sidebar of sections in groups (SECTIONS below), and one section beside it;
   on a phone, the list first and a section on its own. #/access-history is the
   Activity log section under its old address.

   Server settings (Jamf Pro connection, organization and reports, patching
   policy, Jamf Setup roles, tracked apps, notifications (settings-notify.js),
   two-step sign-in) are shown to accounts that can('readSettings') and can
   be changed only by those that can('configure'); everyone else gets them
   disabled. User accounts are shown
   to accounts that can('viewUsers'); adding and editing needs
   can('manageUsers') and, per account, the `manageable` flag the server puts on
   each row of GET /api/admin/users. The server decides every request again:
   its refusals are shown as it words them.

   PUT/DELETE /api/admin/config for the connection, PUT /api/admin/display
   with only the changed field for everything that saves by itself. */
import { h, icon, chip, busy, toast, message, modal, confirmDialog, setChildren } from '../ui.js';
import { api } from '../api.js';
import { state, can, user, roleLabel, siteLimit, ROLE_LABELS } from '../state.js';
import { loadStatus, loadSites, loadFleet, refreshAll, settings, scope } from '../data.js';
import { fleet } from '../fleet.js';
import { fmt, fmtDay, plural, initials } from '../format.js';
import { href } from '../pages.js';
import { useAdminCss, field, checkbox, whenText, sitesText, listText, aOrAn, nextId } from './admin-common.js';
import { notificationsCard } from './settings-notify.js';
import { shareLinksCard } from './settings-share.js';
import { apiTokensCard } from './settings-tokens.js';
import { webhooksCard, eventsCard, routesCard, destinationsCard } from './settings-relay.js';

export default { render };

const FY_MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const VERSION_RE = /^\d{1,5}(\.\d{1,5}){0,3}$/;
const BUNDLE_RE = /^[a-z0-9][a-z0-9._-]{1,200}$/i;   // kept as typed, matched ignoring case
const MAX_APPS = 50;
// The roles as the Add user and Edit user dialogs describe them, in the design's order.
const ROLE_INFO = [
  ['executive', 'Sees only the stats dashboard for the sites below: counts and percentages, never a device, a name or a serial number. Cannot change anything.'],
  ['viewer', 'Sees devices and runs reports for the sites below. No alerts. Cannot change anything.'],
  ['admin', 'Sees everything for the sites below, acts on alerts and manages user accounts. Cannot change the Jamf Pro connection or server settings.'],
  ['auditor', 'Read-only access to everything at all sites, including settings and user accounts. Can export sign-in and report logs.'],
  ['owner', 'Full access at all sites, including the Jamf Pro connection, server settings and exporting logs.'],
];
// Roles that can be limited to some sites; the others always see every site (SITE_LIMITED_ROLES in lib/accounts.js).
const SITE_ROLES = ['admin', 'viewer', 'executive'];
// Roles the Owner can require two-step sign-in of (TWO_STEP_ROLES in lib/accounts.js); used to count them, nothing more.
const TWO_STEP_ROLES = ['owner', 'admin'];
const quiet = err => err && (err.signInRequired || err.mustChangePassword);
const soft = (promise, fallback) => promise.catch(err => { if (quiet(err)) throw err; return fallback; });
const firstName = name => String(name || '').trim().split(/\s+/)[0] || 'They';

/* ── The sections, in the order the sidebar lists them ───────────
   need: what can() an account needs to see the section (the server decides
   again). words: other names people search for. cards: what the section shows.
   ro: a server setting, read-only without can('configure'). */
const SECTIONS = [
  { group: 'Workspace', items: [
    { id: 'jamf', label: 'Jamf Pro', need: 'readSettings', ro: true, words: 'connection api client url certificate self-signed', cards: S => [S.connSlot] },
    { id: 'organization', label: 'Organization', need: 'readSettings', ro: true, words: 'name report footer fiscal year logo needs attention last seen stale days', cards: S => [orgCard(S)] },
  ] },
  { group: 'Fleet standards', items: [
    { id: 'updates', label: 'Update targets', need: 'readSettings', ro: true, words: 'patching policy os version up to date grace', cards: S => [patchCard(S)] },
    { id: 'apps', label: 'Tracked apps', need: 'readSettings', ro: true, words: 'bundle id target version iphone ipad mac', cards: S => [appsCard(S)] },
    { id: 'compliance', label: 'Compliance baseline', need: 'readSettings', ro: true, words: 'requirements required apps running profile extension attribute crowdstrike', cards: S => [requirementsCard(S)] },
    { id: 'roles', label: 'Device roles', need: 'readSettings', ro: true, words: 'jamf setup roles extension attribute', cards: S => [rolesCard(S)] },
  ] },
  { group: 'Webhooks and alerts', items: [
    { id: 'webhooks', label: 'Jamf webhooks', need: 'readSettings', words: 'jamf pro webhook relay key cloudflare events receive', cards: S => [webhooksCard(S)] },
    { id: 'events', label: 'Event log', need: 'readSettings', words: 'jamf webhook events log history delivered failed', cards: S => [eventsCard(S)] },
    { id: 'routes', label: 'Routes', need: 'readSettings', words: 'route rules jamf events template liquid message', cards: S => [routesCard(S)] },
    { id: 'destinations', label: 'Destinations', need: 'readSettings', words: 'slack teams discord ntfy email http webhook push phone', cards: S => [destinationsCard(S)] },
    { id: 'alerts', label: 'Alert delivery', need: 'readSettings', ro: true, words: 'notifications notices email smtp chat webhook teams slack', cards: S => [notificationsCard(S, { part: 'delivery' })] },
    { id: 'schedules', label: 'Scheduled reports', need: 'readSettings', ro: true, words: 'email pdf weekly monthly schedule', cards: S => [notificationsCard(S, { part: 'schedules' })] },
  ] },
  { group: 'People and security', items: [
    { id: 'accounts', label: 'Accounts', need: 'viewUsers', words: 'users people roles sites password add user', cards: S => [S.usersSlot] },
    { id: 'sign-in', label: 'Sign-in security', need: 'readSettings', ro: true, words: 'two-step 2fa authenticator inactivity sign-out timeout session', cards: S => [twoStepCard(S), idleCard(S)] },
    { id: 'activity', label: 'Activity log', need: 'viewAccessHistory', words: 'access history audit sign-ins changes export', page: () => import('./access-history.js') },
  ] },
  { group: 'Sharing and API', items: [
    { id: 'shared', label: 'Shared dashboards', need: 'configure', words: 'share links wall screen kiosk tv', cards: S => [shareLinksCard(S)] },
    { id: 'api', label: 'API tokens', need: 'configure', words: 'token scripts integration read api', cards: S => [apiTokensCard(S)] },
  ] },
];
/** The sections this account may open, flat, each with its group. */
export const settingsSections = () => SECTIONS.flatMap(g => g.items.filter(s => can(s.need)).map(s => ({ ...s, group: g.group })));
/** '#/settings/apps' and the like, for links from other pages. */
export const settingsHref = id => href('settings', id);

// A short state beside a section's name, where one is known without asking the server.
function sectionState(id, S) {
  switch (id) {
    case 'jamf': return settings.configured() ? { text: 'Connected', tone: 'ok' } : { text: 'Not connected', tone: 'warn' };
    case 'apps': { const n = settings.trackedApps().length; return n ? { text: String(n) } : null; }
    case 'compliance': { const n = settings.requirements().length; return n ? { text: String(n) } : null; }
    case 'roles': return { text: settings.roleTool().enabled ? 'On' : 'Off' };
    case 'accounts': return S.users.length ? { text: String(S.users.length) } : null;
    default: return null;
  }
}

function sectionNav(S, current) {
  const phone = S.phone, all = settingsSections();
  const items = [];
  const groups = SECTIONS.map(g => {
    const mine = all.filter(s => s.group === g.group);
    if (!mine.length) return null;
    const links = mine.map(s => {
      const st = sectionState(s.id, S);
      const a = h('a', { class: 'set-item', href: settingsHref(s.id), 'aria-current': s.id === current ? 'page' : null, dataset: { section: s.id } },
        h('span', s.label), st ? h('span', { class: ['set-state', st.tone] }, st.text) : null,
        phone ? icon('chevronRight', 16) : null);
      items.push({ s, a });
      return a;
    });
    const label = nextId('set-g');
    return h('div', { class: 'set-group', role: 'group', 'aria-labelledby': label }, h('div', { class: 'set-group-h', id: label }, g.group), links);
  }).filter(Boolean);
  const none = h('div', { class: 'label', hidden: true, role: 'status' }, 'No setting matches.');
  const find = h('input', { type: 'search', class: ['field', S.touch && 'btn-touch admin-touch'], placeholder: 'Find a setting', 'aria-label': 'Find a setting', autocomplete: 'off',
    oninput: () => {
      const q = find.value.trim().toLowerCase();
      let shown = 0;
      for (const { s, a } of items) { const hit = !q || `${s.label} ${s.group} ${s.words}`.toLowerCase().includes(q); a.hidden = !hit; if (hit) shown++; }
      groups.forEach(g => { g.hidden = ![...g.querySelectorAll('.set-item')].some(a => !a.hidden); });
      none.hidden = shown > 0;
    },
    onkeydown: e => {
      if (e.key !== 'Enter') return;
      const first = items.find(x => !x.a.hidden);
      if (first) { e.preventDefault(); location.hash = settingsHref(first.s.id); }
    } });
  return h('nav', { class: 'card set-nav', 'aria-label': 'Settings sections' }, find, none, groups);
}

async function render(ctx) {
  useAdminCss();
  const ui = ctx.keep, me = user() || {};
  const phone = ctx.bp === 'phone';
  const all = settingsSections();
  // #/access-history is the Activity log under its old address.
  const asked = ctx.route.path === 'access-history' ? 'activity' : (ctx.params.section || '');
  const section = all.find(s => s.id === asked) || (asked || phone ? null : all[0]) || null;
  if (asked && !section) return sectionMissing(ctx, all);

  // The Activity log is its own page (access-history.js), drawn inside this one.
  if (section && section.page) {
    const inner = await (await section.page()).default.render({ ...ctx, keep: (ui.inner ||= {}) });
    if (!inner && ui.node && ui.node.isConnected) return null;
    if (inner) ui.innerNode = inner;
    const S = { phone, touch: phone && 'btn-touch', users: [] };
    ui.node = layout(S, section, [ui.innerNode]);
    return ui.node;
  }

  // The query is part of it: a route's editor (?route=) and an event (?event=) are drawn from it.
  const sig = [ctx.bp, me.username, JSON.stringify(state.status?.can), JSON.stringify(me.sites), JSON.stringify(ctx.query || {})].join('|');
  // Drawn again because the status was re-read, Refresh finished or the site picker moved:
  // what is on screen (and being typed) stays; only what depends on the fleet is brought up to date.
  if (ui.node && ui.node.isConnected && ui.sig === sig) { ui.tick?.(); return null; }
  ui.sig = sig;
  ctx.setHeader({ sub: phone ? `Signed in as ${me.name || me.username}` : `Signed in as ${me.name || me.username} · ${roleLabel()}`, refresh: false, actions: null });

  const showSettings = can('readSettings'), showUsers = can('viewUsers');
  const [config, usersAnswer, names, f] = await Promise.all([
    showSettings ? api.get('/api/admin/config') : null,
    showUsers ? api.get('/api/admin/users') : null,
    soft(loadSites(), {}),
    settings.configured() ? soft(loadFleet(), null) : null,
  ]);
  const S = {
    ctx, phone, tablet: ctx.bp === 'tablet', touch: phone && 'btn-touch', ro: !can('configure'),
    config, users: usersAnswer ? usersAnswer.users : [], names, fleet: f, ticks: [],
  };
  ui.tick = async () => {
    if (settings.configured()) { const now = await soft(loadFleet(), null).catch(() => null); if (now) { S.fleet = now; S.names = now.sites || S.names; } }
    S.ticks.forEach(fn => fn());
  };

  S.usersSlot = h('div', { style: 'display: contents' });
  S.drawUsers = () => setChildren(S.usersSlot, usersCard(S));
  S.reloadUsers = async () => {
    try { S.users = (await api.get('/api/admin/users')).users; } catch (err) { if (!quiet(err)) toast(err.message); return; }
    S.drawUsers();
    S.afterUsers?.();
  };
  S.connSlot = h('div', { style: 'display: contents' });
  S.drawConn = note => setChildren(S.connSlot, connectionCard(S, note));

  // A phone opens on the list of sections; a wider screen shows the first one beside it.
  if (!section) { ui.node = h('div', { class: 'stack', style: '--gap: 16px' }, sectionNav(S, null)); return ui.node; }
  if (section.id === 'jamf') S.drawConn();
  if (section.id === 'accounts') S.drawUsers();

  const readOnly = S.ro && section.ro ? h('div', { class: 'banner admin-ro', role: 'note' }, h('span', { style: 'flex: 1 1 260px' },
    can('manageUsers')
      ? 'This section is read-only. Only an Owner can change the Jamf Pro connection and server settings.'
      : `Read-only. As ${aOrAn(roleLabel())} ${roleLabel()} you can see every setting and account, but only an Owner can change server settings and only Owners and Administrators can manage accounts.`)) : null;
  ui.node = layout(S, section, [readOnly, ...section.cards(S)]);
  return ui.node;
}

/** The sidebar and one section beside it; on a phone, the section under a link back to the list. */
function layout(S, section, content) {
  const main = h('div', { class: 'set-main stack', style: S.phone ? '--gap: 16px' : '--gap: 20px', dataset: { section: section.id } },
    S.phone ? h('a', { class: 'link set-back', href: '#/settings' }, icon('chevronLeft', 16), 'All settings') : null,
    content);
  return S.phone ? main : h('div', { class: 'set-layout' }, sectionNav(S, section.id), main);
}

function sectionMissing(ctx, all) {
  return h('section', { class: 'card notice' }, h('h2', { class: 'h1' }, 'There is no such section of Settings'),
    h('div', { class: 'sub' }, all.length ? 'It may have moved, or it is not part of your role. Choose a section from the list.' : 'Settings is not part of your role.'),
    all.length ? h('div', { class: 'notice-actions' }, h('a', { class: 'btn btn-primary', href: settingsHref(all[0].id) }, `Open ${all[0].label}`)) : null);
}

/* ── A line that says what the automatic saving is doing ───────── */
function saveNote(idle = 'These save automatically as you change them.') {
  const el = h('div', { class: 'label admin-inline', role: 'status' }, idle);
  return {
    el,
    set(kind, text, retry) {
      el.classList.toggle('admin-bad', kind === 'err');
      setChildren(el, h('span', text), retry ? h('button', { type: 'button', class: 'link link-btn', onclick: retry }, 'Retry') : null);
    },
  };
}
// Sends only the fields in `patch`; answers with the saved settings, or null when it failed.
async function saveDisplay(note, patch, retry) {
  note.set('busy', 'Saving…');
  try {
    const data = await api.put('/api/admin/display', patch);
    await loadStatus().catch(() => {});        // the menu, reports and other pages read these from the status
    note.set('ok', 'Saved');
    return data;
  } catch (err) {
    if (quiet(err)) return null;
    note.set('err', `Not saved: ${err.message}`, retry);
    return null;
  }
}
const cardHead = (id, title, sub, side) => h('div', { class: 'admin-inline' },
  h('div', { style: 'flex: 1 1 280px; min-width: 0' }, h('h2', { class: 'h2', id }, title), sub ? h('div', { class: 'sub', style: 'margin-top: 2px' }, sub) : null), side || null);

/* ── Jamf Pro connection ───────────────────────────────────────── */
function connectionCard(S, note) {
  const c = S.config, ro = S.ro, phone = S.phone;
  let status;
  if (!c.hasSecret) status = chip('Not connected', 'warn');
  else if (c.tokenExpiresAt && c.tokenExpiresAt > Date.now()) status = chip(`Verified · token renews in ${Math.max(1, Math.round((c.tokenExpiresAt - Date.now()) / 60000))} min`, 'ok');
  else status = chip('Credentials saved', 'ok');
  const url = field({ label: 'Jamf Pro URL', type: 'url', value: c.baseUrl || '', placeholder: 'https://yourorg.jamfcloud.com', autocomplete: 'off', spellcheck: 'false', disabled: ro, touch: phone, id: 'set-url' });
  const cid = field({ label: 'Client ID', value: c.clientId || '', mono: true, autocomplete: 'off', spellcheck: 'false', disabled: ro, touch: phone, id: 'set-client-id' });
  const sec = field({ label: 'Client secret', type: 'password', placeholder: c.hasSecret ? 'Saved. Type to replace' : 'From Jamf Pro, API roles and clients', autocomplete: 'new-password', disabled: ro, touch: phone, id: 'set-client-secret' });
  const selfSigned = checkbox('Allow a self-signed certificate', { checked: c.allowSelfSigned, disabled: ro || c.selfSignedFromEnv });
  selfSigned.input.id = 'set-self-signed';
  const slot = h('div', { class: 'admin-slot' }, note ? message(note.kind, note.text) : null);
  const say = (kind, text) => setChildren(slot, text ? message(kind, text) : null);

  async function save() {
    const body = { baseUrl: url.input.value.trim(), clientId: cid.input.value.trim(), clientSecret: sec.input.value, allowSelfSigned: selfSigned.input.checked };
    if (!body.baseUrl || !body.clientId) { say('error', 'Jamf Pro URL and Client ID are required.'); (body.baseUrl ? cid.input : url.input).focus(); return; }
    say('', '');
    try { await api.put('/api/admin/config', body); } catch (err) { if (!quiet(err)) say('error', err.message); return; }
    try { S.config = await api.get('/api/admin/config'); } catch (err) { if (quiet(err)) return; }
    await loadStatus().catch(() => {});
    S.drawConn({ kind: 'info', text: 'Saved. Jamf accepted the credentials. Everyone now uses this API client.' });
    refreshAll();          // the inventory is fetched again in the background
  }
  async function remove() {
    const yes = await confirmDialog({ title: 'Remove the Jamf Pro connection?',
      text: 'The dashboard stops working for everyone until a connection is added again. The saved credentials and the cached device lists are removed.',
      confirm: 'Remove connection', danger: true });
    if (!yes) return;
    try { await api.del('/api/admin/config'); } catch (err) { if (!quiet(err)) say('error', err.message); return; }
    try { S.config = await api.get('/api/admin/config'); } catch (err) { if (quiet(err)) return; }
    await loadStatus().catch(() => {});
    S.drawConn({ kind: 'info', text: 'Jamf connection removed.' });
    refreshAll();
  }
  const enter = e => { if (e.key === 'Enter' && !ro) { e.preventDefault(); busy(saveBtn, 'Verifying with Jamf…', save); } };
  [url.input, cid.input, sec.input].forEach(i => i.addEventListener('keydown', enter));
  const saveBtn = h('button', { type: 'button', class: ['btn btn-primary', S.touch], style: phone ? 'flex: 1 1 0' : null, disabled: ro, onclick: e => busy(e.currentTarget, 'Verifying with Jamf…', save) }, 'Verify and save');
  const removeBtn = c.hasSecret ? h('button', { type: 'button', class: ['btn btn-danger', S.touch], style: phone ? 'flex: 1 1 0' : 'margin-left: auto', disabled: ro, onclick: remove }, phone ? 'Remove' : 'Remove connection') : null;
  const saved = [c.updatedAt ? `Last saved ${fmtDay(c.updatedAt)}` : null, 'Jamf checks the details before anything is saved'].filter(Boolean).join(' · ');
  const ms = c.mobileSource;
  const mobileVia = ms ? h('div', { class: 'field-help', id: 'set-mobile-source', title: ms.note || null },
    ms.via === 'classic-api'
      ? 'The last mobile device refresh used the slower Classic API (one request per device), because the Jamf Pro API answer could not be used. The server log says why.'
      : 'The last mobile device refresh used the Jamf Pro API (whole pages of devices at a time).') : null;
  const privileges = ['Read Computers', 'Read Mobile Devices', 'Read Sites'];
  const optionalPrivileges = ['Read Managed Software Updates', 'Read Automated Device Enrollment', 'Read Volume Purchasing Locations', 'Read PKI'];

  return h('section', { class: 'card admin-card', 'aria-labelledby': 'conn-h' },
    cardHead('conn-h', 'Jamf Pro connection', phone ? null : 'MDMLens reads inventory through one Jamf Pro API client, shared by everyone. It never writes to Jamf.', status),
    slot, url.el,
    h('div', { class: 'admin-grid' }, cid.el, sec.el),
    h('div', selfSigned.el, h('div', { class: 'field-help' }, c.selfSignedFromEnv
      ? 'Turned on for the whole server with JAMF_ALLOW_SELF_SIGNED, so it cannot be changed here.'
      : 'Leave off for Jamf Cloud. Turn on only for an on-premise Jamf Pro server whose certificate your network signs itself: MDMLens then cannot tell that server from an impostor.')),
    phone ? [h('div', { style: 'display: flex; gap: 10px' }, saveBtn, removeBtn), h('span', { class: 'label' }, saved)]
      : h('div', { class: 'admin-inline' }, saveBtn, h('span', { class: 'label' }, saved), removeBtn),
    mobileVia,
    h('div', h('div', { class: 'field-label' }, 'Privileges the API client needs'),
      h('div', { style: 'display: flex; flex-wrap: wrap; gap: 6px' }, privileges.map(p => chip(p))),
      h('div', { class: 'field-label', style: 'margin-top: 10px' }, 'Optional, for the Health page'),
      h('div', { style: 'display: flex; flex-wrap: wrap; gap: 6px' }, optionalPrivileges.map(p => chip(p))),
      h('div', { class: 'field-label', style: 'margin-top: 10px' }, 'Optional, to pick names when writing compliance requirements'),
      h('div', { style: 'display: flex; flex-wrap: wrap; gap: 6px' }, ['Read Computer Extension Attributes', 'Read Mobile Device Extension Attributes', 'Read macOS Configuration Profiles', 'Read iOS Configuration Profiles'].map(p => chip(p))),
      h('div', { class: 'field-help' }, 'Without one of these, what it covers is shown as not checked. Removing the connection stops the dashboard for everyone and asks you to confirm.')));
}

/* ── Organization and reports ──────────────────────────────────── */
function orgCard(S) {
  const c = S.config, ro = S.ro, phone = S.phone, note = saveNote();
  const timers = {};
  // A text field saves shortly after typing stops, and at once when it loses focus.
  function auto(input, key, toValue) {
    let saved = String(toValue(input.value));
    const send = async () => {
      clearTimeout(timers[key]);
      const value = toValue(input.value);
      if (String(value) === saved || value === null) return;
      const before = saved;
      saved = String(value);
      const data = await saveDisplay(note, { [key]: value }, send);
      if (!data) saved = before;        // so the next attempt isn't skipped as "unchanged"
    };
    input.addEventListener('input', () => { clearTimeout(timers[key]); timers[key] = setTimeout(send, 800); });
    input.addEventListener('change', send);
  }
  const text = v => v.trim();
  const org = field({ label: 'Organization name', value: c.orgName || '', maxlength: 80, autocomplete: 'organization', disabled: ro, touch: phone, id: 'set-org', help: 'Shown on the dashboard and on PDF reports.' });
  auto(org.input, 'orgName', text);
  const rby = field({ label: 'Reported by', value: c.reportedBy || '', maxlength: 120, placeholder: 'Endpoint Engineering', autocomplete: 'off', disabled: ro, touch: phone, id: 'set-reported-by', help: 'Printed in the footer of every PDF report.' });
  auto(rby.input, 'reportedBy', text);
  const fy = field({ label: 'Fiscal year starts in', tag: 'select', disabled: ro, touch: phone, id: 'set-fy', help: 'Used by the life cycle report.',
    children: FY_MONTHS.map((m, i) => h('option', { value: i + 1 }, m)) });
  fy.input.value = String(c.fiscalYearStartMonth || 7);
  auto(fy.input, 'fiscalYearStartMonth', v => Number(v));
  const stale = h('input', { id: 'set-stale', class: ['field', S.touch], type: 'number', min: 7, max: 365, step: 1, inputmode: 'numeric', value: String(c.staleDays || 30), disabled: ro, style: 'width: 96px', 'aria-describedby': 'set-stale-help' });
  // An empty box is not sent; any number is, and the server says when it is out of range.
  auto(stale, 'staleDays', v => (v.trim() === '' ? null : Number(v)));
  const staleEl = h('div', h('label', { class: 'field-label', for: 'set-stale' }, 'Count a device as not seen after'),
    h('div', { style: 'display: flex; align-items: center; gap: 8px' }, stale, h('span', { class: 'sub' }, 'days without a check-in')),
    h('div', { class: 'field-help', id: 'set-stale-help' }, "A Mac's last check-in or a mobile device's last inventory update. Between 7 and 365 days."));
  // Needs attention: leave out devices not seen for this many days. Empty is every device (sent as 0).
  const seenBox = h('input', { id: 'set-attn-seen', class: ['field', S.touch], type: 'number', min: 1, max: 3650, step: 1, inputmode: 'numeric', value: c.attentionSeenDays ? String(c.attentionSeenDays) : '',
    placeholder: 'Any', disabled: ro, style: 'width: 96px', 'aria-describedby': 'set-attn-seen-help' });
  auto(seenBox, 'attentionSeenDays', v => (v.trim() === '' ? 0 : Number(v)));
  const seenEl = h('div', h('label', { class: 'field-label', for: 'set-attn-seen' }, 'Needs attention counts devices seen in the last'),
    h('div', { style: 'display: flex; align-items: center; gap: 8px' }, seenBox, h('span', { class: 'sub' }, 'days')),
    h('div', { class: 'field-help', id: 'set-attn-seen-help' }, 'Devices not seen for longer are left out of Needs attention, its notices and the lists it opens. Leave it empty to count every device. Devices with no date are always counted.'));
  const every = n => (n === 0 ? 'Off (only the Refresh button)' : n === 1 ? 'Every hour' : n === 24 ? 'Once a day' : `Every ${n} hours`);
  const refresh = field({ label: 'Refresh from Jamf Pro automatically', tag: 'select', disabled: ro, touch: phone, id: 'set-refresh',
    help: 'How old the device data may get before MDMLens fetches it again. Each refresh is the same work for Jamf Pro as one press of Refresh.',
    children: [1, 2, 4, 8, 12, 24, 0].map(n => h('option', { value: n }, every(n))) });
  refresh.input.value = String(c.refreshHours ?? 4);
  auto(refresh.input, 'refreshHours', v => Number(v));
  return h('section', { class: 'card admin-card', 'aria-labelledby': 'org-h' },
    h('h2', { class: 'h2', id: 'org-h' }, 'Organization'),
    h('div', { class: 'admin-grid' }, org.el, staleEl),
    h('div', { class: 'admin-grid' }, rby.el, fy.el),
    h('div', { class: 'admin-grid' }, refresh.el, seenEl),
    ro ? null : note.el);
}

/* ── Patching policy ───────────────────────────────────────────── */
function patchCard(S) {
  const c = S.config, ro = S.ro, phone = S.phone, note = saveNote();
  const timers = {};
  const kinds = [['mac', 'macOS', '15.6'], ['ios', 'iOS, iPadOS and tvOS', '18.5']].map(([kind, label, example]) => {
    const rule = (c.patchPolicy || {})[kind] || { mode: 'latest' };
    const mode = field({ label, tag: 'select', disabled: ro, touch: phone, id: `set-pol-${kind}`,
      children: [['latest', 'Newest major version'], ['previous', 'Newest major version or the one before (N-1)'], ['minimum', 'A minimum version I choose']].map(([v, t]) => h('option', { value: v }, t)) });
    mode.input.value = rule.mode;
    const ver = h('input', { id: `set-pol-${kind}-ver`, class: ['field mono', S.touch], type: 'text', inputmode: 'decimal', maxlength: 23, value: rule.version || null, placeholder: `e.g. ${example}`, autocomplete: 'off', disabled: ro, style: 'width: 110px' });
    const verRow = h('div', { style: 'display: flex; align-items: center; gap: 8px; margin-top: 8px', hidden: rule.mode !== 'minimum' }, h('label', { class: 'label', for: ver.id }, 'Minimum version'), ver);
    const now = h('div', { class: 'field-help' });
    // What the saved rule means for this fleet right now.
    const hint = () => {
      const L = fleet.fleetTargets(S.fleet ? S.fleet.computers : [], S.fleet ? S.fleet.mobile : [], settings.patchPolicy());
      const known = L[kind].latestOrd >= 0 || L[kind].target.mode === 'minimum';
      now.textContent = known ? `Target now: ${L[kind].target.describe}` : '';
    };
    function changed(typing) {
      verRow.hidden = mode.input.value !== 'minimum';
      const version = ver.value.trim();
      clearTimeout(timers[kind]);
      if (mode.input.value === 'minimum' && !VERSION_RE.test(version)) {
        // Nothing is saved until there is a usable version; the previous rule stays in force.
        note.set(version ? 'err' : '', version ? 'Not saved: a version is numbers and dots, e.g. 15.6' : 'Enter the minimum version to save');
        if (!typing) ver.focus();
        return;
      }
      const rule2 = mode.input.value === 'minimum' ? { mode: 'minimum', version } : { mode: mode.input.value };
      const send = async () => { if (await saveDisplay(note, { patchPolicy: { [kind]: rule2 } }, () => changed(false))) hint(); };
      if (typing) timers[kind] = setTimeout(send, 800); else send();
    }
    mode.input.addEventListener('change', () => changed(false));
    ver.addEventListener('input', () => changed(true));
    ver.addEventListener('change', () => changed(false));
    hint(); S.ticks.push(hint);
    return h('div', mode.el, verRow, now);
  });
  return h('section', { class: 'card admin-card', 'aria-labelledby': 'patch-h' },
    cardHead('patch-h', 'Update targets', phone ? 'What counts as up to date.' : 'What counts as up to date on the dashboard and in reports. Tracked apps have their own targets, under Tracked apps.'),
    h('div', { style: 'display: grid; grid-template-columns: repeat(auto-fit, minmax(min(280px, 100%), 1fr)); gap: 16px' }, kinds),
    ro ? null : note.el);
}

/* ── Jamf Setup roles ──────────────────────────────────────────── */
function rolesCard(S) {
  const c = S.config, ro = S.ro, phone = S.phone, note = saveNote();
  const tool = c.roleTool || {};
  let attrs = null, attrNote = '', timer = null, saved = null;
  const on = checkbox('Show roles on the dashboard and in reports', { checked: !!tool.enabled, disabled: ro });
  on.input.id = 'set-role-on';
  const name = field({ label: 'What you call the tool', value: tool.name || 'Jamf Setup', maxlength: 40, placeholder: 'Jamf Setup', autocomplete: 'off', disabled: ro, touch: phone, id: 'set-role-name',
    help: 'Used for the menu entry, the page and the report titles. For example FirstRun or mySite.' });
  const listId = nextId('set-role-attrs');
  const attr = field({ label: 'Extension attribute that holds the role', value: tool.attribute || '', maxlength: 200, list: listId, placeholder: 'Name of the mobile device extension attribute',
    autocomplete: 'off', spellcheck: 'false', disabled: ro, touch: phone, id: 'set-role-attr',
    help: ro ? 'A mobile device extension attribute in Jamf Pro.' : 'Looking up the extension attributes in Jamf Pro…' });
  const datalist = h('datalist', { id: listId });
  const current = () => ({ enabled: on.input.checked, name: name.input.value.trim(), attribute: attr.input.value.trim() });
  saved = JSON.stringify(current());

  function hint() {
    if (ro || attrs === null) return;
    const typed = attr.input.value.trim(), known = attrs.some(n => n.toLowerCase() === typed.toLowerCase());
    let text = attrNote || (attrs.length ? `Found ${attrs.length} mobile device extension ${plural(attrs.length, 'attribute')} in Jamf Pro. Pick one or type its name.` : 'No mobile device extension attributes were found in Jamf Pro. Type the name.');
    let warn = !!attrNote;
    if (!typed && on.input.checked) { text = 'Choose the extension attribute to finish turning roles on.'; warn = true; }
    else if (typed && attrs.length && !known) { text = `Jamf Pro has no mobile device extension attribute called “${typed}”. Check the spelling.`; warn = true; }
    attr.help.textContent = text;
    attr.help.style.color = warn ? 'var(--warn)' : '';
  }
  async function save() {
    clearTimeout(timer);
    hint();
    const patch = current(), key = JSON.stringify(patch);
    if (key === saved) return;
    const before = saved;
    saved = key;
    const data = await saveDisplay(note, { roleTool: patch }, save);
    if (!data) { saved = before; return; }
    if (data.rolesChanged) refreshAll();      // the mobile list holds the role read from the attribute chosen before
  }
  const queue = () => { hint(); clearTimeout(timer); timer = setTimeout(save, 1200); };
  on.input.addEventListener('change', save);
  [name.input, attr.input].forEach(i => { i.addEventListener('input', queue); i.addEventListener('change', save); });
  if (!ro) {
    api.get('/api/admin/mobile-attributes').then(j => { attrs = j.attributes || []; attrNote = j.error || ''; },
      err => { if (quiet(err)) return; attrs = []; attrNote = 'Could not look up the extension attributes. Type the name instead.'; })
      .then(() => { if (attrs === null) return; setChildren(datalist, attrs.map(n => h('option', { value: n }))); hint(); });
  }
  return h('section', { class: 'card admin-card', 'aria-labelledby': 'roles-h' },
    cardHead('roles-h', 'Device roles', phone ? null : 'For Jamf Setup, or an in-house tool like it. Shows the role each mobile device was given, read from a Jamf Pro extension attribute.'),
    on.el,
    h('div', { class: 'admin-grid' }, name.el, h('div', attr.el, datalist)),
    h('div', { class: 'label' }, 'Turning this on, or choosing a different attribute, reloads mobile inventory, which can take a minute.'),
    ro ? null : note.el);
}

/* ── A list of sites to tick ───────────────────────────────────── */
/** sitePicker({ keys, names, chosen: null | [keys], allowAll, disabled, legend, help })
    → { el, value(): null (all sites) | [keys], lock(text | null) }. With allowAll,
    "All sites" is one of the boxes and unticking the last site ticks it again. */
function sitePicker({ keys, names, chosen, allowAll = true, disabled = false, legend, help }) {
  const picked = new Set(Array.isArray(chosen) ? chosen.map(String) : []);
  let locked = false;
  const all = allowAll ? checkbox('All sites', { checked: !picked.size, disabled }) : null;
  const boxes = keys.map(k => ({ key: k, ...checkbox(scope.name(k, names), { checked: picked.has(k), disabled, value: k }) }));
  const sync = () => {
    if (all) all.input.checked = locked || !picked.size;
    boxes.forEach(b => { b.input.checked = !locked && picked.has(b.key); b.input.disabled = disabled || locked; });
    if (all) all.input.disabled = disabled || locked;
  };
  if (all) all.input.addEventListener('change', () => { picked.clear(); sync(); });       // can't be unticked on its own: tick a site instead
  boxes.forEach(b => b.input.addEventListener('change', () => { if (b.input.checked) picked.add(b.key); else picked.delete(b.key); sync(); }));
  const helpEl = h('div', { class: 'field-help' }, help || '');
  const el = h('fieldset', { class: 'admin-sites-set' }, h('legend', { class: 'field-label' }, legend),
    h('div', { class: 'admin-sites' }, all ? all.el : null, boxes.map(b => b.el),
      !keys.length ? h('div', { class: 'label', style: 'padding: 6px 0' }, 'No sites to choose from: Jamf Pro has none, or it is not connected.') : null),
    helpEl);
  sync();
  return {
    el,
    value: () => (locked || (allowAll && !picked.size) ? null : [...picked]),
    /** Owners and Auditors always see every site: show that and switch the boxes off. */
    lock(text) { locked = !!text; helpEl.textContent = text || help || ''; sync(); },
  };
}
// Every site there is to choose from: Jamf's sites, sites that hold devices, and any already chosen.
function allSiteKeys(S, extra = [], withUnassigned = false) {
  const keys = new Set([...Object.keys(S.names), ...(S.fleet ? scope.keys(S.fleet.computers, S.fleet.mobile, S.names) : []), ...extra.map(String)]);
  if (withUnassigned) keys.add('-1');
  const named = [...keys].filter(k => k !== '-1').sort((a, b) => scope.name(a, S.names).localeCompare(scope.name(b, S.names)));
  return keys.has('-1') ? [...named, '-1'] : named;
}

/* ── Tracked apps ──────────────────────────────────────────────── */
const platformWord = a => (a.platform === 'mac' ? 'Mac' : 'iPhone and iPad');
function appsCard(S) {
  const ro = S.ro, phone = S.phone, note = saveNote('Changes save automatically.');
  let apps = (S.config.trackedApps || []).map(a => ({ ...a })), timer = null;
  const err = h('div', { class: 'admin-slot', style: 'flex-basis: 100%' });
  const say = text => setChildren(err, text ? message('error', text) : null);
  const list = h('div');
  const appSites = a => sitesText(a.sites && a.sites.length ? a.sites : null, S.names);

  function save(delay = 0, after) {
    clearTimeout(timer);
    note.set('busy', 'Saving…');
    timer = setTimeout(async () => {
      const data = await saveDisplay(note, { trackedApps: apps }, () => save());
      if (!data) return;
      after?.();
      if (data.appsChanged) refreshAll();      // the mobile list only holds the apps tracked when it was built
    }, delay);
  }
  // Blank = measure against the newest version installed anywhere.
  function setTarget(app, value, delay = 800) {
    const v = value.trim();
    if (v && !VERSION_RE.test(v)) { say('A target version is numbers and dots, e.g. 2.4.1. Not saved yet.'); return false; }
    say('');
    if (v) app.targetVersion = v; else delete app.targetVersion;
    save(delay);
    return true;
  }
  function remove(app) {
    const index = apps.indexOf(app);
    if (index < 0) return;
    apps.splice(index, 1);
    say(''); draw();
    save(0, () => toast(`Removed ${app.name}`, { action: { label: 'Undo', onClick: () => {
      if (!apps.some(a => a.bundleId === app.bundleId)) apps.splice(Math.min(index, apps.length), 0, app);
      draw(); save();
    } } }));
  }
  // Phone: everything about one app. Wider: just the sites it is tracked at.
  function edit(app, sitesOnly) {
    const keys = allSiteKeys(S, app.sites || []);
    const target = field({ label: 'Target version', value: app.targetVersion || '', mono: true, placeholder: 'Newest installed', inputmode: 'decimal', maxlength: 23, autocomplete: 'off', touch: phone,
      help: 'Leave blank to use the newest version installed.' });
    const sites = sitePicker({ keys, names: S.names, chosen: app.sites || null, legend: 'Tracked at', help: 'Only devices at the ticked sites are counted for this app.' });
    const slot = h('div', { class: 'admin-slot' });
    modal({ title: sitesOnly ? `Sites for ${app.name}` : app.name, sub: app.bundleId, width: 440,
      body: [slot, sitesOnly ? null : target.el, sites.el],
      actions: close => [
        sitesOnly ? null : h('button', { type: 'button', class: 'btn btn-danger', onclick: () => { close(); remove(app); } }, 'Remove app'),
        h('button', { type: 'button', class: 'btn', onclick: () => close() }, 'Cancel'),
        h('button', { type: 'button', class: 'btn btn-primary', onclick: () => {
          const v = target.input.value.trim();
          if (!sitesOnly && v && !VERSION_RE.test(v)) { setChildren(slot, message('error', 'A target version is numbers and dots, e.g. 2.4.1.')); target.input.focus(); return; }
          if (!sitesOnly) { if (v) app.targetVersion = v; else delete app.targetVersion; }
          const chosen = sites.value();
          if (chosen) app.sites = chosen; else delete app.sites;
          close(); say(''); draw(); save();
        } }, 'Done'),
      ] });
  }
  function draw() {
    if (!apps.length) return setChildren(list, h('div', { class: 'sub', style: `padding: 0 ${phone ? 16 : 24}px 16px` }, 'No tracked apps yet.'));
    if (phone) {
      return setChildren(list, apps.map(a => h('div', { class: 'row', style: 'padding: 12px 16px' },
        h('div', { class: 'row-main admin-wrap' }, h('div', { style: 'font-weight: 500' }, a.name), h('div', { class: 'mono' }, a.bundleId),
          h('div', { class: 'label' }, `${platformWord(a)} · Target: ${a.targetVersion || 'newest installed'} · ${appSites(a)}`)),
        ro ? null : h('button', { type: 'button', class: 'btn btn-touch', 'aria-label': `Edit ${a.name}`, onclick: () => edit(a, false) }, 'Edit'))));
    }
    return setChildren(list, h('div', { class: 'scroll-x' }, h('table', { class: 'tbl' },
      h('thead', h('tr', h('th', { scope: 'col', class: 'admin-first' }, 'App'), h('th', { scope: 'col' }, 'Bundle ID'), h('th', { scope: 'col' }, 'On'), h('th', { scope: 'col' }, 'Target version'), h('th', { scope: 'col' }, 'Tracked at'), h('th'))),
      h('tbody', apps.map(a => h('tr',
        h('td', { class: 'admin-first', style: 'font-weight: 500' }, a.name),
        h('td', { class: 'mono' }, a.bundleId),
        h('td', { style: 'white-space: nowrap' }, platformWord(a)),
        h('td', h('input', { class: 'field mono', type: 'text', inputmode: 'decimal', maxlength: 23, value: a.targetVersion || null, placeholder: 'Newest installed', autocomplete: 'off',
          'aria-label': `Target version for ${a.name}`, style: 'width: 150px', disabled: ro, oninput: e => setTarget(a, e.target.value) })),
        h('td', h('button', { type: 'button', class: 'btn', disabled: ro, 'aria-label': `Sites for ${a.name}: ${appSites(a)}`, onclick: () => edit(a, true) }, appSites(a))),
        h('td', { class: 'r admin-last' }, ro ? null : h('button', { type: 'button', class: 'btn btn-icon', style: 'width: auto; padding: 0 8px; color: var(--bad)', 'aria-label': `Remove ${a.name}`, onclick: () => remove(a) }, 'Remove'))))))));
  }
  const newName = field({ label: 'App name', placeholder: 'Optional', autocomplete: 'off', disabled: ro, touch: phone, id: 'set-app-name' });
  const newBundle = field({ label: 'Bundle ID', placeholder: 'com.example.app', mono: true, autocomplete: 'off', spellcheck: 'false', autocapitalize: 'none', disabled: ro, touch: phone, id: 'set-app-bundle' });
  const newPlatform = field({ label: 'On', tag: 'select', disabled: ro, touch: phone, id: 'set-app-platform',
    children: [h('option', { value: 'mobile' }, 'iPhone and iPad'), h('option', { value: 'mac' }, 'Mac')] });
  function add() {
    const bundleId = newBundle.input.value.trim(), name = newName.input.value.trim() || bundleId;
    if (!bundleId) { say("Enter the app's bundle ID."); newBundle.input.focus(); return; }
    if (!BUNDLE_RE.test(bundleId)) return say(`"${bundleId}" doesn't look like a bundle ID (e.g. com.example.app).`);
    if (apps.some(a => a.bundleId.toLowerCase() === bundleId.toLowerCase())) return say('That bundle ID is already tracked.');
    if (apps.length >= MAX_APPS) return say(`Track at most ${MAX_APPS} apps.`);
    say('');
    apps.push({ name, bundleId, ...(newPlatform.input.value === 'mac' ? { platform: 'mac' } : {}) });
    newName.input.value = newBundle.input.value = '';
    draw(); save();
    newName.input.focus();
    return null;
  }
  [newName.input, newBundle.input].forEach(i => i.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); add(); } }));
  S.ticks.push(() => { if (!list.contains(document.activeElement)) draw(); });      // site names may have arrived
  draw();
  const pad = phone ? 16 : 24;
  return h('section', { class: 'card', 'aria-labelledby': 'apps-h' },
    h('div', { class: 'admin-head' }, h('div', h('h2', { class: 'h2', id: 'apps-h' }, 'Tracked apps'),
      h('div', { class: 'sub', style: 'margin-top: 2px' }, phone ? 'iPhone, iPad and Mac apps. Blank target means the newest version installed.'
        : 'iPhone, iPad and Mac apps, matched by bundle ID. Devices on an older version appear in Needs attention. Leave the target blank to use the newest version installed.'))),
    h('div', { style: `display: flex; flex-wrap: wrap; align-items: flex-end; gap: 12px; padding: 0 ${pad}px 16px` },
      h('div', { style: 'flex: 1 1 200px; min-width: 0' }, newName.el), h('div', { style: 'flex: 1 1 260px; min-width: 0' }, newBundle.el),
      h('div', { style: 'flex: 0 1 170px; min-width: 0' }, newPlatform.el),
      h('button', { type: 'button', class: ['btn', S.touch], style: phone ? 'flex: 1 1 100%' : null, disabled: ro, onclick: add }, 'Add app'),
      h('div', { style: 'flex-basis: 100%', class: 'admin-inline' }, h('span', { class: 'label' }, `Removing an app can be undone straight afterwards. Up to ${MAX_APPS} apps.`), ro ? null : note.el),
      err),
    list);
}

/* ── Compliance requirements ───────────────────────────────────── */
const MAX_REQUIREMENTS = 50;
// The four kinds as the editor offers them; 'running' is an app with a check.
const REQ_KINDS = [
  ['app', 'App is installed'],
  ['running', 'App is installed and running'],
  ['profile', 'Configuration profile is installed'],
  ['attribute', 'Extension attribute has a value'],
];
const REQ_MATCHES = [['is', 'is'], ['contains', 'contains'], ['any', 'has any value']];
const reqPlatformWord = r => (r.platform === 'mac' ? 'Mac' : 'iPhone and iPad');
function requirementsCard(S) {
  const ro = S.ro, phone = S.phone, note = saveNote('Changes save straight away.');
  let reqs = (S.config.requirements || []).map(r => ({ ...r }));
  const lookups = {};          // platform → Promise of { attributes, profiles, notes }
  const list = h('div');
  const reqSites = r => sitesText(r.sites && r.sites.length ? r.sites : null, S.names);
  const lookup = platform => (lookups[platform] ||= ro ? Promise.resolve({ attributes: [], profiles: [], notes: [] })
    : api.get(`/api/admin/requirement-lookups?platform=${platform}`).catch(err => { if (quiet(err)) throw err; return { attributes: [], profiles: [], notes: ['Could not look up names in Jamf Pro. Type them instead.'] }; }));

  async function save(after) {
    const data = await saveDisplay(note, { requirements: reqs }, () => save(after));
    if (!data) return false;
    reqs = (data.requirements || []).map(r => ({ ...r }));       // the server names new ones
    S.config.requirements = reqs;
    draw();
    after?.();
    if (data.appsChanged) refreshAll();       // the device lists only hold what the requirements checked when they were read
    return true;
  }
  function remove(r) {
    const index = reqs.indexOf(r);
    if (index < 0) return;
    reqs.splice(index, 1);
    draw();
    save(() => toast(`Removed ${r.name}`, { action: { label: 'Undo', onClick: () => {
      if (!reqs.some(x => x.id === r.id)) reqs.splice(Math.min(index, reqs.length), 0, r);
      draw(); save();
    } } }));
  }

  // The editor: a new requirement (r = null) or an existing one.
  function edit(r) {
    const kindOf = x => (!x ? 'running' : x.kind === 'app' ? (x.check ? 'running' : 'app') : x.kind);
    const t = phone;
    const name = field({ label: 'Name', value: r?.name || '', maxlength: 80, placeholder: 'For example CrowdStrike Falcon', autocomplete: 'off', touch: t,
      help: 'How it appears on the Compliance page, in alerts and in reports.' });
    const platform = field({ label: 'Applies to', tag: 'select', touch: t,
      children: [h('option', { value: 'mac' }, 'Macs'), h('option', { value: 'mobile' }, 'iPhone and iPad')] });
    platform.input.value = r ? r.platform : 'mac';
    const kind = field({ label: 'Requirement', tag: 'select', touch: t, children: REQ_KINDS.map(([v, label]) => h('option', { value: v }, label)) });
    kind.input.value = kindOf(r);
    const bundle = field({ label: 'Bundle ID', value: r?.bundleId || '', placeholder: 'com.example.app', mono: true, autocomplete: 'off', spellcheck: 'false', autocapitalize: 'none', touch: t,
      help: 'Matched exactly, as Jamf Pro reports it under installed apps.' });
    const minVersion = field({ label: 'Minimum version', value: r?.minVersion || '', placeholder: 'Any version', mono: true, inputmode: 'decimal', maxlength: 23, autocomplete: 'off', touch: t,
      help: 'Optional. An older version counts as not met.' });
    const profileList = nextId('req-profiles'), attrList = nextId('req-attrs');
    const profile = field({ label: 'Profile identifier or name', value: r?.profile || '', maxlength: 200, list: profileList, placeholder: 'com.example.profile or its name', autocomplete: 'off', spellcheck: 'false', touch: t,
      help: 'Matched against the identifier and the name of the profiles installed on the device.' });
    const attribute = field({ label: 'Extension attribute', value: r?.check?.attribute || '', maxlength: 200, list: attrList, placeholder: 'Name in Jamf Pro', autocomplete: 'off', spellcheck: 'false', touch: t });
    const match = field({ label: 'Its value', tag: 'select', touch: t, children: REQ_MATCHES.map(([v, label]) => h('option', { value: v }, label)) });
    match.input.value = r?.check?.match || 'is';
    const value = field({ label: 'Value', value: r?.check?.value || '', maxlength: 200, placeholder: 'For example Running', autocomplete: 'off', touch: t,
      help: 'Not case-sensitive.' });
    const runningHelp = h('div', { class: 'field-help' }, 'Jamf Pro does not report whether an app is running, so an extension attribute has to. Many security agents ship one: CrowdStrike, for one, offers an attribute that reports the Falcon sensor state. Name it with the value it shows when running.');
    const lookupNote = h('div', { class: 'field-help' });
    const datalists = [h('datalist', { id: profileList }), h('datalist', { id: attrList })];
    const sites = sitePicker({ keys: allSiteKeys(S, r?.sites || []), names: S.names, chosen: r?.sites || null, legend: 'Required at', help: 'Only managed devices at the ticked sites are checked.' });
    const slot = h('div', { class: 'admin-slot' });
    const show = (f, on) => { f.el.hidden = !on; };
    function layout() {
      const k = kind.input.value, checks = k === 'running' || k === 'attribute';
      show(bundle, k === 'app' || k === 'running'); show(minVersion, k === 'app' || k === 'running');
      show(profile, k === 'profile');
      show(attribute, checks); show(match, checks); show(value, checks && match.input.value !== 'any');
      runningHelp.hidden = k !== 'running';
      lookupNote.hidden = !(checks || k === 'profile') || !lookupNote.textContent;
    }
    async function fillLookups() {
      const p = platform.input.value;
      const j = await lookup(p).catch(() => null);
      if (!j || platform.input.value !== p) return;
      setChildren(datalists[0], j.profiles.map(n => h('option', { value: n })));
      setChildren(datalists[1], j.attributes.map(n => h('option', { value: n })));
      lookupNote.textContent = j.notes.length ? j.notes.join(' ')
        : `Found ${fmt(j.attributes.length)} ${p === 'mac' ? 'computer' : 'mobile device'} extension ${plural(j.attributes.length, 'attribute')} and ${fmt(j.profiles.length)} ${plural(j.profiles.length, 'profile')} in Jamf Pro to pick from.`;
      layout();
    }
    kind.input.addEventListener('change', layout);
    match.input.addEventListener('change', layout);
    platform.input.addEventListener('change', fillLookups);
    layout(); fillLookups();

    function collect() {
      const k = kind.input.value, err = text => { setChildren(slot, message('error', text)); return null; };
      const out = { ...(r?.id ? { id: r.id } : {}), name: name.input.value.trim(), platform: platform.input.value, kind: k === 'running' ? 'app' : k };
      if (k === 'app' || k === 'running') {
        out.bundleId = bundle.input.value.trim();
        if (!out.bundleId) { bundle.input.focus(); return err("Enter the app's bundle ID."); }
        if (!BUNDLE_RE.test(out.bundleId)) { bundle.input.focus(); return err(`"${out.bundleId}" doesn't look like a bundle ID (e.g. com.example.app).`); }
        const v = minVersion.input.value.trim();
        if (v && !VERSION_RE.test(v)) { minVersion.input.focus(); return err('A minimum version is numbers and dots, e.g. 7.10.'); }
        if (v) out.minVersion = v;
      }
      if (k === 'profile') {
        out.profile = profile.input.value.trim();
        if (!out.profile) { profile.input.focus(); return err("Enter the profile's identifier or name."); }
      }
      if (k === 'running' || k === 'attribute') {
        const check = { attribute: attribute.input.value.trim(), match: match.input.value, value: value.input.value.trim() };
        if (!check.attribute) { attribute.input.focus(); return err('Name the extension attribute to check.'); }
        if (check.match !== 'any' && !check.value) { value.input.focus(); return err(`Enter the value ${check.attribute} must ${check.match === 'contains' ? 'contain' : 'show'}.`); }
        if (check.match === 'any') delete check.value;
        out.check = check;
      }
      const chosen = sites.value();
      if (chosen) out.sites = chosen;
      if (!out.name) out.name = out.bundleId || out.profile || out.check?.attribute || '';
      return out;
    }
    modal({ title: r ? `Edit ${r.name}` : 'Add a compliance requirement', sub: r ? fleet.reqDescribe(r) : 'Something every managed device it applies to must have.', width: 520,
      body: [slot, name.el, h('div', { class: 'admin-grid' }, platform.el, kind.el), runningHelp, bundle.el, minVersion.el, profile.el,
        h('div', { class: 'admin-grid' }, attribute.el, match.el), value.el, lookupNote, datalists, sites.el],
      actions: close => [
        r ? h('button', { type: 'button', class: 'btn btn-danger', onclick: () => { close(); remove(r); } }, 'Remove') : null,
        h('button', { type: 'button', class: 'btn', onclick: () => close() }, 'Cancel'),
        h('button', { type: 'button', class: 'btn btn-primary', onclick: async () => {
          const out = collect();
          if (!out) return;
          if (!r && reqs.length >= MAX_REQUIREMENTS) { setChildren(slot, message('error', `Set at most ${MAX_REQUIREMENTS} requirements.`)); return; }
          const index = r ? reqs.indexOf(r) : -1;
          const before = reqs.slice();
          if (index >= 0) reqs[index] = out; else reqs.push(out);
          close();
          draw();
          if (!(await save())) { reqs = before; draw(); }
        } }, r ? 'Save' : 'Add requirement'),
      ] });
  }

  function draw() {
    if (!reqs.length) return setChildren(list, h('div', { class: 'sub', style: `padding: 0 ${phone ? 16 : 24}px 16px` }, 'No compliance requirements yet.'));
    if (phone) {
      return setChildren(list, reqs.map(r => h('div', { class: 'row', style: 'padding: 12px 16px' },
        h('div', { class: 'row-main admin-wrap' }, h('div', { style: 'font-weight: 500' }, r.name), h('div', { class: 'label' }, fleet.reqDescribe(r)),
          h('div', { class: 'label' }, `${reqPlatformWord(r)} · ${reqSites(r)}`)),
        ro ? null : h('button', { type: 'button', class: 'btn btn-touch', 'aria-label': `Edit ${r.name}`, onclick: () => edit(r) }, 'Edit'))));
    }
    return setChildren(list, h('div', { class: 'scroll-x' }, h('table', { class: 'tbl' },
      h('thead', h('tr', h('th', { scope: 'col', class: 'admin-first' }, 'Requirement'), h('th', { scope: 'col' }, 'What is checked'), h('th', { scope: 'col' }, 'On'), h('th', { scope: 'col' }, 'Required at'), h('th'))),
      h('tbody', reqs.map(r => h('tr',
        h('td', { class: 'admin-first', style: 'font-weight: 500' }, r.name),
        h('td', { style: 'overflow-wrap: anywhere' }, fleet.reqDescribe(r)),
        h('td', { style: 'white-space: nowrap' }, reqPlatformWord(r)),
        h('td', reqSites(r)),
        h('td', { class: 'r admin-last', style: 'white-space: nowrap' }, ro ? null : [
          h('button', { type: 'button', class: 'btn', 'aria-label': `Edit ${r.name}`, onclick: () => edit(r) }, 'Edit'), ' ',
          h('button', { type: 'button', class: 'btn btn-icon', style: 'width: auto; padding: 0 8px; color: var(--bad)', 'aria-label': `Remove ${r.name}`, onclick: () => remove(r) }, 'Remove')])))))));
  }
  S.ticks.push(() => { if (!list.contains(document.activeElement)) draw(); });      // site names may have arrived
  draw();
  const pad = phone ? 16 : 24;
  return h('section', { class: 'card', 'aria-labelledby': 'req-h' },
    h('div', { class: 'admin-head' }, h('div', { style: 'flex: 1 1 280px; min-width: 0' }, h('h2', { class: 'h2', id: 'req-h' }, 'Compliance baseline'),
      h('div', { class: 'sub', style: 'margin-top: 2px' }, phone ? 'What every Mac, iPhone or iPad must have.'
        : 'What every managed Mac, iPhone or iPad must have: an app (optionally running), a configuration profile or an extension attribute value. Devices that miss one appear on the Compliance page and in Needs attention.'))),
    h('div', { style: `display: flex; flex-wrap: wrap; align-items: center; gap: 12px; padding: 0 ${pad}px 16px` },
      h('button', { type: 'button', class: ['btn btn-primary', S.touch], style: phone ? 'flex: 1 1 100%' : null, disabled: ro, onclick: () => edit(null) }, 'Add requirement'),
      h('span', { class: 'label', style: 'flex: 1 1 240px' }, `Removing one can be undone straight afterwards. Up to ${MAX_REQUIREMENTS}. Adding one that checks something new reloads the inventory, which can take a minute.`),
      ro ? null : note.el),
    list);
}

/* ── Two-step sign-in: the Owner's requirement ─────────────────── */
function twoStepCard(S) {
  const note = saveNote('Saves as you change it.');
  const count = () => {
    const them = S.users.filter(u => TWO_STEP_ROLES.includes(u.role) && u.status !== 'disabled');
    return them.length ? ` ${fmt(them.filter(u => u.twoStep).length)} of ${fmt(them.length)} have it on now.` : '';
  };
  const box = checkbox('Require two-step sign-in for Owners and Administrators', { checked: !!S.config.requireTwoStep, disabled: S.ro, onchange: async () => {
    const required = box.input.checked;
    note.set('busy', 'Saving…');
    try {
      const answer = await api.put('/api/admin/two-step-policy', { required });
      S.config.requireTwoStep = answer.required;
      await loadStatus().catch(() => {});          // your own Profile page reads "required" from the status
      note.set('ok', answer.required ? 'Saved. Nobody is signed out: it is asked for at each person\'s next sign-in.' : 'Saved');
    } catch (err) {
      box.input.checked = !!S.config.requireTwoStep;
      if (!quiet(err)) note.set('err', `Not saved: ${err.message}`);
    }
  } });
  box.input.id = 'set-two-step';
  const counted = h('span', count());
  S.afterUsers = () => { counted.textContent = count(); };          // the list was re-read (an account added, changed or reset)
  return h('section', { class: 'card admin-card', 'aria-labelledby': 'two-policy-h' },
    cardHead('two-policy-h', 'Two-step sign-in', 'A code from an authenticator app after the password. Everyone can turn it on for themselves on their Profile page.'),
    h('div', box.el,
      h('div', { class: 'field-help', id: 'set-two-step-help' }, 'When on, Owners and Administrators who have not set it up are taken through it the next time they sign in, you included, and cannot turn it off.', counted)),
    note.el);
}

/* ── Sign-out after inactivity: the Owner's setting ────────────── */
const minutesText = m => (m < 60 ? `${m} minutes` : `${m / 60} ${m === 60 ? 'hour' : 'hours'}`);
function idleCard(S) {
  const note = saveNote('Saves as you change it.');
  const choices = Array.isArray(S.config.idleChoices) ? S.config.idleChoices : [5, 10, 15, 30, 60, 120, 240, 480];
  let current = S.config.idleMinutes || 15;
  const select = h('select', { id: 'set-idle', class: ['field', S.touch], disabled: S.ro, 'aria-describedby': 'set-idle-help',
    onchange: async e => {
      const minutes = Number(e.target.value);
      note.set('busy', 'Saving…');
      try {
        const answer = await api.put('/api/admin/idle-timeout', { minutes });
        current = S.config.idleMinutes = answer.minutes;
        await loadStatus().catch(() => {});
        note.set('ok', 'Saved. It applies to everyone straight away.');
      } catch (err) {
        e.target.value = String(current);
        if (!quiet(err)) note.set('err', `Not saved: ${err.message}`);
      }
    } },
  choices.map(m => h('option', { value: String(m), selected: m === current }, `${minutesText(m)}${m === 15 ? ' (standard)' : ''}`)));
  return h('section', { class: 'card admin-card', 'aria-labelledby': 'idle-h' },
    cardHead('idle-h', 'Sign-out after inactivity', 'Anyone who leaves MDMLens untouched this long is signed out. Every session also ends 8 hours after signing in.'),
    h('div', h('label', { class: 'field-label', for: 'set-idle' }, 'Sign out after'), select,
      h('div', { class: 'field-help', id: 'set-idle-help' }, 'Clicking, typing or scrolling in MDMLens counts as activity. A tab left open in the background does not.')),
    note.el);
}

/* ── User accounts ─────────────────────────────────────────────── */
const statusChip = u => (u.status === 'disabled' ? chip('Disabled') : (u.mustChangePassword ? (u.mustChangeBy && u.mustChangeBy < Date.now() ? chip('Temporary password expired', 'bad') : chip('Temporary password', 'warn')) : chip('Active', 'ok')));
const roleName = role => ROLE_LABELS[role] || role;
// Whether the account signs in with a code from an authenticator app as well.
const twoStepText = u => (u.twoStep ? 'Two-step on' : 'Two-step off');
const userSites = (S, u) => sitesText(SITE_ROLES.includes(u.role) ? u.sites : null, S.names);
// The roles this account may hand out, from what the server has shown it: an owner row it may
// manage means it is an owner, and only owners make owners and auditors (auditors watch what
// administrators do). The server checks every request again and its refusal is shown.
function grantableRoles(S) {
  const owner = S.users.some(u => u.role === 'owner' && u.manageable);
  return ROLE_INFO.map(r => r[0]).filter(r => (r !== 'owner' && r !== 'auditor') || owner);
}
function summaryText(u, long) {
  const n = u.summary ? u.summary.count : 0;
  return long ? `${fmt(n)} ${plural(n, 'action')} in the last 30 days` : `${fmt(n)} ${plural(n, 'action')}`;
}

function usersCard(S) {
  const phone = S.phone, tablet = S.tablet, manage = can('manageUsers'), me = user() || {};
  const roles = grantableRoles(S);
  const sub = !manage || can('configure')
    ? (phone ? 'Everyone needs an account to see any data. Accounts are created here.' : 'Everyone needs an account to see any data. Accounts are local to MDMLens and created here.')
    : `You can add and manage ${listText(roles.map(r => `${roleName(r)}s`))}${siteLimit() ? ' for your sites' : ''}. Owner and Auditor accounts, the Jamf Pro connection and server settings can only be changed by an Owner.`;
  const historyLink = can('viewAccessHistory') ? h('a', { class: 'link', href: settingsHref('activity') }, 'Activity log') : null;
  const addBtn = manage ? h('button', { type: 'button', class: ['btn btn-primary', S.touch], id: 'set-add-user', onclick: () => addUser(S) }, 'Add user') : null;
  const you = u => (u.username === me.username ? h('span', { class: 'label' }, ' (you)') : null);
  const lastSeen = u => (u.lastSignInAt ? whenText(u.lastSignInAt, { dateOnly: true }) : null);
  const action = u => {
    if (manage && u.manageable) return h('button', { type: 'button', class: 'btn btn-icon', style: 'width: auto; padding: 0 8px; color: var(--accent-text)', 'aria-label': `Edit ${u.name}`, onclick: () => editUser(S, u.username) }, 'Edit');
    return manage && (u.role === 'owner' || u.role === 'auditor') ? h('span', { class: 'label' }, 'Owner only') : null;
  };
  const last = u => (u.summary && u.summary.last ? h('div', { class: 'label', style: 'max-width: 240px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap', title: u.summary.last.what }, `Last: ${u.summary.last.what}`) : null);

  let body;
  if (!S.users.length) body = h('div', { class: 'sub', style: 'padding: 0 24px 20px' }, 'No accounts to show.');
  else if (phone) {
    body = S.users.map(u => {
      const can2 = manage && u.manageable;
      const inner = [h('div', { class: 'row-main admin-wrap' },
        h('div', { style: 'font-weight: 500' }, u.name, u.username === me.username ? ' (you)' : ''),
        h('div', { class: 'label' }, [u.username, roleName(u.role), userSites(S, u), lastSeen(u) || 'Never signed in'].join(' · ')),
        h('div', { class: 'label' }, [summaryText(u, true), twoStepText(u), manage && !u.manageable && (u.role === 'owner' || u.role === 'auditor') ? 'Owner only' : null].filter(Boolean).join(' · '))),
      statusChip(u)];
      return can2 ? h('button', { type: 'button', class: 'admin-row', dataset: { user: u.username }, 'aria-label': `Edit ${u.name}`, onclick: () => editUser(S, u.username) }, inner)
        : h('div', { class: 'admin-row', dataset: { user: u.username } }, inner);
    });
  } else {
    const cols = tablet ? ['Name', 'Role and sites', 'Last sign-in', 'Status', ''] : ['Name', 'Username', 'Role', 'Sites', 'Last sign-in', 'Last 30 days', 'Status', ''];
    const row = u => h('tr', { dataset: { user: u.username } },
      h('td', { class: 'admin-first admin-wrap', style: 'font-weight: 500' }, u.name, you(u), tablet ? h('div', { class: 'mono', style: 'font-weight: 400' }, u.username) : null),
      tablet ? null : h('td', { class: 'mono' }, u.username),
      h('td', roleName(u.role), tablet ? h('div', { class: 'label' }, userSites(S, u)) : null),
      tablet ? null : h('td', userSites(S, u)),
      h('td', { class: lastSeen(u) ? null : 'muted' }, lastSeen(u) || 'Never', tablet ? h('div', { class: 'label' }, summaryText(u, true)) : null),
      tablet ? null : h('td', summaryText(u, false), last(u)),
      h('td', statusChip(u), h('div', { class: 'label', style: 'margin-top: 4px; white-space: nowrap' }, twoStepText(u))),
      h('td', { class: 'r admin-last' }, action(u)));
    body = h('div', { class: 'scroll-x' }, h('table', { class: ['tbl', tablet && 'tight'], id: 'set-users' },
      h('thead', h('tr', cols.map((c, i) => h('th', { scope: 'col', class: i === 0 ? 'admin-first' : null }, c || h('span', { class: 'sr-only' }, 'Actions'))))),
      h('tbody', S.users.map(row))));
  }
  return h('section', { class: 'card', 'aria-labelledby': 'users-h' },
    phone
      ? h('div', { style: 'padding: 16px 16px 12px; display: flex; flex-direction: column; gap: 12px' },
        h('div', h('h2', { class: 'h2', id: 'users-h' }, 'Accounts'), h('div', { class: 'sub', style: 'margin-top: 2px' }, sub)), addBtn)
      : h('div', { class: 'admin-head' }, h('div', h('h2', { class: 'h2', id: 'users-h' }, 'Accounts'), h('div', { class: 'sub', style: 'margin-top: 2px' }, sub)), historyLink, addBtn),
    body,
    phone && historyLink ? h('div', { style: 'padding: 12px 16px; border-top: var(--bw) solid var(--border)' }, historyLink) : null);
}

/* The role cards and the sites under them, shared by Add user and Edit user. */
function roleAndSites(S, { role, sites, extraSites = [] }) {
  const roles = grantableRoles(S);
  if (role && !roles.includes(role)) roles.push(role);         // the role an account already has is always shown
  const group = nextId('role');
  let picked = role || roles[0];
  const radios = ROLE_INFO.filter(([id]) => roles.includes(id)).map(([id, text]) => {
    const input = h('input', { type: 'radio', name: group, value: id });
    input.checked = id === picked;
    input.addEventListener('change', () => { if (input.checked) { picked = id; lock(); } });
    return h('label', { class: 'choice' }, input, h('span', h('span', { style: 'font-weight: 600; display: block' }, roleName(id)), h('span', { class: 'sub' }, text)));
  });
  // An account limited to some sites can only hand out its own sites (and never "all").
  const limit = siteLimit();
  const keys = limit ? [...limit].sort((a, b) => scope.name(a, S.names).localeCompare(scope.name(b, S.names))) : allSiteKeys(S, extraSites, true);
  const picker = sitePicker({ keys, names: S.names, chosen: sites, allowAll: !limit, legend: 'Sites this person can see',
    help: limit ? 'You can give the sites your own account has. Applies to everything this person sees, including reports.' : 'Applies to everything this person sees, including reports.' });
  const lock = () => picker.lock(SITE_ROLES.includes(picked) ? null : 'Owners and Auditors always see all sites.');
  lock();
  return {
    rolesEl: h('fieldset', { class: 'admin-roles' }, h('legend', { class: 'field-label' }, 'Role'), radios),
    sitesEl: picker.el, role: () => picked, sites: () => picker.value(),
  };
}

/* The temporary password, shown once. */
function passwordPanel({ title, text, password }) {
  const input = h('input', { id: 'temp-password', class: 'field mono', type: 'text', readonly: true, value: password, style: 'flex: 1 1 200px; width: auto; min-width: 0', onfocus: e => e.target.select() });
  const copyBtn = h('button', { type: 'button', class: 'btn', onclick: async () => {
    try { await navigator.clipboard.writeText(password); } catch { input.select(); try { document.execCommand('copy'); } catch { /* the text stays selected to copy by hand */ } }
    copyBtn.textContent = 'Copied';
    setTimeout(() => { copyBtn.textContent = 'Copy'; }, 2000);
  } }, 'Copy');
  return modal({ title, width: 480,
    body: [h('div', { class: 'sub' }, text),
      h('div', h('label', { class: 'field-label', for: 'temp-password' }, 'Temporary password'),
        h('div', { style: 'display: flex; flex-wrap: wrap; gap: 8px' }, input, copyBtn),
        h('div', { class: 'field-help' }, 'This is the only time it is shown, and it works for 7 days. If it is lost or runs out, reset the password again.'))],
    actions: close => h('button', { type: 'button', class: 'btn btn-primary', onclick: () => close() }, 'Done') }).closed;
}

/* Add user → the temporary password. */
async function addUser(S) {
  const name = field({ label: 'Full name', autocomplete: 'off', touch: S.phone, id: 'user-name' });
  const uname = field({ label: 'Username', mono: true, autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', touch: S.phone, id: 'user-username',
    help: 'Used to sign in. 2 to 32 lowercase letters and digits, starting with a letter; periods, hyphens and underscores are allowed in the middle (first.last). Cannot be changed later.' });
  const rs = roleAndSites(S, { role: 'viewer', sites: null });
  const slot = h('div', { class: 'admin-slot' });
  let createBtn;
  const made = await modal({ title: 'Add user', sub: 'Creates a local MDMLens account. Nothing is sent to the person, so pass the sign-in details on yourself.', width: 600,
    body: [slot, h('div', { class: 'admin-pair' }, name.el, uname.el), rs.rolesEl, rs.sitesEl,
      h('div', { class: 'label' }, 'A temporary password is made when the account is created and shown once. The person chooses their own the first time they sign in.')],
    actions: close => {
      const create = async () => {
        setChildren(slot, null);
        [name.input, uname.input].forEach(i => i.classList.remove('is-bad'));
        const body = { name: name.input.value.trim(), username: uname.input.value.trim(), role: rs.role() };
        if (SITE_ROLES.includes(body.role)) body.sites = rs.sites();
        try { close(await api.post('/api/admin/users', body)); } catch (err) {
          if (quiet(err)) return;
          setChildren(slot, message('error', err.message));
          const bad = /username/.test(err.data?.code || '') ? uname.input : (err.data?.code === 'invalid-name' ? name.input : null);
          if (bad) { bad.classList.add('is-bad'); bad.focus(); }
        }
      };
      createBtn = h('button', { type: 'button', class: 'btn btn-primary', onclick: e => busy(e.currentTarget, 'Creating…', create) }, 'Create account');
      return [h('button', { type: 'button', class: 'btn', onclick: () => close() }, 'Cancel'), createBtn];
    } }).closed;
  if (!made || !made.user) return;
  S.reloadUsers();
  await passwordPanel({ title: `Account created for ${made.user.name}`, password: made.temporaryPassword,
    text: [`Pass the username `, h('span', { class: 'mono' }, made.user.username), ` and this temporary password on yourself. It works once, and ${firstName(made.user.name)} will choose a new password straight after signing in.`] });
}

/* Edit user: one dialog at a time. Reset password and Delete account close it,
   do their own asking, and (unless the account is gone) come back to it with
   whatever was typed still there. */
async function editUser(S, username) {
  let draft = null;
  for (;;) {
    const u = S.users.find(x => x.username === username);
    if (!u) return;
    const result = await editDialog(S, u, draft);
    if (!result) return;
    draft = result.draft;
    if (result.action === 'history') { S.ctx.navigate(href('settings', 'activity', { user: u.username })); return; }
    if (result.action === 'saved') {
      toast(`Saved ${result.user.name}'s account`);
      if (u.username === user()?.username) await loadStatus().catch(() => {});      // your own name, role or sites changed
      await S.reloadUsers();
      return;
    }
    if (result.action === 'reset') {
      const yes = await confirmDialog({ title: `Reset ${u.name}'s password?`,
        text: `${firstName(u.name)} is signed out on every device and the current password stops working. You get a temporary password to pass on.`, confirm: 'Reset password' });
      if (yes) {
        try {
          const made = await api.post(`/api/admin/users/${encodeURIComponent(u.username)}/reset-password`);
          S.reloadUsers();
          await passwordPanel({ title: `Password reset for ${u.name}`, password: made.temporaryPassword,
            text: `${firstName(u.name)} has been signed out on every device. Pass this temporary password on yourself. It works once, and ${firstName(u.name)} will choose a new password straight after signing in.` });
        } catch (err) { if (quiet(err)) return; draft.error = err.message; }
      }
    }
    if (result.action === 'two-step') {
      const yes = await confirmDialog({ title: `Reset two-step sign-in for ${u.name}?`,
        text: `For a lost or replaced phone. ${firstName(u.name)}'s authenticator app and recovery codes stop working, and the password alone signs in until ${firstName(u.name)} sets it up again.`, confirm: 'Reset two-step sign-in' });
      if (yes) {
        try {
          await api.post(`/api/admin/users/${encodeURIComponent(u.username)}/reset-two-step`);
          toast(`Two-step sign-in was reset for ${u.name}`);
          await S.reloadUsers();
        } catch (err) { if (quiet(err)) return; draft.error = err.message; }
      }
    }
    if (result.action === 'delete' && await deleteDialog(S, u)) { toast(`Deleted ${u.name}'s account`); await S.reloadUsers(); return; }
  }
}
function editDialog(S, u, draft) {
  const phone = S.phone, me = user() || {};
  const d = draft || { name: u.name, role: u.role, sites: SITE_ROLES.includes(u.role) ? u.sites : null, status: u.status };
  const name = field({ label: 'Full name', value: d.name, autocomplete: 'off', touch: phone, id: 'user-name' });
  const uname = field({ label: 'Username', value: u.username, mono: true, readonly: true, touch: phone, style: 'background: var(--surface-2)', id: 'user-username',
    help: 'Cannot be changed, so access history stays tied to one person.' });
  const rs = roleAndSites(S, { role: d.role, sites: d.sites, extraSites: Array.isArray(u.sites) ? u.sites : [] });
  const status = field({ label: 'Account status', tag: 'select', touch: phone, id: 'user-status', help: 'Disabling signs the person out everywhere.',
    children: [h('option', { value: 'active' }, 'Active'), h('option', { value: 'disabled' }, 'Disabled (cannot sign in)')] });
  status.input.value = d.status;
  const slot = h('div', { class: 'admin-slot' }, d.error ? message('error', d.error) : null);
  const read = () => ({ name: name.input.value, role: rs.role(), sites: rs.sites(), status: status.input.value });
  const sum = u.summary || { count: 0, last: null };
  const section = (id, title, text, button) => h('section', { class: 'admin-sec', 'aria-labelledby': id },
    h('div', h('h2', { class: 'h2', id }, title), h('div', { class: 'sub admin-wrap', style: 'margin-top: 2px' }, text)), button);

  const m = modal({ title: 'Edit user', width: 600,
    body: close => {
      const leave = action => close({ action, draft: read() });
      return [
        h('div', { class: 'admin-who' }, h('span', { class: 'avatar admin-avatar', 'aria-hidden': 'true' }, initials(u.name)),
          h('div', { style: 'flex: 1 1 auto; min-width: 0' }, h('div', { style: 'font-weight: 600; font-size: 16px; overflow-wrap: anywhere' }, u.name, u.username === me.username ? ' (you)' : ''),
            h('div', { class: 'label' }, [`Created ${fmtDay(u.createdAt)}${u.createdBy ? ` by ${u.createdBy}` : ''}`,
              u.lastSignInAt ? `Last signed in ${whenText(u.lastSignInAt, { dateOnly: true }).replace(/^[TY]/, c => c.toLowerCase())}` : 'Never signed in'].join(' · '))),
          statusChip(u)),
        slot,
        h('div', { class: 'admin-pair' }, name.el, uname.el),
        rs.rolesEl,
        h('div', { class: 'admin-pair' }, rs.sitesEl, status.el),
        section('user-pw-h', 'Password', 'Gives a new temporary password to pass on. The person chooses their own at next sign-in and is signed out everywhere.',
          h('button', { type: 'button', class: ['btn', S.touch], onclick: () => leave('reset') }, 'Reset password')),
        section('user-two-h', 'Two-step sign-in', !u.twoStep
          ? `Off. ${u.username === me.username ? 'You' : firstName(u.name)} can set it up on ${u.username === me.username ? 'your' : 'their'} Profile page.`
          : (u.username === me.username ? 'On. To turn it off, use your Profile page.'
            : `On${u.twoStepSince ? ` since ${fmtDay(u.twoStepSince)}` : ''}. If the phone is lost or replaced, reset it: the password alone then signs in until it is set up again.`),
          u.twoStep && u.username !== me.username ? h('button', { type: 'button', class: ['btn', S.touch], id: 'user-two-reset', onclick: () => leave('two-step') }, 'Reset two-step sign-in') : null),
        section('user-log-h', 'Access history', `${summaryText(u, true)}.${sum.last ? ` Last: ${sum.last.what} (${whenText(sum.last.at)}).` : ''}`,
          can('viewAccessHistory') ? h('button', { type: 'button', class: ['btn', S.touch], onclick: () => leave('history') }, 'View history') : null),
        section('user-del-h', 'Delete account', 'The person can no longer sign in. Their access history is kept. You cannot delete your own account or the last owner.',
          h('button', { type: 'button', class: ['btn btn-danger', S.touch], onclick: () => leave('delete') }, 'Delete account')),
      ];
    },
    actions: close => {
      const save = async () => {
        setChildren(slot, null);
        const now = read(), patch = {};
        const wasSites = SITE_ROLES.includes(u.role) ? u.sites : null;
        const same = (a, b) => JSON.stringify(a ? [...a].sort() : null) === JSON.stringify(b ? [...b].sort() : null);
        if (now.name.trim() !== u.name) patch.name = now.name.trim();
        if (now.role !== u.role) patch.role = now.role;
        if (SITE_ROLES.includes(now.role) && !same(now.sites, wasSites)) patch.sites = now.sites;
        if (now.status !== u.status) patch.status = now.status;
        if (!Object.keys(patch).length) return close();
        try {
          const answer = await api.put(`/api/admin/users/${encodeURIComponent(u.username)}`, patch);
          return close({ action: 'saved', user: answer.user });
        } catch (err) {
          if (quiet(err)) return null;
          setChildren(slot, message('error', err.message));
          m.el.scrollTop = 0;
          return null;
        }
      };
      return [h('button', { type: 'button', class: 'btn', onclick: () => close() }, 'Cancel'),
        h('button', { type: 'button', class: 'btn btn-primary', onclick: e => busy(e.currentTarget, 'Saving…', save) }, 'Save changes')];
    } });
  return m.closed;
}
function deleteDialog(S, u) {
  const first = firstName(u.name), slot = h('div', { class: 'admin-slot' });
  const typed = h('input', { id: 'user-confirm', class: ['field mono', S.phone && 'btn-touch admin-touch'], type: 'text', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false' });
  let delBtn;
  return modal({ title: `Delete ${u.name}'s account?`, width: 480,
    body: [
      h('div', { class: 'sub' }, 'This cannot be undone.'),
      h('ul', { class: 'sub admin-list' },
        h('li', `${first} is signed out on every device and can no longer sign in.`),
        h('li', 'The username ', h('span', { class: 'mono' }, u.username), ' can never be reused.'),
        h('li', 'Their access history is kept and stays visible to Owners, Administrators and Auditors.')),
      h('div', { class: 'sub' }, 'To pause access instead, set the account to Disabled.'),
      slot,
      h('div', h('label', { class: 'field-label', for: 'user-confirm' }, 'Type ', h('span', { class: 'mono' }, u.username), ' to confirm'), typed)],
    actions: close => {
      const go = async () => {
        setChildren(slot, null);
        try { await api.del(`/api/admin/users/${encodeURIComponent(u.username)}`, { confirm: typed.value.trim() }); close(true); } catch (err) {
          if (quiet(err)) return;
          setChildren(slot, message('error', err.message));
        }
      };
      delBtn = h('button', { type: 'button', class: 'btn btn-danger-solid', disabled: true, onclick: e => busy(e.currentTarget, 'Deleting…', go) }, 'Delete account');
      typed.addEventListener('input', () => { delBtn.disabled = typed.value.trim() !== u.username; });
      typed.addEventListener('keydown', e => { if (e.key === 'Enter' && !delBtn.disabled) { e.preventDefault(); delBtn.click(); } });
      return [h('button', { type: 'button', class: 'btn', onclick: () => close() }, 'Cancel'), delBtn];
    } }).closed.then(v => v === true);
}
