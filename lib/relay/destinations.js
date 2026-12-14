'use strict';

// Where routes send messages: the types, what each needs, and how a message
// is sent to each.
//
// A destination is { id, name, type, settings, secrets, enabled }. `settings`
// is shown to the page; `secrets` (webhook addresses, tokens, header values)
// is sealed with the encryption key (lib/secret-box) and never shown again.
//
//   TYPES                         what the page offers
//   clean(type, input, before?)   → { settings, secrets } checked; throws a userError
//   view(dest, secrets)           → what the page may see (hosts, never secrets)
//   preview(dest, msg)            → { payload, notes: [{ level: 'warn' | 'info', text }] }:
//        what the destination would be sent (keys hidden) and what to know about how it shows
//   send(dest, secrets, msg, env) → Promise<{ status, ms }>; throws an Error
//        with .retry (try again later?), .status (the HTTP answer, if any), .retryAfterMs
//
// msg = { title, body, importance: 'normal' | 'high', links: [{ title, url }], data }
//   (Pushover and PagerDuty: high importance is priority 1 and severity critical.)
// env = { smtp, privateHosts: [host], timeoutMs? }
//
// Addresses on this server or the local network are refused (checked on the
// address actually connected to) unless their host name is in privateHosts:
// a self-hosted ntfy, for example.

const http = require('http');
const https = require('https');
const dns = require('dns');
const net = require('net');
const { internalAddress, smtpSend, mailError } = require('../notifications');
const markup = require('../../public/shared/markup.js');   // msg.body is formatted text: each kind gets its own form

const EMAIL_RE = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[^\s@<>()",;:]+$/;
const MAX_RECIPIENTS = 20;

const TYPES = {
  email:   { label: 'Email', hint: 'Your SMTP server', secret: false },
  slack:   { label: 'Slack', hint: 'Incoming webhook', secret: true },
  teams:   { label: 'Microsoft Teams', hint: 'Workflows webhook', secret: true },
  discord: { label: 'Discord', hint: 'Channel webhook', secret: true },
  ntfy:    { label: 'ntfy', hint: 'Push to phones', secret: true },
  pushover:  { label: 'Pushover', hint: 'Push to phones', secret: true },
  pagerduty: { label: 'PagerDuty', hint: 'Events API v2', secret: true },
  http:    { label: 'HTTP', hint: 'Any URL, JSON', secret: true },
};
const template = require('./template');
const rich = require('./rich');

function userError(message) {
  const err = new Error(message);
  err.userError = true;
  return err;
}
const text = (v, max) => String(v ?? '').trim().slice(0, max);

function webUrl(raw, what, { allowHttp = false } = {}) {
  const v = text(raw, 2000);
  let u;
  try { u = new URL(v); } catch { throw userError(`Enter ${what} as a full web address, starting with https://`); }
  if (u.protocol !== 'https:' && !(allowHttp && u.protocol === 'http:')) throw userError(`${what[0].toUpperCase()}${what.slice(1)} must start with https://${allowHttp ? ' (or http:// on your own network)' : ''}`);
  if (u.username || u.password) throw userError(`Leave the user name and password out of ${what}.`);
  return u.href;
}

/** The page's input → { settings, secrets }. A secret left empty keeps the one saved before (`before`). */
function clean(type, input = {}, before = null) {
  if (!Object.hasOwn(TYPES, type)) throw userError('Choose the kind of destination.');
  const keep = (field) => (before && before[field]) || '';
  switch (type) {
    case 'email': {
      const list = (Array.isArray(input.to) ? input.to : String(input.to ?? '').split(/[\s,;]+/)).map(x => String(x).trim()).filter(Boolean);
      if (!list.length) throw userError('Enter at least one email address.');
      for (const a of list) if (a.length > 254 || !EMAIL_RE.test(a)) throw userError(`"${a.slice(0, 80)}" is not an email address.`);
      if (list.length > MAX_RECIPIENTS) throw userError(`At most ${MAX_RECIPIENTS} email addresses.`);
      return { settings: { to: [...new Set(list)] }, secrets: null };
    }
    case 'slack': case 'teams': case 'discord': {
      const url = input.url ? webUrl(input.url, 'the webhook address') : keep('url');
      if (!url) throw userError('Enter the webhook address.');
      if (type === 'discord' && !/^https:\/\/(discord|discordapp)\.com\/api\/webhooks\//.test(url)) throw userError('A Discord webhook address starts with https://discord.com/api/webhooks/');
      return { settings: { mention: type === 'slack' && input.mention === false ? false : true }, secrets: { url } };
    }
    case 'ntfy': {
      const server = webUrl(input.server || 'https://ntfy.sh', 'the ntfy server', { allowHttp: true }).replace(/\/+$/, '');
      const topic = text(input.topic, 64);
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(topic)) throw userError('The topic is letters, numbers, - and _ only (up to 64).');
      const token = input.token === null ? '' : (text(input.token, 200) || keep('token'));
      return { settings: { server, topic }, secrets: { token } };
    }
    case 'http': {
      const url = input.url ? webUrl(input.url, 'the address', { allowHttp: true }) : keep('url');
      if (!url) throw userError('Enter the address to send to.');
      const headerName = input.headerName === undefined ? (before ? before.headerName || '' : '') : text(input.headerName, 100);
      if (headerName && !/^[A-Za-z0-9-]{1,100}$/.test(headerName)) throw userError('A header name is letters, numbers and - only.');
      if (/^(host|content-length|content-type|transfer-encoding|connection)$/i.test(headerName)) throw userError(`MDMLens sets ${headerName} itself.`);
      const headerValue = headerName ? (text(input.headerValue, 2000) || (before && before.headerName === headerName ? before.headerValue || '' : '')) : '';
      if (/[\r\n]/.test(headerValue)) throw userError('A header value is one line.');
      if (headerName && !headerValue) throw userError(`Enter the value for the ${headerName} header.`);
      const body = String(input.body ?? '').trim();
      if (body) {
        const problem = template.checkJson(body);
        if (problem) throw userError(`The JSON body has a problem: ${problem}`);
      }
      return { settings: body ? { body } : {}, secrets: { url, headerName, headerValue } };
    }
    case 'pushover': {
      const token = text(input.token, 64) || keep('token');
      const user = text(input.user, 64) || keep('user');
      if (!/^[A-Za-z0-9]{30}$/.test(token)) throw userError("Enter the application's API token (30 letters and numbers, from pushover.net › Your Applications).");
      if (!/^[A-Za-z0-9]{30}$/.test(user)) throw userError('Enter the user or group key (30 letters and numbers, on your pushover.net dashboard).');
      const device = text(input.device, 200).replace(/\s+/g, '');
      if (device && !/^[A-Za-z0-9_-]{1,25}(,[A-Za-z0-9_-]{1,25})*$/.test(device)) throw userError('Device names are letters, numbers, - and _, separated by commas.');
      return { settings: device ? { device } : {}, secrets: { token, user } };
    }
    case 'pagerduty': {
      const routingKey = text(input.routingKey, 64) || keep('routingKey');
      if (!/^[A-Za-z0-9]{32}$/.test(routingKey)) throw userError('Enter the integration key (32 letters and numbers, from the service\'s Events API v2 integration).');
      return { settings: { region: input.region === 'eu' ? 'eu' : 'us' }, secrets: { routingKey } };
    }
  }
  throw userError('Choose the kind of destination.');
}

const hostOf = u => { try { return new URL(u).host; } catch { return ''; } };
/** What the page may see of a destination: its settings, and of its secrets only hosts and yes/no. */
function view(d, secrets) {
  const s = secrets || {};
  const where = {
    email: () => (d.settings.to || []).join(', '),
    slack: () => hostOf(s.url), teams: () => hostOf(s.url), discord: () => hostOf(s.url),
    ntfy: () => `${hostOf(d.settings.server)} · ${d.settings.topic}${s.token ? ' · with access token' : ''}`,
    http: () => `POST ${hostOf(s.url)}${s.headerName ? ` · ${s.headerName} header` : ''}${d.settings.body ? ' · own JSON body' : ''}`,
    pushover: () => `api.pushover.net${d.settings.device ? ` · ${d.settings.device}` : ''}`,
    pagerduty: () => `${d.settings.region === 'eu' ? 'events.eu.pagerduty.com' : 'events.pagerduty.com'}`,
  }[d.type];
  return {
    id: d.id, name: d.name, type: d.type, typeLabel: TYPES[d.type]?.label || d.type, enabled: d.enabled,
    settings: d.settings, where: where ? where() : '', hasSecret: !!secrets,
    ...(d.type === 'http' ? { headerName: s.headerName || '' } : {}),
    ...(d.type === 'ntfy' ? { hasToken: !!s.token } : {}),
    createdAt: d.createdAt, updatedAt: d.updatedAt,
  };
}

// ── Sending ──────────────────────────────────────────────────────────────────
function failure(message, { retry = false, status = null, retryAfterMs = null } = {}) {
  const err = new Error(message);
  err.retry = retry;
  err.status = status;
  err.retryAfterMs = retryAfterMs;
  return err;
}

const INTERNAL_REFUSED = 'it is on this server or the local network. Add its host under "Destinations on your network" to allow it';
function guardedLookup(allowed) {
  return (host, options, callback) => {
    dns.lookup(host, { ...options, all: true }, (err, list) => {
      if (err) return callback(err);
      if (!allowed && list.some(a => internalAddress(a.address))) return callback(Object.assign(new Error(INTERNAL_REFUSED), { code: 'EINTERNAL' }));
      if (options && options.all) return callback(null, list);
      callback(null, list[0].address, list[0].family);
    });
  };
}

/** POST JSON (or `raw`) to url. Resolves { status, ms, body } for 2xx; throws a failure otherwise. */
function post(url, payload, { headers = {}, privateHosts = [], timeoutMs = 10000, raw = null } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch { return reject(failure('The address is not valid.')); }
    const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    const allowed = privateHosts.map(h => String(h).toLowerCase()).includes(host);
    if (u.protocol === 'http:' && !allowed) return reject(failure('Plain http:// is only for hosts listed under "Destinations on your network".'));
    if (!allowed && net.isIP(host) && internalAddress(host)) return reject(failure(`Not sent: ${INTERNAL_REFUSED}.`));
    const body = raw !== null ? raw : JSON.stringify(payload);
    const started = Date.now();
    const lib = u.protocol === 'http:' ? http : https;
    const req = lib.request(u, {
      method: 'POST', timeout: timeoutMs, lookup: guardedLookup(allowed),
      headers: { 'Content-Type': raw !== null ? 'text/plain; charset=utf-8' : 'application/json', 'Content-Length': Buffer.byteLength(body), 'User-Agent': 'MDMLens', ...headers },
    }, res => {
      const chunks = [];
      let size = 0;
      res.on('data', c => { if (size < 4000) { chunks.push(c); size += c.length; } });
      res.on('end', () => {
        const ms = Date.now() - started, answer = Buffer.concat(chunks).toString('utf8').replace(/\s+/g, ' ').slice(0, 200);
        const status = res.statusCode;
        if (status >= 200 && status < 300) return resolve({ status, ms, body: answer });
        const retryAfter = Number(res.headers['retry-after']);
        const retry = status === 408 || status === 425 || status === 429 || status >= 500;
        reject(failure(`${status} ${res.statusMessage || ''}`.trim() + (answer ? `: ${answer}` : ''), { retry, status, retryAfterMs: Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 3600) * 1000 : null }));
      });
      res.on('error', err => reject(failure(err.message, { retry: true })));
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error(`no answer within ${timeoutMs / 1000} seconds`), { code: 'ETIMEDOUT' })));
    req.on('error', err => {
      if (err.code === 'EINTERNAL') return reject(failure(`Not sent: ${INTERNAL_REFUSED}.`));
      const words = err.code === 'ENOTFOUND' ? `${u.host} could not be found` : err.code === 'ECONNREFUSED' ? `nothing answered at ${u.host}` : err.message;
      reject(failure(words, { retry: true }));
    });
    req.end(body);
  });
}

const linksOf = msg => (msg.links || []).filter(l => l && l.url).slice(0, 3);

const FORMAT = {
  slack: (msg, d) => rich.build('slack', msg, { mention: msg.importance === 'high' && d.settings.mention !== false }).payload,
  teams: msg => rich.build('teams', msg).payload,
  discord: msg => ({
    content: [`**${markup.toDiscord(markup.escape(msg.title))}**`, markup.toDiscord(msg.body), linksOf(msg).map(l => `[${l.title}](<${l.url}>)`).join(' · ')].filter(Boolean).join('\n').slice(0, 2000),
    allowed_mentions: { parse: [] },
  }),
  ntfy: (msg, d) => ({
    topic: d.settings.topic, title: msg.title.slice(0, 250), message: markup.toPlain(msg.body) || msg.title,
    priority: msg.importance === 'high' ? 4 : 3, tags: msg.importance === 'high' ? ['warning'] : [],
    ...(linksOf(msg)[0] ? { click: linksOf(msg)[0].url } : {}),
    actions: linksOf(msg).map(l => ({ action: 'view', label: l.title.slice(0, 40), url: l.url, clear: false })),
  }),
  http: (msg, d) => (d && d.settings && d.settings.body
    ? template.renderJsonSync(d.settings.body, { title: msg.title, body: markup.toPlain(msg.body), importance: msg.importance, links: linksOf(msg), event: msg.data || {}, org: msg.org || '' })
    : { title: msg.title, body: markup.toPlain(msg.body), importance: msg.importance, links: linksOf(msg), ...(msg.data ? { event: msg.data } : {}) }),
  pushover: (msg, d, s) => {
    const link = linksOf(msg)[0], html = markup.toPushover(msg.body || '');
    const formatted = html && html.length <= 1024;   // cut HTML could break a tag: past the limit it goes plain
    return {
      token: s.token, user: s.user, title: msg.title.slice(0, 250),
      message: formatted ? html : (markup.toPlain(msg.body) || msg.title).slice(0, 1024), ...(formatted ? { html: 1 } : {}),
      priority: msg.importance === 'high' ? 1 : 0,
      ...(link ? { url: link.url.slice(0, 512), url_title: link.title.slice(0, 100) } : {}),
      ...(d.settings.device ? { device: d.settings.device } : {}),
    };
  },
  pagerduty: (msg, d, s) => ({
    routing_key: s.routingKey, event_action: 'trigger', client: 'MDMLens',
    ...(msg.data && msg.data.id ? { dedup_key: `mdmlens-${msg.data.id}` } : {}),
    payload: {
      summary: msg.title.slice(0, 1024), source: 'MDMLens', severity: msg.importance === 'high' ? 'critical' : 'warning',
      custom_details: { message: markup.toPlain(msg.body), ...(msg.data ? { event: msg.data } : {}) },
    },
    links: linksOf(msg).map(l => ({ href: l.url, text: l.title })),
  }),
};

// ── Preview: what each destination gets, and how it differs ──────────────────
const hasFormatting = body => markup.parse(body || '').some(n => typeof n !== 'string');
const HIDDEN = '•••';
function preview(d, msg) {
  const notes = [], warn = text => notes.push({ level: 'warn', text }), info = text => notes.push({ level: 'info', text });
  const high = msg.importance === 'high', settings = d.settings || {}, dest = { ...d, settings };
  const plain = markup.toPlain(msg.body || '');
  const long = plain.length > 240 || plain.split('\n').length > 4;
  let payload = null;
  switch (d.type) {
    case 'slack': {
      const mention = high && settings.mention !== false;
      const r = rich.build('slack', msg, { mention });
      payload = r.payload;
      if (r.problem) warn(`The route's Slack code can't be used with this event (${r.problem}), so the builder's layout goes instead.`);
      if (high) info(mention ? 'High importance adds @here.' : 'High importance, but @here is turned off for this destination.');
      if (/…$/.test(payload.blocks?.[0]?.text?.text || '') && payload.blocks[0].text.text.length >= rich.SLACK.section) warn('Longer than Slack shows in one block: the end is cut.');
      break;
    }
    case 'teams': {
      const r = rich.build('teams', msg);
      payload = r.payload;
      if (r.problem) warn(`The route's Teams code can't be used with this event (${r.problem}), so the builder's layout goes instead.`);
      if (high) info('Teams has no @here: high importance shows as a red outline.');
      if (JSON.stringify(payload).length > 28000) warn('Over the 28 KB Teams takes for a card: it may be refused.');
      break;
    }
    case 'discord':
      payload = FORMAT.discord(msg);
      if (payload.content.length >= 2000) warn('Discord shows at most 2,000 characters: the end is cut.');
      if (high) info('Discord has no importance: high and normal look the same.');
      break;
    case 'email':
      payload = { to: settings.to || [], subject: msg.title, text: [plain, linksOf(msg).map(l => `${l.title}: ${l.url}`).join('\n')].filter(Boolean).join('\n\n') };
      if (high) info('High importance marks the email as high priority.');
      break;
    case 'ntfy':
      payload = FORMAT.ntfy(msg, dest);
      if (hasFormatting(msg.body)) info('ntfy gets the words without bold, italic or links.');
      if (long) info('Phones show the first few lines; the rest when the notification is opened.');
      if (high) info('High importance rings (priority 4).');
      break;
    case 'pushover':
      payload = { ...FORMAT.pushover(msg, dest, { token: HIDDEN, user: HIDDEN }) };
      if (!payload.html && hasFormatting(msg.body)) warn('Over Pushover\'s 1,024 characters: sent cut, without bold, italic or links.');
      if (long) info('Phones show the first few lines; the rest when the notification is opened.');
      if (high) info('High importance is Pushover priority 1, which sounds even in the phone\'s quiet hours.');
      break;
    case 'pagerduty':
      payload = FORMAT.pagerduty(msg, dest, { routingKey: HIDDEN });
      info('PagerDuty shows the title as the incident; the message is in its details, without formatting.');
      info(high ? 'High importance opens it as critical.' : 'Normal importance opens it as a warning.');
      break;
    case 'http':
      try { payload = FORMAT.http(msg, dest); } catch (err) { warn(`Its own JSON body can't be made for this event: ${err.message}`); }
      if (hasFormatting(msg.body)) info('The message goes as plain words, without bold, italic or links.');
      break;
  }
  return { payload, notes };
}

async function send(d, secrets, msg, env = {}) {
  const s = secrets || {};
  const opts = { privateHosts: env.privateHosts || [], timeoutMs: env.timeoutMs || 10000 };
  switch (d.type) {
    case 'email': {
      const smtp = env.smtp;
      if (!smtp || !smtp.host || !smtp.from) throw failure('No mail server is set up (Settings › Alert delivery).');
      const started = Date.now();
      const links = linksOf(msg).map(l => `${l.title}: ${l.url}`).join('\n');
      const esc = t => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
      const html = `<div style="font: 15px/1.5 -apple-system, Segoe UI, sans-serif">${markup.toHtml(msg.body || '')}`
        + (linksOf(msg).length ? `<p>${linksOf(msg).map(l => `<a href="${esc(l.url)}">${esc(l.title)}</a>`).join(' · ')}</p>` : '') + '</div>';
      try {
        await smtpSend(smtp, { from: smtp.from, to: d.settings.to, subject: msg.title, text: [markup.toPlain(msg.body), links].filter(Boolean).join('\n\n'), html,
          ...(msg.importance === 'high' ? { priority: 'high' } : {}) });
      } catch (err) {
        const e = mailError(err, smtp);
        throw failure(e.message, { retry: !/username and password|refused the From/.test(e.message) });
      }
      return { status: 250, ms: Date.now() - started };
    }
    case 'slack': case 'teams': case 'discord':
      if (!s.url) throw failure('The webhook address could not be read. Enter it again.');
      return post(s.url, FORMAT[d.type](msg, d), opts);
    case 'ntfy':
      return post(d.settings.server, FORMAT.ntfy(msg, d), { ...opts, headers: s.token ? { Authorization: `Bearer ${s.token}` } : {} });
    case 'http': {
      if (!s.url) throw failure('The address could not be read. Enter it again.');
      let payload;
      try { payload = FORMAT.http(msg, d); } catch (err) { throw failure(`Not sent: ${err.message}`); }
      return post(s.url, payload, { ...opts, headers: s.headerName ? { [s.headerName]: s.headerValue } : {} });
    }
    case 'pushover':
      if (!s.token || !s.user) throw failure('The Pushover keys could not be read. Enter them again.');
      return post('https://api.pushover.net/1/messages.json', FORMAT.pushover(msg, d, s), opts);
    case 'pagerduty':
      if (!s.routingKey) throw failure('The integration key could not be read. Enter it again.');
      return post(`https://${d.settings.region === 'eu' ? 'events.eu.pagerduty.com' : 'events.pagerduty.com'}/v2/enqueue`, FORMAT.pagerduty(msg, d, s), opts);
  }
  throw failure(`Unknown kind of destination: ${d.type}`);
}

module.exports = { TYPES, clean, view, preview, send, post, FORMAT, userError };
