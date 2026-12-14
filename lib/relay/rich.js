'use strict';

// Slack and Teams messages for a route: Block Kit (https://docs.slack.dev/block-kit/)
// and Adaptive Cards (https://adaptivecards.io), made one of two ways.
//
// Builder: the route's layout, { facts, buttons, footer }. The title (bold),
//   the message and the facts (one "*Label:* value" line each) share one
//   section's text, which Slack spaces tightly (a header block, or a section's
//   two-column fields, add a lot of room); the links
//   buttons (or a line of links) and the footer a small line with the time and
//   event ID. Kept within Slack's limits, so Slack never refuses it.
// Code: the route's own JSON, a Liquid template per platform
//   (spec.code = { slack, teams }; empty = the builder for that one). Checked
//   when the route is saved, against a sample event and a sample collected
//   batch; if it still fails when sending, the builder's message goes instead,
//   with a line saying why.
//
//   cleanLayout(input) → { facts, buttons, footer }
//   cleanCode(input) → null | { slack?, teams? }; throws { userError } with what is wrong
//   facts(layout, ctx, timeZone) → [{ label, value }]   the fields, empty ones left out
//   footer(ctx, timeZone) → 'Dec 13, 5:28 PM · evt_…'
//   build('slack' | 'teams', msg, { mention }) → { payload, problem }
//   checkSlack(payload) / checkTeams(payload) → null | what is wrong
//   FACTS, DEFAULT_LAYOUT, STARTER (the builder's layout as code, to start from)
//
// A message (router.message) carries rich = { text, facts, footer, buttons }
// for the builder and, with code, code = { slack?, teams? }, vars (what the
// templates see) and tz. A collected batch (worker.combine) carries the same,
// with vars.collected = true and vars.events = one entry per event.

const template = require('./template');
const markup = require('../../public/shared/markup.js');

const MAX_FACTS = 10;
const SLACK = { blocks: 50, header: 150, section: 3000, fields: 10, field: 2000, context: 10, actions: 25, button: 75, url: 3000, text: 40000 };
const TEAMS_MAX_BYTES = 28 * 1024;

function userError(message) { const e = new Error(message); e.userError = true; return e; }
const cut = (s, n) => { const t = String(s ?? ''); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const slackEsc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const linksOf = msg => (msg.links || []).filter(l => l && l.url && String(l.url).length <= SLACK.url).slice(0, 3);

function when(iso, timeZone) {
  const ms = Date.parse(iso || '');
  if (!Number.isFinite(ms)) return '';
  const opts = { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' };
  try { return new Intl.DateTimeFormat('en-US', { ...opts, timeZone: timeZone || 'UTC' }).format(ms); } catch { return new Intl.DateTimeFormat('en-US', { ...opts, timeZone: 'UTC' }).format(ms); }
}
const OUTCOME = { success: 'Success', failure: 'Failed', info: 'Information' };
const COMPLIANCE = { failing: 'Not compliant', unknown: "Can't be judged", compliant: 'Compliant', none: 'No requirement applies' };

// The fields a layout can show, in the order the editor lists them.
const FACTS = {
  'device.name':       { label: 'Device', get: c => c.device?.name },
  'device.serial':     { label: 'Serial number', get: c => c.device?.serial },
  'device.site':       { label: 'Site', get: c => c.device?.site },
  'device.model':      { label: 'Model', get: c => c.device?.model },
  'device.os':         { label: 'OS', get: c => c.device?.os },
  'device.user':       { label: 'User', get: c => c.device?.user },
  'device.compliance': { label: 'Compliance', get: c => COMPLIANCE[c.device?.compliance] || c.device?.compliance },
  'event.label':       { label: 'Event', get: c => c.event?.label },
  'event.outcome':     { label: 'Result', get: c => OUTCOME[c.event?.outcome] || c.event?.outcome },
  'event.time':        { label: 'Time', get: (c, tz) => when(c.event?.time, tz) },
  'policy.id':         { label: 'Policy ID', get: c => c.policy?.id },
  'command':           { label: 'Command', get: c => c.command },
  'group.name':        { label: 'Smart group', get: c => c.group?.name },
  'group.changes':     { label: 'Changes', get: c => (c.group?.name ? `${(c.group.added || []).length} added, ${(c.group.removed || []).length} removed` : null) },
  'patch.title':       { label: 'Patch', get: c => [c.patch?.title || c.patch?.policy_name, c.patch?.latest_version].filter(Boolean).join(' ') },
  'alert.name':        { label: 'Alert', get: c => c.alert?.name },
  'alert.count':       { label: 'Count', get: c => (c.alert?.id ? c.alert.count : null) },
  'alert.change_words':{ label: 'Change', get: c => c.alert?.change_words },
};
const DEFAULT_LAYOUT = { facts: ['device.site', 'device.model', 'device.os', 'device.user'], buttons: true, footer: true };

function cleanLayout(input) {
  const i = input && typeof input === 'object' ? input : {};
  const facts = [...new Set((Array.isArray(i.facts) ? i.facts : DEFAULT_LAYOUT.facts).map(String))].filter(k => Object.hasOwn(FACTS, k));
  if (facts.length > MAX_FACTS) throw userError(`Slack shows at most ${MAX_FACTS} fields.`);
  return { facts, buttons: i.buttons !== false, footer: i.footer !== false };
}

function facts(layout, ctx, timeZone) {
  const l = layout || DEFAULT_LAYOUT;
  return (l.facts || []).filter(k => FACTS[k]).map(k => {
    const v = FACTS[k].get(ctx, timeZone);
    return v === null || v === undefined || v === '' ? null : { label: FACTS[k].label, value: cut(v, 500) };
  }).filter(Boolean);
}
const footer = (ctx, timeZone) => [when(ctx.event?.time, timeZone), ctx.event?.id].filter(Boolean).join(' · ');

// ── Builder ──
function slackFallback(msg, mention) {
  return [`${mention ? '<!here> ' : ''}*${slackEsc(msg.title)}*`, markup.toSlack(msg.body),
    linksOf(msg).map(l => `<${l.url}|${slackEsc(l.title)}>`).join(' · ')].filter(Boolean).join('\n');
}

function slackBuilder(msg, { mention } = {}, note) {
  const r = msg.rich || { text: msg.body, facts: [], footer: '', buttons: true };
  const head = `${mention ? '<!here> ' : ''}*${slackEsc(cut(msg.title || 'MDMLens', 250))}*`;
  const factLines = (r.facts || []).slice(0, SLACK.fields).map(f => `*${slackEsc(f.label)}:* ${slackEsc(cut(String(f.value), 500))}`);
  const blocks = [{ type: 'section', text: { type: 'mrkdwn', text: cut([head, markup.toSlack(r.text || ''), ...factLines].filter(Boolean).join('\n'), SLACK.section) } }];
  if (note) blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: cut(slackEsc(note), SLACK.section) }] });
  const links = linksOf(msg);
  if (links.length && r.buttons !== false) {
    blocks.push({ type: 'actions', elements: links.map((l, i) => ({
      type: 'button', text: { type: 'plain_text', text: cut(l.title, SLACK.button), emoji: true }, url: l.url, action_id: `mdmlens-link-${i}`, ...(i === 0 ? { style: 'primary' } : {}),
    })) });
  } else if (links.length) {
    blocks.push({ type: 'section', text: { type: 'mrkdwn', text: cut(links.map(l => `<${l.url}|${slackEsc(l.title)}>`).join('  ·  '), SLACK.section) } });
  }
  if (r.footer) blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: cut(slackEsc(r.footer), SLACK.section) }] });
  return { text: cut(slackFallback(msg, mention), SLACK.text), blocks };
}

function teamsBuilder(msg, _opts, note) {
  const r = msg.rich || { text: msg.body, facts: [], footer: '', buttons: true };
  const high = msg.importance === 'high';
  const items = [{ type: 'TextBlock', text: msg.title || 'MDMLens', weight: 'Bolder', size: 'Medium', wrap: true, style: 'heading', ...(high ? { color: 'Attention' } : {}) }];
  for (const t of String(r.text || '').split('\n').filter(x => x.trim())) items.push({ type: 'TextBlock', text: markup.toTeams(t), wrap: true, spacing: 'Small' });
  if (r.facts?.length) items.push({ type: 'FactSet', spacing: 'Small', facts: r.facts.map(f => ({ title: f.label, value: f.value })) });
  if (note) items.push({ type: 'TextBlock', text: note, wrap: true, isSubtle: true, size: 'Small' });
  const links = linksOf(msg);
  if (links.length && r.buttons === false) items.push({ type: 'TextBlock', text: links.map(l => `[${l.title}](${l.url})`).join('  ·  '), wrap: true });
  if (r.footer) items.push({ type: 'TextBlock', text: r.footer, size: 'Small', isSubtle: true, wrap: true, spacing: 'Medium' });
  const card = {
    $schema: 'http://adaptivecards.io/schemas/adaptive-card.json', type: 'AdaptiveCard', version: '1.5', msteams: { width: 'Full' },
    body: high ? [{ type: 'Container', style: 'attention', showBorder: true, roundedCorners: true, items }] : items,
    ...(links.length && r.buttons !== false ? { actions: links.map(l => ({ type: 'Action.OpenUrl', title: l.title, url: l.url })) } : {}),
  };
  return wrapCard(card);
}
const wrapCard = card => ({ type: 'message', attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', contentUrl: null, content: card }] });

// ── Checks ──
const isObj = x => x && typeof x === 'object' && !Array.isArray(x);
const textOf = t => (isObj(t) ? String(t.text ?? '') : '');

function checkSlack(p) {
  if (!isObj(p)) return 'The Slack JSON must be an object with "blocks", or a list of blocks.';
  if (!Array.isArray(p.blocks)) return 'The Slack JSON needs a "blocks" list.';
  if (!p.blocks.length) return 'The Slack message has no blocks.';
  if (p.blocks.length > SLACK.blocks) return `Slack takes at most ${SLACK.blocks} blocks; this has ${p.blocks.length}.`;
  if (p.text !== undefined && typeof p.text !== 'string') return '"text" must be a string.';
  if ((p.text || '').length > SLACK.text) return `"text" is longer than ${SLACK.text.toLocaleString('en-US')} characters.`;
  for (const [i, b] of p.blocks.entries()) {
    const at = `Block ${i + 1}`;
    if (!isObj(b) || typeof b.type !== 'string' || !b.type) return `${at} needs a "type".`;
    if (b.type === 'header') {
      if (b.text?.type !== 'plain_text') return `${at} (header): its text must be plain_text.`;
      if (!textOf(b.text)) return `${at} (header) has no text.`;
      if (textOf(b.text).length > SLACK.header) return `${at} (header): at most ${SLACK.header} characters.`;
    }
    if (b.type === 'section') {
      if (!b.text && !b.fields) return `${at} (section) needs "text" or "fields".`;
      if (b.text && (!textOf(b.text) || textOf(b.text).length > SLACK.section)) return `${at} (section): text must be 1 to ${SLACK.section.toLocaleString('en-US')} characters.`;
      if (b.fields && (!Array.isArray(b.fields) || b.fields.length > SLACK.fields)) return `${at} (section): at most ${SLACK.fields} fields.`;
      if (b.fields && b.fields.some(f => !textOf(f) || textOf(f).length > SLACK.field)) return `${at} (section): each field is 1 to ${SLACK.field.toLocaleString('en-US')} characters.`;
    }
    if (b.type === 'context' && (!Array.isArray(b.elements) || !b.elements.length || b.elements.length > SLACK.context)) return `${at} (context): 1 to ${SLACK.context} elements.`;
    if (b.type === 'actions') {
      if (!Array.isArray(b.elements) || !b.elements.length || b.elements.length > SLACK.actions) return `${at} (actions): 1 to ${SLACK.actions} elements.`;
      for (const el of b.elements) {
        if (el?.type !== 'button') continue;
        if (!textOf(el.text) || textOf(el.text).length > SLACK.button) return `${at}: button text is 1 to ${SLACK.button} characters.`;
        if (el.url !== undefined && (typeof el.url !== 'string' || !/^https?:\/\//i.test(el.url) || el.url.length > SLACK.url)) return `${at}: a button's url must be an http(s) address of at most ${SLACK.url} characters.`;
      }
    }
  }
  return null;
}

function checkTeams(p) {
  if (!isObj(p) || p.type !== 'message' || !Array.isArray(p.attachments) || !p.attachments.length) return 'The Teams JSON must be an Adaptive Card ("type": "AdaptiveCard").';
  const card = p.attachments[0]?.content;
  if (!isObj(card) || card.type !== 'AdaptiveCard') return 'The Teams JSON must be an Adaptive Card ("type": "AdaptiveCard").';
  if (!Array.isArray(card.body)) return 'The Adaptive Card needs a "body" list.';
  if (card.actions !== undefined && !Array.isArray(card.actions)) return '"actions" must be a list.';
  if (Buffer.byteLength(JSON.stringify(p)) > TEAMS_MAX_BYTES) return 'The Teams card is larger than 28 KB, more than Teams accepts.';
  return null;
}

// What a route's code turns into: Slack accepts a list of blocks or { blocks, text };
// Teams an Adaptive Card or a whole { type: 'message', attachments } message.
function shape(kind, out) {
  if (kind === 'slack') return Array.isArray(out) ? { blocks: out } : out;
  return isObj(out) && out.type === 'AdaptiveCard' ? wrapCard(out) : out;
}

// ── Code ──
const SAMPLE_EVENT = {
  publicId: 'evt_sample', type: 'ComputerPolicyFinished', outcome: 'failure', subject: 'MAC-042', serial: 'C02X0042', deviceKind: 'computer', deviceId: '42',
  receivedAt: Date.parse('2026-12-13T15:00:00Z'), eventTime: Date.parse('2026-12-13T15:00:00Z'), status: 'new',
  raw: JSON.stringify({ webhook: { webhookEvent: 'ComputerPolicyFinished' }, event: { policyId: 12, successful: false, computer: { jssID: 42, deviceName: 'MAC-042', serialNumber: 'C02X0042' } } }),
  normalized: { policy: { id: '12' }, known: { inMDMLens: true, kind: 'computer', jamfId: '42', name: 'MAC-042', serial: 'C02X0042', site: 'North', model: 'MacBook Air (M2)', osVersion: '15.6.1', user: 'Sam Lee', compliance: 'failing' } },
};
// What a route's code sees of the message: text and body without formatting
// (as before), and the text formatted for Slack and for Teams.
const codeText = (text, body) => ({ text: markup.toPlain(text || ''), body: markup.toPlain(body || ''),
  text_slack: markup.toSlack(text || ''), text_teams: markup.toTeams(text || '') });

function sampleVars(collected) {
  const ctx = template.context(SAMPLE_EVENT, { org: 'Example', dashboardUrl: 'https://mdmlens.example.org', jamfUrl: 'https://example.jamfcloud.com' });
  const links = [{ title: 'Open in MDMLens', url: ctx.device.link }, { title: 'Open in Jamf Pro', url: ctx.device.jamf_link }];
  const words = codeText('**Policy ID** 12.', 'North · MacBook Air (M2) · 15.6.1\n**Policy ID** 12.');
  const one = { ...ctx, title: 'Policy failed: MAC-042', ...words, facts: facts(DEFAULT_LAYOUT, ctx), footer: footer(ctx),
    links, importance: 'high', mention: true, buttons: true };
  const item = { title: one.title, ...words, facts: one.facts, links, importance: 'high', event: ctx.event, device: ctx.device };
  if (!collected) return { ...one, collected: false, count: 1, events: [item] };
  return { org: ctx.org, mdmlens: ctx.mdmlens, title: 'Failed policies: 2 events', ...codeText('• Policy failed: MAC-042\n• Policy failed: MAC-043', '• Policy failed: MAC-042\n• Policy failed: MAC-043'),
    facts: [], footer: '2 events collected', links: [{ title: 'Open the event log', url: 'https://mdmlens.example.org/#/settings/events' }],
    importance: 'high', mention: true, buttons: true, collected: true, count: 2, events: [item, { ...item, title: 'Policy failed: MAC-043' }], event: {}, device: {} };
}

function render(kind, text, vars, timeZone) {
  const out = shape(kind, template.renderJsonSync(text, vars, timeZone));
  const problem = kind === 'slack' ? checkSlack(out) : checkTeams(out);
  if (problem) throw new Error(problem);
  return out;
}

function cleanCode(input) {
  if (!isObj(input)) return null;
  const out = {};
  for (const kind of ['slack', 'teams']) {
    const text = typeof input[kind] === 'string' ? input[kind].trim() : '';
    if (!text) continue;
    const name = kind === 'slack' ? 'Slack' : 'Teams';
    const p = template.check(text, template.MAX_CODE);
    if (p) throw userError(`The ${name} code has a problem: ${p}`);
    for (const collected of [false, true]) {
      try { render(kind, text, sampleVars(collected)); } catch (err) {
        throw userError(`The ${name} code has a problem${collected ? ' for a collected message' : ''}: ${String(err.message).split('\n')[0].slice(0, 300)}`);
      }
    }
    out[kind] = text;
  }
  return Object.keys(out).length ? out : null;
}

/** The payload for one destination type. problem: why the route's code was not used. */
function build(kind, msg, { mention = false } = {}) {
  const builder = kind === 'slack' ? slackBuilder : teamsBuilder;
  let problem = null;
  if (msg.code?.[kind] && msg.vars) {
    try {
      const out = render(kind, msg.code[kind], { ...msg.vars, mention }, msg.tz);
      if (kind === 'slack' && !out.text) out.text = cut(`${slackEsc(msg.title)}${msg.body ? `\n${markup.toSlack(msg.body)}` : ''}`, SLACK.text);
      return { payload: out, problem: null };
    } catch (err) { problem = String(err.message).split('\n')[0].slice(0, 300); }
  }
  const note = problem ? `This route's ${kind === 'slack' ? 'Slack' : 'Teams'} code could not be used (${problem}); this is the standard layout.` : null;
  return { payload: builder(msg, { mention }, note), problem };
}

// The builder's layout written as code: where "Switch to code" starts.
const STARTER = {
  slack: `{
  "blocks": [
    {
      "type": "section",
      "text": { "type": "mrkdwn", "text": "{% if mention %}<!here> {% endif %}*{{ title | slack_escape | json_text }}*{% if text_slack != blank %}\\n{{ text_slack | truncate: 2000 | json_text }}{% endif %}{% for f in facts limit: 10 %}\\n*{{ f.label | slack_escape | json_text }}:* {{ f.value | slack_escape | truncate: 80 | json_text }}{% endfor %}" }
    }
    {%- if links.size > 0 %},
    { "type": "actions", "elements": [
      {%- for l in links limit: 3 %}
      { "type": "button", "text": { "type": "plain_text", "text": {{ l.title | json }} }, "url": {{ l.url | json }}, "action_id": "link-{{ forloop.index }}"{% if forloop.first %}, "style": "primary"{% endif %} }{% unless forloop.last %},{% endunless %}
      {%- endfor %}
    ] }
    {%- endif %}
    {%- if footer != blank %},
    { "type": "context", "elements": [ { "type": "mrkdwn", "text": {{ footer | slack_escape | json }} } ] }
    {%- endif %}
  ]
}
`,
  teams: `{
  "type": "AdaptiveCard",
  "$schema": "http://adaptivecards.io/schemas/adaptive-card.json",
  "version": "1.5",
  "msteams": { "width": "Full" },
  "body": [
    { "type": "TextBlock", "text": {{ title | json }}, "weight": "Bolder", "size": "Medium", "wrap": true{% if importance == "high" %}, "color": "Attention"{% endif %} }
    {%- if text_teams != blank %},
    { "type": "TextBlock", "text": {{ text_teams | json }}, "wrap": true }
    {%- endif %}
    {%- if facts.size > 0 %},
    { "type": "FactSet", "spacing": "Small", "facts": [
      {%- for f in facts %}
      { "title": {{ f.label | json }}, "value": {{ f.value | json }} }{% unless forloop.last %},{% endunless %}
      {%- endfor %}
    ] }
    {%- endif %}
    {%- if footer != blank %},
    { "type": "TextBlock", "text": {{ footer | json }}, "size": "Small", "isSubtle": true, "wrap": true }
    {%- endif %}
  ],
  "actions": [
    {%- for l in links limit: 3 %}
    { "type": "Action.OpenUrl", "title": {{ l.title | json }}, "url": {{ l.url | json }} }{% unless forloop.last %},{% endunless %}
    {%- endfor %}
  ]
}
`,
};

module.exports = { codeText, FACTS, DEFAULT_LAYOUT, STARTER, SLACK, cleanLayout, cleanCode, facts, footer, build, checkSlack, checkTeams, sampleVars };
