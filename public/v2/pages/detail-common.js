/* Shared by the computer, mobile device, tracked apps and roles pages:
   the breadcrumb and the lines under the page heading, the "not connected"
   state, the live device loader, and the cards and folding sections of a
   device page.

   Every number and every judgement about a version comes from shared/fleet.js. */
import { h, chip, emptyState, errorState } from '../ui.js';
import { api } from '../api.js';
import { fleet } from '../fleet.js';
import { state, can } from '../state.js';
import { settings, scope } from '../data.js';
import { fmt, plural, fmtDate, fmtDay, fmtTime } from '../format.js';
import { matchRoute } from '../pages.js';

/* ── Styles these pages need beyond theme.css ─────────────────── */
const CSS = `
.mdm .detail-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(320px, 100%), 1fr)); gap: 16px; align-items: start; }
.mdm .detail-grid > * { min-width: 0; }
.mdm .detail-chips { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.mdm .detail-chips .chip, .mdm .detail-wrap .chip { white-space: normal; overflow-wrap: anywhere; }
.mdm .detail-crumbs { margin-bottom: 6px; overflow-wrap: anywhere; }
.mdm .detail-under { display: flex; flex-direction: column; gap: 8px; margin-top: 8px; }
.mdm .detail-rowlink { display: flex; align-items: center; gap: 10px; padding: 12px 16px; border-top: 1px solid var(--border); text-decoration: none; color: inherit; min-height: 44px; }
.mdm .detail-rowlink:hover { background: var(--surface-2); }
.mdm .detail-foot { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; padding: 12px 20px; border-top: var(--bw) solid var(--border); }
.mdm .detail-name { color: inherit; font-weight: 600; }
.mdm .detail-item { display: flex; flex-direction: column; gap: 6px; }
.mdm .detail-item-top { display: flex; align-items: center; gap: 8px; }
.mdm .detail-item-name { flex: 1 1 auto; min-width: 0; font-weight: 500; overflow-wrap: anywhere; }
.mdm .detail-sect-flush > div.detail-flush { padding: 0; overflow-x: auto; }
.mdm .detail-sect-flush .tbl th:first-child, .mdm .detail-sect-flush .tbl td:first-child { padding-left: 20px; }
@media (min-width: 1024px) { .mdm .page-head:has([data-act="refresh-device"]) { align-items: flex-start; } }
@media (max-width: 599.98px) {
  .mdm .detail-foot { padding: 12px 16px; gap: 8px; }
  .mdm .sect.detail-sect > summary { padding: 0 16px; }
  .mdm .sect.detail-sect > div { padding: 0 16px 16px; }
  .mdm .page-head:has([data-act="refresh-device"]) { flex-wrap: nowrap; }
  .mdm .page-head:has([data-act="refresh-device"]) .page-title { flex: 1 1 0; overflow-wrap: anywhere; }
  .mdm .page-head:has([data-act="refresh-device"]) .page-actions { flex: 0 0 auto; order: 0; }
}`;
function ensureStyle() {
  if (document.getElementById('detail-pages-style')) return;
  document.head.append(h('style', { id: 'detail-pages-style' }, CSS));
}

/* ── Page heading extras ───────────────────────────────────────
   The shell's heading takes a title and one line of text. The design also has
   a breadcrumb above the title and, on a device page, chips under it. Until
   the shell can take those itself, they are placed inside its title block and
   taken away again when the address changes. */
const MARK = 'data-detail-head';
let headPath = null;
export function clearPageHead() {
  document.querySelectorAll(`[${MARK}]`).forEach(n => n.remove());
  headPath = null;
}
window.addEventListener('hashchange', () => {
  if (headPath !== null && matchRoute(location.hash).path !== headPath) clearPageHead();
});
/** crumbs: [{ label, href? }, …]; under: node(s) to sit below the title.
    Desktop and tablet: both go into the heading and null comes back.
    Phone (no breadcrumb in the design): `under` comes back, to open the page with. */
export function pageHead(ctx, { crumbs, under } = {}) {
  ensureStyle();
  clearPageHead();
  if (!ctx.alive()) return null;
  const block = ctx.bp === 'phone' ? null : document.querySelector('.page-head .page-title');
  const trail = crumbs && crumbs.length ? h('div', { class: 'label detail-crumbs', [MARK]: '' },
    crumbs.map((c, i) => [i ? ' / ' : null, c.href ? h('a', { class: 'link', href: c.href }, c.label) : c.label])) : null;
  if (!block) return under ? h('div', { class: 'stack', style: 'gap: 12px' }, under) : null;
  if (trail) block.prepend(trail);
  if (under) block.append(h('div', { class: 'detail-under', [MARK]: '' }, under));
  headPath = ctx.path;
  return null;
}

/* ── States ────────────────────────────────────────────────────── */
/** The same "not connected" card the Overview shows. */
export function notConnected() {
  return emptyState({
    title: 'No fleet data yet',
    text: 'MDMLens is not connected to Jamf Pro. An administrator can add the connection in Admin settings.',
    action: can('readSettings') ? { label: 'Open Admin settings', href: '#/settings', primary: true } : null,
  });
}
/** A centred card with a title, lines of text and buttons (as the shell's own notices). */
export function notice(title, lines, buttons) {
  return h('section', { class: 'card notice' }, h('h2', { class: 'h1' }, title),
    lines.map(l => h('div', { class: 'sub' }, l)),
    h('div', { class: 'notice-actions' }, buttons));
}
/** Banners for a fleet list that failed to load. */
export function fleetBanners(f, ctx, which = ['computers', 'mobile']) {
  const what = { computers: "Couldn't load computers", mobile: "Couldn't load mobile devices" };
  return which.map(k => (f.errors[k] ? errorState({ message: f.errors[k] }, { what: what[k], retry: () => ctx.rerender() }) : null));
}

/* ── Small pieces ──────────────────────────────────────────────── */
export const yesNo = v => (v === true ? 'Yes' : (v === false ? 'No' : ''));
export const onOff = v => (v === true ? 'On' : (v === false ? 'Off' : ''));
export const NO_ROLE = 'No role set';
const NUMBER_WORDS = ['no', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
export const numberWord = n => NUMBER_WORDS[n] || String(n);

/** "today, 8:19 AM", "yesterday, 4:02 PM", otherwise the date and time. '' for nothing. */
export function whenText(v) {
  const t = fleet.parseFleetDate(v);
  if (!t) return v ? String(v) : '';
  const day = x => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day(new Date()) - day(t)) / 86400000);
  if (diff === 0) return `today, ${fmtTime(t)}`;
  if (diff === 1) return `yesterday, ${fmtTime(t)}`;
  return fmtDate(v);
}
/** The site a device record belongs to, by name. */
export function siteOf(d, sites) {
  const key = fleet.siteKey(d);
  return key === '-1' ? scope.name('-1') : (d.siteName || scope.name(key, sites));
}
/** "Pat Lee (plee)" */
export const assignedUser = d => (d.realName && d.realName !== d.username ? `${d.realName}${d.username ? ` (${d.username})` : ''}` : (d.username || ''));

/** The newest OS a model can run, for the Hardware card: [text, tone] or null.
    A model the product database knows to run the current OS says so; a model
    nothing is known about says nothing. */
export function supportsUpTo(model, kind, osName) {
  const cap = fleet.osCeilingForModel(model || '', kind);
  if (cap) return [cap, 'warn'];
  return fleet.productCeiling(fleet.findProduct(model || '')) === null ? [`Runs the current ${osName}`, null] : null;
}

/** How far a version is from the patching target, in words, or '' when it meets it
    (or cannot be judged). stats: targets.mac or targets.ios from loadFleet(). */
export function behindText(version, stats, kind, { short = false } = {}) {
  if (!version || !stats || stats.latestOrd < 0 || !stats.target || stats.target.meets(version)) return '';
  if (!stats.target.isDefault) return short ? 'below patch target' : `below the patch target, ${stats.target.label}`;
  if (short) return 'older major';
  const mac = kind === 'mac';
  const ord = (mac ? fleet.macOrd : fleet.iosOrd)((mac ? fleet.getMacMajor : fleet.getIOSMajor)(fleet.normalizeVersion(String(version).trim())));
  const n = ord >= 0 ? Math.floor(stats.latestOrd) - Math.floor(ord) : 0;
  return n >= 1 ? `${numberWord(n)} ${plural(n, 'major')} behind ${stats.latestMajor}` : `older than ${stats.latestMajor}`;
}

/** "Open in Jamf Pro" for a record page (`computers.html` or `mobileDevices.html`),
    or null when this account is not given the Jamf Pro address. */
export function jamfLink(page, id, touch) {
  const base = String(state.status?.baseUrl || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\/[^/]/i.test(base)) return null;
  return h('a', { class: ['btn', touch && 'btn-touch'], href: `${base}/${page}?id=${encodeURIComponent(id)}&o=r`, target: '_blank', rel: 'noopener noreferrer' },
    'Open in Jamf Pro', h('span', { class: 'sr-only' }, ' (opens in a new tab)'));
}

/* ── Live device record ────────────────────────────────────────
   A device page is read from Jamf Pro each time it is opened, and again with
   its own Refresh button, but not when the page is merely drawn again (site
   picker, window size). The record lives in ctx.keep between those. */
let visits = 0;
window.addEventListener('hashchange', () => { visits++; });
function fetchInto(keep, url) {
  const mine = keep.loading = api.get(url).then(
    d => { if (keep.loading === mine) { keep.d = d; keep.err = null; keep.refreshErr = null; } },
    err => {
      if (err && (err.signInRequired || err.mustChangePassword || err.forbidden)) throw err;
      if (keep.loading !== mine) return;
      if (keep.d) keep.refreshErr = err; else keep.err = err;
    });
  return mine;
}
/** → { d } (the record), or { err } when it could not be loaded at all.
    keep.refreshErr holds a failed Refresh while the earlier record stays on screen. */
export async function liveDevice(ctx, url) {
  const keep = ctx.keep;
  if (keep.visit !== visits || !keep.loading) {
    keep.visit = visits; keep.d = null; keep.err = null; keep.refreshErr = null;
    fetchInto(keep, url);
  }
  // A newer read may have started while this one was awaited (the page drawn twice in
  // quick succession): the answer belongs to the newest, so wait for that one.
  let seen;
  do { seen = keep.loading; await seen; } while (keep.loading && keep.loading !== seen);
  return { d: keep.d, err: keep.d ? null : (keep.err || new Error('The record could not be loaded from Jamf Pro.')) };
}
/** The page's own Refresh button: reads the record again, then draws the page again. */
export function refreshButton(ctx, url, touch) {
  return h('button', { type: 'button', class: ['btn', touch && 'btn-touch'], dataset: { act: 'refresh-device' }, onclick: async e => {
    const btn = e.currentTarget;
    if (btn.disabled) return;
    btn.disabled = true; btn.textContent = 'Refreshing…';
    try { await fetchInto(ctx.keep, url); } catch { /* the session ended: the app is already changing screens */ }
    if (ctx.alive()) ctx.rerender(); else { btn.disabled = false; btn.textContent = 'Refresh'; }
  } }, 'Refresh');
}
/** What to show when the record could not be loaded. noun: 'computer' | 'mobile device'. */
export function deviceProblem(ctx, err, { noun, listHref, listLabel }) {
  const back = h('a', { class: 'btn btn-primary', href: listHref }, listLabel);
  const again = h('button', { type: 'button', class: 'btn', onclick: () => { ctx.keep.loading = null; ctx.rerender(); } }, 'Try again');
  if (err.status === 404 || err.status === 400) {
    const Noun = noun.charAt(0).toUpperCase() + noun.slice(1);
    return notice(`${Noun} not found or not in your sites`, [
      `There is no ${noun} at this address in Jamf Pro, or it belongs to a site your account does not include.`,
      'It may have been removed from Jamf Pro since the list was last refreshed.',
    ], [back, again]);
  }
  return h('div', { class: 'stack' },
    errorState(err, { what: `Couldn't load this ${noun}`, retry: () => { ctx.keep.loading = null; ctx.rerender(); } }),
    h('div', h('a', { class: 'link', href: listHref }, listLabel)));
}

/* ── Cards of a device page ────────────────────────────────────── */
/** A titled card of label/value rows. items: [label, value, tone?, 'mono'?]; rows
    with no value are left out, and with no rows there is no card (null).
    value: text or a node. tone: 'ok' | 'warn' | 'bad'. */
export function kvCard(title, id, items) {
  const rows = items.filter(i => i && i[1] !== null && i[1] !== undefined && i[1] !== '');
  if (!rows.length) return null;
  return h('section', { class: 'card card-pad', 'aria-labelledby': id },
    h('h2', { class: 'h2', id, style: 'margin-bottom: 14px' }, title),
    h('dl', { class: 'kv' }, rows.map(([k, v, tone, mono]) => [h('dt', k), h('dd', { class: [tone && `t-${tone}`, mono && 'mono'] }, v)])));
}

/** "Security updates": what the Apple security feed says about this OS version —
    up to date, or which updates are missing and the actively exploited CVEs they fix.
    probe: a device-shaped object for fleet.osExposure ({ operatingSystemVersion, mdmManaged }
    for a Mac; { osVersion, model, deviceType } for a mobile device). null without the feed. */
export function securityUpdatesCard(probe, { phone } = {}) {
  const e = fleet.osExposure(probe);
  if (!e || e.state === 'unknown') return null;
  const days = fleet.daysMissingUpdate(probe);
  const say = {
    current: ['Every security update for this version is installed', 'ok'],
    missing: [e.exploited && e.exploited.length ? `Missing ${e.missing === 1 ? 'an update' : `${e.missing} updates`} fixing actively exploited flaws` : `Missing ${e.missing === 1 ? 'a security update' : `${e.missing} security updates`}`, e.exploited && e.exploited.length ? 'bad' : 'warn'],
    ended: ['Apple no longer patches this OS version', 'warn'],
  }[e.state];
  const cves = (e.exploited || []).slice(0, 12);
  return h('section', { class: 'card card-pad', 'aria-labelledby': 'h-secupd', dataset: { part: 'security-updates' } },
    h('h2', { class: 'h2', id: 'h-secupd', style: 'margin-bottom: 14px' }, 'Security updates'),
    h('dl', { class: 'kv' },
      h('dt', 'Status'), h('dd', { class: `t-${say[1]}` }, say[0]),
      e.latest ? [h('dt', e.state === 'ended' ? 'Newest version' : 'Newest for this version'), h('dd', e.latest)] : null,
      days ? [h('dt', 'Missing since'), h('dd', `${e.since} · ${days} ${days === 1 ? 'day' : 'days'}`)] : null,
      e.cves ? [h('dt', 'Flaws fixed since'), h('dd', String(e.cves))] : null,
      cves.length ? [h('dt', phone ? 'Exploited' : 'Actively exploited'), h('dd', { class: 't-bad' },
        cves.map((c, i) => [i ? ', ' : '', h('a', { class: 'link mono', href: `https://nvd.nist.gov/vuln/detail/${c}`, target: '_blank', rel: 'noopener noreferrer' }, c)]),
        e.exploited.length > cves.length ? ` and ${e.exploited.length - cves.length} more` : '')] : null,
      e.url ? [h('dt', 'Apple notes'), h('dd', h('a', { class: 'link', href: e.url, target: '_blank', rel: 'noopener noreferrer' }, 'About the security content'))] : null),
    h('div', { class: 'label', style: 'margin-top: 10px' }, 'From SOFA, the Mac admins community feed of Apple security releases'));
}

const NET_LABELS = [
  ['ipAddress', 'IP address', 'mono'], ['reportedIp', 'Reported IP', 'mono'], ['macAddress', 'MAC address', 'mono'], ['adapterType', 'Network adapter'],
  ['altMacAddress', 'Secondary MAC', 'mono'], ['altAdapterType', 'Secondary adapter'], ['nicSpeed', 'Link speed'],
  ['wifiMac', 'Wi-Fi MAC', 'mono'], ['bluetoothMac', 'Bluetooth MAC', 'mono'], ['phoneNumber', 'Phone number'],
  ['carrier', 'Current carrier'], ['homeCarrier', 'Home carrier'], ['cellularTechnology', 'Cellular technology'],
  ['imei', 'IMEI', 'mono'], ['iccid', 'ICCID', 'mono'], ['meid', 'MEID', 'mono'], ['roaming', 'Roaming'], ['dataRoaming', 'Data roaming', null, onOff],
  ['voiceRoaming', 'Voice roaming', null, onOff], ['carrierSettingsVersion', 'Carrier settings'],
];
export function networkCard(n) {
  if (!n) return null;
  return kvCard('Network', 'h-net', NET_LABELS.map(([k, label, mono, word = yesNo]) => [label, typeof n[k] === 'boolean' ? word(n[k]) : n[k], null, typeof n[k] === 'boolean' ? null : mono]));
}

function certDate(v) {
  if (v === null || v === undefined || v === '') return null;
  const t = new Date(typeof v === 'number' ? (v < 1e11 ? v * 1000 : v) : String(v).replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
  return isNaN(t) ? null : t;
}

/** Group memberships, configuration profiles, certificates and extension
    attributes, as folding sections in one card. A section the record does not
    carry is left out; short lists start open. Which are open is kept in ctx.keep. */
export function inventorySections(d, ctx) {
  const phone = ctx.bp === 'phone';
  const open = ctx.keep.open || (ctx.keep.open = {});
  const out = [];
  const fold = (key, title, n, body, emptyText, flush) => {
    const isOpen = key in open ? open[key] : !!(n && n <= 15);
    out.push(h('details', { class: ['sect detail-sect', flush && n ? 'detail-sect-flush' : null], open: isOpen ? true : null, dataset: { sect: key },
      style: out.length ? null : 'border-top: 0', ontoggle: e => { open[key] = e.currentTarget.open; } },
      h('summary', title, ' ', h('span', { class: 'chip' }, n ? fmt(n) : 'None')),
      n ? body() : h('div', { class: 'sub' }, emptyText)));
  };

  if (Array.isArray(d.groups)) {
    const smart = d.groups.filter(g => g.smart === true), fixed = d.groups.filter(g => g.smart === false), other = d.groups.filter(g => g.smart !== true && g.smart !== false);
    const part = (label, list) => (list.length ? h('div', h('div', { class: 'label', style: 'margin-bottom: 6px' }, `${label} · ${fmt(list.length)}`),
      h('div', { class: 'detail-wrap', style: 'display: flex; flex-wrap: wrap; gap: 6px' }, list.map(g => chip(g.name)))) : null);
    fold('groups', 'Group memberships', d.groups.length, () => h('div', { style: 'display: flex; flex-direction: column; gap: 12px' },
      part('Smart groups', smart), part('Static groups', fixed), part(smart.length || fixed.length ? 'Other groups' : 'Groups', other)),
    'This device is not in any group.');
  }

  if (Array.isArray(d.profiles)) {
    const third = d.profiles.some(p => p.installed) ? ['Installed', p => (p.installed ? fmtDay(p.installed) : '')] : (d.profiles.some(p => p.version) ? ['Version', p => p.version] : null);
    fold('profiles', 'Configuration profiles', d.profiles.length, () => (phone
      ? h('div', { style: 'display: flex; flex-direction: column; gap: 10px' }, d.profiles.map(p => {
        const bits = [third && third[1](p) ? `${third[0]} ${third[1](p)}` : '', p.user ? `user ${p.user}` : ''].filter(Boolean).join(' · ');
        return h('div', h('div', { style: 'font-weight: 500; overflow-wrap: anywhere' }, p.name || '(unnamed)'),
          p.identifier ? h('div', { class: 'mono', style: 'overflow-wrap: anywhere' }, p.identifier) : null,
          bits ? h('div', { class: 'label' }, bits) : null);
      }))
      : h('div', { class: 'detail-flush' }, h('table', { class: 'tbl' },
        h('thead', h('tr', h('th', { scope: 'col' }, 'Profile'), h('th', { scope: 'col' }, 'Identifier'), third ? h('th', { scope: 'col' }, third[0]) : null)),
        h('tbody', d.profiles.map(p => h('tr',
          h('td', { style: 'font-weight: 500' }, p.name || '(unnamed)', p.user ? [' ', h('span', { class: 'label' }, `· user ${p.user}`)] : null),
          h('td', { class: 'mono', style: 'overflow-wrap: anywhere' }, p.identifier || '—'),
          third ? h('td', third[1](p) || '—') : null)))))),
    'No configuration profiles are installed.', !phone);
  }

  if (Array.isArray(d.certificates)) {
    const now = Date.now(), soon = 30 * 86400000;
    const certs = d.certificates.map(c => {
      const t = certDate(c.expires);
      const status = !t ? null : (t < now ? ['Expired', 'bad', 'Expired'] : (t - now < soon ? ['Expires within 30 days', 'warn', 'Within 30 days'] : ['Valid', 'ok', 'Valid']));
      return { c, t, status, day: t ? t.toLocaleDateString([], { dateStyle: 'medium' }) : '' };
    });
    fold('certificates', 'Certificates', certs.length, () => (phone
      ? h('div', { style: 'display: flex; flex-direction: column; gap: 10px' }, certs.map(({ c, t, status, day }) =>
        h('div', { style: 'display: flex; gap: 8px; align-items: center' },
          h('div', { style: 'flex: 1 1 auto; min-width: 0' }, h('div', { style: 'font-weight: 500; overflow-wrap: anywhere' }, c.name),
            h('div', { class: 'label' }, [t ? `${t < now ? 'Expired' : 'Expires'} ${day}` : 'No expiry date reported', c.identity ? 'identity' : ''].filter(Boolean).join(' · '))),
          status ? chip(status[2], status[1]) : null)))
      : h('div', { class: 'detail-flush' }, h('table', { class: 'tbl' },
        h('thead', h('tr', h('th', { scope: 'col' }, 'Certificate'), h('th', { scope: 'col' }, 'Expires'), h('th', { scope: 'col' }, 'Status'))),
        h('tbody', certs.map(({ c, status, day }) => h('tr',
          h('td', { style: 'font-weight: 500; overflow-wrap: anywhere' }, c.name, c.identity ? [' ', chip('Identity')] : null),
          h('td', day || '—'),
          h('td', status ? chip(status[0], status[1]) : h('span', { class: 'muted' }, '—')))))))),
    'No certificates are reported for this device.', !phone);
  }

  if (Array.isArray(d.extensionAttributes)) {
    const filled = d.extensionAttributes.filter(e => e.value), blank = d.extensionAttributes.length - filled.length;
    fold('attributes', 'Extension attributes', filled.length, () => h('div',
      h('dl', { class: 'kv' }, filled.map(e => [h('dt', e.name), h('dd', e.value)])),
      blank ? h('div', { class: 'label', style: 'margin-top: 10px' }, `${fmt(blank)} more ${plural(blank, 'attribute')} ${plural(blank, 'has', 'have')} no value on this device`) : null),
    d.extensionAttributes.length ? 'None of the extension attributes has a value on this device.' : 'No extension attributes are defined.');
  }
  return out.length ? h('section', { class: 'card', 'aria-label': 'Inventory details' }, out) : null;
}

/** Previous / Next under a list. keep[key] is the page number (from 0). */
export function pager(ctx, key, start, shown, total, per) {
  const phone = ctx.bp === 'phone', pages = Math.ceil(total / per), page = ctx.keep[key] || 0;
  const label = total ? (phone ? `${fmt(start + 1)}–${fmt(start + shown)} of ${fmt(total)}` : `Showing ${fmt(start + 1)}–${fmt(start + shown)} of ${fmt(total)}`) : 'Nothing to show';
  const move = by => () => { ctx.keep[key] = Math.max(0, page + by); ctx.rerender(); };
  return h('div', { class: 'detail-foot' }, h('span', { class: 'sub', style: 'flex-grow: 1' }, label),
    pages > 1 ? [
      h('button', { type: 'button', class: ['btn', phone && 'btn-touch'], disabled: page <= 0, onclick: move(-1) }, 'Previous'),
      h('button', { type: 'button', class: ['btn', phone && 'btn-touch'], disabled: page >= pages - 1, onclick: move(1) }, 'Next'),
    ] : null);
}
