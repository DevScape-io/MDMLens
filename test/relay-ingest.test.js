'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const jamf = require('../lib/relay/jamf');
const jamfIps = require('../lib/relay/jamf-ips');
const { makeKey, matchKey, makeIngest, RETIRE_MS } = require('../lib/relay/ingest');
const enrich = require('../lib/relay/enrich');
const fleet = require('../public/shared/fleet.js');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mdmlens-relay-ingest-'));
const NOW = Date.parse('2026-12-12T15:00:00Z');
const body = (webhookEvent, event, extra = {}) => JSON.stringify({ webhook: { id: 7, name: 'MDMLens', webhookEvent, eventTimestamp: NOW - 5000, ...extra }, event });

describe('reading Jamf Pro webhooks', () => {
  test('a computer event: the device comes from event.computer', () => {
    const p = jamf.parse(body('ComputerPolicyFinished', {
      computer: { jssID: 11, deviceName: 'Lab Mac 4', serialNumber: 'C02XYZ', udid: 'U-1', model: 'MacBook Air (M2)', osVersion: '15.2' },
      policyId: 42, successful: false,
    }), { now: NOW });
    assert.equal(p.type, 'ComputerPolicyFinished');
    assert.equal(p.known, true);
    assert.equal(p.deviceKind, 'computer');
    assert.equal(p.deviceId, '11');
    assert.equal(p.serial, 'C02XYZ');
    assert.equal(p.subject, 'Lab Mac 4');
    assert.equal(p.outcome, 'failure');
    assert.equal(p.eventTime, NOW - 5000);
    assert.deepEqual(p.details.policy, { id: '42' });
    assert.deepEqual(p.webhook, { id: '7', name: 'MDMLens' });
  });

  test('a mobile device event: the device is the event itself', () => {
    const p = jamf.parse(body('MobileDeviceCommandCompleted', { jssID: 21, deviceName: 'Cart iPad 3', serialNumber: 'DMP123', command: 'DeviceLock', successful: true }), { now: NOW });
    assert.equal(p.deviceKind, 'mobile');
    assert.equal(p.deviceId, '21');
    assert.equal(p.outcome, 'success');
    assert.equal(p.details.command, 'DeviceLock');
  });

  test('group, enrolment and patch events name what they are about', () => {
    const g = jamf.parse(body('SmartGroupComputerMembershipChange', { name: 'Behind on macOS', jssid: 5, smartGroup: true, groupAddedDevicesIds: [1, 2], groupRemovedDevicesIds: [3] }), { now: NOW });
    assert.equal(g.subject, 'Behind on macOS');
    assert.equal(g.deviceKind, null);
    assert.deepEqual(g.details.group, { name: 'Behind on macOS', jamfId: '5', smart: true, added: ['1', '2'], removed: ['3'] });
    const d = jamf.parse(body('DeviceAddedToDEP', { serialNumber: 'F9XYZ', deviceModel: 'iPad Air' }), { now: NOW });
    assert.equal(d.serial, 'F9XYZ');
    assert.equal(d.subject, 'F9XYZ');
    const t = jamf.parse(body('PatchSoftwareTitleUpdated', { name: 'Google Chrome', latestVersion: '131.0', jssID: 9 }), { now: NOW });
    assert.equal(t.subject, 'Google Chrome');
    assert.equal(t.details.patch.latestVersion, '131.0');
    assert.equal(t.outcome, 'info');
  });

  test('a type Jamf adds later is still accepted, marked unknown', () => {
    const p = jamf.parse(body('SomethingNew', { name: 'x' }), { now: NOW });
    assert.equal(p.type, 'SomethingNew');
    assert.equal(p.known, false);
  });

  test('times in seconds are read; a missing or absurd time is the time received', () => {
    assert.equal(jamf.parse(body('JSSStartup', {}, { eventTimestamp: (NOW - 60000) / 1000 }), { now: NOW }).eventTime, NOW - 60000);
    assert.equal(jamf.parse(body('JSSStartup', {}, { eventTimestamp: undefined }), { now: NOW }).eventTime, NOW);
    assert.equal(jamf.parse(body('JSSStartup', {}, { eventTimestamp: 1 }), { now: NOW }).eventTime, NOW);
  });

  test('what is not a Jamf webhook is refused with a 400 and a reason', () => {
    for (const text of ['not json', '[]', '{}', JSON.stringify({ webhook: { webhookEvent: 'bad type!' } })]) {
      assert.throws(() => jamf.parse(text), e => e.status === 400 && e.message.length > 10, text);
    }
  });

  test('high-volume types are known', () => {
    for (const t of jamf.HIGH_VOLUME) assert.ok(jamf.EVENT_TYPES.includes(t), t);
  });
});

describe("Jamf Cloud's addresses", () => {
  const LIST = JSON.stringify({
    publish_date: '2026-12-20-10-00-00',
    public_ips: [
      { service: 'jamf_pro_cloud', provider: 'aws', traffic: 'outbound', region: 'us-all-regions', ip_prefixes: ['140.150.102.9/32', '140.150.103.0/29', 'nonsense'] },
      { service: 'jamf_pro_cloud', provider: 'aws', traffic: 'inbound', region: 'us-all-regions', ip_prefixes: ['10.0.0.1/32'] },
      { service: 'jamf_protect', provider: 'aws', traffic: 'outbound', region: 'us-all-regions', ip_prefixes: ['10.0.0.2/32'] },
      { service: 'jamf_pro_cloud', provider: 'aws', traffic: 'outbound', region: 'eu-central-1', ip_prefixes: ['140.150.98.9/32'] },
    ],
  });

  test('only jamf_pro_cloud outbound prefixes are read', () => {
    const r = jamfIps.readJamfList(LIST);
    assert.equal(r.publishDate, '2026-12-20-10-00-00');
    assert.deepEqual(r.regions, { 'us-all-regions': ['140.150.102.9/32', '140.150.103.0/29'], 'eu-central-1': ['140.150.98.9/32'] });
    assert.throws(() => jamfIps.readJamfList('{"public_ips":[]}'));
    assert.throws(() => jamfIps.readJamfList('{}'));
  });

  test('the bundled list answers before any fetch, for the chosen region', () => {
    const ips = jamfIps.create({ dataDir: tmp(), fetchText: async () => { throw new Error('offline'); } });
    assert.equal(ips.check('140.150.102.9'), true);
    assert.equal(ips.check('::ffff:140.150.103.8'), true);
    assert.equal(ips.check('140.150.98.9'), false);       // EU, not US
    assert.equal(ips.check('203.0.113.5'), false);
    assert.equal(ips.check('nonsense'), false);
    ips.setRegion('any');
    assert.equal(ips.check('140.150.98.9'), true);
    assert.throws(() => ips.setRegion('mars-1'));
  });

  test('a fetch that changes the list is noted, saved, and survives a restart', async () => {
    const dataDir = tmp(), logged = [];
    const log = { log: m => logged.push(m), warn: m => logged.push(m) };
    const ips = jamfIps.create({ dataDir, fetchText: async () => LIST, log, now: () => NOW });
    const r = await ips.refresh();
    assert.equal(r.changed, true);
    assert.ok(r.added.includes('140.150.103.0/29'));
    assert.ok(r.removed.includes('140.150.102.10/32'));
    assert.match(logged.join('\n'), /changed: 1 added, 11 removed\. Update the Cloudflare rule/);
    assert.equal(ips.check('140.150.103.7'), true);
    assert.equal(ips.check('140.150.102.10'), false);
    const again = jamfIps.create({ dataDir, fetchText: async () => { throw new Error('offline'); } });
    assert.equal(again.info().publishDate, '2026-12-20-10-00-00');
    assert.equal(again.check('140.150.102.10'), false);
    assert.equal((await ips.refresh()).changed, false);
  });

  test('a failed fetch keeps the list it had and says why', async () => {
    const ips = jamfIps.create({ dataDir: tmp(), fetchText: async () => '<html>', log: { log() {}, warn() {} } });
    const r = await ips.refresh();
    assert.equal(r.changed, false);
    assert.ok(r.error);
    assert.ok(ips.info().lastError.message);
    assert.equal(ips.check('140.150.102.9'), true);
  });
});

describe('webhook keys', () => {
  test('a key is shown once and kept as a hash; it matches only itself', () => {
    const { key, record, keys } = makeKey([], NOW);
    assert.match(key, /^mlk_[A-Za-z0-9_-]{32}$/);
    assert.ok(!JSON.stringify(keys).includes(key));
    assert.equal(matchKey(keys, key, NOW).id, record.id);
    assert.equal(matchKey(keys, ` ${key} `, NOW).id, record.id);
    assert.equal(matchKey(keys, key.slice(0, -1) + (key.endsWith('A') ? 'B' : 'A'), NOW), null);
    assert.equal(matchKey(keys, '', NOW), null);
    assert.equal(matchKey(keys, undefined, NOW), null);
    assert.equal(matchKey(keys, 'x'.repeat(500), NOW), null);
  });

  test('a new key keeps the old one working for a day, then not', () => {
    const first = makeKey([], NOW);
    const second = makeKey(first.keys, NOW + 1000);
    assert.equal(second.keys.length, 2);
    assert.equal(matchKey(second.keys, first.key, NOW + RETIRE_MS).id, first.record.id);
    assert.equal(matchKey(second.keys, first.key, NOW + 1000 + RETIRE_MS + 1), null);
    assert.equal(matchKey(second.keys, second.key, NOW + 10 * RETIRE_MS).id, second.record.id);
    // A third key does not give the first one another day.
    const third = makeKey(second.keys, NOW + RETIRE_MS / 2);
    assert.equal(third.keys.find(k => k.id === first.record.id).retiresAt, NOW + 1000 + RETIRE_MS);
    // Keys already retired are dropped.
    assert.equal(makeKey(third.keys, NOW + 3 * RETIRE_MS).keys.length, 2);
  });
});

describe('the intake, without a server', () => {
  function rig({ ipCheck = 'warn', isJamfIp = () => true } = {}) {
    const made = makeKey([], NOW);
    const added = [];
    const ingest = makeIngest({
      enabled: () => true, now: () => NOW, keys: () => made.keys, callerIp: req => req.ip, ipCheck: () => ipCheck, isJamfIp,
      store: () => ({ addEvent: e => { added.push(e); return { id: added.length, publicId: `evt_${added.length}` }; } }),
      log: { warn() {}, error() {} },
    });
    const run = (headers, text, ip = '140.150.102.9') => {
      const h = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
      const req = { ip, body: text === undefined ? undefined : Buffer.from(text), get: n => h[n.toLowerCase()], is: t => (h['content-type'] || '').startsWith(t) && t };
      const res = { code: null, sent: null, headers: {}, status(c) { this.code = c; return this; }, type() { return this; }, set(k, v) { this.headers[k] = v; return this; },
        send(x) { this.sent = x; return this; }, json(x) { this.sent = x; return this; } };
      let passed = false;
      ingest.gate(req, res, () => { passed = true; });
      if (passed) ingest.accept(req, res);
      return res;
    };
    return { key: made.key, added, ingest, run };
  }
  const JSON_CT = { 'Content-Type': 'application/json' };

  test('a good webhook is stored with its parsed fields and answered 202', () => {
    const r = rig();
    const res = r.run({ ...JSON_CT, 'X-MDMLens-Key': r.key }, body('ComputerCheckIn', { computer: { jssID: 3, serialNumber: 'S3', deviceName: 'Mac 3' }, trigger: 'CHECKIN' }));
    assert.equal(res.code, 202);
    assert.deepEqual(res.sent, { id: 'evt_1' });
    const e = r.added[0];
    assert.equal(e.type, 'ComputerCheckIn');
    assert.equal(e.serial, 'S3');
    assert.equal(e.keepDays, 3);              // high volume
    assert.equal(e.normalized.via.fromJamf, true);
    assert.equal(e.normalized.trigger, 'CHECKIN');
    assert.ok(e.raw.includes('"CHECKIN"'));
    assert.equal(r.ingest.stats().accepted, 1);
  });

  test('a wrong key is refused before the body is read; 20 failures pause the address', () => {
    const r = rig();
    for (let i = 0; i < 20; i++) assert.equal(r.run({ ...JSON_CT, 'X-MDMLens-Key': 'mlk_wrong' }, '{}', '198.51.100.7').code, 401);
    assert.equal(r.run({ ...JSON_CT, 'X-MDMLens-Key': r.key }, body('JSSStartup', {}), '198.51.100.7').code, 429);
    assert.equal(r.run({ ...JSON_CT, 'X-MDMLens-Key': r.key }, body('JSSStartup', {})).code, 202);   // another address is not paused
    assert.equal(r.ingest.stats().refusedKey, 20);
    assert.equal(r.added.length, 1);
  });

  test('address check: warn notes it on the event; enforce refuses', () => {
    const warn = rig({ isJamfIp: () => false });
    assert.equal(warn.run({ ...JSON_CT, 'X-MDMLens-Key': warn.key }, body('JSSStartup', {})).code, 202);
    assert.equal(warn.added[0].normalized.via.fromJamf, false);
    assert.equal(warn.ingest.stats().notFromJamf, 1);
    const enforce = rig({ ipCheck: 'enforce', isJamfIp: () => false });
    assert.equal(enforce.run({ ...JSON_CT, 'X-MDMLens-Key': enforce.key }, body('JSSStartup', {})).code, 403);
    assert.equal(enforce.added.length, 0);
    const off = rig({ ipCheck: 'off', isJamfIp: () => { throw new Error('not asked'); } });
    assert.equal(off.run({ ...JSON_CT, 'X-MDMLens-Key': off.key }, body('JSSStartup', {})).code, 202);
    assert.equal(off.added[0].normalized.via.fromJamf, null);
  });

  test('XML or unreadable bodies are refused with a reason', () => {
    const r = rig();
    assert.equal(r.run({ 'Content-Type': 'text/xml', 'X-MDMLens-Key': r.key }, '<x/>').code, 415);
    const bad = r.run({ ...JSON_CT, 'X-MDMLens-Key': r.key }, '{"webhook":{}}');
    assert.equal(bad.code, 400);
    assert.match(bad.sent, /webhookEvent/);
    assert.equal(r.added.length, 0);
  });
});

describe('adding what MDMLens knows about the device', () => {
  test('found by Jamf id or serial; indexed again when the cache file changes', () => {
    const dir = tmp();
    const computers = path.join(dir, 'computers.json');
    const write = data => fs.writeFileSync(computers, JSON.stringify({ data }));
    write([{ id: 11, name: 'Lab Mac', serialNumber: 'c02xyz', siteId: 2, hardwareModel: 'MacBook Air', operatingSystemVersion: '15.2', username: 'ana' }]);
    let loads = 0;
    const e = enrich.create({
      files: { computer: computers, mobile: path.join(dir, 'missing.json') }, fleet,
      load: f => { loads++; return JSON.parse(fs.readFileSync(f, 'utf8')); }, siteName: id => (id === '2' ? 'North' : null),
    });
    const a = e.describe({ deviceKind: 'computer', deviceId: '11' });
    assert.equal(a.known.inMDMLens, true);
    assert.equal(a.known.site, 'North');
    assert.equal(a.known.model, 'MacBook Air');
    assert.equal(a.known.compliance, 'none');
    assert.equal(e.describe({ deviceKind: null, serial: 'C02XYZ' }).known.name, 'Lab Mac');
    assert.equal(loads, 1);
    assert.deepEqual(e.describe({ deviceKind: 'mobile', deviceId: '11' }), { known: { inMDMLens: false } });
    assert.equal(e.describe({ deviceKind: null }), null);
    write([{ id: 12, name: 'New Mac', serialNumber: 'N1', siteId: -1 }]);
    const t = new Date(Date.now() + 5000);
    fs.utimesSync(computers, t, t);
    assert.equal(e.describe({ deviceKind: 'computer', deviceId: '12' }).known.site, 'Unassigned');
    assert.equal(loads, 2);
  });
});
