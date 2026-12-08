/* Your access history (#/profile/access): the signed-in account's own entries,
   from GET /api/me/access-history, with type and period filters and paging. */
import { h } from '../ui.js';
import { user } from '../state.js';
import { historyList, useAdminCss } from './admin-common.js';

export default { render };

async function render(ctx) {
  useAdminCss();
  const ui = ctx.keep, me = user() || {};
  const sig = `${ctx.bp}|${me.username}`;
  if (ui.node && ui.node.isConnected && ui.sig === sig) return null;
  ui.sig = sig;
  const phone = ctx.bp === 'phone';
  ctx.setHeader({ sub: '', refresh: false, actions: null });

  const list = historyList(ctx, { own: true });
  await list.ready;
  const intro = h('div', { class: 'sub' }, 'Everything the account ', h('span', { class: 'mono' }, me.username),
    phone ? ' has signed in to, opened or downloaded.' : ' has signed in to, opened, downloaded or changed in the last 400 days.',
    ' Only you, Owners, Administrators and Auditors can see this.');
  ui.node = h('div', { class: 'stack', style: phone ? '--gap: 14px' : null },
    h('div', h('a', { class: 'link', href: '#/profile' }, 'Profile'), h('div', { style: 'margin-top: 6px' }, intro)),
    list.el);
  return ui.node;
}
