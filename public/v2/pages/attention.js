/* Needs attention (#/attention): every alert for the picked site.

   A tile per area (Security, Compliance, Management, Apps and storage, Jamf Pro,
   and Jamf webhooks when messages failed) narrows the list to that area; the
   pills pick open, critical, warnings, acknowledged, or dismissed and turned off.
   The alerts are grouped by area, each with its actions menu. Home shows the
   counts and the three most urgent; the menu shows how many are open. */
import { h, emptyState } from '../ui.js';
import { can, state } from '../state.js';
import { settings, scope } from '../data.js';
import { fmt, plural } from '../format.js';
import { AREAS, loadAttention, attentionState, alertRow, hiddenRow } from './attention-common.js';

export default { render };

const SHOWS = [['open', 'Open'], ['bad', 'Critical'], ['warn', 'Warnings'], ['acked', 'Acknowledged'], ['hidden', 'Dismissed or off']];

async function render(ctx) {
  if (!settings.configured()) {
    ctx.setHeader({ sub: '', refresh: false, actions: null });
    return emptyState({
      title: 'No fleet data yet',
      text: 'MDMLens is not connected to Jamf Pro. An administrator can add the connection in Settings.',
      action: can('readSettings') ? { label: 'Open Settings', href: '#/settings/jamf', primary: true } : null,
    });
  }
  const data = await loadAttention();
  const ui = ctx.keep;
  if (!ui.show) Object.assign(ui, { show: 'open', area: null });
  const phone = ctx.bp === 'phone', desktop = ctx.bp === 'desktop', site = state.site;
  const st = attentionState(data, site);
  const open = [...st.live, ...st.acked], hidden = [...st.dismissed, ...st.disabled];
  const onDone = () => ctx.rerender();

  const seenDays = settings.attentionSeenDays();
  ctx.setHeader({ sub: [scope.name(site, data.f.sites), seenDays ? `counting devices seen in the last ${fmt(seenDays)} days` : null].filter(Boolean).join(' · '), refresh: true, actions: null });

  // ── A tile per area: how many open alerts, and whether any is critical. Pressing one narrows the list to it.
  const areas = AREAS.filter(a => a !== 'Jamf webhooks' || open.some(x => x.area === a));
  if (ui.area && !areas.includes(ui.area)) ui.area = null;
  const tiles = h('div', { class: 'attn-tiles', role: 'group', 'aria-label': 'Areas' }, areas.map(area => {
    const items = open.filter(a => a.area === area), bad = items.filter(a => a.tone === 'bad' && !a.mark).length;
    const pressed = ui.area === area;
    return h('button', { type: 'button', class: 'attn-tile', 'aria-pressed': String(pressed), disabled: !items.length && !pressed, dataset: { area },
      onclick: () => { ui.area = pressed ? null : area; if (ui.show === 'hidden') ui.show = 'open'; ctx.rerender(); } },
      h('span', { class: 'label' }, area),
      h('span', { class: 'attn-tile-n' }, items.length ? `${fmt(items.length)} ${plural(items.length, 'alert')}` : 'Clear'),
      h('span', { class: 'attn-tile-sub' }, items.length ? [h('span', { class: ['attn-dot', bad ? 'bad' : 'warn'], 'aria-hidden': 'true' }), bad ? `${fmt(bad)} critical` : 'No critical'] : 'Nothing open'));
  }));

  // ── Which alerts: open (new and acknowledged), one level, acknowledged only, or the hidden ones.
  const pick = {
    open, bad: open.filter(a => a.tone === 'bad'), warn: open.filter(a => a.tone !== 'bad'), acked: st.acked, hidden,
  };
  const pills = h('div', { class: 'pills attn-pills', role: 'group', 'aria-label': 'Show' }, SHOWS.map(([id, label]) =>
    h('button', { type: 'button', class: ['pill', !desktop && 'pill-touch'], 'aria-pressed': String(ui.show === id), dataset: { show: id },
      onclick: () => { ui.show = id; ctx.rerender(); } }, label, h('span', { class: 'attn-pill-n' }, fmt(pick[id].length)))));

  const shown = pick[ui.show].filter(a => !ui.area || a.area === ui.area);
  const draw = a => (ui.show === 'hidden' ? hiddenRow(a, { phone, onDone }) : alertRow(a, { phone, desktop, onDone }));
  const groups = AREAS.map(area => [area, shown.filter(a => a.area === area)]).filter(([, items]) => items.length).map(([area, items]) =>
    h('section', { class: 'card attn-group', 'aria-labelledby': `attn-g-${area.replace(/\W+/g, '-')}`, dataset: { area } },
      h('div', { class: 'card-head' }, h('h2', { class: 'h2', id: `attn-g-${area.replace(/\W+/g, '-')}`, style: 'flex-grow: 1' }, area),
        h('span', { class: 'label' }, `${fmt(items.length)} ${plural(items.length, 'alert')}`)),
      items.map(draw)));

  const where = site === 'all' ? '' : ' at this site';
  const none = {
    open: `Nothing needs attention${where} right now.`, bad: `No critical alerts${where}.`, warn: `No warnings${where}.`,
    acked: 'No acknowledged alerts. Acknowledge one from its ⋯ menu to keep it listed, greyed out, until its count rises.',
    hidden: 'Nothing is dismissed or turned off.',
  }[ui.show];
  const empty = groups.length ? null : h('section', { class: 'card' }, h('div', { class: 'row attn-clear' },
    h('div', { style: 'font-weight: 500' }, ui.area ? `Nothing in ${ui.area}.` : none),
    ui.show === 'open' && !ui.area ? h('div', { class: 'sub' }, 'Every device is managed, checking in and within the rules you set.') : null));

  return h('div', { class: 'stack attention', dataset: { page: 'attention' } },
    tiles,
    pills,
    seenDays && can('readSettings') ? h('div', { class: 'label' }, `Devices not seen in the last ${fmt(seenDays)} days are left out. `, h('a', { class: 'link', href: '#/settings/organization' }, 'Change')) : null,
    groups, empty);
}
