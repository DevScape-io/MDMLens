/* Settings → Alert delivery and Settings → Scheduled reports: how MDMLens sends email and
   webhook messages (GET/PUT /api/admin/notifications and the two test calls)
   the notices it sends when a "Needs attention" alert appears or rises (in
   the chat channel at once, by email as one summary a day), and
   the reports it emails on a schedule (…/notifications/schedules).

   The card is a short summary; everything is changed in the setup dialog
   (openSetup): one step at a time, or all of them in order as the guided
   setup, with directions for finding each detail.

   Shown to accounts that can('readSettings'), changed only by those that
   can('configure'). The SMTP password and the webhook address never come back
   from the server: a saved one is shown as "Saved. Type to replace". */
import { h, chip, busy, message, modal, toast, confirmDialog, setChildren } from '../ui.js';
import { api } from '../api.js';
import { scope } from '../data.js';
import { plural } from '../format.js';
import { field, checkbox } from './admin-common.js';
import { offered, TREND_PERIODS } from './reports.js';
import { href } from '../pages.js';

const quiet = err => err && (err.signInRequired || err.mustChangePassword);
// A part is drawn again after a save, which replaces the button that was pressed:
// put the keyboard back on its replacement.
const refocus = selector => { const el = document.querySelector(selector); if (el && !el.disabled) el.focus(); };
const SECURITY = [['starttls', 'STARTTLS', 587], ['tls', 'TLS', 465], ['none', 'Not encrypted', 25]];
const FORMATS = [['slack', 'Slack-compatible'], ['teams', 'Microsoft Teams (Workflows)']];
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0];

const STYLE_ID = 'notify-style';
function ensureStyle() {
  if (document.getElementById(STYLE_ID)) return;
  document.head.appendChild(h('style', { id: STYLE_ID }, `
.mdm .notify-part { display: flex; flex-direction: column; gap: 14px; min-width: 0; padding-top: 20px; border-top: var(--bw) solid var(--border); }
.mdm .notify-h { margin: 0; font-size: 14px; font-weight: 600; }
.mdm .notify-pair { display: flex; gap: 12px; align-items: flex-start; min-width: 0; }
.mdm .notify-pair > :first-child { flex: 0 0 80px; min-width: 0; }
.mdm .notify-pair > :last-child { flex: 1 1 0; min-width: 0; }
.mdm .notify-test { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 10px; min-width: 0; padding: 14px; border-radius: 10px; background: var(--surface-2); }
.mdm .notify-test > :first-child { flex: 1 1 220px; min-width: 0; }
.mdm .notify-list { display: flex; flex-direction: column; min-width: 0; }
.mdm .notify-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 16px; padding: 14px 0; border-top: 1px solid var(--border); min-width: 0; }
.mdm .notify-row:first-child { border-top: 0; padding-top: 0; }
.mdm .notify-row > .row-main { flex: 1 1 240px; display: flex; flex-direction: column; gap: 3px; }
.mdm .notify-acts { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.mdm .notify-acts .chip { min-width: 84px; text-align: center; justify-content: center; }
.mdm .notify-steps { display: flex; flex-wrap: wrap; gap: 6px; margin: 0; padding: 0; list-style: none; }
.mdm .notify-steps li { padding: 3px 10px; border-radius: 999px; font-size: 12px; color: var(--text-3); background: var(--surface-2); }
.mdm .notify-steps li[aria-current="step"] { color: var(--accent-text); background: var(--accent-soft); font-weight: 600; }
.mdm .notify-steps li.is-done { color: var(--text-2); }
.mdm .notify-form { display: flex; flex-direction: column; gap: 16px; min-width: 0; }
.mdm .notify-howto { border: var(--bw) solid var(--border); border-radius: 10px; padding: 0 14px; }
.mdm .notify-howto > summary { padding: 11px 0; cursor: pointer; font-weight: 500; }
.mdm .notify-howto[open] > summary { border-bottom: 1px solid var(--border); }
.mdm .notify-howto ol, .mdm .notify-howto ul { margin: 10px 0 12px; padding-left: 20px; display: flex; flex-direction: column; gap: 6px; }
.mdm .notify-howto h4 { margin: 12px 0 0; font-size: 13px; font-weight: 600; }
.mdm .notify-foot { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.mdm .notify-foot .grow { flex: 1 1 auto; }
.mdm textarea.field { height: auto; min-height: 72px; padding: 8px 12px; line-height: 1.4; resize: vertical; font: inherit; }
`));
}

/** The card: what is set up, one line each, and the reports on a schedule.
    Everything is changed in a dialog (one step, or all of them in order as the
    guided setup), so the card itself stays a short summary.
    part: 'delivery' (Settings → Alert delivery: email, chat and alert notices),
    'schedules' (Settings → Scheduled reports), or neither for both. */
export function notificationsCard(S, { part = null } = {}) {
  ensureStyle();
  const body = h('div', { style: 'display: contents' }, h('div', { class: 'sub', role: 'status' }, 'Loading…'));
  const head = h('div', { class: 'notify-acts' });
  const N = { S, ro: S.ro, phone: S.phone, touch: S.touch, data: null, part };
  const slots = { summary: h('div', { style: 'display: contents' }), schedules: h('div', { style: 'display: contents' }) };
  N.drawSummary = () => {
    const started = N.data.smtp.host || N.data.webhook.saved;
    setChildren(head, N.ro || part === 'schedules' ? null : h('button', { type: 'button', class: ['btn', !started && 'btn-primary', N.touch], id: 'ntf-guide', onclick: () => openSetup(N) }, started ? 'Guided setup' : 'Start guided setup'));
    setChildren(slots.summary, summaryPart(N));
  };
  N.drawSchedules = () => setChildren(slots.schedules, schedulesPart(N));
  N.draw = () => {
    setChildren(body, part === 'schedules' ? null : slots.summary, part === 'delivery' ? null : slots.schedules);
    N.drawSummary(); N.drawSchedules();
  };
  // Kept under their old names: the schedule code calls these after a change.
  N.drawDelivery = N.drawSummary; N.drawNotices = N.drawSummary;
  N.reload = async () => {
    try { N.data = await api.get('/api/admin/notifications'); N.draw(); } catch (err) {
      if (!quiet(err)) setChildren(body, message('error', `The notification settings could not be loaded: ${err.message}`));
    }
  };
  N.reload();
  const [title, sub, phoneSub] = part === 'delivery'
    ? ['Alert delivery', 'How MDMLens sends email and chat messages, and the notice it sends when a Needs attention alert appears or rises. Scheduled reports go out through the same email.', 'Email, chat and alert notices.']
    : part === 'schedules'
      ? ['Scheduled reports', 'PDF reports emailed weekly or monthly, through the email set up under Alert delivery.', 'Emailed PDF reports.']
      : ['Notifications', 'Reports emailed on a schedule, and a notice by email or in a chat channel when something needs attention. Nothing is sent until it is set up here.', 'Emailed reports and alert notices.'];
  return h('section', { class: 'card admin-card', 'aria-labelledby': 'notify-h', id: 'notify-card' },
    h('div', { class: 'admin-inline' },
      h('div', { style: 'flex: 1 1 280px; min-width: 0' }, h('h2', { class: 'h2', id: 'notify-h' }, title),
        h('div', { class: 'sub', style: 'margin-top: 2px' }, S.phone ? phoneSub : sub),
        part === 'schedules' ? null : h('div', { class: 'label', style: 'margin-top: 6px' }, 'To send alerts anywhere else as well (ntfy, Pushover, PagerDuty, Discord…), make a route for the event "MDMLens alert" in ',
          h('a', { class: 'link', href: `${href('settings', 'routes')}` }, 'Routes'), '.')),
      head),
    body);
}

/* ── The summary: one line per thing that can be set up ── */
const formatWord = f => (f === 'teams' ? 'Microsoft Teams' : 'Slack-compatible');
function noticeWords(d) {
  const a = d.notices, parts = [];
  if (a.webhook) parts.push('in the chat channel at once');
  if (a.email) parts.push(`by email to ${a.recipients.length} ${plural(a.recipients.length, 'person', 'people')} once a day at ${a.digestTime}`);
  return parts.join(', and ');
}
function summaryPart(N) {
  const d = N.data, a = d.notices, ro = N.ro;
  const day = t => new Date(t).toLocaleDateString([], { month: 'short', day: 'numeric', timeZone: d.timeZone });
  const dg = a.digest || {};
  const hookFailed = a.webhook && a.lastError && (!a.lastNoticeAt || a.lastErrorAt >= a.lastNoticeAt);
  const mailFailed = a.email && dg.lastError && (!dg.lastSentAt || dg.lastErrorAt >= dg.lastSentAt);
  const failed = hookFailed || mailFailed;
  const noticesOn = a.email || a.webhook;
  const sent = [a.webhook && a.lastNoticeAt ? `Last chat notice ${day(a.lastNoticeAt)}` : '', a.email && dg.lastSentAt ? `last alert email ${day(dg.lastSentAt)}` : ''].filter(Boolean).join(' · ');
  const rows = [
    { step: 'email', title: 'Email', on: !!d.smtp.host,
      text: d.smtp.host ? `Sent through ${d.smtp.host}, port ${d.smtp.port}, from ${d.smtp.from}` : 'Needed for scheduled reports and for alert notices by email.' },
    { step: 'chat', title: 'Chat channel', on: d.webhook.saved, optional: true,
      text: d.webhook.saved ? `Posts to ${d.webhook.host} in ${formatWord(d.webhook.format)} format` : 'Optional. Alert notices can also go to a Microsoft Teams or Slack channel.' },
    { step: 'links', title: 'Links and time zone', on: !!d.dashboardUrl, word: d.dashboardUrl ? 'Set' : 'Not set',
      text: `${d.dashboardUrl ? `Messages link to ${d.dashboardUrl}` : 'Messages carry no links yet'} · schedule times are in ${d.timeZone}` },
    { step: 'notices', title: 'Alert notices', on: noticesOn, word: noticesOn ? 'On' : 'Off', bad: noticesOn && failed,
      text: noticesOn ? `When a Needs attention alert appears or its count rises: ${noticeWords(d)}` : 'A message when a Needs attention alert appears or its count rises.',
      state: hookFailed ? `Last chat notice had a problem on ${day(a.lastErrorAt)}: ${a.lastError}`
        : mailFailed ? `Last alert email had a problem on ${day(dg.lastErrorAt)}: ${dg.lastError}`
        : (sent ? sent.charAt(0).toUpperCase() + sent.slice(1) : '') },
    { step: 'rules', title: 'Which alerts, and when', on: ruleCount(a) > 0 || !isDefaultRule(a.defaultRule), word: ruleCount(a) || !isDefaultRule(a.defaultRule) ? 'Set' : 'Default',
      text: rulesWords(a) },
  ];
  return h('div', { class: 'notify-list', id: 'ntf-summary' }, rows.map(r => h('div', { class: 'notify-row', dataset: { part: r.step } },
    h('div', { class: 'row-main admin-wrap' },
      h('div', { style: 'font-weight: 500' }, r.title),
      h('div', { class: 'label' }, r.text),
      r.state ? h('div', { class: ['label', r.bad && 'admin-bad'], id: r.step === 'notices' ? 'ntf-notice-state' : null }, r.state) : null),
    h('div', { class: 'notify-acts' },
      r.bad ? chip('Problem', 'bad') : chip(r.word || (r.on ? 'Set up' : 'Not set up'), r.on ? 'ok' : ''),
      ro ? null : h('button', { type: 'button', class: ['btn', N.touch], 'aria-label': `${r.on ? 'Change' : 'Set up'}: ${r.title}`, dataset: { act: 'change' },
        onclick: () => openSetup(N, { only: r.step }) }, r.on ? 'Change' : 'Set up')))));
}

/* ── Alert rules: which channel hears of each alert, and how big a rise is news ── */
const ROUTES = [['both', 'Email and chat'], ['email', 'Email only'], ['chat', 'Chat only'], ['none', 'Not sent']];
const isDefaultRule = r => !r || (r.route === 'both' && r.minRise === 1 && !r.minPct);
const ruleCount = a => Object.keys(a.rules || {}).length;
const barWords = r => (r.route === 'none' ? 'not sent' : r.minRise === 1 && !r.minPct ? 'any rise' : [`a rise of ${r.minRise}+`, r.minPct ? `${r.minPct}%+` : ''].filter(Boolean).join(' and '));
function rulesWords(a) {
  const r = a.defaultRule || { route: 'both', minRise: 1, minPct: 0 };
  const own = ruleCount(a);
  return `${ROUTES.find(x => x[0] === r.route)[1]}, on ${barWords(r)}${own ? ` · ${own} ${plural(own, 'alert has its', 'alerts have their')} own rule` : ''}`;
}
function rulesStep(N, say) {
  const a = N.data.notices, list = N.data.alertList || [];
  const def = a.defaultRule || { route: 'both', minRise: 1, minPct: 0 };
  const select = (id, value, label, withDefault) => h('select', { class: ['field', N.touch && 'btn-touch'], id, 'aria-label': label, style: 'width: auto; min-width: 150px' },
    withDefault ? h('option', { value: '', selected: value === '' }, 'As for the rest') : null,
    ROUTES.map(([v, w]) => h('option', { value: v, selected: v === value }, w)));
  const num = (id, value, label, min, max, placeholder) => h('input', { class: 'field', type: 'number', id, min, max, step: 1, inputmode: 'numeric', 'aria-label': label, style: 'width: 86px',
    placeholder: placeholder === undefined ? null : String(placeholder), value: value === undefined || value === null ? '' : String(value) });
  const dRoute = select('ntf-rule-route', def.route, 'Where alerts go');
  const dRise = num('ntf-rule-rise', def.minRise, 'Smallest rise in devices', 1, 100000), dPct = num('ntf-rule-pct', def.minPct, 'Smallest rise in percent', 0, 1000);
  const rows = list.map(x => {
    const own = (a.rules || {})[x.id] || null;
    const key = x.id.replace(/[^a-z0-9-]/gi, '_');
    const r = { id: x.id, route: select(`ntf-rule-${key}`, own ? own.route : '', `Where "${x.name}" goes`, true),
      rise: num(`ntf-rise-${key}`, own ? own.minRise : '', `Smallest rise for "${x.name}" in devices`, 1, 100000, def.minRise),
      pct: num(`ntf-pct-${key}`, own ? own.minPct : '', `Smallest rise for "${x.name}" in percent`, 0, 1000, def.minPct) };
    r.el = h('div', { class: 'notify-row', dataset: { alert: x.id } },
      h('div', { class: 'row-main admin-wrap' }, h('div', { style: 'font-weight: 500' }, x.name), h('div', { class: 'label' }, x.n ? `${x.n.toLocaleString()} open now` : 'None open now')),
      h('div', { class: 'notify-acts' }, r.route, h('span', { class: 'label' }, 'rise of'), r.rise, h('span', { class: 'label' }, 'and'), r.pct, h('span', { class: 'label' }, '%')));
    return r;
  });
  const save = async () => {
    const int = (el, fallback) => (el.value === '' ? fallback : Number(el.value));
    const defaultRule = { route: dRoute.value, minRise: int(dRise, 1), minPct: int(dPct, 0) };
    const rules = {};
    for (const r of rows) {
      const touched = r.route.value !== '' || r.rise.value !== '' || r.pct.value !== '';
      rules[r.id] = touched ? { route: r.route.value || defaultRule.route, minRise: int(r.rise, defaultRule.minRise), minPct: int(r.pct, defaultRule.minPct) } : null;
    }
    try { N.data = await api.put('/api/admin/notifications', { notices: { defaultRule, rules } }); } catch (err) {
      if (!quiet(err)) say('error', err.message);
      return false;
    }
    return true;
  };
  const el = h('div', { class: 'notify-form' },
    h('div', { class: 'sub' }, 'Choose which alerts go to email, to the chat channel, or nowhere, and how much a count has to rise before it is news. A rise counts once it reaches the number of devices AND the percent given; smaller rises add up until together they get there.'),
    h('div', { class: 'notify-test', style: 'align-items: center' },
      h('div', h('div', { style: 'font-weight: 500' }, 'Every alert'), h('div', { class: 'label' }, 'Unless it has its own rule below')),
      h('div', { class: 'notify-acts' }, dRoute, h('span', { class: 'label' }, 'rise of'), dRise, h('span', { class: 'label' }, 'and'), dPct, h('span', { class: 'label' }, '%'))),
    howto('Examples', h('ul',
      h('li', 'A rise of 5 and 10%: from 40 devices, news at 45 (5 is more than 10% of 40, which is 4). From 200, news at 220.'),
      h('li', 'A rise of 1 and 0%: every rise is news. This is how it worked before.'),
      h('li', '"Not sent" keeps an alert on the Overview but never in a message. Turning an alert off on the Overview does the same for everyone.'))),
    list.length ? h('div', { class: 'notify-list' }, h('div', { class: 'notify-h' }, 'Alerts with their own rule'),
      h('div', { class: 'label' }, 'Leave an alert on "As for the rest" with empty boxes to use the rule above.'), rows.map(r => r.el))
      : h('div', { class: 'label' }, 'The list of alerts appears once MDMLens has read the inventory from Jamf Pro.'));
  return { el, save, focus: () => dRoute.focus() };
}

/* ── The steps ─────────────────────────────────────────────────────
   Each builds its form from N.data and answers { el, save() → true when saved,
   focus? }. A step never closes the dialog itself. */
const howto = (title, ...children) => h('details', { class: 'notify-howto' }, h('summary', title), children);
const mono = text => h('span', { class: 'mono' }, text);

function emailStep(N, say) {
  const d = N.data, phone = N.phone;
  const host = field({ label: 'Mail server (SMTP)', value: d.smtp.host, placeholder: 'smtp.example.org', autocomplete: 'off', spellcheck: 'false', autocapitalize: 'none', touch: phone, id: 'ntf-host' });
  const port = field({ label: 'Port', value: d.smtp.host ? d.smtp.port : '', placeholder: '587', inputmode: 'numeric', maxlength: 5, autocomplete: 'off', touch: phone, id: 'ntf-port' });
  const sec = field({ label: 'Security', tag: 'select', touch: phone, id: 'ntf-security', children: SECURITY.map(([v, t]) => h('option', { value: v }, t)) });
  sec.input.value = d.smtp.security;
  // Choosing a kind of security fills in its usual port, unless a different one was typed.
  sec.input.addEventListener('change', () => {
    const usual = SECURITY.map(x => String(x[2]));
    if (!port.input.value.trim() || usual.includes(port.input.value.trim())) port.input.value = String(SECURITY.find(x => x[0] === sec.input.value)[2]);
  });
  const user = field({ label: 'Username', value: d.smtp.username, placeholder: 'Only if the server asks', autocomplete: 'off', spellcheck: 'false', autocapitalize: 'none', touch: phone, id: 'ntf-user' });
  const pass = field({ label: 'Password', type: 'password', placeholder: d.smtp.hasPassword ? 'Saved. Type to replace' : 'Leave blank if none', autocomplete: 'new-password', touch: phone, id: 'ntf-pass' });
  const from = field({ label: 'From address', value: d.smtp.from, placeholder: 'mdmlens@example.org', autocomplete: 'off', spellcheck: 'false', autocapitalize: 'none', touch: phone, id: 'ntf-from',
    help: 'The address the emails come from. Your mail server must allow MDMLens to send as it.' });
  const to = field({ label: 'Send a test email to', type: 'email', placeholder: 'you@example.org', autocomplete: 'off', touch: phone, id: 'ntf-test-to' });
  const read = () => ({ smtp: { host: host.input.value.trim(), port: port.input.value.trim(), security: sec.input.value, username: user.input.value.trim(), password: pass.input.value, from: from.input.value.trim() } });
  const put = async body => { try { N.data = await api.put('/api/admin/notifications', body); return true; } catch (err) { if (!quiet(err)) say('error', err.message); return false; } };
  const save = () => put(read());
  async function test() {
    say('', '');
    if (!await save()) return;
    try { const j = await api.post('/api/admin/notifications/test-email', { to: to.input.value.trim() }); say('info', `Test email sent to ${j.to}. Check that it arrived, including the junk folder.`); }
    catch (err) { if (!quiet(err)) say('error', err.message); }
  }
  const testBtn = h('button', { type: 'button', class: ['btn', N.touch], id: 'ntf-test-email', onclick: e => busy(e.currentTarget, 'Sending…', test).then(() => refocus('#ntf-test-email')) }, 'Save and send a test');
  to.input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); busy(testBtn, 'Sending…', test); } });
  const el = h('div', { class: 'notify-form' },
    h('div', { class: 'sub' }, 'MDMLens sends email through a mail server you already have. It needs the server’s name, how to connect, and an address to send from. Your email administrator can give you these.'),
    howto('Where do I find these details?',
      h('h4', 'Microsoft 365'), h('ul',
        h('li', 'Server ', mono('smtp.office365.com'), ', port 587, security STARTTLS.'),
        h('li', 'Username and password: a mailbox MDMLens may send as, with "Authenticated SMTP" allowed for that mailbox in the Microsoft 365 admin center. The From address is that mailbox.'),
        h('li', 'If your organization does not allow SMTP sign-in, ask for an SMTP relay (a connector) instead and use the server name and port your administrator gives you, usually with no username.')),
      h('h4', 'Google Workspace'), h('ul',
        h('li', 'Server ', mono('smtp-relay.gmail.com'), ', port 587, security STARTTLS, once the SMTP relay service is turned on in the Google Admin console.'),
        h('li', 'Or ', mono('smtp.gmail.com'), ', port 587, with a mailbox’s address as the username and an app password.')),
      h('h4', 'Your own mail relay'), h('ul',
        h('li', 'The relay’s name, often port 25 with security "None" and no username. The relay must accept mail from this server’s address.'))),
    h('div', { class: 'admin-grid' }, host.el, h('div', { class: 'notify-pair' }, port.el, sec.el)),
    h('div', { class: 'admin-grid' }, user.el, pass.el),
    from.el,
    h('div', { class: 'notify-test' }, to.el, testBtn),
    d.smtp.host ? h('div', h('button', { type: 'button', class: 'link link-btn', id: 'ntf-remove-mail', onclick: async () => {
      if (!await confirmDialog({ title: 'Remove the mail server?', text: 'MDMLens stops sending email: scheduled reports are not sent and alert notices by email are switched off.', confirm: 'Remove mail server', danger: true })) return;
      if (await put({ smtp: { host: '', port: '', security: 'starttls', username: '', password: '', from: '' } })) { host.input.value = port.input.value = user.input.value = pass.input.value = from.input.value = ''; say('info', 'Mail server removed. Email is off.'); }
    } }, 'Remove the mail server')) : null);
  // Nothing typed and nothing saved: there is nothing to save, and that is fine (the step is skipped).
  return { el, save: () => (!host.input.value.trim() && !d.smtp.host ? Promise.resolve(true) : save()), focus: () => host.input.focus() };
}

function chatStep(N, say) {
  const d = N.data, phone = N.phone;
  const hook = field({ label: 'Webhook address', type: 'url', placeholder: d.webhook.saved ? `Saved (${d.webhook.host}). Type to replace` : 'https://…', autocomplete: 'off', spellcheck: 'false', touch: phone, id: 'ntf-hook',
    help: 'Must start with https://. It works like a password for the channel, so once saved it is not shown again.' });
  const format = field({ label: 'Where it goes', tag: 'select', touch: phone, id: 'ntf-format', children: FORMATS.map(([v, t]) => h('option', { value: v }, t)),
    help: 'Slack-compatible also suits Mattermost, and Discord with /slack added to the end of the address.' });
  format.input.value = d.webhook.format;
  const read = () => { const body = { webhook: { format: format.input.value } }; if (hook.input.value.trim()) body.webhook.url = hook.input.value.trim(); return body; };
  const put = async body => { try { N.data = await api.put('/api/admin/notifications', body); return true; } catch (err) { if (!quiet(err)) say('error', err.message); return false; } };
  const save = () => put(read());
  async function test() {
    say('', '');
    if (!await save()) return;
    try { await api.post('/api/admin/notifications/test-webhook'); say('info', 'Test message sent. Check that it arrived in the channel.'); }
    catch (err) { if (!quiet(err)) say('error', err.message); }
  }
  const el = h('div', { class: 'notify-form' },
    h('div', { class: 'sub' }, 'Optional. Alert notices can be posted in a chat channel as well as, or instead of, being emailed. The channel gives you a web address (a "webhook") that MDMLens posts to.'),
    howto('How do I get a webhook address?',
      h('h4', 'Microsoft Teams'), h('ol',
        h('li', 'Open the channel, choose the three dots beside its name, then Workflows.'),
        h('li', 'Pick the template "Post to a channel when a webhook request is received" and follow it through.'),
        h('li', 'Copy the address it shows at the end and paste it below. Choose "Microsoft Teams (Workflows)".')),
      h('h4', 'Slack'), h('ol',
        h('li', 'At api.slack.com/apps create an app for your workspace and turn on Incoming Webhooks.'),
        h('li', 'Choose "Add New Webhook to Workspace" and pick the channel.'),
        h('li', 'Copy the webhook address and paste it below. Choose "Slack-compatible".'))),
    h('div', { class: 'admin-grid' }, hook.el, format.el),
    h('div', { class: 'notify-foot' },
      h('button', { type: 'button', class: ['btn', N.touch], id: 'ntf-test-hook', onclick: e => busy(e.currentTarget, 'Sending…', test).then(() => refocus('#ntf-test-hook')) }, 'Save and send a test message'),
      d.webhook.saved ? h('button', { type: 'button', class: 'link link-btn', id: 'ntf-remove-hook', onclick: async () => {
        if (!await confirmDialog({ title: 'Remove the saved webhook?', text: 'MDMLens stops posting alert notices to it.', confirm: 'Remove webhook', danger: true })) return;
        if (await put({ webhook: { url: '' } })) { hook.input.placeholder = 'https://…'; say('info', 'Webhook removed.'); }
      } }, 'Remove the saved webhook') : null));
  return { el, save: () => (!hook.input.value.trim() && !d.webhook.saved ? Promise.resolve(true) : save()), focus: () => hook.input.focus() };
}

function linksStep(N, say, { guided } = {}) {
  const d = N.data, phone = N.phone;
  // In the guided setup, what the browser already knows is offered: this address and this time zone.
  const here = /^https:/.test(location.origin) ? location.origin : '';
  const myZone = (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch { return ''; } })();
  const zoneSet = d.timeZone !== d.serverTimeZone;
  const dash = field({ label: 'Dashboard address', type: 'url', value: d.dashboardUrl || (guided ? here : ''), placeholder: 'https://mdmlens.example.org', autocomplete: 'off', spellcheck: 'false', touch: phone, id: 'ntf-dash',
    help: 'The address people open MDMLens at. Messages link back to it. Leave blank to send messages without links.' });
  const zones = (() => { try { return Intl.supportedValuesOf('timeZone'); } catch { return []; } })();
  const tz = field({ label: 'Time zone for schedules', value: zoneSet ? d.timeZone : (guided && myZone !== d.serverTimeZone ? myZone : ''), placeholder: `${d.serverTimeZone} (the server's)`, list: 'ntf-zones', autocomplete: 'off', spellcheck: 'false', touch: phone, id: 'ntf-tz',
    help: `A name such as America/Chicago. "Every Monday at 07:00" means 07:00 in this zone. Leave blank to use the server’s (${d.serverTimeZone}).` });
  const el = h('div', { class: 'notify-form' },
    h('div', { class: 'sub' }, guided && (!d.dashboardUrl || !zoneSet) ? 'Two details that make messages more useful. They are filled in from this browser where possible: check them and change them if they are wrong.'
      : 'Where messages link to, and the time zone that schedule times are in.'),
    dash.el, h('div', tz.el, h('datalist', { id: 'ntf-zones' }, zones.map(z => h('option', { value: z })))));
  const save = async () => {
    try { N.data = await api.put('/api/admin/notifications', { timeZone: tz.input.value.trim(), dashboardUrl: dash.input.value.trim() }); return true; } catch (err) { if (!quiet(err)) say('error', err.message); return false; }
  };
  return { el, save, focus: () => dash.input.focus() };
}

/** Read the settings again and bring the summary up to date, if the section is still on screen. */
async function recheck(N) {
  if (!document.getElementById('ntf-summary')) return;
  try {
    const fresh = await api.get('/api/admin/notifications', { quiet: true });
    if (!document.getElementById('ntf-summary')) return;
    N.data = fresh;
    if (!document.body.classList.contains('has-dialog')) { N.drawSummary(); N.drawSchedules(); }     // an open dialog draws them when it closes
  } catch { /* the next visit shows it */ }
}

function noticesStep(N, say) {
  const d = N.data, a = d.notices;
  const mail = !!d.smtp.host, hookOk = d.webhook.saved;
  const byEmail = checkbox('Email a notice to', { checked: a.email && mail, disabled: !mail });
  byEmail.input.id = 'ntf-notice-email';
  const to = h('textarea', { id: 'ntf-notice-to', class: 'field', rows: 2, disabled: !mail, autocomplete: 'off', spellcheck: 'false', autocapitalize: 'none',
    'aria-label': 'Email addresses for alert notices', placeholder: 'Email addresses, separated by commas or new lines' });
  to.value = a.recipients.join('\n');
  const when = field({ label: 'Send the daily email at', type: 'time', value: a.digestTime, touch: N.phone, id: 'ntf-notice-time', style: 'max-width: 160px',
    help: `In ${d.timeZone}. Sent only when something is new or has risen since the last one.` });
  const byHook = checkbox('Post a notice in the chat channel', { checked: a.webhook && hookOk, disabled: !hookOk });
  byHook.input.id = 'ntf-notice-hook';
  const wasOn = a.email || a.webhook;
  const save = async () => {
    const notices = { email: byEmail.input.checked, webhook: byHook.input.checked, recipients: to.value.split(/[\s,;]+/).filter(Boolean) };
    if (mail && when.input.value) notices.digestTime = when.input.value;
    try { N.data = await api.put('/api/admin/notifications', { notices }); } catch (err) {
      if (!quiet(err)) say('error', err.message);
      return false;
    }
    if ((N.data.notices.email || N.data.notices.webhook) && !wasOn) {
      toast('Alert notices are on. One message with the alerts open now follows shortly.');
      // That first message goes out a little after the save: look again so "Last notice sent" (or what went wrong) shows without a reload.
      [30000, 75000].forEach(ms => setTimeout(() => recheck(N), ms));
    }
    return true;
  };
  const el = h('div', { class: 'notify-form' },
    h('div', { class: 'sub' }, 'MDMLens tells you when a Needs attention alert appears, or when its count rises above the highest count you were told, for all sites together. The chat channel hears after each refresh from Jamf Pro; email comes as one summary a day.'),
    howto('What will I receive?', h('ul',
      h('li', 'The first message on each route lists the alerts that are open now, headed "Current state".'),
      h('li', 'After that, only what is new or has risen, with the count and the change. Several changes arrive as one message.'),
      h('li', 'A count that dips and comes back (12, 11, 12) is not news. It counts from the highest number told, which resets when the alert clears or after 7 days.'),
      h('li', 'Which alerts go where, and how big a rise has to be, is set in "Which alerts, and when".'),
      h('li', 'Email: at most one a day, at the time below, and none on a day with nothing new.'),
      h('li', 'Alerts turned off on the Overview are left out. How quickly the chat channel hears depends on "Refresh from Jamf Pro automatically" under Organization and reports.'))),
    h('div', byEmail.el, to, mail ? null : h('div', { class: 'field-help' }, 'Set up Email first to use this.')),
    mail ? when.el : null,
    h('div', byHook.el, h('div', { class: 'field-help' }, hookOk ? `Goes to the saved webhook (${d.webhook.host}).` : 'Set up a Chat channel first to use this.')));
  return { el, save, focus: () => (mail ? byEmail.input : byHook.input).focus() };
}

function doneStep(N, say, { close }) {
  const d = N.data, on = d.notices.email || d.notices.webhook;
  const line = (ok, text) => h('li', h('strong', ok ? 'Set up: ' : 'Not set up: '), text);
  const el = h('div', { class: 'notify-form' },
    h('div', { class: 'sub' }, 'Here is where things stand. Anything left out can be set up later from the Notifications section.'),
    h('ul', { style: 'margin: 0; padding-left: 20px; display: flex; flex-direction: column; gap: 6px' },
      line(!!d.smtp.host, d.smtp.host ? `email through ${d.smtp.host}` : 'email'),
      line(d.webhook.saved, d.webhook.saved ? `chat channel at ${d.webhook.host}` : 'chat channel'),
      line(on, on ? `alert notices ${noticeWords(d)}` : 'alert notices'),
      line((d.schedules || []).length > 0, (d.schedules || []).length ? `${d.schedules.length} scheduled ${plural(d.schedules.length, 'report')}` : 'scheduled reports')),
    d.smtp.host ? h('div', { class: 'notify-test', style: 'align-items: center' },
      h('div', h('div', { style: 'font-weight: 500' }, 'Email a report on a schedule'), h('div', { class: 'label' }, 'For example the executive summary on the first of each month.')),
      h('button', { type: 'button', class: ['btn', N.touch], id: 'ntf-guide-schedule', onclick: () => { close(); editSchedule(N, null, offered()); } }, 'Add a scheduled report')) : null);
  return { el, save: () => Promise.resolve(true) };
}

const STEPS = [
  { id: 'email', title: 'Email', make: emailStep },
  { id: 'chat', title: 'Chat channel', make: chatStep, optional: true },
  { id: 'links', title: 'Links and time zone', make: linksStep },
  { id: 'notices', title: 'Alert notices', make: noticesStep },
  { id: 'rules', title: 'Which alerts, and when', make: rulesStep, optional: true },
  { id: 'done', title: 'Finish', make: doneStep },
];

/** The setup dialog. openSetup(N) walks every step in order (the guided setup);
    openSetup(N, { only: 'email' }) shows one step with Save and Cancel. */
function openSetup(N, { only } = {}) {
  const guided = !only, steps = guided ? STEPS : STEPS.filter(s => s.id === only);
  let at = 0, current = null, leaving = false;
  const stage = h('div', { class: 'notify-form' }), foot = h('div', { class: 'notify-foot', style: 'width: 100%' });
  const slot = h('div', { class: 'admin-slot', 'aria-live': 'polite' });
  const say = (kind, text) => setChildren(slot, text ? message(kind, text) : null);
  const dlg = modal({
    title: guided ? 'Set up notifications' : steps[0].title, width: 620,
    sub: guided ? 'A few steps. Each one is saved as you go, and any of them can be skipped and done later.' : null,
    body: stage, actions: foot,
    // The summary is drawn again, which replaces the button this was opened from: put the keyboard on its replacement
    // (unless another dialog, the schedule one, has just been opened from the Finish step).
    onClose: () => { N.drawSummary(); N.drawSchedules(); if (!leaving) refocus(guided ? '#ntf-guide' : `#ntf-summary .notify-row[data-part="${only}"] [data-act="change"]`); },
  });
  const close = () => dlg.close();
  function show(i) {
    at = i; say('', '');
    const step = steps[at], last = at === steps.length - 1;
    current = step.make(N, say, { guided, close: () => { leaving = true; close(); } });
    const trail = guided ? h('ol', { class: 'notify-steps', 'aria-label': 'Steps' }, steps.map((s, n) =>
      h('li', { class: n < at ? 'is-done' : null, 'aria-current': n === at ? 'step' : null }, `${n + 1}. ${s.title}`))) : null;
    setChildren(stage, trail,
      guided ? h('h3', { class: 'notify-h', id: 'ntf-step-h', tabindex: '-1', style: 'font-size: 16px' }, `Step ${at + 1} of ${steps.length}: ${step.title}`) : null,
      slot, current.el);
    const next = async () => { say('', ''); if (!await current.save()) { setTimeout(() => refocus('#ntf-save')); return; } if (last) close(); else show(at + 1); };
    setChildren(foot,
      guided && at > 0 ? h('button', { type: 'button', class: 'btn', id: 'ntf-back', onclick: () => show(at - 1) }, 'Back') : null,
      h('span', { class: 'grow' }),
      guided && !last ? h('button', { type: 'button', class: 'btn', id: 'ntf-skip', onclick: () => show(at + 1) }, 'Skip this step') : null,
      !guided ? h('button', { type: 'button', class: 'btn', onclick: close }, 'Cancel') : null,
      h('button', { type: 'button', class: 'btn btn-primary', id: 'ntf-save', onclick: e => busy(e.currentTarget, 'Saving…', next) }, !guided ? 'Save' : last ? 'Finish' : 'Save and continue'));
    // Keyboard and screen readers land on the new step, not on a button that has just been replaced.
    if (guided && at > 0) { const hd = document.getElementById('ntf-step-h'); if (hd) hd.focus(); } else if (current.focus) current.focus();
  }
  show(0);
}

/* ── Scheduled reports ─────────────────────────────────────────── */
const depthWord = s => (s.variant === 'detailed' ? 'Detailed' : 'Overview');
const whenWords = s => (s.every === 'monthly' ? `Monthly on day ${s.monthDay} at ${s.time}` : `Every ${WEEKDAYS[s.weekday]} at ${s.time}`);
function schedulesPart(N) {
  const d = N.data, S = N.S, ro = N.ro, { types, groups } = offered();
  const list = d.schedules || [];
  const defOf = type => types.find(t => t.id === type);
  const titleOf = s => (defOf(s.type) ? defOf(s.type).title : `${s.type} report`);
  const day = t => new Date(t).toLocaleDateString([], { month: 'short', day: 'numeric', timeZone: d.timeZone });
  const siteOf = s => (defOf(s.type)?.allSites || s.site === 'all' ? 'All sites' : scope.name(s.site, S.names));
  const slot = h('div', { class: 'admin-slot' }, N.schedNote ? message(N.schedNote.kind, N.schedNote.text) : null);
  N.schedNote = null;

  // "Last sent Nov 24 · next Dec 1", or what went wrong, in words.
  function statusLine(s) {
    const next = s.enabled && s.nextAt ? `next ${day(s.nextAt)}` : (s.enabled ? '' : 'turned off');
    const failed = s.lastError && (!s.lastSentAt || s.lastErrorAt > s.lastSentAt);
    if (failed) return { bad: true, text: `Not sent ${day(s.lastErrorAt)}: ${s.lastError}${s.retrying ? ' MDMLens will try again shortly.' : ''}${next ? ` · ${next}` : ''}` };
    const missed = s.lastMissed && (!s.lastSentAt || s.lastMissed > s.lastSentAt) ? `Missed ${day(s.lastMissed)} because the server was not running` : '';
    const last = s.lastSentAt ? `Last sent ${day(s.lastSentAt)}` : 'Not sent yet';
    return { bad: false, text: [missed || last, next].filter(Boolean).join(' · ') };
  }
  async function sendNow(s) {
    try {
      const j = await api.post(`/api/admin/notifications/schedules/${encodeURIComponent(s.id)}/send`);
      N.data = j;
      N.schedNote = { kind: 'info', text: `${j.sent.name} sent to ${j.sent.recipients} ${plural(j.sent.recipients, 'recipient')}.` };
    } catch (err) {
      if (quiet(err)) return;
      if (err.data && err.data.schedules) N.data = { ...N.data, ...err.data, error: undefined };
      N.schedNote = { kind: 'error', text: `${titleOf(s)} was not sent. ${err.message}` };
    }
    N.drawSchedules();
    refocus(`.notify-row[data-schedule="${s.id}"] [data-act="send"]`);
  }
  const row = s => {
    const st = statusLine(s), def = defOf(s.type);
    const period = def && def.period ? ` · ${(TREND_PERIODS.find(p => p[0] === s.days) || TREND_PERIODS[1])[1]}` : '';
    return h('div', { class: 'notify-row', dataset: { schedule: s.id } },
      h('div', { class: 'row-main admin-wrap' },
        h('div', { style: 'font-weight: 500' }, `${titleOf(s)} · ${depthWord(s)}${period}`),
        h('div', { class: 'label' }, `${siteOf(s)} · ${whenWords(s)} · ${s.recipients.length} ${plural(s.recipients.length, 'recipient')}`),
        h('div', { class: ['label', st.bad && 'admin-bad'], dataset: { status: '' } }, st.text)),
      h('div', { class: 'notify-acts' },
        !s.enabled ? chip('Off') : (st.bad ? chip('Not sent', 'bad') : chip('On', 'ok')),
        ro ? null : h('button', { type: 'button', class: ['btn', N.touch], 'aria-label': `Send now: ${titleOf(s)}, ${siteOf(s)}`, dataset: { act: 'send' }, onclick: e => busy(e.currentTarget, 'Sending…', () => sendNow(s)) }, 'Send now'),
        ro ? null : h('button', { type: 'button', class: ['btn', N.touch], 'aria-label': `Edit schedule: ${titleOf(s)}, ${siteOf(s)}`, dataset: { act: 'edit' }, onclick: () => editSchedule(N, s, { types, groups }) }, 'Edit')));
  };
  const full = list.length >= (d.limits ? d.limits.schedules : 30);
  const alone = N.part === 'schedules';      // its own section: the card's heading already says what it is
  return h('div', { class: alone ? 'stack' : 'notify-part', style: alone ? '--gap: 14px' : null, role: 'group', 'aria-labelledby': alone ? 'notify-h' : 'ntf-sched-h' },
    h('div', { class: 'admin-inline' },
      h('div', { style: 'flex: 1 1 240px; min-width: 0' }, alone ? null : h('h3', { class: 'notify-h', id: 'ntf-sched-h' }, 'Scheduled reports'),
        h('div', { class: 'label', style: 'margin-top: 2px' }, alone ? `Times are in ${d.timeZone}.` : `PDF reports emailed weekly or monthly. Times are in ${d.timeZone}.`)),
      ro ? null : h('button', { type: 'button', class: ['btn', N.touch], id: 'ntf-add-schedule', disabled: full, onclick: () => editSchedule(N, null, { types, groups }) }, 'Add schedule')),
    slot,
    !ro && !d.smtp.host ? message('warn', alone ? 'Set up email under Alert delivery before a report can be sent.' : 'Set up Email above before a report can be sent.') : null,
    list.length ? h('div', { class: 'notify-list' }, list.map(row))
      : h('div', { class: 'sub' }, ro ? 'No reports are scheduled.' : 'No reports are scheduled yet.'));
}

/* Add or edit one schedule. */
function editSchedule(N, existing, { types, groups }) {
  const d = N.data, S = N.S, phone = N.phone;
  const s = existing || { type: types[0] ? types[0].id : '', variant: 'overview', site: 'all', days: 90, every: 'weekly', weekday: 1, monthDay: 1, time: '07:00', recipients: [], enabled: true };
  const slot = h('div', { class: 'admin-slot' });
  const report = field({ label: 'Report', tag: 'select', touch: phone, id: 'sch-type',
    children: groups.map(g => h('optgroup', { label: g.label }, g.items.map(t => h('option', { value: t.id }, t.title)))) });
  if (types.some(t => t.id === s.type)) report.input.value = s.type;
  const depth = field({ label: 'Depth', tag: 'select', touch: phone, id: 'sch-variant', children: [h('option', { value: 'overview' }, 'Overview'), h('option', { value: 'detailed' }, 'Detailed')] });
  depth.input.value = s.variant;
  const period = field({ label: 'Period', tag: 'select', touch: phone, id: 'sch-days', children: TREND_PERIODS.map(([n, label]) => h('option', { value: n }, label)) });
  period.input.value = String(s.days);
  const keys = [...new Set([...(S.fleet ? scope.keys(S.fleet.computers, S.fleet.mobile, S.names) : Object.keys(S.names)), ...(s.site !== 'all' ? [s.site] : [])])];
  const site = field({ label: 'Site', tag: 'select', touch: phone, id: 'sch-site', children: [h('option', { value: 'all' }, 'All sites'), keys.map(k => h('option', { value: k }, scope.name(k, S.names)))] });
  site.input.value = s.site;
  const every = field({ label: 'How often', tag: 'select', touch: phone, id: 'sch-every', children: [h('option', { value: 'weekly' }, 'Every week'), h('option', { value: 'monthly' }, 'Every month')] });
  every.input.value = s.every;
  const weekday = field({ label: 'Day of the week', tag: 'select', touch: phone, id: 'sch-weekday', children: WEEK_ORDER.map(n => h('option', { value: n }, WEEKDAYS[n])) });
  weekday.input.value = String(s.weekday);
  const monthDay = field({ label: 'Day of the month', tag: 'select', touch: phone, id: 'sch-monthday', help: 'Days 1 to 28, so every month has it.',
    children: Array.from({ length: 28 }, (_, i) => h('option', { value: i + 1 }, String(i + 1))) });
  monthDay.input.value = String(s.monthDay);
  const time = field({ label: 'Time of day', type: 'time', value: s.time, touch: phone, id: 'sch-time', help: `In ${d.timeZone}.` });
  const to = field({ label: 'Send to', tag: 'textarea', rows: 2, autocomplete: 'off', spellcheck: 'false', autocapitalize: 'none', id: 'sch-to',
    help: `Email addresses, separated by commas or new lines. Up to ${d.limits ? d.limits.recipients : 20}.` });
  to.input.value = s.recipients.join('\n');
  const on = checkbox('Send this report on schedule', { checked: s.enabled });
  on.input.id = 'sch-on';
  const warn = h('div', { class: 'admin-slot' });
  const sync = () => {
    const def = types.find(t => t.id === report.input.value) || {};
    period.el.hidden = !def.period;
    site.el.hidden = !!def.allSites;
    weekday.el.hidden = every.input.value !== 'weekly';
    monthDay.el.hidden = every.input.value !== 'monthly';
    setChildren(warn, report.input.value === 'filevault' && depth.input.value === 'detailed'
      ? message('warn', 'The detailed FileVault report contains user names and email addresses. Everyone on the list below receives them.') : null);
  };
  [report.input, depth.input, every.input].forEach(i => i.addEventListener('change', sync));
  sync();
  const read = () => {
    const def = types.find(t => t.id === report.input.value) || {};
    return { type: report.input.value, variant: depth.input.value, site: def.allSites ? 'all' : site.input.value, days: Number(period.input.value),
      every: every.input.value, weekday: Number(weekday.input.value), monthDay: Number(monthDay.input.value), time: time.input.value,
      recipients: to.input.value.split(/[\s,;]+/).filter(Boolean), enabled: on.input.checked };
  };
  const base = '/api/admin/notifications/schedules';
  modal({ title: existing ? 'Edit scheduled report' : 'Add a scheduled report', sub: 'MDMLens builds the PDF at the chosen time and emails it as an attachment.', width: 560,
    body: [slot, h('div', { class: 'admin-pair' }, report.el, depth.el), h('div', { class: 'admin-pair' }, site.el, period.el),
      h('div', { class: 'admin-pair' }, every.el, h('div', weekday.el, monthDay.el)), h('div', { class: 'admin-pair' }, time.el, h('div')),
      warn, to.el, on.el],
    actions: close => {
      // The list is drawn again, so the keyboard goes to the schedule's Edit button (or Add, when it is gone).
      const done = (answer, said, gone) => {
        N.data = answer; close(); toast(said); N.drawSchedules();
        refocus(gone || !answer.id ? '#ntf-add-schedule' : `.notify-row[data-schedule="${answer.id}"] [data-act="edit"]`);
      };
      const save = async () => {
        setChildren(slot, null);
        try {
          const answer = existing ? await api.put(`${base}/${encodeURIComponent(existing.id)}`, read()) : await api.post(base, read());
          done(answer, existing ? 'Schedule saved' : 'Schedule added');
        } catch (err) { if (!quiet(err)) setChildren(slot, message('error', err.message)); }
      };
      const remove = async () => {
        if (!await confirmDialog({ title: 'Delete this scheduled report?', text: 'It is no longer sent. Reports already emailed are not affected.', confirm: 'Delete schedule', danger: true })) return;
        try { done(await api.del(`${base}/${encodeURIComponent(existing.id)}`), 'Schedule deleted', true); } catch (err) { if (!quiet(err)) setChildren(slot, message('error', err.message)); }
      };
      return [
        existing ? h('button', { type: 'button', class: 'btn btn-danger', id: 'sch-delete', onclick: remove }, 'Delete schedule') : null,
        h('button', { type: 'button', class: 'btn', onclick: () => close() }, 'Cancel'),
        h('button', { type: 'button', class: 'btn btn-primary', id: 'sch-save', onclick: e => busy(e.currentTarget, 'Saving…', save) }, existing ? 'Save changes' : 'Add schedule'),
      ];
    } });
}
