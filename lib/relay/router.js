'use strict';

// Routes: which events matter, what the message says, and where it goes.
//
// A route's spec:
//   { events: ['ComputerPolicyFinished', …] or ['*'],
//     match: 'all' | 'any', conditions: [{ field, op, value }],
//     title, body,                         Liquid (lib/relay/template.js); empty = the default
//     layout: null | { facts, buttons, footer }        Slack and Teams, built (lib/relay/rich.js); null = the default
//     code: null | { slack?, teams? }                  Slack and Teams, written as Liquid JSON; empty = the layout
//     versions: { [destinationId]: { title, body, layout, code } }   a destination's own version of the
//                                         message, in place of the shared one above (specFor)
//     importance: 'normal' | 'high',
//     limit: null | { count, minutes, per: 'device' | 'route' },
//     quiet: null | { from: 'HH:MM', to: 'HH:MM' }   normal messages wait until `to` (time zone of Alert delivery)
//     collect: null | { minutes } }                   matches within the window go in one message per destination
//
// '*' is every Jamf event; MDMLens's own alerts (MDMLensAlert) are chosen by name.
//
//   cleanSpec(input, { eventTypes }) → spec, checked; throws a userError
//   matches(spec, event) → bool
//   specFor(spec, destinationId) → the spec with that destination's own version, if it has one
//   routeEvent(event, deps) → Promise<{ routes: n, deliveries: n, limited: n }>
//     Every enabled route that matches queues one message per enabled
//     destination. Each route sends its own message: there is no "stop here".

const template = require('./template');
const markup = require('../../public/shared/markup.js');
const rich = require('./rich');
const { wallParts, wallToUtc } = require('../notifications');

const FIELDS = {
  outcome:    { label: 'Result', get: e => e.outcome, values: ['success', 'failure', 'info'] },
  site:       { label: 'Device site (from MDMLens)', get: e => e.normalized?.known?.siteId ?? null },
  deviceKind: { label: 'Device kind', get: e => e.deviceKind, values: ['computer', 'mobile'] },
  compliance: { label: 'Compliance (from MDMLens)', get: e => e.normalized?.known?.compliance ?? null, values: ['failing', 'unknown', 'compliant', 'none'] },
  subject:    { label: 'Device or subject name', get: e => e.subject },
  serial:     { label: 'Serial number', get: e => e.serial },
  policyId:   { label: 'Policy ID', get: e => e.normalized?.policy?.id ?? null },
  groupName:  { label: 'Smart group name', get: e => e.normalized?.group?.name ?? null },
  patchTitle: { label: 'Patch title', get: e => e.normalized?.patch?.title ?? e.normalized?.patch?.policyName ?? null },
  command:    { label: 'Command', get: e => e.normalized?.command ?? null },
  fromJamf:   { label: 'Sent from a Jamf Cloud address', get: e => String(e.normalized?.via?.fromJamf ?? 'unknown'), values: ['true', 'false', 'unknown'] },
  alert:      { label: 'Alert (MDMLens)', get: e => e.normalized?.alert?.id ?? null },
  alertChange:{ label: 'Alert is', get: e => e.normalized?.alert?.change ?? null, values: ['new', 'up'] },
};
const OPS = { is: 'is', is_not: 'is not', one_of: 'is one of', not_one_of: 'is not one of', contains: 'contains', not_contains: 'does not contain' };
const LIST_OPS = new Set(['one_of', 'not_one_of']);
const MAX_CONDITIONS = 20, MAX_EVENTS = 40, MAX_VALUES = 100;
const MAX_VERSIONS = 50;

function userError(message) { const e = new Error(message); e.userError = true; return e; }
const low = v => String(v ?? '').toLowerCase();

function cleanSpec(input = {}, { eventTypes = [] } = {}) {
  const i = input && typeof input === 'object' ? input : {};
  const events = [...new Set((Array.isArray(i.events) ? i.events : []).map(x => String(x).trim()).filter(Boolean))];
  if (!events.length) throw userError('Choose at least one event.');
  if (events.length > MAX_EVENTS) throw userError(`At most ${MAX_EVENTS} events per route.`);
  for (const t of events) if (t !== '*' && !/^[A-Za-z][A-Za-z0-9]{1,79}$/.test(t)) throw userError(`"${t.slice(0, 40)}" is not an event type.`);
  const unknown = events.filter(t => t !== '*' && eventTypes.length && !eventTypes.includes(t));
  if (unknown.length) throw userError(`Unknown event type: ${unknown.join(', ')}.`);
  const conditions = (Array.isArray(i.conditions) ? i.conditions : []).map(c => {
    if (!c || !Object.hasOwn(FIELDS, c.field)) throw userError('A condition needs a field.');
    if (!Object.hasOwn(OPS, c.op)) throw userError(`Choose how to compare ${FIELDS[c.field].label.toLowerCase()}.`);
    const list = LIST_OPS.has(c.op);
    const raw = Array.isArray(c.value) ? c.value : list ? String(c.value ?? '').split(',') : [c.value];
    const values = raw.map(v => String(v ?? '').trim().slice(0, 200)).filter(Boolean).slice(0, MAX_VALUES);
    if (!values.length) throw userError(`Enter a value for "${FIELDS[c.field].label}".`);
    return { field: c.field, op: c.op, value: list ? values : values[0] };
  });
  if (conditions.length > MAX_CONDITIONS) throw userError(`At most ${MAX_CONDITIONS} conditions.`);
  for (const k of ['title', 'body']) {
    if (i[k] === undefined || i[k] === null || i[k] === '') continue;
    const problem = template.check(String(i[k]));
    if (problem) throw userError(`The ${k === 'title' ? 'title' : 'message'} template has a problem: ${problem}`);
  }
  let limit = null;
  if (i.limit && i.limit.count) {
    const count = Number(i.limit.count), minutes = Number(i.limit.minutes);
    if (!Number.isInteger(count) || count < 1 || count > 1000) throw userError('"At most" is a whole number of messages from 1 to 1,000.');
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 7 * 24 * 60) throw userError('"At most" is per 1 minute to 7 days.');
    limit = { count, minutes, per: i.limit.per === 'route' ? 'route' : 'device' };
  }
  let quiet = null;
  if (i.quiet && (i.quiet.from || i.quiet.to)) {
    const ok = t => /^([01]\d|2[0-3]):[0-5]\d$/.test(String(t || ''));
    if (!ok(i.quiet.from) || !ok(i.quiet.to)) throw userError('Quiet hours are two times, like 22:00 and 07:00.');
    if (i.quiet.from === i.quiet.to) throw userError('Quiet hours start and end at different times.');
    quiet = { from: i.quiet.from, to: i.quiet.to };
  }
  let collect = null;
  if (i.collect && i.collect.minutes) {
    const minutes = Number(i.collect.minutes);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 24 * 60) throw userError('Collect messages for 1 minute to 24 hours.');
    collect = { minutes };
  }
  const versions = {};
  const vin = i.versions && typeof i.versions === 'object' && !Array.isArray(i.versions) ? Object.entries(i.versions) : [];
  if (vin.length > MAX_VERSIONS) throw userError(`At most ${MAX_VERSIONS} destinations can have their own version.`);
  for (const [id, x] of vin) {
    if (!/^\d{1,9}$/.test(id) || !x || typeof x !== 'object') continue;
    for (const k of ['title', 'body']) {
      if (!x[k]) continue;
      const problem = template.check(String(x[k]));
      if (problem) throw userError(`A destination's own ${k === 'title' ? 'title' : 'message'} has a problem: ${problem}`);
    }
    versions[id] = { title: typeof x.title === 'string' ? x.title : '', body: typeof x.body === 'string' ? x.body : '',
      layout: x.layout ? rich.cleanLayout(x.layout) : null, code: rich.cleanCode(x.code) };
  }
  return {
    events, match: i.match === 'any' ? 'any' : 'all', conditions,
    title: typeof i.title === 'string' ? i.title : '', body: typeof i.body === 'string' ? i.body : '',
    layout: i.layout ? rich.cleanLayout(i.layout) : null, code: rich.cleanCode(i.code), versions,
    importance: i.importance === 'high' ? 'high' : 'normal', limit, quiet, collect,
  };
}

/** The spec as one destination sees it: its own version of the message, if it has one. */
function specFor(spec, destinationId) {
  const v = spec && spec.versions && spec.versions[String(destinationId)];
  return v ? { ...spec, title: v.title, body: v.body, layout: v.layout, code: v.code } : spec;
}

/** Inside quiet hours: when they end (ms). Outside: null. */
function quietEnd(quiet, at, timeZone = 'UTC') {
  if (!quiet) return null;
  const mins = t => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
  const f = mins(quiet.from), t = mins(quiet.to);
  const p = wallParts(at, timeZone), cur = p.h * 60 + p.min;
  const inside = f < t ? cur >= f && cur < t : cur >= f || cur < t;
  if (!inside) return null;
  let { y, m, d } = p;
  if (cur >= t) { const next = new Date(Date.UTC(y, m - 1, d + 1)); y = next.getUTCFullYear(); m = next.getUTCMonth() + 1; d = next.getUTCDate(); }
  return wallToUtc(y, m, d, Math.floor(t / 60), t % 60, timeZone);
}

function test(c, e) {
  const got = FIELDS[c.field].get(e);
  const v = low(got);
  switch (c.op) {
    case 'is': return got !== null && got !== undefined && v === low(c.value);
    case 'is_not': return v !== low(c.value);
    case 'one_of': return got !== null && got !== undefined && c.value.some(x => low(x) === v);
    case 'not_one_of': return !c.value.some(x => low(x) === v);
    case 'contains': return v.includes(low(c.value));
    case 'not_contains': return !v.includes(low(c.value));
  }
  return false;
}

function matches(spec, e) {
  if (!spec || !Array.isArray(spec.events)) return false;
  if (!spec.events.includes(e.type) && !(spec.events.includes('*') && e.source !== 'mdmlens')) return false;
  const cs = spec.conditions || [];
  if (!cs.length) return true;
  return spec.match === 'any' ? cs.some(c => test(c, e)) : cs.every(c => test(c, e));
}

/** The message for one event on one route: { title, body, importance, links, data, rich, code?, vars?, tz? }. */
async function message(spec, e, { org, dashboardUrl, jamfUrl, timeZone }) {
  const ctx = template.context(e, { org, dashboardUrl, jamfUrl });
  let m, note = '';
  try { m = await template.render({ title: spec.title, body: spec.body }, ctx, { timeZone }); } catch (err) {
    note = `The route's template could not be used (${String(err.message).split('\n')[0].slice(0, 160)}); this is the standard message.`;
    m = await template.render({}, ctx, { timeZone });
  }
  const links = [];
  if (ctx.device.link) links.push({ title: 'Open in MDMLens', url: ctx.device.link });
  else if (ctx.alert.link) links.push({ title: 'Open the list', url: ctx.alert.link });
  else if (ctx.event.link) links.push({ title: 'Open in MDMLens', url: ctx.event.link });
  if (ctx.device.jamf_link) links.push({ title: 'Open in Jamf Pro', url: ctx.device.jamf_link });
  const n = e.normalized || {};
  const layout = spec.layout || rich.DEFAULT_LAYOUT;
  const said = markup.escape(note);
  const r = { text: note ? `${m.summary}\n\n${said}`.trim() : m.summary, facts: rich.facts(layout, ctx, timeZone),
    footer: layout.footer ? rich.footer(ctx, timeZone) : '', buttons: layout.buttons !== false };
  const msg = {
    title: m.title, body: note ? `${m.body}\n\n${said}` : m.body, importance: spec.importance === 'high' ? 'high' : 'normal', links,
    data: { id: e.publicId, type: e.type, time: e.eventTime, receivedAt: e.receivedAt, outcome: e.outcome, subject: e.subject, serial: e.serial,
      deviceKind: e.deviceKind, deviceId: e.deviceId, details: Object.fromEntries(Object.entries(n).filter(([k]) => k !== 'via')) },
    rich: r,
  };
  // The route's own Slack or Teams JSON is filled in when it is sent; this is what it sees.
  if (spec.code) {
    // text and body without formatting, as before; text_slack and text_teams formatted for each.
    const words = rich.codeText(r.text, msg.body);
    const item = { title: msg.title, ...words, facts: r.facts, links, importance: msg.importance, event: ctx.event, device: ctx.device };
    Object.assign(msg, { code: spec.code, tz: timeZone || 'UTC',
      vars: { ...ctx, title: msg.title, ...words, facts: r.facts, footer: r.footer, links, importance: msg.importance, buttons: r.buttons,
        collected: false, count: 1, events: [item] } });
  }
  return msg;
}

/*  deps: { store, settings() → { org, dashboardUrl, jamfUrl, timeZone }, now? }  */
async function routeEvent(e, deps) {
  const { store } = deps;
  const now = deps.now ? deps.now() : Date.now();
  const destinations = new Map(store.listDestinations().map(d => [d.id, d]));
  let routes = 0, deliveries = 0, limited = 0, settings = null;
  for (const r of store.listRoutes()) {
    if (!r.enabled || !matches(r.spec, e)) continue;
    const dests = r.destinationIds.map(id => destinations.get(id)).filter(Boolean);
    if (!dests.length) continue;
    if (r.spec.limit) {
      const per = r.spec.limit.per === 'route' ? 'all' : (e.deviceId ? `${e.deviceKind}:${e.deviceId}` : e.serial || e.subject || 'none');
      if (!store.throttleHit(`route:${r.id}:${per}`, { limit: r.spec.limit.count, windowMs: r.spec.limit.minutes * 60000 }, now)) { limited++; continue; }
    }
    routes++;
    settings ||= deps.settings();
    const collect = r.spec.collect;
    // One message for the shared version, one for each destination with its own.
    const bodies = new Map();
    const bodyFor = async d => {
      const key = r.spec.versions?.[String(d.id)] ? `d${d.id}` : 'shared';
      if (!bodies.has(key)) {
        const msg = await message(specFor(r.spec, d.id), e, settings);
        if (collect) {
          const base = String(settings.dashboardUrl || '').replace(/\/+$/, '');
          msg.collect = { route: r.name, link: base ? `${base}/#/settings/events` : '' };
        }
        bodies.set(key, JSON.stringify(msg));
      }
      return bodies.get(key);
    };
    // Quiet hours hold normal messages until they end; high-importance ones go at once.
    const at = (r.spec.importance !== 'high' && quietEnd(r.spec.quiet, now, settings.timeZone)) || now;
    for (const d of dests) {
      deliveries++;
      const body = await bodyFor(d);
      if (!collect) {
        store.addDelivery({ eventId: e.id, routeId: r.id, destinationId: d.id, status: d.enabled ? 'queued' : 'held', nextAttemptAt: at, body });
        continue;
      }
      const windowMs = collect.minutes * 60000;
      const open = store.openBatch(r.id, d.id, windowMs, now);
      if (open) {
        store.addDelivery({ eventId: e.id, routeId: r.id, destinationId: d.id, status: 'collected', batchId: open.id, body });
        if (at > (open.nextAttemptAt || 0)) store.updateDelivery(open.id, { nextAttemptAt: at });
      } else {
        store.addDelivery({ eventId: e.id, routeId: r.id, destinationId: d.id, status: d.enabled ? 'queued' : 'held', nextAttemptAt: Math.max(at, now + windowMs), body, batchId: 'self' });
      }
    }
  }
  if (limited) store.addToEvent(e.id, { limitedBy: limited });
  store.settleEvent(e.id);
  return { routes, deliveries, limited };
}

module.exports = { specFor, FIELDS, OPS, cleanSpec, matches, message, routeEvent, quietEnd };
