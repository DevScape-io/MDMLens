'use strict';

// A route's message: a title and a body, each a Liquid template
// (https://liquidjs.com), filled in from one event.
//
//   context(event, { org, dashboardUrl, jamfUrl }) → the variables a template sees
//   render({ title, body }, ctx, { timeZone }) → Promise<{ title, body, summary }>; body and summary are formatted text
//   check(text, max?) → null, or a message saying what is wrong and where
//   DEFAULT = { title, body, summary }   used when a route leaves either empty;
//     summary is the standard body without the site/model and time lines, for
//     Slack and Teams, which show those as fields and a footer instead
//   renderJsonSync(text, vars, timeZone?) → the object a JSON template makes
//
// The body is formatted text (public/shared/markup.js: **bold**, _italic_,
// [words](url)), so values filled into it are escaped: a serial like C02_X_Y
// is never read as formatting. The title is plain.
//
// Filters beyond Liquid's own: json (built in) writes a value as JSON;
// json_text writes a string's JSON escapes without the quotes, for use inside
// a "…" string; slack_escape escapes & < > for Slack's mrkdwn.
//   FIELDS                      the variables, for the editor's "Insert" list
//
// Templates are written by the Owner, but are still kept on a short lead: no
// file access ({% include %} and {% render %} find nothing), and limits on
// length, time and memory, so a mistake can't stall the server.

const { Liquid } = require('liquidjs');
const markup = require('../../public/shared/markup.js');

const MAX_TEMPLATE = 4000;
const MAX_CODE = 20000;        // a route's Slack or Teams JSON
const MAX_TITLE = 250, MAX_BODY = 3500;

const NO_FILES = {
  exists: async () => false, existsSync: () => false,
  readFile: async () => { throw new Error('Templates cannot read files'); },
  readFileSync: () => { throw new Error('Templates cannot read files'); },
  resolve: (_root, file) => file, contains: () => false, sep: '/',
};
const engines = new Map();
// marked: values are escaped for the formatted body.
function engine(timeZone, marked = false) {
  const tz = timeZone || 'UTC', key = `${tz}|${marked ? 'm' : ''}`;
  if (!engines.has(key)) {
    engines.set(key, new Liquid({
      fs: NO_FILES, root: [], partials: [], layouts: [], relativeReference: false, dynamicPartials: false,
      parseLimit: MAX_CODE * 2, renderLimit: 500, memoryLimit: 5e6,
      timezoneOffset: tz, strictFilters: true, strictVariables: false,
      outputEscape: marked ? v => markup.escape(Array.isArray(v) ? v.join('') : v) : undefined,
    }));
    const e = engines.get(key);
    e.registerFilter('json_text', v => JSON.stringify(String(v ?? '')).slice(1, -1));
    e.registerFilter('slack_escape', v => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'));
  }
  return engines.get(key);
}

// Plain words for each event type: shared with the page (public/shared/fleet.js).
const { JAMF_EVENT_LABELS: LABELS, jamfEventLabel: label } = require('../../public/shared/fleet.js');

const iso = ms => (Number.isFinite(ms) ? new Date(ms).toISOString() : null);
const trimBase = u => (typeof u === 'string' ? u.replace(/\/+$/, '') : '');
const snake = o => (o && typeof o === 'object' && !Array.isArray(o)
  ? Object.fromEntries(Object.entries(o).map(([k, v]) => [k.replace(/[A-Z]/g, c => '_' + c.toLowerCase()), snake(v)]))
  : o);

/** The variables a template sees, from a stored event (store.getEvent). */
function context(e, { org = '', dashboardUrl = '', jamfUrl = '' } = {}) {
  const n = e.normalized || {}, k = n.known || {}, d = n.device || {};
  const base = trimBase(dashboardUrl), jamf = trimBase(jamfUrl);
  const kind = k.kind || e.deviceKind || null;
  const jamfId = k.jamfId || e.deviceId || null;
  let payload = null;
  try { payload = JSON.parse(e.raw); } catch { /* not shown */ }
  return {
    org,
    event: {
      id: e.publicId, type: e.type, label: label(e.type, e.outcome), outcome: e.outcome, subject: e.subject,
      time: iso(e.eventTime || e.receivedAt), received: iso(e.receivedAt), status: e.status,
      link: base ? `${base}/#/settings/events?event=${encodeURIComponent(e.publicId)}` : '',
    },
    device: kind || e.serial ? {
      kind, name: k.name || d.name || e.subject || null, serial: k.serial || e.serial || d.serial || null, jamf_id: jamfId,
      site: k.site || null, model: k.model || d.model || null, os: k.osVersion || d.osVersion || null, user: k.user || null,
      compliance: k.compliance || null, last_seen: k.lastSeen || null, in_mdmlens: k.inMDMLens === true,
      link: base && jamfId && kind ? `${base}/#/${kind === 'mobile' ? 'mobile' : 'computers'}/${encodeURIComponent(jamfId)}` : '',
      jamf_link: jamf && jamfId && kind ? `${jamf}/${kind === 'mobile' ? 'mobileDevices' : 'computers'}.html?id=${encodeURIComponent(jamfId)}&o=r` : '',
    } : {},
    policy: snake(n.policy) || {}, patch: snake(n.patch) || {}, group: snake(n.group) || {}, api: snake(n.api) || {},
    command: n.command || null, trigger: n.trigger || null, alert: snake(n.alert) || {},
    webhook: n.webhook || {}, jamf: payload,
    mdmlens: { url: base },
  };
}

const SUMMARY = '{% if policy.id %}Policy ID {{ policy.id }}. {% endif %}{% if command %}{{ command }}. {% endif %}'
  + '{% if group.name %}{{ group.added | size }} added, {{ group.removed | size }} removed. {% endif %}'
  + '{% if patch.title %}{{ patch.title }} {{ patch.latest_version }} is out. {% endif %}'
  + '{% if alert.id %}{{ alert.change_words }}.{% if alert.note %} {{ alert.note }}.{% endif %} {% endif %}'
  + '{% if device.compliance == "failing" %}Not meeting the compliance baseline.{% endif %}';
const DEFAULT = {
  title: '{{ event.label }}{% if event.subject %}: {{ event.subject }}{% endif %}',
  body: [
    '{% if device.site %}{{ device.site }}{% endif %}{% if device.model %} · {{ device.model }}{% endif %}{% if device.os %} · {{ device.os }}{% endif %}',
    SUMMARY,
    '{{ event.time | date: "%b %-d, %-I:%M %p" }}',
  ].join('\n'),
  summary: SUMMARY,
};

/** Variables for the editor's "Insert" list. */
const FIELDS = ['event.label', 'event.type', 'event.subject', 'event.time', 'event.outcome', 'event.link',
  'device.name', 'device.serial', 'device.site', 'device.model', 'device.os', 'device.user', 'device.compliance', 'device.link', 'device.jamf_link',
  'policy.id', 'command', 'group.name', 'group.added', 'group.removed', 'patch.title', 'patch.latest_version',
  'alert.name', 'alert.count', 'alert.was', 'alert.change_words', 'alert.link', 'org', 'jamf'];

function check(text, max = MAX_TEMPLATE) {
  if (typeof text !== 'string') return 'A template is text.';
  if (text.length > max) return `A template is at most ${max.toLocaleString('en-US')} characters.`;
  try { engine().parse(text); return null; } catch (err) { return String(err.message || err).split('\n')[0].slice(0, 300); }
}

const tidy = (s, max) => String(s ?? '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, max);

async function render(t, ctx, { timeZone } = {}) {
  const e = engine(timeZone), m = engine(timeZone, true);
  const title = tidy(await e.parseAndRender(t.title || DEFAULT.title, ctx), MAX_TITLE).replace(/\s*\n\s*/g, ' ');
  let body = tidy(await m.parseAndRender(t.body || DEFAULT.body, ctx), MAX_BODY);
  if (!t.body) body = body.split('\n').filter(line => line.trim()).join('\n');   // the standard message's empty lines go
  const summary = t.body ? body : tidy(await m.parseAndRender(SUMMARY, ctx), MAX_BODY);
  return { title: title || label(ctx.event.type, ctx.event.outcome), body, summary };
}

// ── An HTTP destination's own JSON body ──
// Variables: title, body, importance, links, event (the event, as in the standard body), org.
// Strings go in with the json filter: {"text": {{ title | json }}}.
const SAMPLE = {
  title: 'Policy failed: MAC-042', body: 'Site 1 · MacBook Air · 15.6.1\nPolicy ID 12.', importance: 'high',
  links: [{ title: 'Open in MDMLens', url: 'https://mdmlens.example.org/#/computers/42' }],
  event: { id: 'evt_sample', type: 'ComputerPolicyFinished', outcome: 'failure', subject: 'MAC-042', serial: 'C02X0042', details: {} }, org: 'Example',
};
const MAX_JSON_BODY = 64 * 1024;
function renderJsonSync(text, vars, timeZone) {
  const out = engine(timeZone).parseAndRenderSync(text, vars);
  if (out.length > MAX_JSON_BODY) throw new Error('The result is larger than 64 KB.');
  try { return JSON.parse(out); } catch (err) { throw new Error(`The result is not valid JSON: ${String(err.message).slice(0, 160)}`); }
}
/** null, or what is wrong with a JSON body template (tried on a sample message). */
function checkJson(text) {
  const p = check(text);
  if (p) return p;
  try { renderJsonSync(text, SAMPLE); return null; } catch (err) { return String(err.message || err).split('\n')[0].slice(0, 300); }
}

module.exports = { context, render, check, checkJson, renderJsonSync, label, DEFAULT, FIELDS, LABELS, MAX_TEMPLATE, MAX_CODE };
