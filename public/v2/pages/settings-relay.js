/* Settings → Webhooks and alerts: Jamf webhooks, Event log, Routes, Destinations.

   Jamf Pro sends webhooks to POST /in/jamf; each is stored, matched against the
   routes, and sent to their destinations (lib/relay/). These cards read and
   change that through /api/admin/relay…:
     GET/PUT  /api/admin/relay                 on/off, address check, public address, allowed local hosts
     POST/DEL /api/admin/relay/keys[/:id]      the key Jamf Pro sends (shown once)
     GET      /api/admin/relay/events[/:id]    the event log (limited to the reader's sites)
     …/routes, …/routes/preview, …/routes/:id/test
     …/destinations, …/destinations/:id/test
   Accounts that can('readSettings') see them; only can('configure') changes
   anything. The server decides every request again. */
import { h, chip, busy, toast, message, modal, confirmDialog, setChildren, pagerBar, icon } from '../ui.js';
import { api } from '../api.js';
import { can } from '../state.js';
import { fleet } from '../fleet.js';
import { fmt, plural } from '../format.js';
import { href } from '../pages.js';
import { field, checkbox, whenText, copyButton } from './admin-common.js';

const CSS = `
.mdm .rl-pre { margin: 0; padding: 12px 14px; background: var(--surface-2); border-radius: 8px; overflow: auto; max-height: 340px; font-family: ui-monospace, 'SF Mono', Menlo, Consolas, monospace; font-size: 12px; line-height: 1.5; white-space: pre; }
.mdm .rl-msg { border: var(--bw) solid var(--border); border-radius: 10px; padding: 12px 14px; display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.mdm .rl-msg-title { font-weight: 600; overflow-wrap: anywhere; }
.mdm .rl-msg-body { white-space: pre-wrap; color: var(--text-2); overflow-wrap: anywhere; }
.mdm .rl-pd { border: var(--bw) solid var(--border); border-radius: 12px; padding: 10px 12px; min-width: 0; }
.mdm .rl-pd > summary { display: flex; align-items: center; gap: 8px; cursor: pointer; list-style: none; min-height: 32px; }
.mdm .rl-pd > summary::-webkit-details-marker { display: none; }
.mdm .rl-pd > summary::before { content: '▸'; color: var(--text-3); width: 12px; flex: none; }
.mdm .rl-pd[open] > summary::before { content: '▾'; }
.mdm .rl-pd[open] > summary { margin-bottom: 8px; }
.mdm .rl-pd-name { flex: 1; min-width: 0; font-weight: 600; font-size: 14px; overflow-wrap: anywhere; }
.mdm .rl-pd-notes { margin: 0; padding-left: 18px; font-size: 13px; line-height: 1.45; color: var(--text-2); display: flex; flex-direction: column; gap: 2px; }
.mdm .rl-pd-warn { color: var(--warn); }
.mdm .rl-own { display: flex; flex-direction: column; gap: 10px; }
.mdm .rl-fmt { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; padding: 4px; border: var(--bw) solid var(--border); border-bottom: 0; border-radius: 8px 8px 0 0; background: var(--surface-2, transparent); }
.mdm .rl-fmt + .field { border-top-left-radius: 0; border-top-right-radius: 0; }
.mdm .rl-fmt .btn { min-width: 32px; height: 32px; padding: 0 8px; }
.mdm .rl-fmt-sep { width: 1px; height: 20px; background: var(--border); margin: 0 4px; }
.mdm .rl-cond { display: grid; grid-template-columns: minmax(0, 1.3fr) minmax(0, 1fr) minmax(0, 1.5fr) auto; gap: 8px; align-items: center; }
.mdm .rl-chips { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
.mdm .rl-step { display: flex; flex-direction: column; gap: 14px; padding-top: 18px; border-top: var(--bw) solid var(--border); }
.mdm .rl-step:first-of-type { border-top: 0; padding-top: 0; }
.mdm .rl-step-h { display: flex; align-items: center; gap: 10px; }
.mdm .rl-num { width: 24px; height: 24px; border-radius: 50%; background: var(--accent-soft); color: var(--accent-text); display: inline-grid; place-items: center; font-size: 13px; font-weight: 600; flex: none; }
.mdm .rl-tabs { display: flex; flex-wrap: wrap; gap: 8px; padding: 0 24px 14px; }
.mdm .rl-filters.admin-filters { padding: 0 24px 14px; align-items: center; }
.mdm .rl-filters > .rl-f-q { flex: 1 1 220px; min-width: 0; }
.mdm .rl-filters > .rl-f-sel { flex: 1 1 150px; max-width: 220px; min-width: 0; }
.mdm .rl-filters > .rl-f-sel .field { width: 100%; }
.mdm .rl-ev { container-type: inline-size; }
.mdm .rl-ev-list { display: none; }
@container (max-width: 699.98px) {
  .mdm .rl-ev-table { display: none; }
  .mdm .rl-ev-list { display: block; }
  .mdm .rl-filters > .rl-f-q { flex-basis: 100%; }
  .mdm .rl-filters > .rl-f-sel { max-width: none; }
}
.mdm .rl-types { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; }
.mdm .rl-type { display: flex; flex-direction: column; align-items: flex-start; gap: 2px; padding: 12px; min-height: 60px; text-align: left; height: auto; }
.mdm .rl-kv { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 6px 16px; align-items: baseline; }
.mdm .rl-kv > :nth-child(odd) { color: var(--text-3); }
.mdm .rl-key { font-family: ui-monospace, 'SF Mono', Menlo, Consolas, monospace; font-size: 13px; padding: 10px 12px; background: var(--surface-2); border-radius: 8px; overflow-wrap: anywhere; user-select: all; }
.mdm .h3 { margin: 0; font-size: 14px; font-weight: 600; }
.mdm .rl-click { cursor: pointer; }
.mdm .rl-click:hover { background: var(--surface-2); }
.mdm .rl-split { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 16px; }
.mdm .rl-rich { display: flex; flex-direction: column; gap: 12px; padding: 14px 16px; border: var(--bw) solid var(--border); border-radius: 10px; min-width: 0; }
.mdm .rl-rich[hidden] { display: none; }
.mdm .rl-rich-h { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
.mdm .rl-rich-h > :first-child { flex: 1 1 220px; min-width: 0; }
.mdm .rl-code { min-height: 260px; font-size: 12px; line-height: 1.5; white-space: pre; tab-size: 2; }
.mdm .rl-pv { border: var(--bw) solid var(--border); border-radius: 10px; padding: 12px 14px; display: flex; flex-direction: column; gap: 8px; min-width: 0; overflow-wrap: anywhere; font-size: 14px; line-height: 1.45; }
.mdm .rl-pv-app { display: flex; align-items: center; gap: 8px; font-size: 13px; }
.mdm .rl-pv-avatar { width: 28px; height: 28px; border-radius: 6px; background: var(--accent-soft); color: var(--accent-text); display: inline-grid; place-items: center; font-weight: 700; flex: none; }
.mdm .rl-pv-tag { font-size: 10px; font-weight: 600; padding: 1px 4px; border-radius: 3px; background: var(--surface-2); color: var(--text-3); }
.mdm .rl-pv-img, .mdm .rl-pv-unknown { padding: 8px 10px; border-radius: 6px; background: var(--surface-2); color: var(--text-3); font-size: 12px; }
.mdm .rl-sl-header { font-size: 17px; font-weight: 700; }
.mdm .rl-sl-text, .mdm .rl-tm-text { white-space: pre-wrap; }
.mdm .rl-sl-section { display: flex; gap: 12px; align-items: flex-start; }
.mdm .rl-sl-section > :first-child { flex: 1 1 auto; min-width: 0; }
.mdm .rl-sl-fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px 16px; }
.mdm .rl-sl-context { display: flex; flex-wrap: wrap; gap: 6px; font-size: 12px; color: var(--text-3); }
.mdm .rl-sl-actions, .mdm .rl-tm-actions { display: flex; flex-wrap: wrap; gap: 8px; }
.mdm .rl-sl-btn, .mdm .rl-tm-btn { border: var(--bw) solid var(--border-strong); border-radius: 6px; padding: 4px 12px; font-weight: 600; font-size: 13px; }
.mdm .rl-sl-btn.primary { background: var(--ok); border-color: var(--ok); color: var(--on-accent); }
.mdm .rl-sl-btn.danger { color: var(--bad); border-color: var(--bad); }
.mdm .rl-sl-mention { background: var(--warn-soft); border-radius: 3px; padding: 0 2px; }
.mdm .rl-sl-divider { border: 0; border-top: var(--bw) solid var(--border); margin: 2px 0; width: 100%; }
.mdm .rl-pv code { font-family: ui-monospace, 'SF Mono', Menlo, Consolas, monospace; font-size: 12px; background: var(--surface-2); padding: 0 3px; border-radius: 3px; }
.mdm .rl-tm-card { display: flex; flex-direction: column; gap: 8px; border: var(--bw) solid var(--border); border-radius: 8px; padding: 12px; }
.mdm .rl-tm-text.bold { font-weight: 600; }
.mdm .rl-tm-text.big { font-size: 16px; }
.mdm .rl-tm-text.small { font-size: 12px; }
.mdm .rl-tm-text.subtle { color: var(--text-3); }
.mdm .rl-tm-text.attention { color: var(--bad); }
.mdm .rl-tm-text.good { color: var(--ok); }
.mdm .rl-tm-text.warning { color: var(--warn); }
.mdm .rl-tm-facts { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 4px 16px; }
.mdm .rl-tm-fact-t { font-weight: 600; }
.mdm .rl-tm-container { display: flex; flex-direction: column; gap: 8px; }
.mdm .rl-tm-container.s-attention { border: 2px solid var(--bad); border-radius: 8px; padding: 10px; background: var(--bad-soft); }
.mdm .rl-tm-container.s-good { border: 2px solid var(--ok); border-radius: 8px; padding: 10px; background: var(--ok-soft); }
.mdm .rl-tm-container.s-warning { border: 2px solid var(--warn); border-radius: 8px; padding: 10px; background: var(--warn-soft); }
.mdm .rl-tm-container.s-emphasis, .mdm .rl-tm-container.s-accent { border-radius: 8px; padding: 10px; background: var(--surface-2); }
.mdm .rl-tm-cols { display: flex; gap: 12px; }
.mdm .rl-tm-cols > * { flex: 1 1 0; min-width: 0; display: flex; flex-direction: column; gap: 6px; }
@media (max-width: 899.98px) { .mdm .rl-split { grid-template-columns: minmax(0, 1fr); } }
.mdm .rl-step { scroll-margin-top: 84px; }
.mdm .rl-sums { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 12px; }
.mdm .rl-sums[hidden], .mdm .rl-sum[hidden], .mdm .rl-step[hidden] { display: none; }
.mdm .rl-sum { display: flex; align-items: baseline; gap: 12px; min-width: 0; padding: 12px 16px; border: var(--bw) solid var(--border); border-radius: 12px; }
.mdm .rl-sum > .label { flex: none; }
.mdm .rl-sum-text { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }
/* The route editor, wider than a phone, takes the whole page: no app menu, no Settings menu, its own bar. */
.mdm .app:has(.rl-focus) > .side, .mdm .app:has(.rl-focus) > .rail, .mdm .page:has(.rl-focus) > .page-head, .mdm .set-layout:has(.rl-focus) > .set-nav { display: none; }
.mdm .rl-bar { position: sticky; top: 0; z-index: 20; display: flex; flex-wrap: wrap; align-items: center; gap: 10px 20px; margin: -28px -32px 0; padding: 12px 32px; background: var(--surface); border-bottom: var(--bw) solid var(--border); }
.mdm .rl-bar-back { display: inline-flex; align-items: center; gap: 4px; min-height: 36px; padding-right: 16px; border-right: var(--bw) solid var(--border); }
.mdm .rl-bar-name { flex: 1 1 160px; min-width: 0; margin: 0; overflow-wrap: anywhere; }
.mdm .rl-bar-steps { display: flex; flex-wrap: wrap; gap: 2px; }
.mdm .rl-bar-step { display: inline-flex; align-items: center; gap: 8px; min-height: 36px; padding: 0 10px; border: 0; border-radius: 8px; background: none; color: var(--text); font: inherit; font-size: 14px; cursor: pointer; }
.mdm .rl-bar-step:hover { background: var(--surface-2); }
.mdm .rl-focus > .card { width: 100%; max-width: 1280px; margin: 0 auto; box-sizing: border-box; }
@media (max-width: 1023.98px) { .mdm .rl-bar { margin: -24px -24px 0; padding: 10px 24px; } .mdm .rl-step { scroll-margin-top: 130px; } }
@media (max-width: 599.98px) {
  .mdm .rl-cond { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
  .mdm .rl-cond > :nth-child(3) { grid-column: 1 / 2; }
  .mdm .rl-tabs { flex-wrap: nowrap; overflow-x: auto; scrollbar-width: none; padding: 2px 16px 12px; }
  .mdm .rl-tabs .pill { flex: none; }
  .mdm .rl-tabs::after { content: ''; flex: 0 0 1px; }
  .mdm .rl-filters.admin-filters { padding: 0 16px 12px; }
  .mdm .rl-filters > .rl-f-sel { max-width: none; }
  .mdm .rl-head-btns { width: 100%; }
  .mdm .rl-head-btns > .btn { flex: 1 1 0; }
}`;
function useCss() {
  if (document.getElementById('relay-pages-css')) return;
  document.head.append(h('style', { id: 'relay-pages-css' }, CSS));
}

const quiet = err => err && (err.signInRequired || err.mustChangePassword);
const sectionHref = (id, query) => href('settings', id) + (query ? `?${query}` : '');
const label = (type, outcome) => fleet.jamfEventLabel(type, outcome);
const STATUS = {
  new: ['Received', ''], unrouted: ['Not routed', ''], queued: ['Sending', ''], delivered: ['Delivered', 'ok'],
  retrying: ['Retrying', 'warn'], failed: ['Failed', 'bad'], held: ['Held', 'warn'], cancelled: ['Cancelled', ''],
  collected: ['Collecting', ''],
};
const statusChip = s => chip(...(STATUS[s] || [s, '']));
const pad = phone => (phone ? '0 16px 16px' : '0 24px 20px');
const head = (id, title, sub, ...right) => h('div', { class: 'admin-head' },
  h('div', h('h2', { class: 'h2', id }, title), sub ? h('div', { class: 'sub', style: 'margin-top: 2px' }, sub) : null), right);
// Shown in every relay section while receiving is off (except on Jamf webhooks itself).
const offNote = () => message('info', h('span', 'Receiving Jamf webhooks is off. ', h('a', { class: 'link', href: sectionHref('webhooks') }, 'Turn it on in Jamf webhooks'), '.'));

/* ══ Jamf webhooks ═════════════════════════════════════════════ */
export function webhooksCard(S) {
  useCss();
  const box = h('div', { class: 'stack', style: '--gap: 20px' }, h('div', { class: 'card card-pad sub' }, 'Loading…'));
  const ro = !can('configure'), phone = S.phone;
  let v = null;

  async function load() {
    try { v = await api.get('/api/admin/relay'); } catch (err) { if (!quiet(err)) setChildren(box, message('error', `Could not read the webhook settings: ${err.message}`)); return; }
    draw();
  }
  async function put(body, done) {
    try { v = await api.put('/api/admin/relay', body); if (done) toast(done); } catch (err) { if (!quiet(err)) toast(err.message); }
    draw();
  }

  function newKey(button) {
    busy(button, 'Making…', async () => {
      let made;
      try { made = await api.post('/api/admin/relay/keys'); } catch (err) { if (!quiet(err)) toast(err.message); return; }
      v = made;
      draw();
      const json = JSON.stringify({ 'X-MDMLens-Key': made.key });
      const keyBox = h('div', { class: 'rl-key', dataset: { part: 'new-key' } }, made.key);
      modal({
        title: 'Your new key', width: 560,
        body: h('div', { class: 'stack', style: '--gap: 14px' },
          message('warn', 'Copy it now: MDMLens keeps only a fingerprint of it, and this is the only time it is shown.'),
          keyBox,
          h('div', { class: 'sub' }, 'In Jamf Pro, Settings › Global › Webhooks, for each webhook: Authentication Type ', h('b', 'Header Authentication'), ', with this header:'),
          h('div', { class: 'rl-key' }, json),
          made.keys.length > 1 ? h('div', { class: 'label' }, 'Your other keys keep working for 24 hours, so each webhook can be changed over.') : null),
        actions: close => [copyButton(json, null, 'Copy header'), copyButton(made.key, null, 'Copy key'), h('button', { type: 'button', class: 'btn btn-primary', onclick: () => close() }, 'Done')],
      });
    });
  }
  async function removeKey(k) {
    const yes = await confirmDialog({ title: 'Remove this key?', danger: true, confirm: 'Remove key',
      text: 'Webhooks that still send it are refused at once. Make sure every webhook in Jamf Pro uses a newer key.' });
    if (!yes) return;
    try { v = await api.del(`/api/admin/relay/keys/${encodeURIComponent(k.id)}`); toast('Key removed'); } catch (err) { if (!quiet(err)) toast(err.message); }
    draw();
  }

  function draw() {
    const urlText = v.publicUrl ? `${v.publicUrl}${v.path}` : null;
    const on = h('section', { class: 'card', 'aria-labelledby': 'rl-on-h' },
      head('rl-on-h', 'Receiving Jamf webhooks', 'Jamf Pro sends events here as they happen. Each is kept, matched against your routes and sent on.',
        chip(v.on ? 'On' : 'Off', v.on ? 'ok' : '')),
      h('div', { class: 'stack', style: `--gap: 16px; padding: ${pad(phone)}` },
        v.enabledByEnv ? message('info', 'Turned on for this server with RELAY=on.') : null,
        !v.keyReady ? message('warn', h('span', 'No encryption key is set up, so destinations other than email cannot be saved. See SETUP.md, "Encryption key for stored secrets".')) : null,
        h('div', { class: 'rl-kv' },
          h('span', 'Webhook URL'), h('span', urlText ? h('span', { class: 'mono', style: 'overflow-wrap: anywhere' }, urlText) : h('span', { class: 'sub' }, `The path is ${v.path}; set the public address below.`)),
          h('span', 'Header'), h('span', { class: 'mono' }, v.header),
          h('span', 'Content type'), h('span', 'JSON')),
        ro ? null : h('div', { class: 'admin-inline' },
          urlText ? copyButton(urlText, null, 'Copy URL') : null,
          v.enabledByEnv ? null : h('button', { type: 'button', class: ['btn', !v.enabled && 'btn-primary'], dataset: { act: 'toggle' },
            onclick: e => busy(e.currentTarget, v.enabled ? 'Turning off…' : 'Turning on…', () => put({ enabled: !v.enabled }, v.enabled ? 'Receiving turned off' : 'Receiving turned on')) },
          v.enabled ? 'Turn off' : 'Turn on'))));

    const pub = field({ label: 'Public address', value: v.publicUrl, placeholder: 'https://hooks.example.org', disabled: ro, touch: phone, autocomplete: 'off',
      help: 'The hostname you published through Cloudflare (SETUP.md, "Receiving Jamf webhooks through Cloudflare"). Only for showing the full URL here.' });
    const addr = h('section', { class: 'card admin-card', 'aria-labelledby': 'rl-pub-h' },
      h('h2', { class: 'h2', id: 'rl-pub-h' }, 'Where Jamf Pro sends them'),
      h('div', { class: 'admin-inline', style: 'align-items: flex-end' }, h('div', { style: 'flex: 1 1 280px' }, pub.el),
        ro ? null : h('button', { type: 'button', class: 'btn', onclick: e => busy(e.currentTarget, 'Saving…', () => put({ publicUrl: pub.input.value }, 'Saved')) }, 'Save')));

    const now = Date.now();
    const keys = h('section', { class: 'card', 'aria-labelledby': 'rl-keys-h' },
      head('rl-keys-h', 'Keys', 'Jamf Pro proves itself with this key in the X-MDMLens-Key header. A new key is shown once.',
        ro ? null : h('button', { type: 'button', class: ['btn', !v.keys.length && 'btn-primary'], dataset: { act: 'new-key' }, onclick: e => newKey(e.currentTarget) }, v.keys.length ? 'Make a new key' : 'Make a key')),
      v.keys.length ? v.keys.map(k => h('div', { class: 'admin-row', dataset: { key: k.id } },
        h('div', { class: 'row-main' }, h('div', { style: 'font-weight: 500' }, h('span', { class: 'mono' }, k.id)),
          h('div', { class: 'label' }, `Made ${whenText(k.createdAt)}`)),
        k.retiresAt ? chip(`Stops ${whenText(k.retiresAt)}`, 'warn') : chip('In use', 'ok'),
        ro ? null : h('button', { type: 'button', class: ['btn btn-danger', phone && 'btn-touch'], 'aria-label': `Remove key ${k.id}`, onclick: () => removeKey(k) }, 'Remove')))
        : h('div', { class: 'sub', style: `padding: ${pad(phone)}` }, 'No key yet. Make one before pointing Jamf Pro here: without it every webhook is refused.'));

    const ips = v.jamfIps || {};
    const changedLately = ips.changedAt && now - ips.changedAt < 30 * 86400000 && ips.lastChange;
    const check = field({ label: 'Address check', tag: 'select', disabled: ro, touch: phone,
      help: 'Cloudflare\'s rule is the real fence; this catches a rule that was changed or removed.',
      children: [['warn', 'Warn: note a stranger on the event'], ['enforce', 'Enforce: refuse a stranger'], ['off', 'Off']].map(([k, t]) => h('option', { value: k, selected: v.ipCheck === k }, t)) });
    check.input.onchange = () => put({ ipCheck: check.input.value }, 'Saved');
    const region = field({ label: 'Jamf Cloud region', tag: 'select', disabled: ro, touch: phone,
      help: 'Where your Jamf Pro is hosted, as Jamf names it in its list.',
      children: [...(ips.regions || []), 'any'].map(r => h('option', { value: r, selected: ips.region === r }, r === 'any' ? 'Any region' : r)) });
    region.input.onchange = () => put({ jamfRegion: region.input.value }, 'Saved');
    const lists = h('section', { class: 'card admin-card', 'aria-labelledby': 'rl-ips-h' },
      h('div', { class: 'admin-inline' }, h('h2', { class: 'h2', id: 'rl-ips-h', style: 'flex: 1 1 auto' }, "Jamf Cloud's addresses"),
        ro ? null : h('button', { type: 'button', class: 'btn', onclick: e => busy(e.currentTarget, 'Checking…', async () => {
          try { const r = await api.post('/api/admin/relay/jamf-ips/refresh'); v = r; toast(r.changed ? 'The list changed: update the Cloudflare rule' : 'The list is unchanged'); }
          catch (err) { if (!quiet(err)) toast(err.message); }
          draw();
        }) }, 'Check now')),
      changedLately ? message('warn', h('span', `Jamf changed its list ${whenText(ips.changedAt)}: ${ips.lastChange.added.length} added (${ips.lastChange.added.join(', ') || 'none'}), ${ips.lastChange.removed.length} removed (${ips.lastChange.removed.join(', ') || 'none'}). Update the Cloudflare rule to match.`)) : null,
      ips.lastError ? message('warn', `The last check failed ${whenText(ips.lastError.at)}: ${ips.lastError.message}`) : null,
      h('div', { class: 'admin-pair' }, check.el, region.el),
      h('div', { class: 'label' }, `${fmt(ips.count || 0)} ${plural(ips.count || 0, 'address', 'addresses')} · Jamf's list of ${ips.publishDate || 'unknown date'} · ${ips.fetchedAt ? `checked ${whenText(ips.fetchedAt)}` : 'the copy that came with MDMLens'}`),
      h('details', h('summary', { class: 'link' }, 'Show the addresses'), h('div', { class: 'rl-pre', style: 'margin-top: 8px' }, (ips.prefixes || []).join('\n'))));

    const st = v.intake || {}, counts = v.counts;
    const byType = counts && Array.isArray(counts.byType) ? counts.byType.slice(0, 8) : [];
    const recent = h('section', { class: 'card', 'aria-labelledby': 'rl-recent-h' },
      head('rl-recent-h', 'Last 24 hours', st.lastAt ? `Last webhook ${whenText(st.lastAt)}` : 'Nothing received since MDMLens started.',
        h('a', { class: 'btn', href: sectionHref('events') }, 'Open the event log')),
      h('div', { style: `padding: ${pad(phone)}` }, h('div', { class: 'rl-kv' },
        h('span', 'Since the server started'), h('span', `${fmt(st.accepted || 0)} accepted · ${fmt(st.refusedKey || 0)} wrong key · ${fmt(st.refusedAddress || 0)} refused address · ${fmt(st.notFromJamf || 0)} not from a Jamf address · ${fmt(st.unreadable || 0)} unreadable`),
        st.lastRefusal ? h('span', 'Last refused') : null, st.lastRefusal ? h('span', `${whenText(st.lastRefusal.at)} · ${st.lastRefusal.status} (${st.lastRefusal.why})${st.lastRefusal.ip ? ` from ${st.lastRefusal.ip}` : ''}`) : null)),
      byType.length ? h('div', { class: 'scroll-x' }, h('table', { class: 'tbl' },
        h('thead', h('tr', h('th', { scope: 'col', class: 'admin-first' }, 'Event'), h('th', { scope: 'col', class: 'r' }, 'Received'), h('th', { scope: 'col', class: 'admin-last' }, 'Last'))),
        h('tbody', byType.map(t => h('tr', h('td', { class: 'admin-first' }, label(t.type), h('div', { class: 'label mono' }, t.type)), h('td', { class: 'r' }, fmt(t.count)), h('td', { class: 'admin-last' }, whenText(t.last)))))))
        : null);

    setChildren(box, on, addr, keys, lists, v.on || counts ? recent : null);
  }
  load();
  return box;
}

/* ══ Event log ═════════════════════════════════════════════════ */
const RANGES = [['24h', 'Last 24 hours', 86400000], ['7d', 'Last 7 days', 7 * 86400000], ['30d', 'Last 30 days', 30 * 86400000]];
const TABS = [['', 'All'], ['problems', 'Problems'], ['delivered', 'Delivered'], ['unrouted', 'Not routed']];

export function eventsCard(S) {
  useCss();
  const ui = (S.ctx.keep.relayEvents ||= { tab: '', range: '7d', q: '', type: '', page: 0, live: true });
  if (S.ctx.query.status && TABS.some(t => t[0] === S.ctx.query.status)) { ui.tab = S.ctx.query.status; ui.range = '24h'; ui.page = 0; }
  const phone = S.phone, per = 25;
  const box = h('section', { class: 'card rl-ev', 'aria-labelledby': 'rl-ev-h' });
  const body = h('div');
  const tabsBox = h('div', { class: 'rl-tabs', role: 'group', 'aria-label': 'Show' });
  let data = null, timer = null, openId = null;

  const search = h('input', { type: 'search', class: ['field', phone && 'btn-touch admin-touch'], placeholder: 'Device, serial, event or ID', 'aria-label': 'Search events', value: ui.q,
    oninput: () => { clearTimeout(search.t); search.t = setTimeout(() => { ui.q = search.value.trim(); ui.page = 0; load(); }, 300); } });
  const range = h('select', { class: ['field', phone && 'btn-touch admin-touch'], 'aria-label': 'Time', onchange: () => { ui.range = range.value; ui.page = 0; load(); } },
    RANGES.map(([k, t]) => h('option', { value: k, selected: ui.range === k }, t)));
  const typeSel = h('select', { class: ['field', phone && 'btn-touch admin-touch'], 'aria-label': 'Event type', onchange: () => { ui.type = typeSel.value; ui.page = 0; load(); } });
  const liveBtn = h('button', { type: 'button', class: ['btn', phone && 'btn-touch'], 'aria-pressed': String(ui.live), onclick: () => { ui.live = !ui.live; liveBtn.setAttribute('aria-pressed', String(ui.live)); liveBtn.textContent = ui.live ? 'Pause' : 'Resume'; } }, ui.live ? 'Pause' : 'Resume');
  const query = () => {
    const qs = new URLSearchParams({ since: String(Date.now() - RANGES.find(r => r[0] === ui.range)[2]) });
    if (ui.tab) qs.set('status', ui.tab);
    if (ui.q) qs.set('q', ui.q);
    if (ui.type) qs.set('type', ui.type);
    return qs;
  };
  const csvBtn = h('button', { type: 'button', class: ['btn', phone && 'btn-touch'], onclick: ev => busy(ev.currentTarget, 'Exporting…', async () => {
    try {
      const qs = query(); qs.set('format', 'csv');
      const res = await api.get(`/api/admin/relay/events?${qs}`, { raw: true });
      const blob = await res.blob();
      const name = /filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') || '')?.[1] || 'MDMLens-events.csv';
      const a = h('a', { href: URL.createObjectURL(blob), download: name });
      document.body.append(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    } catch (err) { if (!quiet(err)) toast(err.message); }
  }) }, icon('download', 16), phone ? 'CSV' : 'Export CSV');

  async function load() {
    const qs = query();
    qs.set('limit', String(per)); qs.set('offset', String(ui.page * per));
    try { data = await api.get(`/api/admin/relay/events?${qs}`); } catch (err) {
      if (!quiet(err)) setChildren(body, h('div', { style: 'padding: 0 24px 20px' }, message('error', `The event log could not be read: ${err.message}`)));
      return;
    }
    draw();
  }

  function draw() {
    const c = data.counts;
    setChildren(tabsBox, TABS.map(([k, t]) => {
      const n = !c ? null : k === '' ? c.total : k === 'problems' ? (c.byStatus.failed || 0) + (c.byStatus.retrying || 0) + (c.byStatus.held || 0) : (c.byStatus[k] || 0);
      return h('button', { type: 'button', class: ['pill', phone && 'pill-touch'], 'aria-pressed': String(ui.tab === k), dataset: { tab: k || 'all' },
        onclick: () => { ui.tab = k; ui.page = 0; load(); } }, t, n !== null && ui.range === '24h' ? h('b', fmt(n)) : null);
    }));
    if (typeSel.options.length <= 1) {
      const types = Object.keys(fleet.JAMF_EVENT_LABELS).sort((a, b) => label(a).localeCompare(label(b)));
      setChildren(typeSel, h('option', { value: '' }, 'Every event'), types.map(t => h('option', { value: t, selected: ui.type === t }, label(t))));
    }
    const rows = data.rows;
    // "Failed policies: Help desk, IT Ops" per route; a destination that failed is marked.
    const sentTo = e => {
      if (!e.deliveries.length) return e.normalized?.limitedBy ? "Held back by a route's limit" : '—';
      const byRoute = new Map();
      for (const d of e.deliveries) {
        const r = d.routeName || 'Route removed';
        if (!byRoute.has(r)) byRoute.set(r, []);
        byRoute.get(r).push(h('span', { class: d.status === 'failed' ? 'admin-bad' : null }, `${d.destinationName || 'removed'}${d.status === 'failed' ? ' (failed)' : d.status === 'retrying' ? ' (retrying)' : ''}`));
      }
      return [...byRoute].map(([r, ds]) => h('div', h('span', { style: 'color: var(--text)' }, `${r}: `), ds.flatMap((x, i) => (i ? [', ', x] : [x]))));
    };
    const site = e => e.normalized?.known?.site || (e.normalized?.known?.inMDMLens === false ? 'Not in MDMLens' : '');
    // One button per event: the phone's list, and the card's when it is too narrow for the table.
    const cards = () => rows.map(e => h('button', { type: 'button', class: 'admin-row', dataset: { event: e.publicId }, onclick: () => openEvent(e.publicId) },
      h('div', { class: 'row-main' }, h('div', { style: 'font-weight: 500' }, `${label(e.type, e.outcome)}${e.subject ? ` · ${e.subject}` : ''}`),
        h('div', { class: 'label' }, `${whenText(e.receivedAt)}${site(e) ? ` · ${site(e)}` : ''}`)), statusChip(e.status)));
    const list = !rows.length ? h('div', { class: 'sub', style: `padding: ${pad(phone)}` }, ui.q || ui.tab || ui.type ? 'No event matches.' : 'No events in this time.')
      : phone ? cards()
      : [h('div', { class: 'rl-ev-list' }, cards()),
      h('div', { class: 'scroll-x rl-ev-table' }, h('table', { class: ['tbl', S.tablet && 'tight'], id: 'relay-events' },
        h('thead', h('tr', ['Time', 'Event', 'Device or subject', 'Sent to', 'Status'].map((t, i) => h('th', { scope: 'col', class: i === 0 ? 'admin-first' : i === 4 ? 'admin-last' : null }, t)))),
        h('tbody', rows.map(e => h('tr', { class: 'rl-click', dataset: { event: e.publicId }, tabindex: '0', onclick: () => openEvent(e.publicId), onkeydown: k => { if (k.key === 'Enter') openEvent(e.publicId); } },
          h('td', { class: 'admin-first', style: 'white-space: nowrap' }, whenText(e.receivedAt)),
          h('td', { style: 'min-width: 140px', title: e.type }, label(e.type, e.outcome)),
          h('td', { class: 'admin-wrap', style: 'min-width: 120px' }, e.subject || '—',
            e.serial && e.serial !== e.subject ? h('div', { class: 'label mono' }, e.serial) : null,
            site(e) ? h('div', { class: 'label' }, site(e)) : null),
          h('td', { class: 'label', style: 'min-width: 160px' }, sentTo(e)),
          h('td', { class: 'admin-last' }, statusChip(e.status)))))))];
    setChildren(body, list, h('div', { style: phone ? 'padding: 0 16px 16px' : 'padding: 0 24px 16px' },
      pagerBar({ page: ui.page, per, total: data.total, noun: ['event', 'events'], touch: phone, move: by => { ui.page += by; load(); } })));
  }

  async function openEvent(id) {
    openId = id;
    let e;
    try { e = await api.get(`/api/admin/relay/events/${encodeURIComponent(id)}`); } catch (err) { if (!quiet(err)) toast(err.message); openId = null; return; }
    const k = e.normalized?.known || {}, n = e.normalized || {};
    let pretty = e.raw;
    try { pretty = JSON.stringify(JSON.parse(e.raw), null, 2); } catch { /* as sent */ }
    const devHref = k.inMDMLens && k.jamfId ? `#/${k.kind === 'mobile' ? 'mobile' : 'computers'}/${encodeURIComponent(k.jamfId)}` : null;
    const details = [
      ['Event', h('span', h('span', label(e.type, e.outcome)), ' ', h('span', { class: 'label mono' }, e.type))],
      ['Received', `${whenText(e.receivedAt)}${e.eventTime && Math.abs(e.eventTime - e.receivedAt) > 60000 ? ` (Jamf says ${whenText(e.eventTime)})` : ''}`],
      ['ID', h('span', { class: 'mono' }, e.publicId)],
      e.subject ? ['Subject', e.subject] : null,
      e.serial ? ['Serial number', h('span', { class: 'mono' }, e.serial)] : null,
      n.policy?.id ? ['Policy ID', n.policy.id] : null,
      n.command ? ['Command', n.command] : null,
      n.group?.name ? ['Smart group', `${n.group.name} · ${n.group.added?.length || 0} added, ${n.group.removed?.length || 0} removed`] : null,
      n.patch?.title || n.patch?.policyName ? ['Patch', [n.patch.title || n.patch.policyName, n.patch.latestVersion].filter(Boolean).join(' ')] : null,
      k.inMDMLens ? ['From MDMLens', [k.site, k.model, k.osVersion, k.user].filter(Boolean).join(' · ')] : k.inMDMLens === false ? ['From MDMLens', 'Not in the stored fleet'] : null,
      k.compliance ? ['Compliance', { failing: 'Not compliant', unknown: "Can't be judged", compliant: 'Compliant', none: 'No requirement applies' }[k.compliance] || k.compliance] : null,
      n.alert ? ['Alert', [n.alert.name, n.alert.changeWords].filter(Boolean).join(' · ')] : null,
      n.alert?.note ? ['About', n.alert.note] : null,
      n.alert?.link ? ['List', h('a', { class: 'link', href: n.alert.link.replace(/^[^#]*/, '') }, 'Open the list')] : null,
      n.via ? ['Sent from', `${n.via.ip}${n.via.fromJamf === true ? ' · a Jamf Cloud address' : n.via.fromJamf === false ? ' · not a Jamf Cloud address' : ''}`] : null,
    ].filter(Boolean);
    const resendOne = d => h('button', { type: 'button', class: 'btn', onclick: ev => busy(ev.currentTarget, 'Sending…', async () => {
      try { await api.post(`/api/admin/relay/deliveries/${d.id}/resend`); toast('Sent again'); dlg.close(); load(); } catch (err) { if (!quiet(err)) toast(err.message); }
    }) }, 'Send again');
    const msgs = e.deliveries.length ? h('div', { class: 'scroll-x' }, h('table', { class: 'tbl tight' },
      h('thead', h('tr', ['Route', 'Destination', 'Status', 'Last answer', ''].map(t => h('th', { scope: 'col' }, t)))),
      h('tbody', e.deliveries.map(d => h('tr',
        h('td', d.routeName || 'Route removed'), h('td', d.destinationName || 'Removed'), h('td', statusChip(d.status)),
        h('td', { class: 'admin-wrap label' }, [String(d.lastError || '').startsWith(String(d.lastStatus)) ? null : d.lastStatus, d.lastError, `${d.attempts} ${plural(d.attempts, 'try', 'tries')}`,
          (d.status === 'retrying' || d.status === 'queued') && d.nextAttemptAt > Date.now() + 30000 ? `${d.status === 'queued' ? 'goes' : 'next'} ${whenText(d.nextAttemptAt)}` : null,
          d.status === 'collected' ? 'in one message with others from this route' : null].filter(x => x !== null && x !== undefined && x !== '').join(' · ')),
        h('td', can('configure') && (d.status === 'failed' || d.status === 'cancelled') ? resendOne(d) : null))))))
      : h('div', { class: 'sub' }, n.limitedBy ? "Held back by a route's limit (at most N per period)." : 'No route matched this event, so it was sent nowhere.');
    const dlg = modal({
      title: `${label(e.type, e.outcome)}${e.subject ? `: ${e.subject}` : ''}`, sub: h('span', statusChip(e.status)), width: 760,
      body: h('div', { class: 'stack', style: '--gap: 18px' },
        h('div', { class: 'rl-kv' }, details.flatMap(([a, b]) => [h('span', a), h('span', { class: 'admin-wrap' }, b)])),
        h('div', { class: 'stack', style: '--gap: 8px' }, h('h3', { class: 'h3' }, 'Messages sent'), msgs),
        h('div', { class: 'stack', style: '--gap: 8px' }, h('div', { class: 'admin-inline' }, h('h3', { class: 'h3', style: 'flex: 1 1 auto' }, e.source === 'mdmlens' ? 'The event' : 'What Jamf Pro sent'), copyButton(pretty, null, 'Copy JSON')),
          h('pre', { class: 'rl-pre' }, pretty))),
      actions: close => [
        devHref ? h('a', { class: 'btn', href: devHref, onclick: () => close() }, 'Open device') : null,
        can('configure') ? h('button', { type: 'button', class: 'btn', onclick: ev => busy(ev.currentTarget, 'Sending…', async () => {
          try { const r = await api.post(`/api/admin/relay/events/${encodeURIComponent(e.publicId)}/resend`); toast(r.requeued ? `Sending ${r.requeued} ${plural(r.requeued, 'message')} again` : r.routed?.deliveries ? 'Routed again' : 'Still no route matches'); close(); load(); }
          catch (err) { if (!quiet(err)) toast(err.message); }
        }) }, 'Send again') : null,
        h('button', { type: 'button', class: 'btn btn-primary', onclick: () => close() }, 'Close'),
      ],
      onClose: () => { openId = null; },
    });
  }

  setChildren(box,
    head('rl-ev-h', 'Event log', 'Every event received in the last 30 days (3 for check-ins and inventory) and what happened to it. New events appear at the top.',
      h('span', { class: 'admin-inline rl-head-btns' }, csvBtn, liveBtn)),
    h('div', { class: 'admin-filters rl-filters' }, h('div', { class: 'admin-wide rl-f-q' }, search), h('div', { class: 'rl-f-sel' }, range), h('div', { class: 'rl-f-sel' }, typeSel)),
    tabsBox, body);
  // New events while the page is open: every 15 s on the first page, unless paused or a detail is open.
  timer = setInterval(() => {
    if (!box.isConnected) { clearInterval(timer); return; }
    if (ui.live && ui.page === 0 && !openId && document.visibilityState === 'visible') load();
  }, 15000);
  load();
  if (S.ctx.query.event) openEvent(S.ctx.query.event);
  return box;
}

/* ══ Routes ════════════════════════════════════════════════════ */
export function routesCard(S) {
  useCss();
  const asked = S.ctx.query.route;
  const box = h('div', { class: 'stack', style: '--gap: 20px' }, h('div', { class: 'card card-pad sub' }, 'Loading…'));
  (async () => {
    let v, dv;
    try { [v, dv] = await Promise.all([api.get('/api/admin/relay/routes'), api.get('/api/admin/relay/destinations')]); } catch (err) {
      if (!quiet(err)) setChildren(box, message('error', `The routes could not be read: ${err.message}`));
      return;
    }
    if (v.off) return setChildren(box, offNote());
    if (asked) return setChildren(box, routeEditor(S, v, dv, asked === 'new' ? null : v.routes.find(r => String(r.id) === String(asked))));
    setChildren(box, routesList(S, v, dv));
  })();
  return box;
}

function conditionWords(c, v) {
  const f = v.fields[c.field] || { label: c.field };
  const nm = x => (f.names && f.names[x]) || x;
  const val = Array.isArray(c.value) ? c.value.map(nm).join(', ') : nm(c.value);
  return `${f.label} ${v.ops[c.op] || c.op} ${val}`;
}
const minutesWords = m => (m % 60 === 0 ? `${m / 60} ${plural(m / 60, 'hour')}` : `${m} min`);
function routeWhen(r, v) {
  const ev = [r.spec.events.includes('*') ? 'Every Jamf event' : null, ...r.spec.events.filter(t => t !== '*').map(t => label(t))].filter(Boolean).join(', ');
  const cs = (r.spec.conditions || []).map(c => conditionWords(c, v)).join(r.spec.match === 'any' ? ' or ' : ' · ');
  return [ev, cs].filter(Boolean);
}

/* ── Previews of what Slack and Teams show (close, not exact) ── */
const safeUrl = u => (/^https?:\/\//i.test(String(u || '')) ? String(u) : null);
const unSlack = t => t.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
// Slack's mrkdwn: *bold* _italic_ ~strike~ `code` <url|words> <!here>.
function mrkdwn(text) {
  const out = [], re = /<([^>|]+)(?:\|([^>]*))?>|(?<![\w*])\*([^*\n]+)\*(?![\w*])|(?<![\w_])_([^_\n]+)_(?![\w_])|(?<![\w~])~([^~\n]+)~(?![\w~])|`([^`\n]+)`/g;
  let last = 0, m;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(unSlack(text.slice(last, m.index)));
    if (m[1] !== undefined) {
      const t = m[1];
      if (/^[!@#]/.test(t)) out.push(h('span', { class: 'rl-sl-mention' }, t[0] === '!' ? `@${t.slice(1).split(/[\^|]/)[0]}` : t));
      else { const u = safeUrl(t); out.push(u ? h('a', { class: 'link', href: u, target: '_blank', rel: 'noopener noreferrer' }, unSlack(m[2] || t)) : unSlack(m[2] || t)); }
    } else if (m[3] !== undefined) out.push(h('b', mrkdwn(m[3])));
    else if (m[4] !== undefined) out.push(h('i', mrkdwn(m[4])));
    else if (m[5] !== undefined) out.push(h('s', mrkdwn(m[5])));
    else out.push(h('code', unSlack(m[6])));
    last = re.lastIndex;
  }
  if (last < text.length) out.push(unSlack(text.slice(last)));
  return out;
}
const slackText = t => (!t ? null : t.type === 'mrkdwn' ? mrkdwn(String(t.text ?? '')) : String(t.text ?? ''));
const richTextOf = x => (Array.isArray(x) ? x.map(richTextOf).join('') : x && typeof x === 'object' ? (typeof x.text === 'string' ? x.text : richTextOf(x.elements || [])) : '');
function slackElement(el) {
  if (el?.type === 'button') return h('span', { class: ['rl-sl-btn', el.style] }, String(el.text?.text ?? ''));
  if (el?.type === 'image') return h('span', { class: 'rl-pv-img' }, `Image: ${el.alt_text || ''}`);
  return h('span', { class: 'rl-pv-unknown' }, `${el?.type || '?'} (not shown here)`);
}
function slackBlock(b) {
  switch (b?.type) {
    case 'header': return h('div', { class: 'rl-sl-header' }, String(b.text?.text ?? ''));
    case 'section': return h('div', { class: 'rl-sl-section' },
      h('div', { class: 'stack', style: '--gap: 6px' }, b.text ? h('div', { class: 'rl-sl-text' }, slackText(b.text)) : null,
        Array.isArray(b.fields) ? h('div', { class: 'rl-sl-fields' }, b.fields.map(f => h('div', { class: 'rl-sl-text' }, slackText(f)))) : null),
      b.accessory ? slackElement(b.accessory) : null);
    case 'context': return h('div', { class: 'rl-sl-context' }, (b.elements || []).map(el => (el?.type === 'image' ? slackElement(el) : h('span', { class: 'rl-sl-text' }, slackText(el)))));
    case 'divider': return h('hr', { class: 'rl-sl-divider' });
    case 'actions': return h('div', { class: 'rl-sl-actions' }, (b.elements || []).map(slackElement));
    case 'image': return h('div', { class: 'rl-pv-img' }, `Image: ${b.alt_text || b.title?.text || ''}`);
    case 'markdown': return h('div', { class: 'rl-sl-text' }, String(b.text ?? ''));
    case 'rich_text': return h('div', { class: 'rl-sl-text' }, richTextOf(b.elements || []));
    default: return h('div', { class: 'rl-pv-unknown' }, `${b?.type || '?'} block (not shown in this preview)`);
  }
}
function slackView(p) {
  return h('div', { class: 'rl-pv', dataset: { pv: 'slack' } },
    h('div', { class: 'rl-pv-app' }, h('span', { class: 'rl-pv-avatar' }, 'M'), h('b', 'MDMLens'), h('span', { class: 'rl-pv-tag' }, 'APP')),
    Array.isArray(p?.blocks) ? p.blocks.map(slackBlock) : h('div', { class: 'rl-sl-text' }, mrkdwn(String(p?.text ?? ''))));
}
// Teams text: **bold**, _italic_ and [words](url).
// A formatted message (public/shared/markup.js), as email shows it.
function marked(text) {
  const walk = nodes => nodes.map(n => {
    if (typeof n === 'string') return n;
    if (n.b) return h('b', walk(n.b));
    if (n.i) return h('i', walk(n.i));
    const u = safeUrl(n.a);
    return u ? h('a', { class: 'link', href: u, target: '_blank', rel: 'noopener noreferrer' }, walk(n.c)) : walk(n.c);
  });
  const M = window.MDMLensMarkup;
  return M ? walk(M.parse(text)) : text;
}
function mdLite(text) {
  const out = [], re = /\*\*([^*\n]+)\*\*|_([^_\n]+)_|\[([^\]\n]+)\]\(([^)\s]+)\)/g;
  let last = 0, m;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    if (m[1] !== undefined) out.push(h('b', m[1]));
    else if (m[2] !== undefined) out.push(h('i', m[2]));
    else { const u = safeUrl(m[4]); out.push(u ? h('a', { class: 'link', href: u, target: '_blank', rel: 'noopener noreferrer' }, m[3]) : m[3]); }
    last = re.lastIndex;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}
const teamsButtons = list => h('div', { class: 'rl-tm-actions' }, (list || []).map(a => h('span', { class: 'rl-tm-btn' }, String(a?.title || a?.type || ''))));
function teamsEl(x) {
  switch (x?.type) {
    case 'TextBlock': return h('div', { class: ['rl-tm-text', x.weight === 'Bolder' && 'bold', /^(Medium|Large|ExtraLarge)$/.test(x.size || '') && 'big', x.size === 'Small' && 'small',
      x.isSubtle && 'subtle', { Attention: 'attention', Good: 'good', Warning: 'warning' }[x.color]] }, mdLite(String(x.text ?? '')));
    case 'FactSet': return h('div', { class: 'rl-tm-facts' }, (x.facts || []).map(f => [h('div', { class: 'rl-tm-fact-t' }, String(f?.title ?? '')), h('div', String(f?.value ?? ''))]));
    case 'Container': return h('div', { class: ['rl-tm-container', x.style && `s-${x.style}`] }, (x.items || []).map(teamsEl));
    case 'ColumnSet': return h('div', { class: 'rl-tm-cols' }, (x.columns || []).map(c => h('div', (c?.items || []).map(teamsEl))));
    case 'Image': return h('div', { class: 'rl-pv-img' }, `Image: ${x.altText || ''}`);
    case 'ActionSet': return teamsButtons(x.actions);
    case 'RichTextBlock': return h('div', { class: 'rl-tm-text' }, (x.inlines || []).map(i => (typeof i === 'string' ? i : String(i?.text ?? ''))));
    default: return h('div', { class: 'rl-pv-unknown' }, `${x?.type || '?'} (not shown in this preview)`);
  }
}
function teamsView(p) {
  const card = p?.attachments?.[0]?.content || {};
  return h('div', { class: 'rl-pv', dataset: { pv: 'teams' } },
    h('div', { class: 'rl-pv-app' }, h('span', { class: 'rl-pv-avatar' }, 'W'), h('b', 'Workflows')),
    h('div', { class: 'rl-tm-card' }, (card.body || []).map(teamsEl), card.actions?.length ? teamsButtons(card.actions) : null));
}

function routesList(S, v, dv) {
  const phone = S.phone, ro = !can('configure');
  const destName = id => { const d = dv.destinations.find(x => x.id === id); return d ? `${d.typeLabel} ${d.name}` : 'Removed'; };
  const failingDest = id => { const d = dv.destinations.find(x => x.id === id); return d && d.health && d.health.last && d.health.last.status === 'failed'; };
  const state = r => (!r.enabled ? chip('Paused') : r.destinationIds.some(failingDest) ? chip(`${r.destinationIds.filter(failingDest).length} failing`, 'bad') : !r.destinationIds.length ? chip('No destination', 'warn') : chip('On', 'ok'));
  const open = r => { location.hash = sectionHref('routes', `route=${r ? r.id : 'new'}`); };
  const rows = v.routes.length ? (phone
    ? v.routes.map(r => h('button', { type: 'button', class: 'admin-row', dataset: { route: r.id }, onclick: () => open(r) },
      h('div', { class: 'row-main' }, h('div', { style: 'font-weight: 500' }, r.name), h('div', { class: 'label' }, routeWhen(r, v).join(' · '))), state(r)))
    : h('div', { class: 'scroll-x' }, h('table', { class: ['tbl', S.tablet && 'tight'], id: 'relay-routes' },
      h('thead', h('tr', ['Route', 'When', 'Sends to', 'Sent, 7 days', 'Status'].map((t, i) => h('th', { scope: 'col', class: i === 0 ? 'admin-first' : i === 4 ? 'admin-last' : i === 3 ? 'r' : null }, t)))),
      h('tbody', v.routes.map(r => h('tr', { class: 'rl-click', dataset: { route: r.id }, tabindex: '0', onclick: () => open(r), onkeydown: e => { if (e.key === 'Enter') open(r); } },
        h('td', { class: 'admin-first', style: 'font-weight: 500' }, r.name, r.spec.importance === 'high' ? h('div', { class: 'label' }, 'High importance') : null),
        h('td', { class: 'admin-wrap' }, routeWhen(r, v).map((t, i) => h('div', { class: i ? 'label' : null }, t)),
          r.spec.limit ? h('div', { class: 'label' }, `At most ${r.spec.limit.count} per ${r.spec.limit.minutes} min${r.spec.limit.per === 'device' ? ' per device' : ''}`) : null,
          r.spec.collect ? h('div', { class: 'label' }, `One message per ${minutesWords(r.spec.collect.minutes)}`) : null,
          r.spec.quiet ? h('div', { class: 'label' }, `Quiet ${r.spec.quiet.from}–${r.spec.quiet.to}`) : null),
        h('td', { class: 'admin-wrap' }, r.destinationIds.length ? r.destinationIds.map(destName).join(', ') : '—'),
        h('td', { class: 'r' }, fmt(r.week.sent), r.week.failed ? h('div', { class: 'label admin-bad' }, `${fmt(r.week.failed)} failed`) : null),
        h('td', { class: 'admin-last' }, state(r))))))))
    : h('div', { class: 'sub', style: `padding: ${pad(phone)}` }, dv.destinations.length ? 'No routes yet. A route picks events and sends them to destinations.' : 'No routes yet. Add a destination first, then a route that sends to it.');
  return h('section', { class: 'card', 'aria-labelledby': 'rl-routes-h' },
    head('rl-routes-h', 'Routes', 'A route says which events matter, what the message says and where it goes. Every route that matches an event sends its own message.',
      ro ? null : h('button', { type: 'button', class: 'btn btn-primary', dataset: { act: 'new-route' }, onclick: () => open(null) }, 'New route')),
    rows,
    v.unrouted24h ? h('div', { class: 'label', style: `padding: ${phone ? '12px 16px 16px' : '14px 24px 18px'}` },
      `${fmt(v.unrouted24h)} ${plural(v.unrouted24h, 'event')} in the last 24 hours matched no route. They are kept in the `, h('a', { class: 'link', href: sectionHref('events') }, 'event log'), ' and sent nowhere.') : null);
}

function routeEditor(S, v, dv, route) {
  const phone = S.phone, ro = !can('configure'), touch = phone;
  const spec = JSON.parse(JSON.stringify(route ? route.spec : { events: [], match: 'all', conditions: [], title: '', body: '', importance: 'normal', limit: null, quiet: null, collect: null }));
  const rv = v.rich || { facts: [], layout: { facts: [], buttons: true, footer: true }, starters: { slack: '', teams: '' }, maxFacts: 10 };
  const layout = JSON.parse(JSON.stringify(spec.layout || rv.layout));
  let mode = spec.code ? 'code' : 'builder', lastPreview = null;
  const chosen = new Set(route ? route.destinationIds : []);
  spec.versions = spec.versions && typeof spec.versions === 'object' ? spec.versions : {};
  let unfoldAll = () => {};
  let editing = null;   // null: the shared message; else the id (a string) of the destination whose own version is open
  const name = field({ label: 'Name', value: route ? route.name : '', maxlength: 80, placeholder: 'For example: Failed policies', disabled: ro, touch });
  const err = h('div', { class: 'admin-slot' });
  let lastFocus = null;

  // ── 1 When ──
  const evBox = h('div', { class: 'rl-chips' });
  const addEv = h('select', { class: ['field', touch && 'btn-touch admin-touch'], 'aria-label': 'Add an event', disabled: ro, style: 'max-width: 320px' });
  function drawEvents() {
    setChildren(evBox, spec.events.map(t => h('span', { class: 'chip', dataset: { ev: t } }, t === '*' ? 'Every Jamf event' : label(t),
      ro ? null : h('button', { type: 'button', class: 'link link-btn', 'aria-label': `Remove ${t}`, style: 'margin-left: 4px', onclick: () => { spec.events = spec.events.filter(x => x !== t); drawEvents(); preview(); } }, '×'))),
    spec.events.length ? null : h('span', { class: 'label' }, 'No event chosen yet.'));
    setChildren(addEv, h('option', { value: '' }, 'Add event…'), h('option', { value: '*' }, 'Every Jamf event'),
      v.eventTypes.filter(t => !spec.events.includes(t)).sort((a, b) => label(a).localeCompare(label(b))).map(t => h('option', { value: t }, t === 'MDMLensAlert' ? `${label(t)} (Needs attention, from MDMLens)` : `${label(t)} (${t})`)));
  }
  addEv.onchange = () => { if (addEv.value) { spec.events = addEv.value === '*' ? ['*'] : [...spec.events.filter(x => x !== '*'), addEv.value]; drawEvents(); preview(); } };
  const matchSel = h('select', { class: 'field', 'aria-label': 'Match', disabled: ro, style: 'width: auto', onchange: () => { spec.match = matchSel.value; preview(); } },
    h('option', { value: 'all', selected: spec.match !== 'any' }, 'all'), h('option', { value: 'any', selected: spec.match === 'any' }, 'any'));
  const condBox = h('div', { class: 'stack', style: '--gap: 8px' });
  function drawConds() {
    setChildren(condBox, spec.conditions.map((c, i) => {
      const f = v.fields[c.field] || {};
      const fieldSel = h('select', { class: 'field', 'aria-label': 'Field', disabled: ro, onchange: () => { c.field = fieldSel.value; c.value = ''; drawConds(); preview(); } },
        Object.entries(v.fields).map(([k, x]) => h('option', { value: k, selected: k === c.field }, x.label)));
      const opSel = h('select', { class: 'field', 'aria-label': 'Comparison', disabled: ro, onchange: () => { c.op = opSel.value; if (/one_of/.test(c.op) && !Array.isArray(c.value)) c.value = c.value ? [c.value] : []; if (!/one_of/.test(c.op) && Array.isArray(c.value)) c.value = c.value[0] || ''; drawConds(); preview(); } },
        Object.entries(v.ops).filter(([k]) => !f.values || !/contains/.test(k)).map(([k, t]) => h('option', { value: k, selected: k === c.op }, t)));
      const list = /one_of/.test(c.op);
      let valueEl;
      if (c.field === 'site') {
        const names = S.names || {};
        const opts = Object.keys(names).concat(['-1']);
        valueEl = h('select', { class: 'field', 'aria-label': 'Sites', multiple: list, disabled: ro, size: list ? Math.min(5, opts.length) : null,
          onchange: () => { c.value = list ? [...valueEl.selectedOptions].map(o => o.value) : valueEl.value; preview(); } },
        list ? null : h('option', { value: '' }, 'Choose a site'),
        opts.map(k => h('option', { value: k, selected: list ? (c.value || []).includes(k) : c.value === k }, k === '-1' ? 'No site' : names[k] || `Site ${k}`)));
      } else if (f.values && f.names) {
        const opts = [...new Set([...f.values, ...[].concat(c.value || [])])];
        valueEl = h('select', { class: 'field', 'aria-label': 'Value', multiple: list, disabled: ro, size: list ? Math.min(6, opts.length) : null,
          onchange: () => { c.value = list ? [...valueEl.selectedOptions].map(o => o.value) : valueEl.value; preview(); } },
        list ? null : h('option', { value: '' }, 'Choose'),
        opts.map(x => h('option', { value: x, selected: list ? (c.value || []).includes(x) : c.value === x }, f.names[x] || x)));
      } else if (f.values && !list) {
        valueEl = h('select', { class: 'field', 'aria-label': 'Value', disabled: ro, onchange: () => { c.value = valueEl.value; preview(); } },
          h('option', { value: '' }, 'Choose'), f.values.map(x => h('option', { value: x, selected: c.value === x }, x)));
      } else {
        valueEl = h('input', { class: 'field', 'aria-label': 'Value', disabled: ro, value: Array.isArray(c.value) ? c.value.join(', ') : c.value || '', placeholder: list ? 'Separate with commas' : '',
          oninput: () => { c.value = list ? valueEl.value.split(',').map(x => x.trim()).filter(Boolean) : valueEl.value; clearTimeout(valueEl.t); valueEl.t = setTimeout(preview, 400); } });
      }
      return h('div', { class: 'rl-cond', dataset: { cond: i } }, fieldSel, opSel, valueEl,
        ro ? h('span') : h('button', { type: 'button', class: 'btn btn-icon', 'aria-label': 'Remove condition', onclick: () => { spec.conditions.splice(i, 1); drawConds(); preview(); } }, icon('close', 16)));
    }));
  }
  const matchCount = h('div', { class: 'label', role: 'status' });

  // ── 2 Message ──
  const titleF = field({ label: 'Title', value: spec.title, placeholder: v.defaults.title, mono: true, disabled: ro, touch, maxlength: 4000 });
  const mod = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent) ? '⌘' : 'Ctrl+';
  const bodyF = field({ label: 'Message', tag: 'textarea', mono: true, disabled: ro, rows: 6, placeholder: v.defaults.body, maxlength: 4000,
    help: h('span', 'Select words, then ', h('b', 'B'), ` (${mod}B), `, h('i', 'I'), ` (${mod}I) or Link (${mod}K). Each app gets it in its own format. Liquid works too: `,
      h('span', { class: 'mono' }, '{{ device.name }}'), ', ', h('span', { class: 'mono' }, '{% if device.site %}…{% endif %}'), '. Leave both empty for the standard message.') });
  bodyF.input.value = spec.body || '';
  // ── Formatting: written as **bold**, _italic_ and [words](url) (public/shared/markup.js) ──
  const bodyChanged = () => { stash(); later(); };
  const put = (el, s, e, text) => {           // through the editor, so Undo works; setRangeText where it can't
    el.focus(); el.setSelectionRange(s, e);
    if (!document.execCommand || !document.execCommand('insertText', false, text)) el.setRangeText(text, s, e, 'end');
  };
  function markWords(mark) {
    const el = bodyF.input, v = el.value, n = mark.length;
    let s = el.selectionStart, e = el.selectionEnd;
    if (v.slice(s - n, s) === mark && v.slice(e, e + n) === mark && e > s) { put(el, s - n, e + n, v.slice(s, e)); el.setSelectionRange(s - n, e - n); return bodyChanged(); }
    const sel = v.slice(s, e);
    if (!sel) { put(el, s, e, mark + mark); el.setSelectionRange(s + n, s + n); return bodyChanged(); }
    // Each line on its own (formatting stops at a line's end), spaces kept outside the marks.
    const out = sel.split('\n').map(line => {
      const m = /^(\s*)(.*?)(\s*)$/.exec(line);
      if (!m[2]) return line;
      return m[2].startsWith(mark) && m[2].endsWith(mark) && m[2].length >= 2 * n ? m[1] + m[2].slice(n, -n) + m[3] : m[1] + mark + m[2] + mark + m[3];
    }).join('\n');
    put(el, s, e, out); el.setSelectionRange(s, s + out.length);
    bodyChanged();
  }
  function link() {
    const el = bodyF.input, s = el.selectionStart, e = el.selectionEnd, sel = el.value.slice(s, e).trim();
    const isUrl = /^(https?:\/\/|mailto:)\S+$/i.test(sel);
    const words = isUrl || !sel ? 'link words' : sel, url = isUrl ? sel : 'https://';
    put(el, s, e, `[${words}](${url})`);
    if (isUrl || !sel) el.setSelectionRange(s + 1, s + 1 + words.length);
    else el.setSelectionRange(s + words.length + 3, s + words.length + 3 + url.length);
    bodyChanged();
  }
  const fmtBtn = (content, lbl, run, extra = {}) => h('button', { type: 'button', class: 'btn', 'aria-label': lbl, title: lbl, onmousedown: e => e.preventDefault(), onclick: run, ...extra }, content);
  if (!ro) {
    bodyF.el.insertBefore(h('div', { class: 'rl-fmt', role: 'toolbar', 'aria-label': 'Formatting', 'aria-controls': bodyF.input.id },
      fmtBtn(h('b', 'B'), `Bold (${mod}B)`, () => markWords('**')),
      fmtBtn(h('i', { style: 'font-family: Georgia, serif' }, 'I'), `Italic (${mod}I)`, () => markWords('_')),
      fmtBtn('Link', `Link (${mod}K)`, link),
      h('span', { class: 'rl-fmt-sep', 'aria-hidden': 'true' }),
      fmtBtn('+ Field', 'Insert a field', () => { inserts.open = true; inserts.scrollIntoView({ block: 'nearest' }); })), bodyF.input);
    bodyF.input.addEventListener('keydown', e => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return;
      const k = e.key.toLowerCase();
      if (k === 'b') { e.preventDefault(); markWords('**'); } else if (k === 'i') { e.preventDefault(); markWords('_'); } else if (k === 'k') { e.preventDefault(); link(); }
    });
  }
  for (const f of [titleF, bodyF]) {
    f.input.addEventListener('focus', () => { lastFocus = f.input; });
    f.input.addEventListener('input', () => { stash(); clearTimeout(f.t); f.t = setTimeout(preview, 500); });
  }
  const insert = t => {
    const el = lastFocus || bodyF.input, s = el.selectionStart ?? el.value.length, e = el.selectionEnd ?? el.value.length, add = `{{ ${t} }}`;
    el.value = el.value.slice(0, s) + add + el.value.slice(e);
    el.focus(); el.selectionStart = el.selectionEnd = s + add.length;
    stash(); preview();
  };
  const inserts = ro ? null : h('details', h('summary', { class: 'link' }, 'Insert a field'),
    h('div', { class: 'rl-chips', style: 'margin-top: 8px' }, v.templateFields.filter(x => x !== 'jamf').map(t => h('button', { type: 'button', class: 'pill', onmousedown: e => e.preventDefault(), onclick: () => insert(t) }, t)),
      h('span', { class: 'label' }, 'Everything Jamf Pro sent is in ', h('span', { class: 'mono' }, '{{ jamf.event… }}'), '. The alert. fields are for MDMLens alerts.')));
  const previewBox = h('div', { class: 'stack', style: '--gap: 8px', 'aria-live': 'polite' }, h('span', { class: 'label' }, 'The preview appears once an event matches.'));
  const later = () => { clearTimeout(later.t); later.t = setTimeout(preview, 500); };

  // ── Slack and Teams: the builder's layout, or the route's own JSON ──
  const factBox = h('div', { class: 'rl-chips', role: 'group', 'aria-label': 'Fields' });
  function drawFacts() {
    setChildren(factBox, rv.facts.map(f => h('button', { type: 'button', class: ['pill', touch && 'pill-touch'], disabled: ro, 'aria-pressed': String(layout.facts.includes(f.key)), dataset: { fact: f.key },
      onclick: () => {
        if (layout.facts.includes(f.key)) layout.facts = layout.facts.filter(k => k !== f.key);
        else if (layout.facts.length >= rv.maxFacts) return toast(`Slack shows at most ${rv.maxFacts} fields.`);
        else layout.facts = rv.facts.map(x => x.key).filter(k => k === f.key || layout.facts.includes(k));
        drawFacts(); later();
      } }, f.label)));
  }
  const btnCheck = checkbox('Links as buttons', { checked: layout.buttons !== false, disabled: ro, onchange: e => { layout.buttons = e.target.checked; later(); } });
  const footCheck = checkbox('A footer with the time and event ID', { checked: layout.footer !== false, disabled: ro, onchange: e => { layout.footer = e.target.checked; later(); } });
  const codeField = (kind, name, toolName, toolUrl) => {
    const f = field({ label: `${name} JSON`, tag: 'textarea', mono: true, disabled: ro, rows: 14, maxlength: 20000, spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off',
      placeholder: `Empty: the builder's layout goes to ${name}.`, class: ['field', 'mono', 'rl-code'] });
    f.input.value = spec.code?.[kind] || '';
    f.input.addEventListener('input', later);
    const start = ro ? null : h('button', { type: 'button', class: 'btn', onclick: async () => {
      if (f.input.value.trim() && !await confirmDialog({ title: `Replace the ${name} JSON?`, confirm: 'Replace', text: "It is replaced by the builder's layout written as code." })) return;
      f.input.value = rv.starters[kind]; later();
    } }, 'Start from the builder');
    return { kind, input: f.input, el: h('div', { class: 'stack', style: '--gap: 6px' }, f.el,
      h('div', { class: 'admin-inline' }, start, h('a', { class: 'link', href: toolUrl, target: '_blank', rel: 'noopener noreferrer' }, `${toolName} ↗`))) };
  };
  const slackCode = codeField('slack', 'Slack', 'Block Kit Builder', 'https://app.slack.com/block-kit-builder');
  const teamsCode = codeField('teams', 'Teams', 'Adaptive Cards Designer', 'https://adaptivecards.io/designer/');
  const modeBox = h('div', { class: 'rl-chips', role: 'group', 'aria-label': 'How the Slack and Teams message is made' });
  const richBody = h('div', { class: 'stack', style: '--gap: 12px' });
  function drawRich() {
    setChildren(modeBox, [['builder', 'Builder'], ['code', 'Code']].map(([k, t]) => h('button', { type: 'button', class: ['pill', touch && 'pill-touch'], disabled: ro && k !== mode, 'aria-pressed': String(mode === k), dataset: { mode: k },
      onclick: () => { if (mode === k) return; mode = k; drawRich(); later(); } }, t)));
    const fieldsPart = h('div', h('div', { class: 'field-label' }, 'Fields'), factBox,
      h('div', { class: 'field-help' }, `Shown as label and value pairs; empty ones are left out. At most ${rv.maxFacts}.`));
    setChildren(richBody, mode === 'builder'
      ? [fieldsPart, h('div', { class: 'stack', style: '--gap: 2px' }, btnCheck.el, footCheck.el),
        h('div', { class: 'field-help' }, 'The title in bold, then the message and one line per field. Email, ntfy, Pushover and Discord get the title and message, with bold, italic and links where they can show them.')]
      : [h('div', { class: 'field-help' }, 'The JSON Slack or Teams receives, with Liquid. Leave one empty to use the builder for it. Besides the fields under Insert a field: ',
        ['title', 'text', 'facts', 'footer', 'links', 'importance', 'mention'].map((x, i) => [i ? ', ' : '', h('span', { class: 'mono' }, x)]),
        '; for a collected message ', h('span', { class: 'mono' }, 'collected'), ', ', h('span', { class: 'mono' }, 'count'), ' and ', h('span', { class: 'mono' }, 'events'),
        '. Put values in with ', h('span', { class: 'mono' }, '{{ title | json }}'), ', or inside a string with ', h('span', { class: 'mono' }, 'json_text'),
        '; ', h('span', { class: 'mono' }, 'slack_escape'), " escapes text for Slack. It's checked with a sample event when you save; if it fails when sending, the builder's layout goes instead."),
      editKind() !== 'teams' ? slackCode.el : null, editKind() !== 'slack' ? teamsCode.el : null, fieldsPart]);
  }
  drawFacts(); drawRich();
  const richTitle = h('h3', { class: 'h3' }, 'Slack and Teams'), richSub = h('div', { class: 'label' }, 'Block Kit for Slack, an Adaptive Card for Teams.');
  const richCard = h('div', { class: 'rl-rich' }, h('div', { class: 'rl-rich-h' }, h('div', richTitle, richSub), modeBox), richBody);
  // The Slack and Teams layout matters only when the route sends to one of them (or nowhere yet).
  const showRich = () => {
    if (editing !== null) { richCard.hidden = !editKind(); return; }
    const types = [...chosen].map(id => dv.destinations.find(d => d.id === id)?.type);
    richCard.hidden = chosen.size > 0 && !types.some(t => t === 'slack' || t === 'teams') && !spec.code;
  };
  showRich();

  // ── A destination's own version of the message ──
  // The fields above edit one of: the shared message (spec) or spec.versions[id].
  const destOf = id => dv.destinations.find(d => d.id === Number(id));
  const destWords = id => { const d = destOf(id); return d ? `${d.typeLabel} · ${d.name}` : 'A removed destination'; };
  function editKind() { const t = editing === null ? null : destOf(editing)?.type; return t === 'slack' || t === 'teams' ? t : null; }
  const clone = x => JSON.parse(JSON.stringify(x));
  function stash() {
    const t = { title: titleF.input.value, body: bodyF.input.value, layout: clone(layout),
      code: mode === 'code' ? { slack: slackCode.input.value, teams: teamsCode.input.value } : null };
    if (editing === null) Object.assign(spec, t); else spec.versions[editing] = t;
  }
  function load(t) {
    titleF.input.value = t.title || ''; bodyF.input.value = t.body || '';
    const l = t.layout || rv.layout;
    layout.facts = [...(l.facts || [])]; layout.buttons = l.buttons !== false; layout.footer = l.footer !== false;
    btnCheck.input.checked = layout.buttons; footCheck.input.checked = layout.footer;
    slackCode.input.value = t.code?.slack || ''; teamsCode.input.value = t.code?.teams || '';
    mode = t.code ? 'code' : 'builder';
    drawFacts(); drawRich(); showRich(); drawEditing();
  }
  const sharedCopy = () => ({ title: spec.title, body: spec.body, layout: clone(spec.layout || rv.layout), code: spec.code ? { ...spec.code } : null });
  function openVersion(id) {           // null: back to the shared message
    stash();
    editing = id === null ? null : String(id);
    load(editing === null ? spec : spec.versions[editing]);
    later();
    editBar.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }
  function makeVersion(id) {
    stash();
    spec.versions[String(id)] = sharedCopy();
    openVersion(id);
  }
  async function dropVersion(id) {
    if (!await confirmDialog({ title: `Use the shared message for ${destWords(id)}?`, confirm: 'Use the shared message', text: 'Its own version is deleted.' })) return;
    if (editing === String(id)) { editing = null; load(spec); }
    delete spec.versions[String(id)];
    drawEditing(); later();
  }
  async function copyShared(id) {
    if (!await confirmDialog({ title: 'Copy the shared message into it?', confirm: 'Copy', text: 'Its own version is replaced by the shared message, and stays separate from it.' })) return;
    spec.versions[String(id)] = sharedCopy();
    if (editing === String(id)) load(spec.versions[editing]);
    later();
  }
  const editBar = h('div', { class: 'stack', style: '--gap: 8px' });
  function drawEditing() {
    const own = Object.keys(spec.versions).filter(id => chosen.has(Number(id)));
    if (editing !== null && !chosen.has(Number(editing))) { editing = null; load(spec); return; }
    richTitle.textContent = editKind() ? `${destOf(editing).typeLabel} layout` : 'Slack and Teams';
    richSub.textContent = editKind() === 'slack' ? `For ${destOf(editing).name} only: Block Kit.` : editKind() === 'teams' ? `For ${destOf(editing).name} only: an Adaptive Card.` : 'Block Kit for Slack, an Adaptive Card for Teams.';
    if (!own.length && editing === null) return setChildren(editBar);
    setChildren(editBar,
      h('div', { class: 'rl-chips', role: 'group', 'aria-label': 'Which message you are editing' },
        h('span', { class: 'label', style: 'align-self: center' }, 'Editing'),
        [null, ...own].map(id => h('button', { type: 'button', class: ['pill', touch && 'pill-touch'], 'aria-pressed': String(editing === id), dataset: { version: id ?? 'shared' },
          onclick: () => { if (editing !== id) openVersion(id); } }, id === null ? 'Shared message' : `${destWords(id)} (own)`))),
      editing === null
        ? h('div', { class: 'field-help' }, `Shared by every destination except ${own.map(destWords).join(', ')}, which ${own.length === 1 ? 'has its' : 'have their'} own.`)
        : h('div', { class: 'banner banner-info rl-own', role: 'status' },
          h('div', h('b', destWords(editing)), ' has its own version of this message. Changes to the shared message no longer reach it.'),
          ro ? null : h('div', { class: 'admin-inline' },
            h('button', { type: 'button', class: 'btn', onclick: () => copyShared(editing) }, 'Copy the shared message into it'),
            h('button', { type: 'button', class: 'btn', onclick: () => dropVersion(editing) }, 'Use the shared message again'))));
  }
  drawEditing();

  // ── 3 Send to ──
  const destBox = h('div', { class: 'stack', style: '--gap: 4px' },
    dv.destinations.length ? dv.destinations.map(d => checkbox(h('span', `${d.typeLabel} · ${d.name}`, h('span', { class: 'label' }, ` ${d.where}`),
      !d.enabled ? h('span', { class: 'label' }, ' · paused') : d.health?.last?.status === 'failed' ? [' ', chip('Failing', 'bad')] : null),
    { checked: chosen.has(d.id), disabled: ro, onchange: e => { if (e.target.checked) chosen.add(d.id); else chosen.delete(d.id); drawEditing(); showRich(); later(); } }).el)
      : h('div', { class: 'sub' }, 'No destinations yet. ', h('a', { class: 'link', href: sectionHref('destinations') }, 'Add one'), ' first.'));
  const imp = field({ label: 'Importance', tag: 'select', disabled: ro, touch, help: 'High: ntfy rings, Slack adds @here, Teams outlines the card in red.',
    children: [['normal', 'Normal'], ['high', 'High']].map(([k, t]) => h('option', { value: k, selected: spec.importance === k }, t)) });
  imp.input.onchange = () => { spec.importance = imp.input.value; };
  const lim = spec.limit || { count: '', minutes: 10, per: 'device' };
  const limCount = h('input', { class: 'field', type: 'number', min: 1, max: 1000, value: lim.count || '', placeholder: 'Any', 'aria-label': 'At most this many messages', style: 'width: 90px', disabled: ro });
  const limMin = h('input', { class: 'field', type: 'number', min: 1, max: 10080, value: lim.minutes || 10, 'aria-label': 'Minutes', style: 'width: 90px', disabled: ro });
  const limPer = h('select', { class: 'field', 'aria-label': 'Counted', style: 'width: auto', disabled: ro },
    h('option', { value: 'device', selected: lim.per !== 'route' }, 'per device'), h('option', { value: 'route', selected: lim.per === 'route' }, 'for the whole route'));
  const limit = h('div', h('div', { class: 'field-label' }, 'At most'),
    h('div', { class: 'admin-inline' }, limCount, h('span', 'per'), limMin, h('span', 'minutes'), limPer),
    h('div', { class: 'field-help' }, 'So a policy failing in a loop sends once. Leave empty for no limit.'));
  const qt = spec.quiet || {};
  const quietFrom = h('input', { class: 'field', type: 'time', value: qt.from || '', 'aria-label': 'Quiet from', style: 'width: 130px', disabled: ro });
  const quietTo = h('input', { class: 'field', type: 'time', value: qt.to || '', 'aria-label': 'Quiet until', style: 'width: 130px', disabled: ro });
  const quietBox = h('div', h('div', { class: 'field-label' }, 'Quiet hours'),
    h('div', { class: 'admin-inline' }, quietFrom, h('span', 'to'), quietTo),
    h('div', { class: 'field-help' }, `Normal messages wait until the end; high-importance ones go at once. Times in ${v.timeZone || 'the time zone of Alert delivery'}. Leave empty for none.`));
  const collectMin = h('input', { class: 'field', type: 'number', min: 1, max: 1440, value: spec.collect?.minutes || '', placeholder: 'Off', 'aria-label': 'Collect for minutes', style: 'width: 90px', disabled: ro });
  const collectBox = h('div', h('div', { class: 'field-label' }, 'Collect into one message'),
    h('div', { class: 'admin-inline' }, h('span', 'every'), collectMin, h('span', 'minutes')),
    h('div', { class: 'field-help' }, 'Events in that time go out together, one line each. Leave empty to send each at once.'));

  let seq = 0;
  async function preview() {
    if (!spec.events.length) { matchCount.textContent = ''; return; }
    const mine = ++seq;
    let r;
    try { r = await api.post('/api/admin/relay/routes/preview', { spec: readSpec(), destinationIds: [...chosen] }); } catch (e) {
      if (mine !== seq || quiet(e)) return;
      setChildren(previewBox, h('div', { class: 'admin-bad' }, e.message));
      return;
    }
    if (mine !== seq) return;
    matchCount.textContent = `${fmt(r.matches7d)} ${plural(r.matches7d, 'event')} in the last 7 days would have matched${r.scanned >= 5000 ? ' (of the latest 5,000)' : ''}.`;
    if (!r.message) return setChildren(previewBox, h('span', { class: 'label' }, 'No event in the last 7 days matches, so there is nothing to preview yet. Send a test once it is saved.'));
    lastPreview = r;
    drawPreview();
  }
  // One card per destination the route sends to: how it shows there, and what differs.
  function msgView(m, { formatted, subject } = {}) {
    const M = window.MDMLensMarkup;
    return h('div', { class: 'rl-msg' },
      h('div', { class: 'rl-msg-title' }, subject ? h('span', { class: 'label' }, 'Subject: ') : null, m.importance === 'high' && !subject ? '❗ ' : '', m.title),
      m.body ? h('div', { class: 'rl-msg-body' }, formatted ? marked(m.body) : (M ? M.toPlain(m.body) : m.body)) : null,
      m.links.length ? h('div', { class: 'rl-chips' }, m.links.map(l => h('span', { class: 'link' }, l.title))) : null);
  }
  function destView(d, m) {
    if (d.type === 'slack') return slackView(d.payload);
    if (d.type === 'teams') return teamsView(d.payload);
    if (d.type === 'email') return msgView(m, { formatted: true, subject: true });
    if (d.type === 'discord') return msgView(m, { formatted: true });
    if (d.type === 'pushover') return msgView(m, { formatted: !!d.payload?.html });
    return msgView(m, { formatted: false });
  }
  function drawPreview() {
    const r = lastPreview;
    if (!r) return;
    const dests = r.destinations || [];
    const cards = dests.map((d, i) => {
      const warns = d.notes.filter(n => n.level === 'warn').length;
      const json = d.payload && d.type !== 'email' ? JSON.stringify(d.payload, null, 2) : null;
      const builder = d.type === 'slack' && Array.isArray(d.payload?.blocks)
        ? h('a', { class: 'link', href: `https://app.slack.com/block-kit-builder#${encodeURIComponent(JSON.stringify({ blocks: d.payload.blocks }))}`, target: '_blank', rel: 'noopener noreferrer' }, 'Open in Block Kit Builder ↗')
        : null;
      return h('details', { class: 'rl-pd', open: i < 3 || warns > 0 },
        h('summary', h('span', { class: 'rl-pd-name' }, d.example ? d.typeLabel : `${d.typeLabel} · ${d.name}`),
          d.own ? chip('Own version', '') : null, warns ? chip(`${warns} to check`, 'warn') : chip('Looks right', 'ok')),
        h('div', { class: 'stack', style: '--gap: 8px' },
          destView(d, d.message || r.message),
          d.notes.length ? h('ul', { class: 'rl-pd-notes' }, d.notes.map(n => h('li', { class: n.level === 'warn' ? 'rl-pd-warn' : null }, n.level === 'warn' ? h('b', 'Check: ') : null, n.text))) : null,
          json ? h('details', h('summary', { class: 'link' }, d.type === 'slack' || d.type === 'teams' ? 'The JSON sent' : 'What is sent'),
            h('div', { class: 'stack', style: '--gap: 8px; margin-top: 8px' }, h('pre', { class: 'rl-pre' }, json),
              h('div', { class: 'admin-inline' }, copyButton(json, null, 'Copy JSON'), builder))) : null,
          ro || d.example ? null : d.own
            ? (editing === String(d.id) ? h('div', { class: 'label' }, 'Its own version is open in the editor.')
              : h('div', h('button', { type: 'button', class: 'link link-btn', onclick: () => openVersion(d.id) }, 'Edit its own version')))
            : h('div', h('button', { type: 'button', class: 'link link-btn', dataset: { own: d.id }, onclick: () => makeVersion(d.id) }, `Change just for ${d.name}`))));
    });
    setChildren(previewBox,
      h('div', { class: 'label' }, `Preview with the event from ${whenText(r.event.receivedAt)} (${label(r.event.type)}${r.event.subject ? `, ${r.event.subject}` : ''}). Close to what each shows, not exact.`),
      dests.some(d => d.example) ? message('info', 'No destinations picked yet (step 3), so this is how Slack, Teams and email would show it.') : null,
      cards);
  }
  function readSpec() {
    const count = Number(limCount.value);
    const collect = Number(collectMin.value);
    stash();
    return { ...spec, layout: spec.layout ? { ...spec.layout } : null, versions: spec.versions,
      limit: count ? { count, minutes: Number(limMin.value) || 10, per: limPer.value } : null,
      quiet: quietFrom.value || quietTo.value ? { from: quietFrom.value, to: quietTo.value } : null, collect: collect ? { minutes: collect } : null };
  }

  async function save(button) {
    await busy(button, 'Saving…', async () => {
      const body = { name: name.input.value, enabled: route ? route.enabled : true, spec: readSpec(), destinationIds: [...chosen] };
      try {
        const r = route ? await api.put(`/api/admin/relay/routes/${route.id}`, body) : await api.post('/api/admin/relay/routes', body);
        toast(route ? 'Route saved' : 'Route made');
        if (!route) location.hash = sectionHref('routes', `route=${r.id}`);
        else setChildren(err);
      } catch (e) { if (!quiet(e)) { unfoldAll(); setChildren(err, message('error', e.message)); err.scrollIntoView({ block: 'center' }); } }
    });
  }
  async function toggle(button) {
    await busy(button, '…', async () => {
      try { await api.put(`/api/admin/relay/routes/${route.id}`, { enabled: !route.enabled }); route.enabled = !route.enabled; toast(route.enabled ? 'Route turned on' : 'Route paused'); S.ctx.rerender(); }
      catch (e) { if (!quiet(e)) toast(e.message); }
    });
  }
  async function test(button) {
    await busy(button, 'Sending…', async () => {
      try {
        const r = await api.post(`/api/admin/relay/routes/${route.id}/test`);
        if (!r.results.length) return toast('The route has no destination to test.');
        modal({ title: 'Test sent', body: h('div', { class: 'stack', style: '--gap: 8px' }, r.results.map(x => h('div', { class: 'admin-inline' },
          chip(x.ok ? 'Sent' : 'Not sent', x.ok ? 'ok' : 'bad'), h('span', { style: 'font-weight: 500' }, x.name), h('span', { class: 'label admin-wrap' }, x.ok ? `${x.status ?? ''} · ${x.ms ?? '?'} ms` : x.error)))),
        actions: close => h('button', { type: 'button', class: 'btn btn-primary', onclick: () => close() }, 'Done') });
      } catch (e) { if (!quiet(e)) toast(e.message); }
    });
  }
  async function remove() {
    if (!await confirmDialog({ title: `Remove "${route.name}"?`, danger: true, confirm: 'Remove route', text: 'Its messages already sent stay in the event log. Events from now on are no longer sent by it.' })) return;
    try { await api.del(`/api/admin/relay/routes/${route.id}`); toast('Route removed'); location.hash = sectionHref('routes'); } catch (e) { if (!quiet(e)) toast(e.message); }
  }

  drawEvents(); drawConds();
  // A saved route opens on its message: When and Send to fold into one-line summaries above it, each opened with Edit.
  const steps = {}, folded = { 1: !!route, 3: !!route };
  const sumText = n => {
    if (n === 1) return [...routeWhen({ spec }, v), spec.events.length ? null : 'No events picked yet'].filter(Boolean).join(' · ');
    const sp = readSpec();
    return [chosen.size ? [...chosen].map(destWords).join(', ') : 'No destinations picked yet', sp.importance === 'high' ? 'High importance' : null,
      sp.limit ? `At most ${sp.limit.count} per ${sp.limit.minutes} min${sp.limit.per === 'device' ? ' per device' : ''}` : null,
      sp.collect ? `One message per ${minutesWords(sp.collect.minutes)}` : null, sp.quiet ? `Quiet ${sp.quiet.from}–${sp.quiet.to}` : null].filter(Boolean).join(' · ');
  };
  const sums = { 1: h('div', { class: 'rl-sum' }), 3: h('div', { class: 'rl-sum' }) };
  const sumRow = h('div', { class: 'rl-sums' }, sums[1], sums[3]);
  function fold(n, shut, go) {
    folded[n] = shut;
    setChildren(sums[n], h('span', { class: 'label' }, n === 1 ? 'When' : 'Send to'), h('span', { class: 'rl-sum-text' }, sumText(n)),
      h('button', { type: 'button', class: 'link link-btn', 'aria-expanded': 'false', 'aria-controls': `rl-step-${n}`, onclick: () => fold(n, false, true) }, ro ? 'Show' : 'Edit'));
    sums[n].hidden = !shut;
    steps[n].hidden = shut;
    sumRow.hidden = !folded[1] && !folded[3];
    if (go) steps[n].scrollIntoView({ block: 'start', behavior: 'smooth' });
  }
  const step = (n, title, ...kids) => (steps[n] = h('div', { class: 'rl-step', id: `rl-step-${n}` },
    h('div', { class: 'rl-step-h' }, h('span', { class: 'rl-num' }, String(n)), h('h3', { class: 'h3', style: 'flex: 1 1 auto' }, title),
      route && n !== 2 ? h('button', { type: 'button', class: 'link link-btn', onclick: () => fold(n, true) }, 'Fold up') : null), kids));
  const goStep = n => { if (folded[n]) fold(n, false); steps[n].scrollIntoView({ block: 'start', behavior: 'smooth' }); };

  const title = h('span', route ? route.name : 'New route');
  name.input.addEventListener('input', () => { title.textContent = name.input.value.trim() || (route ? route.name : 'New route'); });
  const buttons = [
    ro || !route ? null : h('button', { type: 'button', class: 'btn', onclick: e => test(e.currentTarget) }, 'Send a test'),
    ro || !route ? null : h('button', { type: 'button', class: 'btn', onclick: e => toggle(e.currentTarget) }, route.enabled ? 'Pause' : 'Turn on'),
    ro ? null : h('button', { type: 'button', class: 'btn btn-primary', dataset: { act: 'save-route' }, onclick: e => save(e.currentTarget) }, route ? 'Save route' : 'Make route')];
  const chipEl = route ? chip(route.enabled ? 'On' : 'Paused', route.enabled ? 'ok' : '') : null;
  // On a phone the heading sits in the card under the app's own bar; wider, the route takes the whole page under its own bar.
  const bar = phone ? null : h('header', { class: 'rl-bar' },
    h('a', { class: 'link rl-bar-back', href: sectionHref('routes') }, icon('chevronLeft', 16), 'Routes'),
    h('h2', { class: 'h3 rl-bar-name', id: 'rl-route-h' }, title, ' ', chipEl),
    h('nav', { class: 'rl-bar-steps', 'aria-label': 'Steps' }, [[1, 'When'], [2, 'Message'], [3, 'Send to']].map(([n, t]) =>
      h('button', { type: 'button', class: 'rl-bar-step', onclick: () => goStep(n) }, h('span', { class: 'rl-num' }, String(n)), t))),
    h('div', { class: 'admin-inline rl-bar-btns' }, buttons));
  const card = h('section', { class: 'card admin-card', 'aria-labelledby': 'rl-route-h' },
    phone ? h('div', { class: 'admin-inline' },
      h('div', { style: 'flex: 1 1 260px; min-width: 0' },
        h('div', { class: 'label' }, h('a', { class: 'link', href: sectionHref('routes') }, 'Routes'), ' / ', route ? route.name : 'New route'),
        h('h2', { class: 'h2', id: 'rl-route-h', style: 'margin-top: 4px' }, title, ' ', chipEl)),
      buttons) : null,
    err,
    name.el,
    sumRow,
    step(1, 'When',
      h('div', h('div', { class: 'field-label' }, 'Events'), evBox, ro ? null : h('div', { style: 'margin-top: 8px' }, addEv)),
      h('div', { class: 'admin-inline' }, h('span', 'Only when'), matchSel, h('span', 'of these are true')),
      condBox,
      ro ? null : h('div', h('button', { type: 'button', class: 'btn', onclick: () => { spec.conditions.push({ field: 'outcome', op: 'is', value: 'failure' }); drawConds(); preview(); } }, 'Add condition')),
      matchCount),
    step(2, 'Message', h('div', { class: 'rl-split' },
      h('div', { class: 'stack', style: '--gap: 12px' }, editBar, titleF.el, bodyF.el, inserts,
        ro ? null : h('div', h('button', { type: 'button', class: 'link link-btn', onclick: () => { titleF.input.value = ''; bodyF.input.value = ''; stash(); preview(); } }, 'Use the standard message'))),
      h('div', { class: 'stack', style: '--gap: 8px' }, h('div', { class: 'field-label' }, 'Preview'), previewBox)), richCard),
    step(3, 'Send to', destBox, h('div', { class: 'admin-pair' }, imp.el, limit), h('div', { class: 'admin-pair' }, quietBox, collectBox)),
    route ? h('div', { class: 'rl-step' }, ro ? null : h('div', h('button', { type: 'button', class: 'btn btn-danger', onclick: remove }, 'Remove route')),
      h('div', { class: 'label' }, `Last 7 days: ${fmt(route.week.sent)} sent${route.week.failed ? `, ${fmt(route.week.failed)} failed` : ''}${route.week.waiting ? `, ${fmt(route.week.waiting)} waiting` : ''}.`)) : null);
  fold(1, folded[1]); fold(3, folded[3]);
  unfoldAll = () => { if (folded[1]) fold(1, false); if (folded[3]) fold(3, false); };
  preview();
  return phone ? card : h('div', { class: 'rl-focus stack', style: '--gap: 16px' }, bar, card);
}

/* ══ Destinations ══════════════════════════════════════════════ */
export function destinationsCard(S) {
  useCss();
  const box = h('div', { class: 'stack', style: '--gap: 20px' }, h('div', { class: 'card card-pad sub' }, 'Loading…'));
  const phone = S.phone, ro = !can('configure');
  let v = null;
  async function load() {
    try { v = await api.get('/api/admin/relay/destinations'); } catch (err) { if (!quiet(err)) setChildren(box, message('error', `The destinations could not be read: ${err.message}`)); return; }
    draw();
  }
  const health = d => {
    if (!d.enabled) return ['Paused', ''];
    if (d.secretUnreadable) return ['Needs its secret again', 'bad'];
    const last = d.health?.last;
    if (last && last.status === 'failed') return ['Failing', 'bad'];
    if (last && last.status === 'retrying') return ['Retrying', 'warn'];
    if (!d.routes.length) return ['Not used', ''];
    return last ? ['Working', 'ok'] : ['Not sent yet', ''];
  };
  const note = d => {
    const last = d.health?.last, bits = [];
    if (d.secretUnreadable) return 'Its secret was saved with another encryption key. Edit it and enter it again.';
    if (last && (last.status === 'failed' || last.status === 'retrying')) bits.push(`${last.lastError || 'Failed'} at ${whenText(last.lastAttemptAt)}.`);
    if (d.health?.waiting) bits.push(`${fmt(d.health.waiting)} ${plural(d.health.waiting, 'message')} waiting.`);
    if (d.health?.held) bits.push(`${fmt(d.health.held)} held while paused.`);
    return bits.join(' ');
  };
  async function test(d, button) {
    await busy(button, 'Sending…', async () => {
      try { const r = await api.post(`/api/admin/relay/destinations/${d.id}/test`); toast(`Test sent to ${d.name} (${r.status ?? 'ok'}, ${r.ms ?? '?'} ms)`); }
      catch (err) { if (!quiet(err)) toast(err.message, { ms: 10000 }); }
      load();
    });
  }

  function draw() {
    if (v.off) return setChildren(box, offNote());
    const list = h('section', { class: 'card', 'aria-labelledby': 'rl-dest-h' },
      head('rl-dest-h', 'Destinations', 'Where routes send messages. Webhook addresses, tokens and header values are saved encrypted and never shown again.',
        ro ? null : h('button', { type: 'button', class: 'btn btn-primary', dataset: { act: 'add-destination' }, onclick: () => chooseType() }, 'Add destination')),
      !v.keyReady ? h('div', { style: `padding: ${pad(phone)}` }, message('warn', 'No encryption key is set up: only email destinations can be saved. See SETUP.md, "Encryption key for stored secrets".')) : null,
      v.destinations.length ? v.destinations.map(d => {
        const [word, tone] = health(d);
        return h('div', { class: 'admin-row', dataset: { destination: d.id }, style: 'flex-wrap: wrap' },
          h('div', { class: 'row-main', style: 'flex: 1 1 280px' },
            h('div', { style: 'font-weight: 500' }, `${d.typeLabel} · ${d.name}`),
            h('div', { class: 'label admin-wrap' }, [d.where, `${d.routes.length} ${plural(d.routes.length, 'route')}`, d.health?.sent7 ? `${fmt(d.health.sent7)} sent in 7 days` : null].filter(Boolean).join(' · ')),
            note(d) ? h('div', { class: ['label admin-wrap', tone === 'bad' && 'admin-bad'] }, note(d)) : null),
          chip(word, tone),
          ro ? null : h('span', { class: 'admin-inline' },
            h('button', { type: 'button', class: ['btn', phone && 'btn-touch'], onclick: e => test(d, e.currentTarget) }, 'Send test'),
            h('button', { type: 'button', class: ['btn', phone && 'btn-touch'], onclick: () => editor(d.type, d) }, 'Edit')));
      }) : h('div', { class: 'sub', style: `padding: ${pad(phone)}` }, 'No destinations yet.'));

    const hosts = field({ label: 'Destinations on your network', value: (v.privateHosts || []).join(', '), placeholder: 'ntfy.lan, 10.0.0.20', disabled: ro, touch: phone, autocomplete: 'off',
      help: 'Messages to this server or the local network are refused unless the host is listed here, for example a self-hosted ntfy. Host names or addresses, separated by commas.' });
    const every = h('section', { class: 'card admin-card', 'aria-labelledby': 'rl-every-h' },
      h('h2', { class: 'h2', id: 'rl-every-h' }, 'Every message'),
      h('div', { class: 'rl-kv' },
        h('span', 'Links to MDMLens'), h('span', v.dashboardUrl || h('span', { class: 'sub' }, 'Not set: messages carry no "Open in MDMLens" link.'), ' ', h('a', { class: 'link', href: sectionHref('alerts') }, 'Change')),
        h('span', 'Time zone'), h('span', v.timeZone || '', ' ', h('a', { class: 'link', href: sectionHref('alerts') }, 'Change')),
        h('span', 'Email'), h('span', v.smtpReady ? 'Sent through the mail server set up in Alert delivery' : h('span', 'No mail server yet: ', h('a', { class: 'link', href: sectionHref('alerts') }, 'set one up in Alert delivery')))),
      h('div', { class: 'admin-inline', style: 'align-items: flex-end' }, h('div', { style: 'flex: 1 1 320px' }, hosts.el),
        ro ? null : h('button', { type: 'button', class: 'btn', onclick: e => busy(e.currentTarget, 'Saving…', async () => {
          try { await api.put('/api/admin/relay', { privateHosts: hosts.input.value }); toast('Saved'); load(); } catch (err) { if (!quiet(err)) toast(err.message); }
        }) }, 'Save')));
    setChildren(box, list, every);
  }

  function chooseType() {
    modal({
      title: 'Add a destination', sub: 'Each kind comes with a message layout you can change in any route.', width: 560,
      body: close => h('div', { class: 'rl-types' }, Object.entries(v.types).map(([k, t]) => h('button', { type: 'button', class: 'btn rl-type', dataset: { type: k },
        disabled: t.secret && !v.keyReady, onclick: () => { close(); editor(k, null); } },
      h('span', { style: 'font-weight: 600' }, t.label), h('span', { class: 'label' }, t.secret && !v.keyReady ? 'Needs the encryption key' : t.hint)))),
    });
  }

  function editor(type, d) {
    const t = v.types[type];
    const kept = d ? 'Saved. Leave empty to keep it.' : null;
    const name = field({ label: 'Name', value: d ? d.name : '', maxlength: 80, placeholder: { email: 'IT team', slack: '#mac-alerts', teams: 'IT Ops', discord: '#alerts', ntfy: 'On-call phones', pushover: 'On-call phones', pagerduty: 'Mac on-call', http: 'Help desk tickets' }[type], touch: phone });
    const parts = [name];
    const F = {};
    if (type === 'email') {
      F.to = field({ label: 'Send to', value: d ? (d.settings.to || []).join(', ') : '', placeholder: 'it-team@example.org', touch: phone, help: 'Email addresses, separated by commas. Sent through the mail server in Alert delivery.' });
    } else if (type === 'slack' || type === 'teams' || type === 'discord') {
      F.url = field({ label: 'Webhook address', type: 'password', autocomplete: 'off', placeholder: d ? '••••••••' : 'https://…', touch: phone, mono: true,
        help: kept || { slack: 'In Slack: Apps › Incoming Webhooks › Add to a channel.', teams: 'In Teams: Workflows › "Send webhook alerts to a channel".', discord: 'In Discord: channel settings › Integrations › Webhooks.' }[type] });
      if (type === 'slack') F.mention = checkbox('Add @here to high-importance messages', { checked: d ? d.settings.mention !== false : true });
    } else if (type === 'ntfy') {
      F.server = field({ label: 'Server', value: d ? d.settings.server : 'https://ntfy.sh', touch: phone, mono: true, help: 'Your own ntfy server, or https://ntfy.sh. A server on your network must be listed under "Destinations on your network".' });
      F.topic = field({ label: 'Topic', value: d ? d.settings.topic : '', placeholder: 'mdm-oncall', touch: phone, mono: true });
      F.token = field({ label: 'Access token', type: 'password', autocomplete: 'off', placeholder: d && d.hasToken ? '••••••••' : 'Optional', touch: phone, mono: true,
        help: d && d.hasToken ? kept : 'Needed when the topic is protected (tk_…).' });
      if (d && d.hasToken) F.clearToken = checkbox('Remove the saved token');
    } else if (type === 'http') {
      F.url = field({ label: 'Address', type: 'password', autocomplete: 'off', placeholder: d ? '••••••••' : 'https://helpdesk.example.org/api/tickets', touch: phone, mono: true,
        help: kept || 'MDMLens POSTs JSON: { title, body, importance, links, event }.' });
      F.headerName = field({ label: 'Header name', value: d ? d.headerName : '', placeholder: 'Optional, e.g. Authorization', touch: phone, mono: true });
      F.headerValue = field({ label: 'Header value', type: 'password', autocomplete: 'off', placeholder: d && d.headerName ? '••••••••' : '', touch: phone, mono: true, help: d && d.headerName ? kept : null });
      F.body = field({ label: 'JSON body', tag: 'textarea', rows: 5, mono: true, maxlength: 4000, placeholder: '{"text": {{ title | json }}, "details": {{ body | json }}}', touch: phone,
        help: h('span', 'Optional: your own body, in Liquid. Use ', h('span', { class: 'mono' }, '| json'), ' for text: title, body, importance, links, event, org. Empty sends the standard body.') });
      F.body.input.value = d?.settings?.body || '';
    } else if (type === 'pushover') {
      F.token = field({ label: 'Application API token', type: 'password', autocomplete: 'off', placeholder: d ? '••••••••' : '', touch: phone, mono: true,
        help: kept || 'pushover.net › Your Applications › Create an Application (name it MDMLens).' });
      F.user = field({ label: 'User or group key', type: 'password', autocomplete: 'off', placeholder: d ? '••••••••' : '', touch: phone, mono: true,
        help: kept || 'On your pushover.net dashboard; a group key sends to everyone in the group.' });
      F.device = field({ label: 'Devices', value: d?.settings?.device || '', placeholder: 'Optional: every device', touch: phone, mono: true, help: 'Device names, separated by commas.' });
    } else if (type === 'pagerduty') {
      F.routingKey = field({ label: 'Integration key', type: 'password', autocomplete: 'off', placeholder: d ? '••••••••' : '', touch: phone, mono: true,
        help: kept || 'In PagerDuty: the service › Integrations › Add › Events API v2 › Integration Key. High importance is severity critical, normal is warning.' });
      F.region = field({ label: 'PagerDuty region', tag: 'select', touch: phone,
        children: [['us', 'US (events.pagerduty.com)'], ['eu', 'EU (events.eu.pagerduty.com)']].map(([k, t]) => h('option', { value: k, selected: (d?.settings?.region || 'us') === k }, t)) });
    }
    const err = h('div', { class: 'admin-slot' });
    const read = () => {
      const b = { name: name.input.value };
      if (F.to) b.to = F.to.input.value;
      if (F.url && F.url.input.value) b.url = F.url.input.value;
      if (F.mention) b.mention = F.mention.input.checked;
      if (F.server) { b.server = F.server.input.value; b.topic = F.topic.input.value; if (F.token.input.value) b.token = F.token.input.value; if (F.clearToken?.input.checked) b.token = null; }
      if (F.headerName) { b.headerName = F.headerName.input.value; if (F.headerValue.input.value) b.headerValue = F.headerValue.input.value; b.body = F.body.input.value; }
      if (type === 'pushover') { if (F.token.input.value) b.token = F.token.input.value; if (F.user.input.value) b.user = F.user.input.value; b.device = F.device.input.value; }
      if (type === 'pagerduty') { if (F.routingKey.input.value) b.routingKey = F.routingKey.input.value; b.region = F.region.input.value; }
      if (!d) b.type = type;
      return b;
    };
    const dlg = modal({
      title: d ? `Edit ${t.label} destination` : `Add ${t.label}`, width: 560,
      body: h('div', { class: 'stack', style: '--gap: 14px' }, err, parts.map(p => p.el), Object.values(F).map(p => p.el),
        d ? h('div', { class: 'admin-sec' }, h('div', h('div', { style: 'font-weight: 500' }, d.enabled ? 'Pause' : 'Paused'),
          h('div', { class: 'label' }, d.enabled ? 'Messages for it wait (held) until it is turned on again.' : 'Its held messages go when it is turned on.')),
        h('button', { type: 'button', class: 'btn', onclick: async ev => busy(ev.currentTarget, '…', async () => {
          try { v = await api.put(`/api/admin/relay/destinations/${d.id}`, { enabled: !d.enabled }); toast(d.enabled ? 'Paused' : 'Turned on'); dlg.close(); draw(); } catch (e) { if (!quiet(e)) setChildren(err, message('error', e.message)); }
        }) }, d.enabled ? 'Pause' : 'Turn on')) : null,
        d ? h('div', { class: 'admin-sec' }, h('div', h('div', { style: 'font-weight: 500' }, 'Remove'), h('div', { class: 'label' }, `Routes that use it stop sending there${d.routes.length ? ` (${d.routes.map(r => r.name).join(', ')})` : ''}. Messages waiting for it are cancelled.`)),
          h('button', { type: 'button', class: 'btn btn-danger', onclick: async () => {
            if (!await confirmDialog({ title: `Remove "${d.name}"?`, danger: true, confirm: 'Remove destination', text: 'This cannot be undone. Its saved secret is deleted.' })) return;
            try { v = await api.del(`/api/admin/relay/destinations/${d.id}`); toast('Destination removed'); dlg.close(); draw(); } catch (e) { if (!quiet(e)) setChildren(err, message('error', e.message)); }
          } }, 'Remove')) : null),
      actions: close => [
        h('button', { type: 'button', class: 'btn', onclick: () => close() }, 'Cancel'),
        h('button', { type: 'button', class: 'btn btn-primary', dataset: { act: 'save-destination' }, onclick: ev => busy(ev.currentTarget, 'Saving…', async () => {
          try {
            v = d ? await api.put(`/api/admin/relay/destinations/${d.id}`, read()) : await api.post('/api/admin/relay/destinations', read());
            toast(d ? 'Destination saved' : 'Destination added. Send a test to check it.');
            close(); draw();
          } catch (e) { if (!quiet(e)) setChildren(err, message('error', e.message)); }
        }) }, d ? 'Save' : 'Add destination'),
      ],
    });
  }

  load();
  return box;
}

/* ══ A device page's "Recent Jamf events" ═════════════════════ */
/** A card for computer.js / mobile-device.js; nothing while the relay is off or has no events for it. */
export function deviceEventsCard(kind, id, { phone } = {}) {
  const slot = h('div', { style: 'display: contents' });
  (async () => {
    let r;
    try { r = await api.get(`/api/relay/device-events?kind=${kind}&id=${encodeURIComponent(id)}`); } catch { return; }
    if (!r.on && !r.total) return;
    const link = e => (can('readSettings') ? sectionHref('events', `event=${encodeURIComponent(e.publicId)}`) : null);
    setChildren(slot, h('section', { class: 'card', 'aria-labelledby': 'h-jamf-events', dataset: { part: 'jamf-events' } },
      h('div', { style: phone ? 'padding: 16px 16px 10px' : 'padding: 18px 20px 6px' }, h('h2', { class: 'h2', id: 'h-jamf-events' }, 'Recent Jamf events'),
        h('div', { class: 'label', style: 'margin-top: 2px' }, r.total ? `${fmt(r.total)} in the event log` : 'Webhooks from Jamf Pro about this device appear here.')),
      r.rows.length ? r.rows.map(e => h(link(e) ? 'a' : 'div', { class: link(e) ? 'detail-rowlink' : 'row', href: link(e) },
        h('div', { class: 'row-main' }, h('div', { style: 'font-weight: 500' }, label(e.type, e.outcome)), h('div', { class: 'label' }, whenText(e.receivedAt))),
        e.outcome === 'failure' ? chip('Failed', 'bad') : e.outcome === 'success' ? chip('Succeeded', 'ok') : null))
        : h('div', { class: 'row sub' }, 'None yet.')));
  })();
  return slot;
}

