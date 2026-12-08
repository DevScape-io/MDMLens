/* Admin settings → Dashboard share links (Owners only: can('configure')).

   A share link opens the stats dashboard, and nothing else, without signing in:
   for a screen on a wall, or to send to someone once. Made with
   POST /api/admin/share-links, which answers with the link's address — the only
   time the secret part is sent; the server keeps only its hash. Listed with
   GET /api/admin/share-links, revoked with DELETE /api/admin/share-links/:id. */
import { h, chip, busy, toast, message, modal, confirmDialog, setChildren } from '../ui.js';
import { api } from '../api.js';
import { fmt, fmtDay, plural } from '../format.js';
import { scope } from '../data.js';
import { field, checkbox, whenText, sitesText, copyButton } from './admin-common.js';

const EXPIRY = [[7, '7 days'], [30, '30 days'], [90, '90 days'], [365, '1 year'], ['never', 'Never']];
const quiet = err => err && (err.signInRequired || err.mustChangePassword);

export function shareLinksCard(S) {
  const phone = S.phone;
  const slot = h('div', { class: 'admin-slot' });
  const list = h('div');
  let links = null;

  async function load() {
    try { links = (await api.get('/api/admin/share-links')).links; setChildren(slot, null); } catch (err) {
      if (quiet(err)) return;
      setChildren(slot, message('error', `The links could not be read: ${err.message}`));
      links = links || [];
    }
    draw();
  }
  const until = l => (l.expired ? chip('Expired', 'warn') : l.expiresAt ? `Works until ${fmtDay(l.expiresAt)}` : 'No end date');
  const opened = l => (l.opens ? `Opened ${fmt(l.opens)} ${plural(l.opens, 'time')} · last ${whenText(l.lastOpenedAt)}` : (l.lastOpenedAt ? `Last read ${whenText(l.lastOpenedAt)}` : 'Not opened yet'));
  const where = l => sitesText(l.sites, S.names);

  async function revoke(l) {
    const yes = await confirmDialog({ title: `Revoke "${l.name}"?`, danger: true, confirm: 'Revoke link',
      text: 'The link stops working at once, on every screen that has it open. This cannot be undone: to share again, make a new link.' });
    if (!yes) return;
    try { await api.del(`/api/admin/share-links/${encodeURIComponent(l.id)}`); } catch (err) {
      if (quiet(err)) return;
      setChildren(slot, message('error', `Not revoked: ${err.message}`));
      return;
    }
    toast(`Revoked "${l.name}"`);
    load();
  }

  function draw() {
    if (links === null) return setChildren(list, h('div', { class: 'sub', style: `padding: 0 ${phone ? 16 : 24}px 16px` }, 'Loading…'));
    if (!links.length) return setChildren(list, h('div', { class: 'sub', style: `padding: 0 ${phone ? 16 : 24}px 16px` }, 'No share links yet.'));
    const revokeBtn = l => h('button', { type: 'button', class: ['btn btn-danger', phone && 'btn-touch'], 'aria-label': `Revoke ${l.name}`, dataset: { revoke: l.id }, onclick: () => revoke(l) }, 'Revoke');
    if (phone) {
      return setChildren(list, links.map(l => h('div', { class: 'admin-row', dataset: { link: l.id } },
        h('div', { class: 'row-main admin-wrap' }, h('div', { style: 'font-weight: 500' }, l.name),
          h('div', { class: 'label' }, [where(l), ' · ', until(l)]), h('div', { class: 'label' }, opened(l))),
        revokeBtn(l))));
    }
    setChildren(list, h('div', { class: 'scroll-x' }, h('table', { class: ['tbl', S.tablet && 'tight'], id: 'share-links' },
      h('thead', h('tr', h('th', { scope: 'col', class: 'admin-first' }, 'Name'), h('th', { scope: 'col' }, 'Sites'), h('th', { scope: 'col' }, 'Works until'),
        h('th', { scope: 'col' }, 'Opened'), h('th', h('span', { class: 'sr-only' }, 'Actions')))),
      h('tbody', links.map(l => h('tr', { dataset: { link: l.id } },
        h('td', { class: 'admin-first admin-wrap', style: 'font-weight: 500' }, l.name, h('div', { class: 'label', style: 'font-weight: 400' }, `Made ${fmtDay(l.createdAt)}${l.createdBy ? ` by ${l.createdBy}` : ''}`)),
        h('td', where(l)),
        h('td', until(l)),
        h('td', opened(l)),
        h('td', { class: 'r admin-last' }, revokeBtn(l))))))));
  }

  // The new link: name, sites, how long it works. The address comes back once and is shown once.
  async function make() {
    const name = field({ label: 'Name', placeholder: 'For example: Lobby screen', maxlength: 80, autocomplete: 'off', touch: phone, id: 'share-name',
      help: 'So you know later where the link went.' });
    const keys = Object.keys(S.names).concat(S.fleet ? scope.keys(S.fleet.computers, S.fleet.mobile, S.names) : []);
    const siteKeys = [...new Set(keys)].sort((a, b) => scope.name(a, S.names).localeCompare(scope.name(b, S.names)));
    const picked = new Set();
    const all = checkbox('All sites', { checked: true });
    const boxes = siteKeys.map(k => ({ k, ...checkbox(scope.name(k, S.names), { value: k }) }));
    const sync = () => { all.input.checked = !picked.size; boxes.forEach(b => { b.input.checked = picked.has(b.k); }); };
    all.input.addEventListener('change', () => { picked.clear(); sync(); });
    boxes.forEach(b => b.input.addEventListener('change', () => { if (b.input.checked) picked.add(b.k); else picked.delete(b.k); sync(); }));
    const sites = h('fieldset', { class: 'admin-sites-set' }, h('legend', { class: 'field-label' }, 'Sites it shows'),
      h('div', { class: 'admin-sites' }, all.el, boxes.map(b => b.el)),
      h('div', { class: 'field-help' }, 'The dashboard counts only devices at these sites.'));
    const expiry = field({ label: 'Stops working after', tag: 'select', touch: phone, id: 'share-expiry',
      children: EXPIRY.map(([v, t]) => h('option', { value: String(v), selected: v === 90 }, t)) });
    expiry.input.value = '90';
    const err = h('div', { class: 'admin-slot' });
    const made = await modal({ title: 'Make a share link', width: 520,
      sub: 'Anyone who has the link sees the dashboard, with the layout everyone sees, without signing in. It never shows a device, a name or a serial number.',
      body: [err, name.el, sites, expiry.el],
      actions: close => {
        const go = async () => {
          setChildren(err, null);
          const days = expiry.input.value === 'never' ? null : Number(expiry.input.value);
          try { close(await api.post('/api/admin/share-links', { name: name.input.value, sites: picked.size ? [...picked] : null, days })); } catch (e) {
            if (quiet(e)) return;
            setChildren(err, message('error', e.message));
            name.input.focus();
          }
        };
        return [h('button', { type: 'button', class: 'btn', onclick: () => close() }, 'Cancel'),
          h('button', { type: 'button', class: 'btn btn-primary', id: 'share-create', onclick: e => busy(e.currentTarget, 'Making…', go) }, 'Make link')];
      } }).closed;
    if (!made || !made.path) return;
    load();
    const address = `${location.origin}${made.path}`;
    const input = h('input', { id: 'share-address', class: 'field mono', type: 'text', readonly: true, value: address, style: 'flex: 1 1 220px; width: auto; min-width: 0', onfocus: e => e.target.select() });
    await modal({ title: `Link made: ${made.link.name}`, width: 560,
      body: [h('div', { class: 'sub' }, `${where(made.link)} · ${made.link.expiresAt ? `works until ${fmtDay(made.link.expiresAt)}` : 'no end date'}.`),
        h('div', h('label', { class: 'field-label', for: 'share-address' }, 'Link'),
          h('div', { style: 'display: flex; flex-wrap: wrap; gap: 8px' }, input, copyButton(address, input)),
          h('div', { class: 'field-help' }, 'Copy it now: this is the only time it is shown. If it is lost, revoke it and make a new one.'))],
      actions: close => h('button', { type: 'button', class: 'btn btn-primary', id: 'share-done', onclick: () => close() }, 'Done') }).closed;
  }

  draw();
  load();
  return h('section', { class: 'card', 'aria-labelledby': 'share-h', id: 'share-card' },
    h('div', { class: 'admin-head' }, h('div', h('h2', { class: 'h2', id: 'share-h' }, 'Dashboard share links'),
      h('div', { class: 'sub', style: 'margin-top: 2px' }, phone ? 'The dashboard without signing in, for a wall screen or one person.'
        : 'A secret link shows the dashboard, and nothing else, without signing in: for a screen on a wall, or to send to someone. Revoke it when it is no longer needed.')),
    h('button', { type: 'button', class: ['btn btn-primary', S.touch], id: 'share-make', style: phone ? 'flex: 1 1 100%' : null, onclick: make }, 'Make a link')),
    h('div', { style: `padding: 0 ${phone ? 16 : 24}px` }, slot),
    list);
}
