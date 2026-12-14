'use strict';
// Routes, templates, destinations and the send queue (lib/relay/router, template, destinations, worker).
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const storeLib = require('../lib/relay/store');
const router = require('../lib/relay/router');
const template = require('../lib/relay/template');
const dests = require('../lib/relay/destinations');
const workerLib = require('../lib/relay/worker');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mdmlens-relay-delivery-'));
const T0 = Date.parse('2026-12-12T15:00:00Z');

function event(store, over = {}) {
  const e = { type: 'ComputerPolicyFinished', raw: '{"event":{"policyId":12}}', receivedAt: T0, eventTime: T0, subject: 'Lab Mac', serial: 'C02',
    deviceKind: 'computer', deviceId: '11', outcome: 'failure',
    normalized: { policy: { id: '12' }, known: { inMDMLens: true, kind: 'computer', jamfId: '11', siteId: '2', site: 'North', model: 'MacBook Air', compliance: 'failing' } }, ...over };
  const { id } = store.addEvent(e);
  return store.getEventById(id);
}
const settings = () => ({ org: 'Example', dashboardUrl: 'https://mdmlens.example.org', jamfUrl: 'https://x.jamfcloud.com', timeZone: 'America/Chicago' });

describe('routes', () => {
  test('a spec is checked and cleaned', () => {
    const s = router.cleanSpec({ events: ['ComputerPolicyFinished', 'ComputerPolicyFinished'], conditions: [{ field: 'policyId', op: 'not_one_of', value: '99, 104' }], importance: 'high', limit: { count: 1, minutes: 10 } });
    assert.deepEqual(s.events, ['ComputerPolicyFinished']);
    assert.deepEqual(s.conditions[0].value, ['99', '104']);
    assert.deepEqual(s.limit, { count: 1, minutes: 10, per: 'device' });
    assert.equal(s.match, 'all');
    for (const bad of [{}, { events: ['bad type!'] }, { events: ['X'], conditions: [{ field: 'nope', op: 'is', value: 1 }] },
      { events: ['X'], conditions: [{ field: 'outcome', op: 'is', value: '' }] }, { events: ['X'], title: '{% if %}' }, { events: ['X'], limit: { count: 0.5, minutes: 1 } }]) {
      assert.throws(() => router.cleanSpec(bad), e => e.userError, JSON.stringify(bad));
    }
    assert.throws(() => router.cleanSpec({ events: ['Nope'] }, { eventTypes: ['ComputerAdded'] }), /Unknown event type/);
  });

  test('matching: event types, all/any conditions, case-insensitive', () => {
    const st = storeLib.open({ dataDir: tmp(), now: () => T0 });
    const e = event(st);
    const m = spec => router.matches(router.cleanSpec(spec), e);
    assert.equal(m({ events: ['ComputerPolicyFinished'] }), true);
    assert.equal(m({ events: ['*'] }), true);
    assert.equal(m({ events: ['ComputerAdded'] }), false);
    assert.equal(m({ events: ['*'], conditions: [{ field: 'outcome', op: 'is', value: 'FAILURE' }, { field: 'site', op: 'one_of', value: ['2', '3'] }] }), true);
    assert.equal(m({ events: ['*'], conditions: [{ field: 'outcome', op: 'is', value: 'success' }, { field: 'site', op: 'one_of', value: ['2'] }] }), false);
    assert.equal(m({ events: ['*'], match: 'any', conditions: [{ field: 'outcome', op: 'is', value: 'success' }, { field: 'site', op: 'one_of', value: ['2'] }] }), true);
    assert.equal(m({ events: ['*'], conditions: [{ field: 'policyId', op: 'not_one_of', value: ['12'] }] }), false);
    assert.equal(m({ events: ['*'], conditions: [{ field: 'subject', op: 'contains', value: 'lab' }] }), true);
    assert.equal(m({ events: ['*'], conditions: [{ field: 'groupName', op: 'is', value: 'x' }] }), false);   // missing never "is"
    assert.equal(m({ events: ['*'], conditions: [{ field: 'groupName', op: 'is_not', value: 'x' }] }), true);
    st.close();
  });

  test('routing queues one message per destination; held when paused; limited per device', async () => {
    const st = storeLib.open({ dataDir: tmp(), now: () => T0 });
    const a = st.saveDestination({ name: 'A', type: 'http', settings: {}, secrets: 'x' });
    const b = st.saveDestination({ name: 'B', type: 'http', settings: {}, secrets: 'x', enabled: false });
    st.saveRoute({ name: 'Failed policies', spec: router.cleanSpec({ events: ['ComputerPolicyFinished'], conditions: [{ field: 'outcome', op: 'is', value: 'failure' }], limit: { count: 1, minutes: 10 } }), destinationIds: [a, b] });
    st.saveRoute({ name: 'Off', enabled: false, spec: router.cleanSpec({ events: ['*'] }), destinationIds: [a] });
    st.saveRoute({ name: 'Nowhere', spec: router.cleanSpec({ events: ['*'] }), destinationIds: [] });
    const e1 = event(st);
    const r1 = await router.routeEvent(e1, { store: st, settings, now: () => T0 });
    assert.deepEqual(r1, { routes: 1, deliveries: 2, limited: 0 });
    const ds = st.deliveriesFor(e1.id);
    assert.deepEqual(ds.map(d => d.status).sort(), ['held', 'queued']);
    const msg = JSON.parse(ds[0].body);
    assert.equal(msg.title, 'Policy failed: Lab Mac');
    assert.match(msg.body, /North · MacBook Air/);
    assert.match(msg.body, /Dec 12, 9:00 AM/);
    assert.deepEqual(msg.links.map(l => l.url), ['https://mdmlens.example.org/#/computers/11', 'https://x.jamfcloud.com/computers.html?id=11&o=r']);
    assert.equal(st.getEventById(e1.id).status, 'queued');
    // The same device again within 10 minutes: limited.
    const e2 = event(st);
    assert.deepEqual(await router.routeEvent(e2, { store: st, settings, now: () => T0 + 60000 }), { routes: 0, deliveries: 0, limited: 1 });
    assert.equal(st.getEventById(e2.id).status, 'unrouted');
    assert.equal(st.getEventById(e2.id).normalized.limitedBy, 1);
    // Another device: not limited. After the window: not limited.
    assert.equal((await router.routeEvent(event(st, { deviceId: '12' }), { store: st, settings, now: () => T0 + 60000 })).routes, 1);
    assert.equal((await router.routeEvent(event(st), { store: st, settings, now: () => T0 + 11 * 60000 })).routes, 1);
    // A successful run matches nothing.
    const ok = event(st, { outcome: 'success' });
    await router.routeEvent(ok, { store: st, settings });
    assert.equal(st.getEventById(ok.id).status, 'unrouted');
    st.close();
  });

  test("a template that fails at send time falls back to the standard message, saying so", async () => {
    const st = storeLib.open({ dataDir: tmp(), now: () => T0 });
    const spec = router.cleanSpec({ events: ['*'], title: '{% render "x" %}' });
    const m = await router.message(spec, event(st), settings());
    assert.equal(m.title, 'Policy failed: Lab Mac');
    assert.match(m.body, /could not be used/);
    st.close();
  });
});

describe('templates', () => {
  test('variables, the jamf payload, time zone; no file access; runaway loops stopped', async () => {
    const st = storeLib.open({ dataDir: tmp(), now: () => T0 });
    const ctx = template.context(event(st), settings());
    const r = await template.render({ title: '{{ device.name }} {{ policy.id }} {{ jamf.event.policyId }}', body: '{{ event.time | date: "%-I:%M %p" }} {{ device.jamf_link }}' }, ctx, { timeZone: 'America/Chicago' });
    assert.equal(r.title, 'Lab Mac 12 12');
    assert.equal(r.body, '9:00 AM https://x.jamfcloud.com/computers.html?id=11&o=r');
    await assert.rejects(template.render({ title: '{% include "/etc/passwd" %}' }, ctx));
    await assert.rejects(template.render({ title: '{% for i in (1..100000000) %}xxxxxxxxxx{% endfor %}' }, ctx));
    assert.match(template.check('{{ a | nosuch }}'), /nosuch/);
    assert.match(template.check('x'.repeat(5000)), /at most/);
    assert.equal(template.check('{{ device.name | upcase }}'), null);
    st.close();
  });
});

describe('destinations', () => {
  test('input is checked; secrets kept when left empty; the view shows hosts only', () => {
    const c = dests.clean('slack', { url: 'https://hooks.slack.com/services/T/B/secretpart' });
    assert.equal(c.secrets.url, 'https://hooks.slack.com/services/T/B/secretpart');
    assert.equal(dests.clean('slack', {}, c.secrets).secrets.url, c.secrets.url);
    const v = dests.view({ id: 1, name: 'S', type: 'slack', settings: c.settings, enabled: true }, c.secrets);
    assert.equal(v.where, 'hooks.slack.com');
    assert.ok(!JSON.stringify(v).includes('secretpart'));
    assert.throws(() => dests.clean('slack', { url: 'http://hooks.slack.com/x' }), /https/);
    assert.throws(() => dests.clean('discord', { url: 'https://example.org/x' }), /discord/);
    assert.throws(() => dests.clean('email', { to: 'not-an-address' }), /not an email/);
    assert.deepEqual(dests.clean('email', { to: 'a@example.org, b@example.org; a@example.org' }).settings.to, ['a@example.org', 'b@example.org']);
    assert.throws(() => dests.clean('ntfy', { server: 'https://ntfy.example.org', topic: 'bad topic' }), /topic/);
    const n = dests.clean('ntfy', { server: 'http://ntfy.lan/', topic: 'mdm-oncall', token: 'tk_1' });
    assert.equal(n.settings.server, 'http://ntfy.lan');
    assert.equal(dests.clean('ntfy', { server: 'http://ntfy.lan', topic: 'x' }, n.secrets).secrets.token, 'tk_1');
    assert.equal(dests.clean('ntfy', { server: 'http://ntfy.lan', topic: 'x', token: null }, n.secrets).secrets.token, '');
    assert.throws(() => dests.clean('http', { url: 'https://x.example.org', headerName: 'Host', headerValue: 'y' }), /sets Host itself/);
    assert.throws(() => dests.clean('http', { url: 'https://x.example.org', headerName: 'X-Key' }), /value/);
    assert.throws(() => dests.clean('nope', {}), /kind/);
  });

  test('message formats for Slack, Teams, Discord and ntfy', () => {
    const msg = { title: 'Policy failed: <Lab> & Mac', body: 'North', importance: 'high', links: [{ title: 'Open', url: 'https://m.example.org/#/computers/1' }] };
    assert.match(dests.FORMAT.slack(msg, { settings: {} }).text, /^<!here> \*Policy failed: &lt;Lab&gt; &amp; Mac\*\nNorth\n<https:\/\/m\.example\.org\/#\/computers\/1\|Open>$/);
    assert.ok(!dests.FORMAT.slack(msg, { settings: { mention: false } }).text.includes('<!here>'));
    const card = dests.FORMAT.teams(msg).attachments[0].content;
    assert.equal(card.body[0].style, 'attention');
    assert.equal(card.body[0].items[0].color, 'Attention');
    assert.equal(card.actions[0].url, 'https://m.example.org/#/computers/1');
    assert.deepEqual(dests.FORMAT.discord(msg).allowed_mentions, { parse: [] });
    const n = dests.FORMAT.ntfy(msg, { settings: { topic: 't' } });
    assert.equal(n.priority, 4);
    assert.equal(n.click, 'https://m.example.org/#/computers/1');
  });

  describe('sending, against a local receiver', () => {
    let server, url, answers = [], got = [];
    before(async () => {
      server = http.createServer((req, res) => {
        let b = '';
        req.on('data', c => { b += c; });
        req.on('end', () => {
          got.push({ path: req.url, headers: req.headers, body: b });
          const [status, extra] = answers.shift() || [200, {}];
          res.writeHead(status, extra);
          res.end(status === 200 ? 'ok' : 'nope');
        });
      });
      await new Promise(r => server.listen(0, '127.0.0.1', r));
      url = `http://127.0.0.1:${server.address().port}`;
    });
    after(() => new Promise(r => server.close(r)));

    test('a local address is refused unless its host is allowed', async () => {
      const d = { type: 'http', settings: {} };
      await assert.rejects(dests.send(d, { url: `${url}/hook` }, { title: 't', body: 'b' }, {}), /Destinations on your network/);
      await assert.rejects(dests.send({ type: 'slack', settings: {} }, { url: 'https://127.0.0.1:1/x' }, { title: 't', body: 'b' }, {}), /local network/);
      const r = await dests.send(d, { url: `${url}/hook`, headerName: 'X-Key', headerValue: 'v1' }, { title: 't', body: 'b', data: { id: 'evt_1' } }, { privateHosts: ['127.0.0.1'] });
      assert.equal(r.status, 200);
      const last = got.at(-1);
      assert.equal(last.headers['x-key'], 'v1');
      assert.deepEqual(JSON.parse(last.body).event, { id: 'evt_1' });
    });

    test('ntfy posts JSON to the server with the token', async () => {
      await dests.send({ type: 'ntfy', settings: { server: url, topic: 'mdm' } }, { token: 'tk_9' }, { title: 'T', body: 'B', importance: 'normal' }, { privateHosts: ['127.0.0.1'] });
      const last = got.at(-1);
      assert.equal(last.path, '/');
      assert.equal(last.headers.authorization, 'Bearer tk_9');
      assert.equal(JSON.parse(last.body).topic, 'mdm');
    });

    test('the worker: delivered, retried on 503 with backoff, stopped on 404, held while paused', async () => {
      const dataDir = tmp();
      let t = T0;
      const st = storeLib.open({ dataDir, now: () => t });
      const good = st.saveDestination({ name: 'Good', type: 'http', settings: {}, secrets: 's' });
      const flaky = st.saveDestination({ name: 'Flaky', type: 'http', settings: {}, secrets: 's' });
      const gone = st.saveDestination({ name: 'Gone', type: 'http', settings: {}, secrets: 's' });
      const paused = st.saveDestination({ name: 'Paused', type: 'http', settings: {}, secrets: 's', enabled: false });
      const paths = { [good]: '/good', [flaky]: '/flaky', [gone]: '/gone', [paused]: '/paused' };
      st.saveRoute({ name: 'All', spec: router.cleanSpec({ events: ['*'] }), destinationIds: [good, flaky, gone, paused] });
      const e = event(st);
      await router.routeEvent(e, { store: st, settings, now: () => t });
      const w = workerLib.create({ store: st, now: () => t, log: { warn() {}, error() {} },
        secretsOf: d => ({ url: `${url}${paths[d.id]}` }), env: () => ({ privateHosts: ['127.0.0.1'] }) });
      answers = [];
      // Each destination is sent to side by side; answer by path.
      const byPath = { '/good': [200, {}], '/flaky': [503, {}], '/gone': [404, {}] };
      server.removeAllListeners('request');
      server.on('request', (req, res) => { req.resume(); req.on('end', () => { const [s] = byPath[req.url] || [500]; res.writeHead(s); res.end(); }); });
      assert.equal(await w.tick(), 3);                 // the paused one was held when routed
      const status = () => Object.fromEntries(st.deliveriesFor(e.id).map(d => [st.getDestination(d.destinationId).name, d.status]));
      assert.deepEqual(status(), { Good: 'delivered', Flaky: 'retrying', Gone: 'failed', Paused: 'held' });
      assert.equal(st.getEventById(e.id).status, 'failed');
      const flakyRow = st.deliveriesFor(e.id).find(d => d.destinationId === flaky);
      assert.equal(flakyRow.nextAttemptAt, T0 + 60000);
      assert.match(flakyRow.lastError, /^503/);
      assert.equal(await w.tick(), 0);                 // not due yet
      t += 61000; byPath['/flaky'] = [200, {}];
      assert.equal(await w.tick(), 1);
      assert.equal(status().Flaky, 'delivered');
      // Turn the paused one on: its message goes.
      st.saveDestination({ ...st.getDestination(paused), enabled: true });
      assert.equal(st.releaseHeld(paused, t), 1);
      byPath['/paused'] = [200, {}];
      await w.tick();
      assert.equal(status().Paused, 'delivered');
      // Send again after a failure.
      const goneRow = st.deliveriesFor(e.id).find(d => d.destinationId === gone);
      byPath['/gone'] = [200, {}];
      st.requeue(goneRow.id, t);
      await w.tick();
      assert.equal(status().Gone, 'delivered');
      assert.equal(st.settleEvent(e.id), 'delivered');
      const health = st.destinationHealth(t);
      assert.equal(health[flaky].last.status, 'delivered');
      st.close();
    });

    test('a failure that may pass stops after the last attempt', async () => {
      let t = T0;
      const st = storeLib.open({ dataDir: tmp(), now: () => t });
      const d = st.saveDestination({ name: 'Down', type: 'http', settings: {}, secrets: 's' });
      st.saveRoute({ name: 'All', spec: router.cleanSpec({ events: ['*'] }), destinationIds: [d] });
      const e = event(st);
      await router.routeEvent(e, { store: st, settings, now: () => t });
      const w = workerLib.create({ store: st, now: () => t, log: { warn() {}, error() {} }, secretsOf: () => ({ url: 'x' }), env: () => ({}),
        send: async () => { throw Object.assign(new Error('no answer'), { retry: true }); } });
      for (let i = 0; i < workerLib.MAX_ATTEMPTS; i++) { await w.tick(); t += 5 * 60 * 60 * 1000; }
      const row = st.deliveriesFor(e.id)[0];
      assert.equal(row.status, 'failed');
      assert.equal(row.attempts, workerLib.MAX_ATTEMPTS);
      st.close();
    });
  });
});

describe('phase 5: quiet hours, collecting, alerts, Pushover, PagerDuty, JSON bodies', () => {
  test('quiet hours: inside the window gives its end, in the time zone; across midnight too', () => {
    const tz = 'America/Chicago';             // T0 = 9:00 AM there
    assert.equal(router.quietEnd({ from: '08:00', to: '10:00' }, T0, tz), Date.parse('2026-12-12T16:00:00Z'));
    assert.equal(router.quietEnd({ from: '10:00', to: '12:00' }, T0, tz), null);
    assert.equal(router.quietEnd({ from: '22:00', to: '07:00' }, Date.parse('2026-12-13T05:00:00Z'), tz), Date.parse('2026-12-13T13:00:00Z'));   // 11 PM
    assert.equal(router.quietEnd({ from: '22:00', to: '07:00' }, Date.parse('2026-12-13T09:00:00Z'), tz), Date.parse('2026-12-13T13:00:00Z'));   // 3 AM
    assert.throws(() => router.cleanSpec({ events: ['ComputerAdded'], quiet: { from: '22:00', to: '22:00' } }), /different times/);
    assert.throws(() => router.cleanSpec({ events: ['ComputerAdded'], quiet: { from: '25:00', to: '07:00' } }), /two times/);
    assert.throws(() => router.cleanSpec({ events: ['ComputerAdded'], collect: { minutes: 0.5 } }), /1 minute to 24 hours/);
  });

  test('quiet hours hold normal messages until they end; high importance goes at once', async () => {
    const st = storeLib.open({ dataDir: tmp(), now: () => T0 });
    const d = st.saveDestination({ name: 'A', type: 'http', settings: {}, secrets: 'x' });
    st.saveRoute({ name: 'Quiet', spec: router.cleanSpec({ events: ['*'], quiet: { from: '08:00', to: '10:00' } }), destinationIds: [d] });
    st.saveRoute({ name: 'Loud', spec: router.cleanSpec({ events: ['*'], importance: 'high', quiet: { from: '08:00', to: '10:00' } }), destinationIds: [d] });
    const e = event(st);
    await router.routeEvent(e, { store: st, settings, now: () => T0 });
    const [q, l] = st.deliveriesFor(e.id);
    assert.equal(q.nextAttemptAt, Date.parse('2026-12-12T16:00:00Z'));
    assert.equal(l.nextAttemptAt, T0);
    assert.equal(st.dueDeliveries(T0).length, 1);
    st.close();
  });

  test('collecting: events in the window go as one message; each event shows how it went', async () => {
    let t = T0;
    const st = storeLib.open({ dataDir: tmp(), now: () => t });
    const d = st.saveDestination({ name: 'Chat', type: 'http', settings: {}, secrets: 'x' });
    st.saveRoute({ name: 'Enrollments', spec: router.cleanSpec({ events: ['*'], collect: { minutes: 15 } }), destinationIds: [d] });
    const evs = [];
    for (let i = 0; i < 3; i++) {
      evs.push(event(st, { subject: `Mac ${i}`, deviceId: String(i) }));
      await router.routeEvent(evs[i], { store: st, settings, now: () => t });
      t += 60000;
    }
    const rows = evs.map(e => st.deliveriesFor(e.id)[0]);
    assert.deepEqual(rows.map(r => r.status), ['queued', 'collected', 'collected']);
    assert.ok(rows.every(r => r.batchId === rows[0].id));
    assert.equal(st.settleEvent(evs[2].id), 'queued');
    const sent = [];
    const w = workerLib.create({ store: st, now: () => t, log: { warn() {}, error() {} }, secretsOf: () => ({ url: 'x' }), env: () => ({}),
      send: async (dest, s, msg) => { sent.push(msg); return { status: 200, ms: 1 }; } });
    assert.equal(await w.tick(), 0, 'nothing goes before the window ends');
    t = T0 + 15 * 60000;
    assert.equal(await w.tick(), 1);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].title, 'Enrollments: 3 events');
    assert.deepEqual(sent[0].body.split('\n'), ['• Policy failed: Mac 0', '• Policy failed: Mac 1', '• Policy failed: Mac 2']);
    assert.deepEqual(sent[0].links, [{ title: 'Open the event log', url: 'https://mdmlens.example.org/#/settings/events' }]);
    assert.equal(sent[0].data.collected.length, 3);
    assert.deepEqual(evs.map(e => st.getEventById(e.id).status), ['delivered', 'delivered', 'delivered']);
    // The window has closed: the next event starts a new batch.
    const late = event(st, { subject: 'Mac 9' });
    await router.routeEvent(late, { store: st, settings, now: () => t });
    assert.equal(st.deliveriesFor(late.id)[0].status, 'queued');
    // Send again on a member sends it on its own.
    st.requeue(rows[1].id, t);
    assert.equal(st.getDelivery(rows[1].id).batchId, null);
    st.close();
  });

  test('"Every Jamf event" leaves MDMLens alerts out; an alert route picks them by name', async () => {
    const st = storeLib.open({ dataDir: tmp(), now: () => T0 });
    const alert = { id: 'unmanaged-computers', name: 'Unmanaged computers', title: '30 computers are unmanaged', count: 30, was: 3, change: 'up',
      changeWords: 'Up 27 since the last notice, was 3', note: null, link: 'https://mdmlens.example.org/#/computers?filter=unmanaged' };
    const { id } = st.addEvent({ source: 'mdmlens', type: 'MDMLensAlert', subject: alert.title, raw: JSON.stringify({ alert }), normalized: { alert } });
    const e = st.getEventById(id);
    assert.equal(router.matches(router.cleanSpec({ events: ['*'] }), e), false);
    assert.equal(router.matches(router.cleanSpec({ events: ['MDMLensAlert'], conditions: [{ field: 'alert', op: 'one_of', value: ['unmanaged-computers'] }, { field: 'alertChange', op: 'is', value: 'up' }] }), e), true);
    const m = await router.message(router.cleanSpec({ events: ['MDMLensAlert'] }), e, settings());
    assert.equal(m.title, 'MDMLens alert: 30 computers are unmanaged');
    assert.equal(m.body.split('\n')[0], 'Up 27 since the last notice, was 3.');
    assert.deepEqual(m.links, [{ title: 'Open the list', url: alert.link }]);
    st.close();
  });

  test('Pushover and PagerDuty: checked, and sent in their formats', () => {
    const k30 = 'a'.repeat(30);
    assert.throws(() => dests.clean('pushover', { token: 'short', user: k30 }), /API token/);
    const p = dests.clean('pushover', { token: k30, user: 'b'.repeat(30), device: 'iphone, ipad' });
    assert.deepEqual(p, { settings: { device: 'iphone,ipad' }, secrets: { token: k30, user: 'b'.repeat(30) } });
    assert.deepEqual(dests.clean('pushover', {}, p.secrets).secrets, p.secrets, 'empty keeps the saved keys');
    const msg = { title: 'Policy failed: Lab Mac', body: 'North', importance: 'high', links: [{ title: 'Open in MDMLens', url: 'https://m.example.org/#/computers/1' }], data: { id: 'evt_1' } };
    const po = dests.FORMAT.pushover(msg, { settings: p.settings }, p.secrets);
    assert.deepEqual([po.priority, po.url, po.url_title, po.device, po.message], [1, 'https://m.example.org/#/computers/1', 'Open in MDMLens', 'iphone,ipad', 'North']);
    assert.throws(() => dests.clean('pagerduty', { routingKey: 'x' }), /integration key/);
    const pd = dests.clean('pagerduty', { routingKey: 'c'.repeat(32), region: 'eu' });
    assert.deepEqual(pd.settings, { region: 'eu' });
    const body = dests.FORMAT.pagerduty(msg, { settings: pd.settings }, pd.secrets);
    assert.equal(body.routing_key, 'c'.repeat(32));
    assert.equal(body.dedup_key, 'mdmlens-evt_1');
    assert.deepEqual([body.payload.severity, body.payload.summary, body.payload.source], ['critical', 'Policy failed: Lab Mac', 'MDMLens']);
    assert.equal(dests.FORMAT.pagerduty({ ...msg, importance: 'normal' }, { settings: {} }, pd.secrets).payload.severity, 'warning');
    assert.match(dests.view({ type: 'pagerduty', settings: pd.settings }, pd.secrets).where, /events\.eu\.pagerduty\.com/);
  });

  test('an HTTP destination with its own JSON body', () => {
    const c = dests.clean('http', { url: 'https://hooks.example.org/x', body: '{"text": {{ title | json }}, "high": {{ importance | json }}, "id": {{ event.id | json }}}' });
    const out = dests.FORMAT.http({ title: 'A "quoted" title', body: 'b', importance: 'high', links: [], data: { id: 'evt_9' } }, { settings: c.settings });
    assert.deepEqual(out, { text: 'A "quoted" title', high: 'high', id: 'evt_9' });
    assert.throws(() => dests.clean('http', { url: 'https://hooks.example.org/x', body: '{"text": {{ title }}}' }), /not valid JSON/);
    assert.deepEqual(dests.clean('http', { url: 'https://hooks.example.org/x', body: '  ' }).settings, {});
  });
});

describe('Slack and Teams: the layout builder and route code', () => {
  const rich = require('../lib/relay/rich');
  const send = async (spec, over) => {
    const st = storeLib.open({ dataDir: tmp(), now: () => T0 });
    return router.message(router.cleanSpec({ events: ['ComputerPolicyFinished'], importance: 'high', ...spec }), event(st, over), settings());
  };

  test('the builder: header, summary, fields, buttons and footer, within Slack\'s limits', async () => {
    const m = await send({});
    const p = dests.FORMAT.slack(m, { settings: {} });
    assert.match(p.text, /^<!here> \*Policy failed: Lab Mac\*/);              // the notification text is as before
    assert.deepEqual(p.blocks.map(b => b.type), ['section', 'actions', 'context']);      // title, text and fields in one section: tight spacing
    assert.equal(p.blocks[0].text.text, '<!here> *Policy failed: Lab Mac*\nPolicy ID 12. Not meeting the compliance baseline.\n*Site:* North\n*Model:* MacBook Air');   // empty OS and user left out
    assert.equal(p.blocks[0].fields, undefined);                                                       // no two-column fields: Slack spaces them apart
    assert.equal(p.blocks[1].elements[0].url, 'https://mdmlens.example.org/#/computers/11');
    assert.equal(p.blocks[1].elements[0].style, 'primary');
    assert.equal(p.blocks[2].elements[0].text, 'Dec 12, 9:00 AM · ' + m.data.id);                        // in the route's time zone
    assert.equal(rich.checkSlack(p), null);
    const card = dests.FORMAT.teams(m).attachments[0].content;
    assert.equal(card.body[0].items.find(x => x.type === 'FactSet').facts[0].title, 'Site');
    assert.equal(card.body[0].items.find(x => x.type === 'FactSet').spacing, 'Small');
    assert.equal(card.actions.length, 2);

    const long = await send({ title: 'x'.repeat(300), layout: { facts: ['device.serial', 'event.outcome'], buttons: false, footer: false } });
    const q = dests.FORMAT.slack(long, { settings: { mention: false } });
    assert.match(q.blocks[0].text.text, /^\*x{200,250}…?\*\n/);
    assert.deepEqual(q.blocks.map(b => b.type), ['section', 'section']);           // links as a line, no footer
    assert.match(q.blocks[1].text.text, /^<https:\/\/mdmlens\.example\.org\/#\/computers\/11\|Open in MDMLens>/);
    assert.match(q.blocks[0].text.text, /\n\*Serial number:\* C02\n\*Result:\* Failed$/);
    assert.ok(!dests.FORMAT.teams(long).attachments[0].content.actions);
    assert.throws(() => router.cleanSpec({ events: ['ComputerAdded'], layout: { facts: Object.keys(rich.FACTS) } }), /at most 10 fields/);
  });

  test('route code: Liquid JSON for Slack and Teams, checked when saved', async () => {
    const slack = '[{"type": "section", "text": {"type": "mrkdwn", "text": "{% if mention %}<!here> {% endif %}*{{ device.name | slack_escape | json_text }}* failed policy {{ policy.id }}"}}]';
    const teams = '{"type": "AdaptiveCard", "version": "1.5", "body": [{"type": "TextBlock", "text": {{ title | json }}}]}';
    const m = await send({ code: { slack, teams } }, { subject: 'Lab <Mac>' });
    const p = dests.FORMAT.slack(m, { settings: {} });
    assert.deepEqual(p.blocks, [{ type: 'section', text: { type: 'mrkdwn', text: '<!here> *Lab &lt;Mac&gt;* failed policy 12' } }]);
    assert.match(p.text, /^Policy failed: Lab &lt;Mac&gt;/);              // a fallback text is added when the code has none
    assert.equal(dests.FORMAT.teams(m).attachments[0].content.body[0].text, 'Policy failed: Lab <Mac>');
    for (const [code, re] of [
      [{ slack: '{"blocks": [{{ title }}]}' }, /Slack code has a problem: .*not valid JSON/],
      [{ slack: JSON.stringify({ blocks: Array(51).fill({ type: 'divider' }) }) }, /at most 50 blocks/],
      [{ slack: '{"blocks": [{"type": "header", "text": {"type": "mrkdwn", "text": "x"}}]}' }, /plain_text/],
      [{ teams: '{"type": "message"}' }, /Teams code has a problem: .*Adaptive Card/],
      [{ slack: '{"blocks": [{"type": "section", "text": {"type": "mrkdwn", "text": {{ events[1].title | json }}}}]}' }, /for a collected message|valid JSON/],
    ]) assert.throws(() => router.cleanSpec({ events: ['ComputerAdded'], code }), re, JSON.stringify(code));
    assert.equal(router.cleanSpec({ events: ['ComputerAdded'], code: { slack: ' ', teams: '' } }).code, null);
    assert.ok(rich.cleanCode({ slack: rich.STARTER.slack, teams: rich.STARTER.teams }), 'the starters are valid code');
  });

  test('code that fails when sent falls back to the builder, saying why', async () => {
    const m = await send({ code: { slack: '[{"type": "section", "text": {"type": "mrkdwn", "text": {{ title | json }}}}]' } });
    m.vars.title = '';                                         // e.g. an empty value the sample did not have
    const r = rich.build('slack', m, { mention: false });
    assert.match(r.problem, /section.*1 to 3,000/);
    assert.match(r.payload.blocks[0].text.text, /^\*Policy failed/);
    assert.match(r.payload.blocks.find(b => b.type === 'context').elements[0].text, /Slack code could not be used/);
  });

  test('a collected batch: one builder message, and route code sees every event', async () => {
    const st = storeLib.open({ dataDir: tmp(), now: () => T0 });
    const spec = router.cleanSpec({ events: ['ComputerPolicyFinished'], code: { slack: '{"blocks": [{"type": "section", "text": {"type": "mrkdwn", "text": "{{ count }}: {% for e in events %}{{ e.device.name | json_text }} {% endfor %}"}}]}' } });
    const msgs = [await router.message(spec, event(st, { subject: 'A' }), settings()), await router.message(spec, event(st, { subject: 'B' }), settings())];
    msgs.forEach(x => { x.collect = { route: 'Failed', link: 'https://mdmlens.example.org/#/settings/events' }; });
    const c = workerLib.combine(msgs);
    assert.equal(c.vars.collected, true);
    assert.equal(dests.FORMAT.slack(c, { settings: {} }).blocks[0].text.text, '2: A B ');
    const plain = workerLib.combine(msgs.map(({ code, vars, ...x }) => x));
    const p = dests.FORMAT.slack(plain, { settings: {} });
    assert.match(p.blocks[0].text.text, /^\*Failed: 2 events\*\n• Policy failed: A/);
    assert.equal(p.blocks.at(-1).elements[0].text, '2 events collected');
  });
});

describe('Message formatting: written once, sent the way each app wants it', () => {
  const markup = require('../public/shared/markup.js');
  const rich = require('../lib/relay/rich');
  const send = async (spec, over) => {
    const st = storeLib.open({ dataDir: tmp(), now: () => T0 });
    return router.message(router.cleanSpec({ events: ['ComputerPolicyFinished'], ...spec }), event(st, over), settings());
  };

  test('the markup: bold (one or two stars), italic, links, escapes; snake_case and lone stars left alone', () => {
    assert.deepEqual(markup.parse('**a** *b* _c_'), [{ b: ['a'] }, ' ', { b: ['b'] }, ' ', { i: ['c'] }]);
    assert.deepEqual(markup.parse('[Docs](https://x.org/a_b) <https://s.io|Slack>'), [{ a: 'https://x.org/a_b', c: ['Docs'] }, ' ', { a: 'https://s.io', c: ['Slack'] }]);
    assert.deepEqual(markup.parse('snake_case_name 3 * 4 * 5 a*b*c \\*x\\*'), ['snake_case_name 3 * 4 * 5 a*b*c *x*']);
    assert.deepEqual(markup.parse('[x](javascript:alert(1))'), ['[x](javascript:alert(1))']);       // only web and mail links
    assert.equal(markup.toPlain(markup.escape('C02_X_Y *z*')), 'C02_X_Y *z*');
    assert.equal(markup.toHtml('<b> & **x**'), '&lt;b&gt; &amp; <b>x</b>');
  });

  test('one message, each format: Slack *, Teams **, Discord **, email and Pushover HTML, the rest plain', async () => {
    const m = await send({ body: '*Serial:* {{ device.serial }}\n_Removed_ by [Jamf Pro](https://x.jamfcloud.com)' }, { serial: 'C02_X*Y' });
    assert.equal(m.body, '*Serial:* C02\\_X\\*Y\n_Removed_ by [Jamf Pro](https://x.jamfcloud.com)');   // the value is escaped
    const slack = rich.build('slack', m).payload;
    assert.match(slack.blocks[0].text.text, /\n\*Serial:\* C02_X\*Y\n_Removed_ by <https:\/\/x\.jamfcloud\.com\|Jamf Pro>/);
    const teams = rich.build('teams', m).payload.attachments[0].content.body.map(b => b.text);
    assert.ok(teams.includes('**Serial:** C02_X*Y'));                                                 // the bold that was missing in Teams
    assert.ok(teams.includes('_Removed_ by [Jamf Pro](https://x.jamfcloud.com)'));
    assert.match(dests.FORMAT.discord(m).content, /\*\*Serial:\*\* C02\\_X\\\*Y/);
    const po = dests.FORMAT.pushover(m, { settings: {} }, { token: 't', user: 'u' });
    assert.equal(po.html, 1);
    assert.match(po.message, /^<b>Serial:<\/b> C02_X\*Y\n<i>Removed<\/i> by <a href="https:\/\/x\.jamfcloud\.com">Jamf Pro<\/a>$/);
    assert.equal(dests.FORMAT.ntfy(m, { settings: { topic: 't' } }).message, 'Serial: C02_X*Y\nRemoved by Jamf Pro (https://x.jamfcloud.com)');
    assert.equal(dests.FORMAT.http(m, { settings: {} }).body, 'Serial: C02_X*Y\nRemoved by Jamf Pro (https://x.jamfcloud.com)');
    assert.equal(dests.FORMAT.pagerduty(m, {}, { routingKey: 'k' }).payload.custom_details.message, 'Serial: C02_X*Y\nRemoved by Jamf Pro (https://x.jamfcloud.com)');
  });

  test('the standard message escapes event values too, and route code gets plain and formatted text', async () => {
    const m = await send({}, { subject: 'lab_mac_01' });
    assert.equal(m.title, 'Policy failed: lab_mac_01');                                               // the title is plain
    const c = await send({ body: '**Policy** {{ policy.id }}', code: { slack: '{"text": {{ text_slack | json }}, "blocks": [{"type":"section","text":{"type":"mrkdwn","text":{{ text | json }}}}]}' } });
    assert.equal(c.vars.text_slack, '*Policy* 12');
    assert.equal(c.vars.text, 'Policy 12');
    assert.equal(c.vars.text_teams, '**Policy** 12');
    assert.equal(rich.build('slack', c).payload.text, '*Policy* 12');
  });

  test('collected events: titles are escaped in the list', async () => {
    const st = storeLib.open({ dataDir: tmp(), now: () => T0 });
    const spec = router.cleanSpec({ events: ['ComputerPolicyFinished'] });
    const msgs = [await router.message(spec, event(st, { subject: 'a_b_c' }), settings()), await router.message(spec, event(st, { subject: 'd' }), settings())];
    const out = workerLib.combine(msgs);
    assert.match(out.body, /^• Policy failed: a\\_b\\_c\n/);
    assert.match(dests.FORMAT.ntfy(out, { settings: { topic: 't' } }).message, /^• Policy failed: a_b_c\n/);
  });
});

describe('Preview: what each destination gets, and how it differs', () => {
  const send = async (spec, over) => {
    const st = storeLib.open({ dataDir: tmp(), now: () => T0 });
    return router.message(router.cleanSpec({ events: ['ComputerPolicyFinished'], ...spec }), event(st, over), settings());
  };
  const texts = r => r.notes.map(n => `${n.level}: ${n.text}`);

  test('notes by kind: @here, red outline, phones, PagerDuty; keys never shown', async () => {
    const m = await send({ importance: 'high', body: '**Serial** {{ device.serial }}\nline 2\nline 3\nline 4\nline 5' });
    assert.match(texts(dests.preview({ type: 'slack', settings: { mention: false } }, m)).join('\n'), /info: High importance, but @here is turned off/);
    assert.match(texts(dests.preview({ type: 'slack', settings: {} }, m)).join('\n'), /info: High importance adds @here/);
    assert.match(texts(dests.preview({ type: 'teams', settings: {} }, m)).join('\n'), /red outline/);
    const ntfy = dests.preview({ type: 'ntfy', settings: { server: 'https://ntfy.sh', topic: 't' } }, m);
    assert.match(texts(ntfy).join('\n'), /without bold, italic or links[\s\S]*first few lines[\s\S]*rings/);
    const po = dests.preview({ type: 'pushover', settings: {} }, m);
    assert.equal(po.payload.token, '•••');
    assert.equal(po.payload.html, 1);
    const pd = dests.preview({ type: 'pagerduty', settings: { region: 'us' } }, m);
    assert.equal(pd.payload.routing_key, '•••');
    assert.match(texts(pd).join('\n'), /critical/);
    assert.equal(dests.preview({ type: 'email', settings: { to: ['it@example.org'] } }, m).payload.subject, m.title);
  });

  test('a warning when something will not come out as written', async () => {
    const long = await send({ body: '**x** ' + 'y'.repeat(1100) });
    const po = dests.preview({ type: 'pushover', settings: {} }, long);
    assert.equal(po.payload.html, undefined);
    assert.ok(po.notes.some(n => n.level === 'warn' && /1,024/.test(n.text)));
    const d = dests.preview({ type: 'discord', settings: {} }, await send({ body: 'z'.repeat(3000) }));
    assert.ok(d.notes.some(n => n.level === 'warn' && /2,000/.test(n.text)));
    const bad = dests.preview({ type: 'http', settings: { body: '{ "a": {{ nope }} }' } }, long);
    assert.ok(bad.notes.some(n => n.level === 'warn'));
    const plain = await send({});
    assert.deepEqual(dests.preview({ type: 'email', settings: {} }, plain).notes, []);
  });
});

describe("A destination's own version of the message", () => {
  test('routing: the destination with its own version gets it; the others get the shared message', async () => {
    const st = storeLib.open({ dataDir: tmp(), now: () => T0 });
    const a = st.saveDestination({ name: 'A', type: 'http', settings: {}, secrets: 'x' });
    const b = st.saveDestination({ name: 'B', type: 'teams', settings: {}, secrets: 'x' });
    const c = st.saveDestination({ name: 'C', type: 'http', settings: {}, secrets: 'x' });
    const spec = router.cleanSpec({ events: ['ComputerPolicyFinished'], title: 'Shared: {{ device.name }}', body: 'shared body',
      versions: { [b]: { title: 'Teams: {{ device.name }}', body: '**own** body', layout: { facts: ['device.site'], buttons: false, footer: false } } } });
    assert.deepEqual(router.specFor(spec, a), spec);
    assert.equal(router.specFor(spec, b).title, 'Teams: {{ device.name }}');
    st.saveRoute({ name: 'R', spec, destinationIds: [a, b, c] });
    const e = event(st);
    await router.routeEvent(e, { store: st, settings, now: () => T0 });
    const got = Object.fromEntries(st.deliveriesFor(e.id).map(d => [d.destinationId, JSON.parse(d.body)]));
    assert.equal(got[a].title, 'Shared: Lab Mac');
    assert.equal(got[c].title, 'Shared: Lab Mac');
    assert.equal(got[b].title, 'Teams: Lab Mac');
    assert.equal(got[b].body, '**own** body');
    assert.deepEqual(got[b].rich.facts.map(f => f.label), ['Site']);
    assert.equal(got[b].rich.buttons, false);
  });

  test('checked like the shared message, and at most 50', () => {
    assert.throws(() => router.cleanSpec({ events: ['ComputerPolicyFinished'], versions: { 1: { title: '{% if %}' } } }), /own title has a problem/);
    assert.throws(() => router.cleanSpec({ events: ['ComputerPolicyFinished'], versions: { 1: { code: { teams: '{"type":' } } } }), /Teams/);
    const many = Object.fromEntries(Array.from({ length: 51 }, (_, i) => [i + 1, { title: 'x' }]));
    assert.throws(() => router.cleanSpec({ events: ['ComputerPolicyFinished'], versions: many }), /At most 50/);
    assert.deepEqual(router.cleanSpec({ events: ['ComputerPolicyFinished'], versions: { abc: { title: 'x' } } }).versions, {});
  });
});
