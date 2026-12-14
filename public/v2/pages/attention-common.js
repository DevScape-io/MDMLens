/* Needs attention, shared by Home (a short card), its own page (#/attention)
   and the count beside it in the menu (shell.js).

   The alerts come from shared/fleet.js (the server sends notices about the same
   ones). Each has a fixed id so a decision about it (acknowledge, dismiss, turn
   off) is remembered per site; a mark holds while the count is no higher than
   when it was made. Messages for Jamf webhooks that failed in the last day are
   one more line, first, with no decisions of their own. */
import { h, chip, actionMenu, dotsIcon, toast, anchor } from '../ui.js';
import { fleet } from '../fleet.js';
import { state, can } from '../state.js';
import { loadFleet, loadAlerts, loadServices, setAlerts, settings, scope } from '../data.js';
import { api } from '../api.js';
import { fmt, count, relTime } from '../format.js';
import { href } from '../pages.js';

export const AREAS = [...fleet.ATTENTION_AREAS, 'Jamf webhooks'];

// A list that failed still lets the rest draw; a session that ended does not.
const soft = (promise, fallback) => promise.catch(err => {
  if (err && (err.signInRequired || err.mustChangePassword)) throw err;
  console.warn('[attention]', err && err.message);
  return fallback;
});

/** What Needs attention is drawn from: { f, decisions, services, relay }. */
export async function loadAttention() {
  const [f, decisions, services, relay] = await Promise.all([
    loadFleet(), soft(loadAlerts(), { marks: {}, disabled: [] }), soft(loadServices(), { checks: [] }),
    can('readSettings') && can('seeAlerts') ? soft(api.get('/api/admin/relay/summary'), null) : null,
  ]);
  return { f, decisions, services, relay };
}

/** The alerts for the picked site, sorted into
    { live, acked, dismissed, disabled }: live and acked are "open". */
export function attentionState({ f, decisions, services, relay }, site = state.site) {
  const C = scope.computers(f.computers), M = scope.mobile(f.mobile);
  const all = fleet.attentionAlerts({ computers: C, mobile: M, fleetMobile: f.mobile, fleetComputers: f.computers, targets: f.targets,
    staleDays: settings.staleDays(), seenDays: settings.attentionSeenDays(), trackedApps: settings.trackedApps(), requirements: settings.requirements(),
    services: (services || {}).checks, fmt })
    .map(a => ({ ...a, href: a.list.id ? href(a.list.page, a.list.id, a.list.query || {}) : href(a.list.page, a.list.query || {}) }));
  const off = new Set((decisions || {}).disabled || []), marks = (decisions || {}).marks || {};
  const live = [], acked = [], dismissed = [], disabled = [];
  for (const a of all) {
    if (off.has(a.id)) { disabled.push(a); continue; }
    if (!a.n) continue;
    const m = marks[`${a.id}|${site}`];
    a.mark = m && a.n <= m.count ? m : null;
    (!a.mark ? live : a.mark.status === 'ack' ? acked : dismissed).push(a);
  }
  if (relay && relay.failed24h) {
    live.unshift({ id: 'relay', relay: true, area: 'Jamf webhooks', tone: 'bad', n: relay.failed24h, noun: 'webhook message',
      title: `${count(relay.failed24h, 'webhook message')} could not be sent`, note: `In the last 24 hours, to ${count(relay.destinations, 'destination')} · see the event log`,
      href: '#/settings/events?status=problems' });
  }
  // Critical first, then warnings; fleet.js's order (most urgent first) within each.
  const byTone = list => [...list.filter(a => a.tone === 'bad'), ...list.filter(a => a.tone !== 'bad')];
  return { live: byTone(live), acked: byTone(acked), dismissed, disabled };
}

/** How many alerts are open and not acknowledged: the count beside Needs attention in the menu. */
export async function openCount() {
  if (!settings.configured() || !can('seeAlerts') || !can('viewDevices')) return 0;
  return attentionState(await loadAttention()).live.length;
}

/** Acknowledge, dismiss, turn off, turn on or reopen one alert; then onDone(). */
export async function alertAction(a, action, { site = state.site, undo, onDone } = {}) {
  try {
    const data = await api.post('/api/admin/alerts', { id: a.id, action, site, count: a.n });
    setAlerts(data);
    const said = { ack: 'Alert acknowledged', dismiss: 'Alert dismissed', disable: 'Alert turned off for everyone', enable: 'Alert turned on', clear: 'Alert reopened' }[action];
    toast(said, undo ? { action: { label: 'Undo', onClick: () => alertAction(a, undo, { site, onDone }) } } : {});
  } catch (err) {
    if (err.signInRequired) return;
    toast(`That change was not saved: ${err.message}`);
  }
  onDone?.();
}

const level = a => (a.tone === 'bad' ? 'Critical' : 'Warning');

function menuFor(a, button, opts) {
  const configure = can('configure');
  return actionMenu(button, {
    title: a.title, sub: `${a.mark ? 'Acknowledged' : level(a)} · ${a.note}`,
    items: [
      { label: `Open the list of ${count(a.n, a.noun, a.nouns)}`, href: a.href },
      'divider',
      a.mark ? { label: 'Remove acknowledgement', hint: 'List it as open again', onSelect: () => alertAction(a, 'clear', opts) }
        : { label: 'Acknowledge', hint: 'Keep it listed, greyed out, until the count rises', onSelect: () => alertAction(a, 'ack', { ...opts, undo: 'clear' }) },
      { label: 'Dismiss', hint: `Hide it until the count rises above ${fmt(a.n)}`, onSelect: () => alertAction(a, 'dismiss', { ...opts, undo: 'clear' }) },
      configure ? 'divider' : null,
      configure ? { label: 'Turn this alert off', hint: `Stop checking for ${a.kind}, for everyone`, onSelect: () => alertAction(a, 'disable', { ...opts, undo: 'enable' }) } : null,
    ],
  });
}

/** One alert in full: title (to its list), note, level and the actions menu. */
export function alertRow(a, { phone, desktop, onDone } = {}) {
  const word = a.relay ? 'Failed' : a.mark ? 'Acknowledged' : level(a);
  const note = a.mark ? `Acknowledged ${relTime(a.mark.at)} · ${a.note}` : a.note;
  const btn = can('actOnAlerts') && !a.relay ? h('button', { type: 'button', class: ['btn btn-icon', !desktop && 'btn-touch'], 'aria-label': `Actions for: ${a.title}`, 'aria-haspopup': 'true', 'aria-expanded': 'false',
    onclick: e => menuFor(a, e.currentTarget, { onDone }) }, dotsIcon()) : null;
  return h('div', { class: ['row attn-row', a.mark && 'is-acked'], dataset: { alert: a.id } },
    h('div', { class: 'row-main' },
      h('a', { class: 'link attn-link', href: a.href }, a.title),
      h('div', { class: 'label' }, phone ? `${word} · ${note}` : note)),
    phone ? null : chip(word, a.mark ? '' : a.tone),
    btn ? anchor(btn) : null);
}

/** One alert on one line, for Home: a dot for its level, the title, its area. */
export function alertLine(a) {
  return h('a', { class: ['row attn-line', a.mark && 'is-acked'], href: a.href, dataset: { alert: a.id } },
    h('span', { class: ['attn-dot', a.tone === 'bad' ? 'bad' : 'warn'], 'aria-hidden': 'true' }),
    h('span', { class: 'attn-line-title' }, h('span', { class: 'sr-only' }, `${level(a)}: `), a.title),
    h('span', { class: 'label attn-line-area' }, a.area));
}

/** A dismissed or turned-off alert, with the button that brings it back. */
export function hiddenRow(a, { phone, onDone } = {}) {
  const dismissed = !!a.mark;
  const note = dismissed ? `Dismissed ${relTime(a.mark.at)} · returns if the count rises above ${fmt(a.mark.count)}` : `Turned off · not checked for anyone${a.n ? ` · ${fmt(a.n)} now` : ''}`;
  const allowed = dismissed ? can('actOnAlerts') : can('configure');
  return h('div', { class: 'row attn-hidden', dataset: { alert: a.id } },
    h('div', { class: 'row-main' }, h('span', { style: 'font-weight: 500' }, a.n && dismissed ? a.title : a.name), h('div', { class: 'label' }, note)),
    allowed ? h('button', { type: 'button', class: ['btn', phone && 'btn-touch'], onclick: () => alertAction(a, dismissed ? 'clear' : 'enable', { onDone }) }, dismissed ? 'Restore' : 'Turn on') : null);
}
