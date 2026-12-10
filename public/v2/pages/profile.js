/* Profile (#/profile): the signed-in account, what it may do, its recent
   access, appearance and text size (the prefs in state.js, remembered in this
   browser per account), changing its own password and its two-step sign-in. */
import { h, chip, busy, toast, message, modal, setChildren } from '../ui.js';
import { api } from '../api.js';
import { state, can, user, roleLabel, siteLimit, setPrefs, on, SCHEMES, TEXT_SIZES } from '../state.js';
import { loadSites, loadStatus, scope } from '../data.js';
import { fmtDay, initials } from '../format.js';
import { useAdminCss, field, whenText, listText, sitesText, copyButton, ENTRY_TYPES } from './admin-common.js';

export default { render };

const MIN_PASSWORD = 12;
// Who each scheme is for, and its page colour for the first swatch (the other three come from SCHEMES).
const SCHEME_NOTES = {
  light: ['Default', '#FFFFFF'], dark: ['Low light and light sensitivity', '#171B21'],
  'red-green-safe': ['Deuteranopia and protanopia', '#FFFFFF'], 'blue-yellow-safe': ['Tritanopia', '#FFFFFF'],
  'high-contrast': ['Low vision', '#FFFFFF'], monochrome: ['No colour vision, greyscale and print', '#FFFFFF'],
};

/** What the account can do, in a sentence, from can() and its site limit. */
function abilities(names) {
  const limit = siteLimit();
  const where = limit ? listText(limit.map(k => scope.name(k, names)).sort((a, b) => a.localeCompare(b))) : 'all sites';
  const cans = [];
  if (can('configure')) cans.push('change settings'); else if (can('readSettings')) cans.push('read the settings');
  if (can('manageUsers')) cans.push('manage user accounts'); else if (can('viewUsers')) cans.push('see user accounts');
  if (can('actOnAlerts')) cans.push('act on Needs attention alerts'); else if (can('seeAlerts')) cans.push('see Needs attention alerts');
  if (can('viewAccessHistory')) cans.push(can('exportLogs') ? "read and export everyone's access history" : limit ? "read your accounts' access history" : "read everyone's access history");
  if (!cans.length) return `Can see devices and reports for ${where}. Cannot see alerts or change anything. To change this, ask an administrator.`;
  let text = `Can ${listText([`view ${where}`, ...cans])}.`;
  if (!can('configure') && (can('manageUsers') || can('actOnAlerts'))) text += ' Cannot change the Jamf Pro connection or server settings.';
  else if (!can('configure')) text += ' Cannot change anything.';
  return text;
}
// An entry as a sentence: the type is said in words where the entry alone doesn't.
function entryText(e) {
  if (e.type === 'viewed') return `Viewed: ${e.what}`;
  if (e.type === 'downloaded') return `Downloaded: ${e.what}`;
  if (e.type === 'denied' || e.type === 'failed-sign-in') return `${ENTRY_TYPES.find(t => t[0] === e.type)[1]}: ${e.what}`;
  return e.what;
}

async function render(ctx) {
  useAdminCss();
  const ui = ctx.keep, me = user() || {};
  const sig = [ctx.bp, me.username, me.name, state.status?.role, JSON.stringify(me.sites), JSON.stringify(state.status?.can), JSON.stringify(state.status?.twoStep)].join('|');
  if (ui.node && ui.node.isConnected && ui.sig === sig) return null;
  ui.sig = sig;
  const phone = ctx.bp === 'phone', touch = phone && 'btn-touch';
  ctx.setHeader({ sub: 'Your account and how MDMLens looks for you', refresh: false, actions: null });

  const soft = (p, fallback) => p.catch(err => { if (err.signInRequired || err.mustChangePassword) throw err; return fallback; });
  const [names, recent] = await Promise.all([
    siteLimit() ? soft(loadSites(), {}) : {},
    soft(api.get('/api/me/access-history?limit=6'), null),
  ]);

  /* ── Account ── */
  const limit = siteLimit();
  async function signOut() {
    try { await api.post('/api/auth/logout', {}, { quiet: true }); } catch { /* the reload asks the server who is signed in */ }
    history.replaceState(null, '', location.pathname + location.search + '#/');
    location.reload();
  }
  const who = [
    h('div', { class: 'sub' }, 'Username ', h('span', { class: 'mono' }, me.username), ' · Local account'),
    h('div', { class: 'sub', id: 'profile-can' }, abilities(names)),
    h('div', { class: 'label' }, [me.lastSignInAt ? `Last signed in ${whenText(me.lastSignInAt, { dateOnly: true }).replace(/^[TY]/, c => c.toLowerCase())}` : null,
      me.createdAt ? `Account created ${fmtDay(me.createdAt)}` : null].filter(Boolean).join(' · ')),
  ];
  const chips = [chip(roleLabel()), limit ? chip(limit.length === 1 ? `${scope.name(limit[0], names)} only` : `${sitesText(limit, names)} only`) : null];
  const outBtn = h('button', { type: 'button', class: ['btn', touch], onclick: e => busy(e.currentTarget, 'Signing out…', signOut) }, 'Sign out');
  const avatar = h('span', { class: 'avatar admin-avatar-lg', 'aria-hidden': 'true' }, initials(me.name || me.username));
  const account = h('section', { class: 'card admin-acct', 'aria-label': 'Account' }, phone
    ? [h('div', { style: 'display: flex; align-items: center; gap: 14px' }, avatar,
        h('div', { style: 'min-width: 0; display: flex; flex-direction: column; gap: 4px' },
          h('span', { style: 'font-size: 18px; font-weight: 600; overflow-wrap: anywhere' }, me.name || me.username),
          h('span', { style: 'display: flex; flex-wrap: wrap; gap: 6px' }, chips))), who, outBtn]
    : [avatar, h('div', { style: 'flex: 1 1 260px; min-width: 0; display: flex; flex-direction: column; gap: 6px' },
        h('div', { style: 'display: flex; flex-wrap: wrap; align-items: center; gap: 10px' },
          h('span', { style: 'font-size: 20px; font-weight: 600; overflow-wrap: anywhere' }, me.name || me.username), chips), who), outBtn]);

  /* ── Your recent access ── */
  const everyone = can('viewAccessHistory');
  const entries = recent ? recent.entries : [];
  const withSite = entries.some(e => e.site);
  const more = h('div', { style: `padding: 12px ${phone ? 16 : 24}px; border-top: var(--bw) solid var(--border)` },
    everyone ? h('a', { class: 'link', href: '#/settings/activity' }, 'Open the Activity log')
      : h('a', { class: 'link', href: '#/profile/access' }, 'View all of your access history'),
    everyone ? [' · ', h('a', { class: 'link', href: '#/profile/access' }, 'Only yours')] : null);
  const activity = h('section', { class: 'card', 'aria-labelledby': 'act-h' },
    h('div', { style: phone ? 'padding: 14px 16px 10px' : 'padding: 20px 24px 10px' },
      h('h2', { class: 'h2', id: 'act-h' }, 'Your recent access'),
      h('div', { class: 'sub', style: 'margin-top: 2px' }, phone ? 'What this account has opened, downloaded or changed.'
        : `What this account has opened, downloaded or changed. Owners, Administrators and Auditors can ${everyone ? 'see this for every account' : 'also see this'}.`)),
    !recent ? h('div', { class: 'sub', style: `padding: 4px ${phone ? 16 : 24}px 16px` }, 'Your recent access could not be loaded.')
      : (!entries.length ? h('div', { class: 'sub', style: `padding: 4px ${phone ? 16 : 24}px 16px` }, 'Nothing yet.')
        : (phone ? entries.map(e => h('div', { style: 'padding: 10px 16px; border-top: 1px solid var(--border); overflow-wrap: anywhere' },
          h('div', { style: 'font-weight: 500' }, entryText(e)), h('div', { class: 'label' }, [whenText(e.at), e.client].filter(Boolean).join(' · '))))
          : h('div', { class: 'scroll-x' }, h('table', { class: 'tbl' },
            h('thead', h('tr', h('th', { scope: 'col', class: 'admin-first' }, 'When'), h('th', { scope: 'col' }, 'What'), withSite ? h('th', { scope: 'col' }, 'Site') : null, h('th', { scope: 'col', class: 'admin-last' }, 'Device'))),
            h('tbody', entries.map(e => h('tr', h('td', { class: 'admin-first', style: 'white-space: nowrap' }, whenText(e.at)), h('td', { class: 'admin-wrap' }, entryText(e)),
              withSite ? h('td', e.site) : null, h('td', { class: 'muted admin-last' }, e.client)))))))),
    more);

  /* ── Preferences ── */
  const schemeBtns = SCHEMES.map(s => h('button', { type: 'button', class: 'scheme-opt', 'aria-pressed': String(state.prefs.scheme === s.id), dataset: { scheme: s.id },
    onclick: () => setPrefs({ scheme: s.id }) },
    h('span', { style: `display: flex; gap: ${phone ? 5 : 6}px`, 'aria-hidden': 'true' }, [SCHEME_NOTES[s.id]?.[1] || '#FFFFFF', ...s.dots].map(c => h('span', { class: 'swatch', style: { background: c } }))),
    h('span', { style: phone ? 'font-weight: 600; font-size: 13px' : 'font-weight: 600' }, s.name),
    h('span', { class: 'label' }, SCHEME_NOTES[s.id]?.[0] || '')));
  const size = field({ label: 'Text size', tag: 'select', touch: phone, id: 'profile-size', onchange: e => setPrefs({ textSize: e.target.value }),
    children: TEXT_SIZES.map(t => h('option', { value: t.id }, t.name)) });
  const syncPrefs = () => {
    schemeBtns.forEach(b => b.setAttribute('aria-pressed', String(b.dataset.scheme === state.prefs.scheme)));
    size.input.value = state.prefs.textSize;
  };
  syncPrefs();
  ui.offPrefs?.();
  ui.offPrefs = on('prefs', () => { if (ui.node && ui.node.isConnected) syncPrefs(); });
  const prefs = h('section', { class: 'card admin-card', 'aria-labelledby': 'pref-h' },
    h('div', h('h2', { class: 'h2', id: 'pref-h' }, 'Preferences'),
      h('div', { class: 'sub', style: 'margin-top: 2px' }, phone ? 'Only for you, remembered on this device.' : 'These apply only to you and are remembered on this device.')),
    h('div', h('div', { class: 'field-label', id: 'look-l' }, 'Appearance'), h('div', { class: 'admin-schemes', role: 'group', 'aria-labelledby': 'look-l' }, schemeBtns)),
    h('div', { class: 'admin-grid' }, size.el));

  /* ── Password ── */
  const slot = h('div', { class: 'admin-slot' });
  const cur = field({ label: 'Current password', type: 'password', autocomplete: 'current-password', touch: phone, id: 'profile-pw0' });
  const p1 = field({ label: 'New password', type: 'password', autocomplete: 'new-password', touch: phone, id: 'profile-pw1', help: `At least ${MIN_PASSWORD} characters.` });
  const p2 = field({ label: 'Type the new password again', type: 'password', autocomplete: 'new-password', touch: phone, id: 'profile-pw2' });
  const inputs = [cur.input, p1.input, p2.input];
  const mark = (input, text) => {
    inputs.forEach(i => { i.classList.toggle('is-bad', i === input); if (i === input) i.setAttribute('aria-invalid', 'true'); else i.removeAttribute('aria-invalid'); });
    setChildren(slot, text ? message('error', text) : null);
    if (input) input.focus();
  };
  const pwBtn = h('button', { type: 'submit', class: ['btn', touch] }, 'Change password');
  async function changePassword() {
    const current = cur.input.value, password = p1.input.value;
    if (!current) return mark(cur.input, 'Enter your current password.');
    if (password.length < MIN_PASSWORD) return mark(p1.input, `Use at least ${MIN_PASSWORD} characters for the new password.`);
    if (password !== p2.input.value) return mark(p2.input, 'The two passwords are not the same. Type the new password again.');
    mark(null, '');
    try {
      // quiet: a 401 here means the current password was wrong, not that the session ended.
      await api.post('/api/auth/password', { current, password }, { quiet: true });
    } catch (err) {
      if (err.signInRequired) { api.get('/api/auth/me').catch(() => {}); return null; }      // signed out meanwhile: the shared handler takes over
      return mark(err.status === 401 ? cur.input : (err.status === 429 ? null : p1.input), err.message);
    }
    inputs.forEach(i => { i.value = ''; });
    toast('Password changed. Your other sessions were signed out.');
    return null;
  }
  const password = h('section', { class: 'card', 'aria-labelledby': 'sec-h' },
    h('form', { class: 'admin-card', novalidate: true, onsubmit: e => { e.preventDefault(); busy(pwBtn, 'Changing…', changePassword); } },
      h('h2', { class: 'h2', id: 'sec-h' }, 'Password'), slot,
      h('div', { class: 'admin-grid' }, cur.el, p1.el, p2.el),
      phone ? pwBtn : h('div', pwBtn)));

  ui.node = h('div', { class: 'stack', style: phone ? '--gap: 16px' : '--gap: 20px' }, account, activity, prefs, password, twoStepCard({ phone, touch }));
  return ui.node;
}

/* ── Two-step sign-in ──────────────────────────────────────────────
   Off: one button that walks through setting it up (a key for the
   authenticator app, a code from the app to prove it arrived, then the
   recovery codes, shown once). On: new recovery codes, or turning it off —
   each asks for the password. The status (re-read after every change) says
   which of the two this account is in. */
function twoStepCard({ phone, touch }) {
  const two = state.status?.twoStep || { on: false };
  const changed = () => loadStatus().catch(() => {});
  const head = (text, tone) => h('div', { class: 'admin-inline' },
    h('h2', { class: 'h2', id: 'two-h', style: 'flex: 1 1 auto' }, 'Two-step sign-in'), chip(text, tone));
  if (!two.on) {
    return h('section', { class: 'card admin-card', 'aria-labelledby': 'two-h', id: 'profile-two-step' },
      head(two.required ? 'Off · required for your role' : 'Off', two.required ? 'warn' : undefined),
      h('div', { class: 'sub' }, 'Adds a second step when you sign in: after your password, a 6-digit code from an authenticator app on your phone. Someone who learns your password still cannot get in.',
        two.required ? ' Your organization requires it for Owners and Administrators: if you do not set it up now, you are taken through it the next time you sign in.' : ''),
      h('div', h('button', { type: 'button', class: ['btn', touch], id: 'two-setup', style: phone ? 'width: 100%' : null,
        onclick: e => busy(e.currentTarget, 'Starting…', async () => { if (await setUpTwoStep({ phone })) await changed(); }) }, 'Set up two-step sign-in')));
  }
  const left = two.recoveryLeft || 0;
  const again = async () => {
    const answer = await askPassword({ phone, title: 'Make new recovery codes?', confirm: 'Make new codes', url: '/api/auth/two-step/recovery-codes',
      text: 'You get ten new recovery codes and the old ones stop working. Enter your password to continue.' });
    if (!answer) return;
    await changed();
    await showRecoveryCodes(answer.recoveryCodes, 'Your new recovery codes');
  };
  const off = async () => {
    const answer = await askPassword({ phone, title: 'Turn off two-step sign-in?', confirm: 'Turn off', danger: true, url: '/api/auth/two-step/off',
      text: 'Your password alone will sign you in again, and your recovery codes stop working. Enter your password to continue.' });
    if (!answer) return;
    toast('Two-step sign-in is off.');
    await changed();
  };
  return h('section', { class: 'card admin-card', 'aria-labelledby': 'two-h', id: 'profile-two-step' },
    head('On', 'ok'),
    h('div', { class: 'sub' }, `You are asked for a code from your authenticator app each time you sign in${two.since ? `. On since ${fmtDay(two.since)}` : ''}. `,
      h('span', { class: left <= 3 ? 'admin-bad' : null, id: 'two-left' }, left ? `${left} of 10 recovery codes left.` : 'No recovery codes left: make new ones.')),
    h('div', { class: 'admin-inline' },
      h('button', { type: 'button', class: ['btn', touch], id: 'two-codes', onclick: again }, 'New recovery codes…'),
      two.required ? null : h('button', { type: 'button', class: ['btn btn-danger', touch], id: 'two-off', onclick: off }, 'Turn off…')),
    h('div', { class: 'label', id: 'two-note' }, two.required
      ? 'Required for Owners and Administrators, so it cannot be turned off. New phone? Ask an Owner to reset it for you, then set it up again.'
      : 'New phone? Turn it off, then set it up again on the new one.'));
}

/** The key, then a code from the app, then the recovery codes. Resolves true once it is on. */
export async function setUpTwoStep({ phone } = {}) {
  let begun;
  try { begun = await api.post('/api/auth/two-step/setup'); } catch (err) {
    if (!err.signInRequired && !err.mustChangePassword) toast(err.message);
    return false;
  }
  const form = twoStepSetupForm(begun, { phone });
  const done = await modal({ title: 'Set up two-step sign-in', width: 520,
    body: form.body,
    actions: close => {
      const go = h('button', { type: 'button', class: 'btn btn-primary', id: 'two-confirm', onclick: e => busy(e.currentTarget, 'Checking…', async () => { const answer = await form.confirm(); if (answer) close(answer); }) }, 'Turn on');
      form.onEnter(() => go.click());
      return [h('button', { type: 'button', class: 'btn', onclick: () => close() }, 'Cancel'), go];
    } }).closed;
  if (!done || !done.recoveryCodes) return false;
  await showRecoveryCodes(done.recoveryCodes, 'Two-step sign-in is on');
  return true;
}

/** The two things on the set-up screen: the key to put in the app and the code
    that proves it arrived. Used in the Profile dialog and on the screen that
    makes someone set it up before going in.
    → { body: nodes, confirm(): the server's answer or null, onEnter(fn) } */
export function twoStepSetupForm(begun, { phone, onExpired } = {}) {
  useAdminCss();
  const who = user() || {};
  const slot = h('div', { class: 'admin-slot' });
  // Text, not a field: on a narrow phone the whole key has to stay in view while it is typed into the app.
  const key = h('div', { id: 'two-key', class: 'mono', role: 'group', 'aria-labelledby': 'two-key-l', 'aria-describedby': 'two-key-help',
    style: 'flex: 1 1 220px; min-width: 0; padding: 9px 12px; border-radius: 8px; background: var(--surface-2); color: var(--text); font-size: 14px; line-height: 1.6; user-select: all' }, begun.key);
  const code = field({ label: '2. Enter the code the app shows', mono: true, autocomplete: 'one-time-code', inputmode: 'numeric', spellcheck: 'false', touch: phone, id: 'two-code',
    help: 'The 6 digits the app shows for MDMLens once the key is in. This proves it arrived.' });
  let enter = null;
  code.input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); enter?.(); } });
  async function confirm() {
    setChildren(slot, null);
    code.input.classList.remove('is-bad');
    if (!code.input.value.trim()) {
      setChildren(slot, message('error', 'Enter the 6-digit code your authenticator app shows.'));
      code.input.classList.add('is-bad'); code.input.focus();
      return null;
    }
    try {
      // quiet: a 401 here means the code was wrong, not that the session ended.
      return await api.post('/api/auth/two-step/confirm', { code: code.input.value.trim() }, { quiet: true });
    } catch (err) {
      if (err.signInRequired) { api.get('/api/auth/me').catch(() => {}); return null; }
      // The key waited too long (15 minutes): whoever can fetch a new one does.
      if (onExpired && err.data && err.data.code === 'two-step-not-started') { onExpired(err.message); return null; }
      setChildren(slot, message('error', err.message));
      code.input.classList.add('is-bad'); code.input.focus(); code.input.select();
      return null;
    }
  }
  // The QR code: dark squares on white whatever the colour scheme, with the quiet border scanners need.
  const rows = Array.isArray(begun.qr) ? begun.qr : null, n = rows ? rows.length : 0, pad = 4;
  const qr = rows ? h('svg', { id: 'two-qr', viewBox: `0 0 ${n + pad * 2} ${n + pad * 2}`, width: 176, height: 176, role: 'img', 'aria-label': 'QR code for your authenticator app', 'shape-rendering': 'crispEdges',
    style: 'flex: none; display: block; background: #fff; border-radius: 8px; border: 1px solid var(--border)' },
    h('rect', { width: n + pad * 2, height: n + pad * 2, fill: '#fff' }),
    h('path', { fill: '#000', d: rows.map((row, y) => [...row].map((c, x) => (c === '1' ? `M${x + pad} ${y + pad}h1v1h-1z` : '')).join('')).join('') })) : null;
  const body = [
    h('div', { class: 'sub' }, 'You need an authenticator app on your phone, such as Google Authenticator, Microsoft Authenticator or the Passwords app on an iPhone.'),
    slot,
    qr ? h('div', h('div', { class: 'field-label' }, '1. Scan this code with the app'),
      h('div', { style: 'display: flex; flex-wrap: wrap; align-items: center; gap: 12px 16px' }, qr,
        h('div', { class: 'field-help', style: 'flex: 1 1 180px; margin: 0' }, 'In the app, add an account and choose to scan a QR code. If the camera will not read it, type the setup key below instead.'))) : null,
    h('div', h('div', { class: 'field-label', id: 'two-key-l' }, qr ? 'Or add this setup key by hand' : '1. Add this setup key to the app'),
      h('div', { style: 'display: flex; flex-wrap: wrap; align-items: flex-start; gap: 8px' }, key, copyButton(begun.key.replace(/ /g, ''))),
      h('div', { class: 'field-help', id: 'two-key-help' }, 'In the app, add an account and choose to enter a setup key. Account name: ', h('span', { class: 'mono' }, `MDMLens (${who.username || 'your username'})`),
        '. Type: time-based. Reading this on the phone itself? ', h('a', { class: 'link', id: 'two-uri', href: begun.uri }, 'Open it in your authenticator app'), '.')),
    code.el,
  ];
  return { body, confirm, onEnter: fn => { enter = fn; }, focus: () => code.input.focus() };
}

/** The recovery codes with what to do with them and a Copy button. */
export function recoveryCodesBody(codes) {
  const text = codes.join('\n');
  const list = h('ul', { id: 'two-recovery', class: 'mono', 'aria-label': 'Recovery codes',
    style: 'list-style: none; margin: 0; padding: 12px 14px; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px 16px; font-size: 14px; color: var(--text); background: var(--surface-2); border-radius: 8px' },
    codes.map(c => h('li', c)));
  return [
    h('div', { class: 'sub' }, 'Save these recovery codes somewhere safe, such as a password manager or a printed page. Each one signs you in once if you do not have your phone.'),
    list,
    h('div', { class: 'admin-inline' }, copyButton(text, null, 'Copy codes'),
      h('span', { class: 'label', style: 'flex: 1 1 200px' }, 'This is the only time they are shown. You can make new ones on your Profile page.'))];
}
/** The ten recovery codes, shown this once. */
export function showRecoveryCodes(codes, title) {
  return modal({ title, width: 440,
    body: recoveryCodesBody(codes),
    actions: close => h('button', { type: 'button', class: 'btn btn-primary', id: 'two-saved', onclick: () => close() }, 'I have saved them') }).closed;
}

/** Asks for the password and posts it to `url`. Resolves with the server's answer, or null when cancelled. */
function askPassword({ phone, title, text, confirm, danger, url }) {
  const slot = h('div', { class: 'admin-slot' });
  const pw = field({ label: 'Your password', type: 'password', autocomplete: 'current-password', touch: phone, id: 'two-password' });
  return modal({ title, width: 440,
    body: [h('div', { class: 'sub' }, text), slot, pw.el],
    actions: close => {
      const go = async () => {
        setChildren(slot, null);
        if (!pw.input.value) { setChildren(slot, message('error', 'Enter your password.')); pw.input.focus(); return; }
        try { close(await api.post(url, { password: pw.input.value }, { quiet: true })); } catch (err) {
          if (err.signInRequired) { close(); api.get('/api/auth/me').catch(() => {}); return; }
          setChildren(slot, message('error', err.message));
          pw.input.classList.toggle('is-bad', err.status === 401);
          pw.input.focus(); pw.input.select();
        }
      };
      const btn = h('button', { type: 'button', class: ['btn', danger ? 'btn-danger-solid' : 'btn-primary'], id: 'two-password-go', onclick: e => busy(e.currentTarget, 'Working…', go) }, confirm);
      pw.input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); btn.click(); } });
      return [h('button', { type: 'button', class: 'btn', onclick: () => close() }, 'Cancel'), btn];
    } }).closed.then(v => v || null);
}
