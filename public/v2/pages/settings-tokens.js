/* Admin settings → API tokens (Owners only: can('configure')).

   A token lets another tool (Power BI, Grafana, a script) read MDMLens's
   figures with "Authorization: Bearer mdml_…" on GET /api/read/…, without an
   account: statistics only, or statistics and the device lists. Made with
   POST /api/admin/api-tokens, which answers with the secret — the only time it
   is sent; the server keeps only its hash. Listed with GET /api/admin/api-tokens,
   revoked with DELETE /api/admin/api-tokens/:id. */
import { h, chip, busy, toast, message, modal, confirmDialog, setChildren } from '../ui.js';
import { api } from '../api.js';
import { fmt, fmtDay, plural } from '../format.js';
import { scope } from '../data.js';
import { field, checkbox, whenText, sitesText, copyButton } from './admin-common.js';

const EXPIRY = [[30, '30 days'], [90, '90 days'], [365, '1 year'], ['never', 'Never']];
const SCOPE_WORD = { stats: 'Statistics only', devices: 'Statistics and device lists' };
const quiet = err => err && (err.signInRequired || err.mustChangePassword);

export function apiTokensCard(S) {
  const phone = S.phone;
  const slot = h('div', { class: 'admin-slot' });
  const list = h('div');
  let links = null;      // the tokens

  async function load() {
    try { links = (await api.get('/api/admin/api-tokens')).tokens; setChildren(slot, null); } catch (err) {
      if (quiet(err)) return;
      setChildren(slot, message('error', `The tokens could not be read: ${err.message}`));
      links = links || [];
    }
    draw();
  }
  const until = l => (l.expired ? chip('Expired', 'warn') : l.expiresAt ? `Works until ${fmtDay(l.expiresAt)}` : 'No end date');
  const opened = l => (l.uses ? `Used ${fmt(l.uses)} ${plural(l.uses, 'time')} · last ${whenText(l.lastUsedAt)}` : 'Not used yet');
  const where = l => sitesText(l.sites, S.names);

  async function revoke(l) {
    const yes = await confirmDialog({ title: `Revoke "${l.name}"?`, danger: true, confirm: 'Revoke token',
      text: 'The token stops working at once, for every tool that uses it. This cannot be undone: make a new token if the tool still needs one.' });
    if (!yes) return;
    try { await api.del(`/api/admin/api-tokens/${encodeURIComponent(l.id)}`); } catch (err) {
      if (quiet(err)) return;
      setChildren(slot, message('error', `Not revoked: ${err.message}`));
      return;
    }
    toast(`Revoked "${l.name}"`);
    load();
  }

  function draw() {
    if (links === null) return setChildren(list, h('div', { class: 'sub', style: `padding: 0 ${phone ? 16 : 24}px 16px` }, 'Loading…'));
    if (!links.length) return setChildren(list, h('div', { class: 'sub', style: `padding: 0 ${phone ? 16 : 24}px 16px` }, 'No API tokens yet.'));
    const revokeBtn = l => h('button', { type: 'button', class: ['btn btn-danger', phone && 'btn-touch'], 'aria-label': `Revoke ${l.name}`, dataset: { revoke: l.id }, onclick: () => revoke(l) }, 'Revoke');
    if (phone) {
      return setChildren(list, links.map(l => h('div', { class: 'admin-row', dataset: { link: l.id } },
        h('div', { class: 'row-main admin-wrap' }, h('div', { style: 'font-weight: 500' }, l.name),
          h('div', { class: 'label' }, [SCOPE_WORD[l.scope], ' · ', where(l), ' · ', until(l)]), h('div', { class: 'label' }, opened(l))),
        revokeBtn(l))));
    }
    setChildren(list, h('div', { class: 'scroll-x' }, h('table', { class: ['tbl', S.tablet && 'tight'], id: 'api-tokens' },
      h('thead', h('tr', h('th', { scope: 'col', class: 'admin-first' }, 'Name'), h('th', { scope: 'col' }, 'Reads'), h('th', { scope: 'col' }, 'Sites'), h('th', { scope: 'col' }, 'Works until'),
        h('th', { scope: 'col' }, 'Used'), h('th', h('span', { class: 'sr-only' }, 'Actions')))),
      h('tbody', links.map(l => h('tr', { dataset: { link: l.id } },
        h('td', { class: 'admin-first admin-wrap', style: 'font-weight: 500' }, l.name, h('div', { class: 'label', style: 'font-weight: 400' }, `Made ${fmtDay(l.createdAt)}${l.createdBy ? ` by ${l.createdBy}` : ''}`)),
        h('td', SCOPE_WORD[l.scope]),
        h('td', where(l)),
        h('td', until(l)),
        h('td', opened(l)),
        h('td', { class: 'r admin-last' }, revokeBtn(l))))))));
  }

  // The new token: name, what it reads, sites, how long it works. The secret comes back once and is shown once.
  async function make() {
    const name = field({ label: 'Name', placeholder: 'For example: Power BI', maxlength: 80, autocomplete: 'off', touch: phone, id: 'token-name',
      help: 'So you know later which tool uses it.' });
    const reads = field({ label: 'It may read', tag: 'select', touch: phone, id: 'token-scope',
      help: 'Statistics: counts, shares, trends and alerts, never a device. Device lists add every computer and mobile device with names, serial numbers and users.',
      children: Object.entries(SCOPE_WORD).map(([v, t]) => h('option', { value: v }, t)) });
    const keys = Object.keys(S.names).concat(S.fleet ? scope.keys(S.fleet.computers, S.fleet.mobile, S.names) : []);
    const siteKeys = [...new Set(keys)].sort((a, b) => scope.name(a, S.names).localeCompare(scope.name(b, S.names)));
    const picked = new Set();
    const all = checkbox('All sites', { checked: true });
    const boxes = siteKeys.map(k => ({ k, ...checkbox(scope.name(k, S.names), { value: k }) }));
    const sync = () => { all.input.checked = !picked.size; boxes.forEach(b => { b.input.checked = picked.has(b.k); }); };
    all.input.addEventListener('change', () => { picked.clear(); sync(); });
    boxes.forEach(b => b.input.addEventListener('change', () => { if (b.input.checked) picked.add(b.k); else picked.delete(b.k); sync(); }));
    const sites = h('fieldset', { class: 'admin-sites-set' }, h('legend', { class: 'field-label' }, 'Sites it reads'),
      h('div', { class: 'admin-sites' }, all.el, boxes.map(b => b.el)),
      h('div', { class: 'field-help' }, 'Only devices at these sites are counted or listed.'));
    const expiry = field({ label: 'Stops working after', tag: 'select', touch: phone, id: 'token-expiry',
      children: EXPIRY.map(([v, t]) => h('option', { value: String(v), selected: v === 365 }, t)) });
    expiry.input.value = '365';
    const err = h('div', { class: 'admin-slot' });
    const made = await modal({ title: 'Make an API token', width: 520,
      sub: 'Whoever holds the token can read what you allow here, without signing in. It can never change anything, in MDMLens or in Jamf Pro.',
      body: [err, name.el, reads.el, sites, expiry.el],
      actions: close => {
        const go = async () => {
          setChildren(err, null);
          const days = expiry.input.value === 'never' ? null : Number(expiry.input.value);
          try { close(await api.post('/api/admin/api-tokens', { name: name.input.value, scope: reads.input.value, sites: picked.size ? [...picked] : null, days })); } catch (e) {
            if (quiet(e)) return;
            setChildren(err, message('error', e.message));
            name.input.focus();
          }
        };
        return [h('button', { type: 'button', class: 'btn', onclick: () => close() }, 'Cancel'),
          h('button', { type: 'button', class: 'btn btn-primary', id: 'token-create', onclick: e => busy(e.currentTarget, 'Making…', go) }, 'Make token')];
      } }).closed;
    if (!made || !made.secret) return;
    load();
    const t = made.token;
    const input = h('input', { id: 'token-secret', class: 'field mono', type: 'text', readonly: true, value: made.secret, style: 'flex: 1 1 220px; width: auto; min-width: 0', onfocus: e => e.target.select() });
    const example = `curl -H "Authorization: Bearer ${made.secret}" ${location.origin}/api/read/summary`;
    const routes = ['summary', 'history?days=90', 'alerts', ...(t.scope === 'devices' ? ['computers', 'mobile-devices'] : [])];
    await modal({ title: `Token made: ${t.name}`, width: 600,
      body: [h('div', { class: 'sub' }, `${SCOPE_WORD[t.scope]} · ${where(t)} · ${t.expiresAt ? `works until ${fmtDay(t.expiresAt)}` : 'no end date'}.`),
        h('div', h('label', { class: 'field-label', for: 'token-secret' }, 'Token'),
          h('div', { style: 'display: flex; flex-wrap: wrap; gap: 8px' }, input, copyButton(made.secret, input)),
          h('div', { class: 'field-help' }, 'Copy it now: this is the only time it is shown. If it is lost, revoke it and make a new one. Keep it as secret as a password.')),
        h('div', h('div', { class: 'field-label' }, 'How to use it'),
          h('div', { class: 'sub' }, 'Send it in the Authorization header of a GET request to:'),
          h('div', { class: 'mono', style: 'overflow-wrap: anywhere; margin-top: 4px' }, routes.map(r => h('div', `${location.origin}/api/read/${r}`))),
          h('div', { class: 'field-help' }, 'For example: ', h('span', { class: 'mono', style: 'overflow-wrap: anywhere' }, example)))],
      actions: close => h('button', { type: 'button', class: 'btn btn-primary', id: 'token-done', onclick: () => close() }, 'Done') }).closed;
  }

  draw();
  load();
  return h('section', { class: 'card', 'aria-labelledby': 'tokens-h', id: 'tokens-card' },
    h('div', { class: 'admin-head' }, h('div', h('h2', { class: 'h2', id: 'tokens-h' }, 'API tokens'),
      h('div', { class: 'sub', style: 'margin-top: 2px' }, phone ? 'Read-only access for tools such as Power BI.'
        : 'Read-only access for another tool, such as Power BI, Grafana or a script: statistics only, or with the device lists. Revoke a token when the tool no longer needs it.')),
    h('button', { type: 'button', class: ['btn btn-primary', S.touch], id: 'token-make', style: phone ? 'flex: 1 1 100%' : null, onclick: make }, 'Make a token')),
    h('div', { style: `padding: 0 ${phone ? 16 : 24}px` }, slot),
    list);
}
