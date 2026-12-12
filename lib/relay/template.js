'use strict';

// A route's message: a title and a body, each a Liquid template
// (https://liquidjs.com), filled in from one event.
//
//   context(event, { org, dashboardUrl, jamfUrl }) → the variables a template sees
//   render({ title, body }, ctx, { timeZone }) → Promise<{ title, body }>
//   check(text) → null, or a message saying what is wrong and where
//   DEFAULT = { title, body }   used when a route leaves either empty
//   FIELDS                      the variables, for the editor's "Insert" list
//
// Templates are written by the Owner, but are still kept on a short lead: no
// file access ({% include %} and {% render %} find nothing), and limits on
// length, time and memory, so a mistake can't stall the server.

const { Liquid } = require('liquidjs');

const MAX_TEMPLATE = 4000;
const MAX_TITLE = 250, MAX_BODY = 3500;

const NO_FILES = {
  exists: async () => false, existsSync: () => false,
  readFile: async () => { throw new Error('Templates cannot read files'); },
  readFileSync: () => { throw new Error('Templates cannot read files'); },
  resolve: (_root, file) => file, contains: () => false, sep: '/',
};
const engines = new Map();
function engine(timeZone) {
  const tz = timeZone || 'UTC';
  if (!engines.has(tz)) {
    engines.set(tz, new Liquid({
      fs: NO_FILES, root: [], partials: [], layouts: [], relativeReference: false, dynamicPartials: false,
      parseLimit: MAX_TEMPLATE * 2, renderLimit: 500, memoryLimit: 5e6,
      timezoneOffset: tz, strictFilters: true, strictVariables: false, outputEscape: undefined,
    }));
  }
  return engines.get(tz);
}

// Plain words for each Jamf Pro event type.
const LABELS = {
  ComputerAdded: 'Computer added', ComputerCheckIn: 'Computer checked in', ComputerInventoryCompleted: 'Computer inventory',
  ComputerPatchPolicyCompleted: 'Patch policy finished', ComputerPolicyFinished: 'Policy finished', ComputerPushCapabilityChanged: 'Computer push changed',
  DeviceAddedToDEP: 'Added to Automated Device Enrollment', JSSShutdown: 'Jamf Pro stopping', JSSStartup: 'Jamf Pro started',
  MobileDeviceCheckIn: 'Mobile device checked in', MobileDeviceCommandCompleted: 'Command finished', MobileDeviceEnrolled: 'Mobile device enrolled',
  MobileDeviceInventoryCompleted: 'Mobile device inventory', MobileDevicePushSent: 'Push sent', MobileDeviceUnEnrolled: 'Mobile device unenrolled',
  PatchSoftwareTitleUpdated: 'New version available', PushSent: 'Push sent', RestAPIOperation: 'Jamf Pro API change', SCEPChallenge: 'SCEP challenge',
  SmartGroupComputerMembershipChange: 'Smart group changed', SmartGroupMobileDeviceMembershipChange: 'Smart group changed',
  SmartGroupUserMembershipChange: 'Smart group changed', MDMLensAlert: 'Needs attention',
};
const FAILED = { ComputerPolicyFinished: 'Policy failed', ComputerPatchPolicyCompleted: 'Patch policy failed', MobileDeviceCommandCompleted: 'Command failed' };
function label(type, outcome) {
  if (outcome === 'failure' && FAILED[type]) return FAILED[type];
  return LABELS[type] || String(type).replace(/([a-z])([A-Z])/g, '$1 $2');
}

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

const DEFAULT = {
  title: '{{ event.label }}{% if event.subject %}: {{ event.subject }}{% endif %}',
  body: [
    '{% if device.site %}{{ device.site }}{% endif %}{% if device.model %} · {{ device.model }}{% endif %}{% if device.os %} · {{ device.os }}{% endif %}',
    '{% if policy.id %}Policy ID {{ policy.id }}. {% endif %}{% if command %}{{ command }}. {% endif %}'
      + '{% if group.name %}{{ group.added | size }} added, {{ group.removed | size }} removed. {% endif %}'
      + '{% if patch.title %}{{ patch.title }} {{ patch.latest_version }} is out. {% endif %}'
      + '{% if alert.title %}{{ alert.title }}: {{ alert.count }} {{ alert.words }}. {% endif %}'
      + '{% if device.compliance == "failing" %}Not meeting the compliance baseline.{% endif %}',
    '{{ event.time | date: "%b %-d, %-I:%M %p" }}',
  ].join('\n'),
};

/** Variables for the editor's "Insert" list. */
const FIELDS = ['event.label', 'event.type', 'event.subject', 'event.time', 'event.outcome', 'event.link',
  'device.name', 'device.serial', 'device.site', 'device.model', 'device.os', 'device.user', 'device.compliance', 'device.link', 'device.jamf_link',
  'policy.id', 'command', 'group.name', 'group.added', 'group.removed', 'patch.title', 'patch.latest_version', 'org', 'jamf'];

function check(text) {
  if (typeof text !== 'string') return 'A template is text.';
  if (text.length > MAX_TEMPLATE) return `A template is at most ${MAX_TEMPLATE.toLocaleString('en-US')} characters.`;
  try { engine().parse(text); return null; } catch (err) { return String(err.message || err).split('\n')[0].slice(0, 300); }
}

const tidy = (s, max) => String(s ?? '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, max);

async function render(t, ctx, { timeZone } = {}) {
  const e = engine(timeZone);
  const title = tidy(await e.parseAndRender(t.title || DEFAULT.title, ctx), MAX_TITLE).replace(/\s*\n\s*/g, ' ');
  const body = tidy(await e.parseAndRender(t.body || DEFAULT.body, ctx), MAX_BODY);
  return { title: title || label(ctx.event.type, ctx.event.outcome), body };
}

module.exports = { context, render, check, label, DEFAULT, FIELDS, LABELS, MAX_TEMPLATE };
