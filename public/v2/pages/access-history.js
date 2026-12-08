/* Access history (#/access-history): every account's sign-ins, views,
   downloads, changes and refusals, from GET /api/admin/access-history.
   ?user=<username> opens it filtered to one account. Export CSV is offered
   only to accounts that can('exportLogs'); the file is the server's own
   (?format=csv) with the filters on screen. */
import { h, busy, toast, message, setChildren } from '../ui.js';
import { api } from '../api.js';
import { can } from '../state.js';
import { href } from '../pages.js';
import { historyList, historyQuery, useAdminCss } from './admin-common.js';

export default { render };

const SUB = 'Every sign-in, view, download and change, by account. Kept for 400 days. Entries cannot be edited or deleted.';

async function render(ctx) {
  useAdminCss();
  const ui = ctx.keep, asked = ctx.query.user || '';
  const sig = `${ctx.bp}|${can('exportLogs')}|${can('viewUsers')}`;
  // Drawn again for a reason that changes nothing here (site picker, Refresh, status): leave it be.
  if (ui.node && ui.node.isConnected && ui.sig === sig) {
    // Only the account in the address changed: the list on screen follows it (nothing is rebuilt under the person's hands).
    if (ui.asked !== asked) { ui.asked = asked; await ui.list.setUser(asked); }
    return null;
  }
  const phone = ctx.bp === 'phone';

  // The Account filter lists the accounts this person may see; an entry can
  // also belong to one they can't (or a deleted one), which ?user= still shows.
  let accounts = [];
  if (can('viewUsers')) {
    try { accounts = (await api.get('/api/admin/users')).users.map(u => ({ username: u.username, name: u.name })); } catch (err) {
      if (err.signInRequired || err.mustChangePassword) throw err;
    }
    if (!ctx.alive()) return null;
  }
  const errSlot = h('div', { class: 'admin-slot' });
  const list = historyList(ctx, { own: false, accounts, user: asked,
    // The address follows the Account filter, without drawing the page again.
    onFilters: f => {
      if (f.user === ui.asked) return;
      ui.asked = f.user;
      history.replaceState(null, '', location.pathname + location.search + href('access-history', f.user ? { user: f.user } : {}));
    } });
  ui.asked = asked; ui.sig = sig; ui.list = list;

  async function exportCsv() {
    setChildren(errSlot, null);
    try {
      const q = historyQuery(list.filters, { own: false, paging: false });
      const res = await api.get(`/api/admin/access-history?format=csv${q ? `&${q}` : ''}`, { raw: true });
      const blob = await res.blob();
      const name = /filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') || '')?.[1] || `MDMLens-access-history-${new Date().toISOString().slice(0, 10)}.csv`;
      const a = h('a', { href: URL.createObjectURL(blob), download: name });
      document.body.append(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      toast('Access history exported');
      list.reload();          // the export is itself an entry
    } catch (err) {
      if (err.signInRequired || err.mustChangePassword) return;
      setChildren(errSlot, message('error', err.message));
    }
  }
  const exportBtn = can('exportLogs')
    ? h('button', { type: 'button', class: ['btn', phone && 'btn-touch'], onclick: e => busy(e.currentTarget, 'Exporting…', exportCsv) }, phone ? 'Export' : 'Export CSV')
    : null;
  ctx.setHeader({ sub: phone ? 'Every sign-in, view, download and change, by account. Kept for 400 days.' : SUB, refresh: false, actions: phone ? null : exportBtn });

  await list.ready;
  const crumb = h('div', { class: 'label' }, h('a', { class: 'link', href: '#/settings' }, 'Admin settings'), ' / User accounts');
  ui.node = h('div', { class: 'stack', style: phone ? '--gap: 14px' : null }, crumb, errSlot,
    list.el, phone && exportBtn ? h('div', { style: 'display: flex' }, exportBtn) : null,
    phone ? h('div', { class: 'label' }, 'Entries cannot be edited or deleted.') : null);
  return ui.node;
}
