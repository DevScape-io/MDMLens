'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const R = require('../lib/requirements');
const F = require('../public/shared/fleet.js');
const { mobileFromClassic, mobileFromDetail } = require('../lib/jamf-mobile');
const { buildReport } = require('../report_download/build-report');

const FALCON = { name: 'CrowdStrike Falcon', platform: 'mac', kind: 'app', bundleId: 'com.crowdstrike.falcon.App', minVersion: '7.10',
  check: { attribute: 'Falcon Status', match: 'is', value: 'Running' } };
const SPLASHTOP = { name: 'Splashtop Streamer', platform: 'mac', kind: 'app', bundleId: 'com.splashtop.Splashtop-Streamer' };
const WIFI = { name: 'Wi-Fi', platform: 'mobile', kind: 'profile', profile: 'com.example.wifi', sites: ['1'] };

test('normalizeRequirements cleans what an admin sent and names each requirement', () => {
  const list = R.normalizeRequirements([FALCON, SPLASHTOP, WIFI, { ...SPLASHTOP, platform: 'mobile' },
    { kind: 'attribute', platform: 'mac', check: { attribute: 'Asset tag', match: 'any', value: 'ignored' } }]);
  assert.deepEqual(list.map(r => r.id), ['crowdstrike-falcon', 'splashtop-streamer', 'wi-fi', 'splashtop-streamer-2', 'asset-tag']);
  // Bundle IDs keep the case typed in, and are matched ignoring case.
  assert.equal(list[0].bundleId, 'com.crowdstrike.falcon.App');
  assert.equal(list[1].bundleId, 'com.splashtop.Splashtop-Streamer');
  assert.deepEqual([...R.needsOf(list, 'mac').apps], ['com.crowdstrike.falcon.app', 'com.splashtop.splashtop-streamer']);
  const mac = { id: 1, mdmManaged: true, siteId: '1', applications: [{ bundleId: 'com.splashtop.splashtop-streamer', version: '3.7' }] };
  assert.equal(F.reqResult(list[1], mac).state, 'met');
  assert.deepEqual(list[0].check, { attribute: 'Falcon Status', match: 'is', value: 'Running' });
  assert.deepEqual(list[2].sites, ['1']);
  assert.deepEqual(list[4].check, { attribute: 'Asset tag', match: 'any' });
  assert.equal(list[4].name, 'Asset tag');
  // An id already given is kept, so alerts and links keep pointing at it.
  assert.equal(R.normalizeRequirements([{ ...SPLASHTOP, id: 'remote-support' }])[0].id, 'remote-support');
});

test('normalizeRequirements refuses what cannot be checked', () => {
  const bad = [
    [{ kind: 'nope' }, /app, a configuration profile or an extension attribute/],
    [{ kind: 'app', bundleId: 'not a bundle' }, /bundle ID/],
    [{ kind: 'app', bundleId: 'com.example.app', minVersion: 'latest' }, /numbers and dots/],
    [{ kind: 'profile' }, /identifier or name/],
    [{ kind: 'attribute', check: { attribute: 'Status', match: 'is' } }, /value Status must show/],
    [{ kind: 'app', bundleId: 'com.example.app', check: { match: 'any' } }, /extension attribute/],
    [{ kind: 'app', bundleId: 'com.example.app', sites: ['north'] }, /site list/],
  ];
  for (const [raw, msg] of bad) assert.throws(() => R.normalizeRequirements([raw]), msg);
  assert.throws(() => R.normalizeRequirements(Array.from({ length: 51 }, () => SPLASHTOP)), /at most 50/);
});

test('needsOf lists what each platform must read, and needsKey ignores names and sites', () => {
  const list = R.normalizeRequirements([FALCON, SPLASHTOP, WIFI]);
  const mac = R.needsOf(list, 'mac');
  assert.deepEqual([...mac.apps], ['com.crowdstrike.falcon.app', 'com.splashtop.splashtop-streamer']);
  assert.deepEqual([...mac.attributes], ['falcon status']);
  assert.equal(mac.profiles.size, 0);
  assert.deepEqual([...R.needsOf(list, 'mobile').profiles], ['com.example.wifi']);
  const renamed = list.map(r => ({ ...r, name: `${r.name} (renamed)`, sites: ['2'] }));
  assert.equal(R.needsKey(renamed, 'mac'), R.needsKey(list, 'mac'));
  assert.notEqual(R.needsKey(list.slice(1), 'mac'), R.needsKey(list, 'mac'));
});

test('pickProfiles and pickAttributes read every shape Jamf Pro answers with', () => {
  const wanted = new Set(['com.example.wifi', 'vpn']);
  assert.deepEqual(R.pickProfiles([{ displayName: 'Wi-Fi', profileIdentifier: 'com.example.wifi' }, { displayName: 'Other', profileIdentifier: 'x' }], wanted),
    [{ name: 'Wi-Fi', identifier: 'com.example.wifi' }]);
  assert.deepEqual(R.pickProfiles({ configuration_profile: [{ display_name: 'VPN', identifier: 'com.example.vpn' }] }, wanted), [{ name: 'VPN', identifier: 'com.example.vpn' }]);
  const attrs = new Set(['falcon status', 'empty']);
  assert.deepEqual(R.pickAttributes([[{ name: 'Falcon Status', values: ['Running'] }, { name: 'Other', values: ['x'] }], [{ name: 'Empty', value: '' }]], attrs),
    { 'falcon status': 'Running', empty: '' });
});

test('mobile records carry profiles and attributes only when asked for and read', () => {
  const opts = { tracked: new Set(), roleAttr: '', profiles: new Set(['com.example.wifi']), attributes: new Set(['cart']), readProfiles: true };
  const detail = { mobileDeviceId: '1', general: { siteId: '1', managed: true }, hardware: {}, profiles: [{ displayName: 'Wi-Fi', identifier: 'com.example.wifi' }],
    extensionAttributes: [{ name: 'Cart', values: ['A'] }] };
  const d = mobileFromDetail(detail, opts);
  assert.deepEqual(d.profiles, [{ name: 'Wi-Fi', identifier: 'com.example.wifi' }]);
  assert.deepEqual(d.attributes, { cart: 'A' });
  assert.equal('profiles' in mobileFromDetail(detail, { ...opts, readProfiles: false }), false);
  assert.equal('profiles' in mobileFromDetail(detail, { tracked: new Set(), roleAttr: '' }), false);
  // A Classic record that could not be read: nothing about it is known.
  const unread = mobileFromClassic({ id: 2, managed: 'true' }, null, opts);
  assert.equal(unread.applications, null);
  assert.equal('profiles' in unread, false);
});

/* ── The shared judgement ── */
const reqs = R.normalizeRequirements([FALCON, SPLASHTOP, WIFI]);
const mac = (id, apps, attrs, site = '1') => ({ id, name: `Mac ${id}`, mdmManaged: true, siteId: site, operatingSystemVersion: '15.5', applications: apps, ...(attrs ? { attributes: attrs } : {}) });
const falcon = v => ({ bundleId: 'com.crowdstrike.falcon.app', version: v });
const streamer = { bundleId: 'com.splashtop.splashtop-streamer', version: '3.6' };
const C = [
  mac(1, [falcon('7.12'), streamer], { 'falcon status': 'Running' }),
  mac(2, [falcon('7.12')], { 'falcon status': 'Stopped' }),
  mac(3, [falcon('7.1'), streamer], { 'falcon status': 'running' }, '2'),
  mac(4, null, undefined, '2'),
  { ...mac(5, [], {}), mdmManaged: false },
];
const ipad = (id, profiles, site = '1') => ({ id, name: `iPad ${id}`, managed: true, siteId: site, osVersion: '18.5', model: 'iPad (10th generation)', applications: [], ...(profiles ? { profiles } : {}) });
const M = [ipad(10, [{ name: 'Wi-Fi', identifier: 'com.example.wifi' }]), ipad(11, []), ipad(12, [], '2'), ipad(13, null)];

test('reqResult: installed, version, running, profile, and what cannot be judged', () => {
  const [f, s, w] = reqs;
  assert.deepEqual(F.reqResult(f, C[0]), { state: 'met', reason: 'Installed (7.12) · Falcon Status: Running' });
  assert.deepEqual(F.reqResult(f, C[1]), { state: 'failed', reason: 'Installed (7.12) · Falcon Status is “Stopped”', why: 'Installed, but Falcon Status is “Stopped”' });
  assert.equal(F.reqResult(f, C[2]).why, 'Older than 7.10');
  assert.equal(F.reqResult(f, C[3]).state, 'unknown');
  assert.deepEqual(F.reqResult(s, C[1]), { state: 'failed', reason: 'Not installed', why: 'Not installed' });
  assert.equal(F.reqResult(f, mac(6, [falcon('7.12')], {})).reason, 'Installed (7.12) · Falcon Status has no value');
  assert.equal(F.reqResult(f, mac(7, [falcon('7.12')])).state, 'unknown');          // attributes not read
  assert.equal(F.reqResult(w, M[0]).state, 'met');
  assert.equal(F.reqResult(w, M[1]).state, 'failed');
  assert.equal(F.reqResult(w, M[3]).state, 'unknown');
  const contains = { kind: 'attribute', check: { attribute: 'Falcon Status', match: 'contains', value: 'RUN' } };
  assert.equal(F.reqResult(contains, C[0]).state, 'met');
  assert.equal(F.reqResult({ kind: 'attribute', check: { attribute: 'Falcon Status', match: 'any' } }, C[1]).state, 'met');
});

test('reqStats and complianceRows count managed devices at the sites, apart and together', () => {
  const s = F.reqStats(reqs[0], C);
  assert.equal(s.applies, 4);                    // the unmanaged Mac is left out
  assert.deepEqual([s.met, s.failed.length, s.unknown.length, s.judged], [1, 2, 1, 3]);
  const w = F.reqStats(reqs[2], M);
  assert.equal(w.applies, 3);                    // iPad 12 is at a site the profile isn't required at
  assert.deepEqual(F.complianceCounts(F.complianceRows(reqs, C, M)), { devices: 7, compliant: 2, failing: 3, unknown: 2, judged: 5 });
  assert.deepEqual(F.complianceCounts(F.complianceRows(reqs, C, M, 'mac')), { devices: 4, compliant: 1, failing: 2, unknown: 1, judged: 3 });
  assert.deepEqual(F.complianceCounts(F.complianceRows(reqs, C, M, 'mobile')), { devices: 3, compliant: 1, failing: 1, unknown: 1, judged: 2 });
  assert.equal(F.deviceCompliance(M[2], reqs).state, 'none');
  assert.equal(F.deviceCompliance(C[1], reqs).results.filter(x => x.state === 'failed').length, 2);
});

test('each requirement is an alert on the Overview, with the devices that fail it', () => {
  const alerts = F.attentionAlerts({ computers: C, mobile: M, targets: F.fleetTargets(C, M), staleDays: 30, trackedApps: [], requirements: reqs }).filter(a => a.id.startsWith('req:'));
  assert.deepEqual(alerts.map(a => [a.id, a.n, a.tone]), [['req:crowdstrike-falcon', 2, 'bad'], ['req:splashtop-streamer', 1, 'bad'], ['req:wi-fi', 1, 'bad']]);
  assert.equal(alerts[0].title, '2 computers do not meet “CrowdStrike Falcon”');
  assert.deepEqual(alerts[0].list, { page: 'compliance', id: 'crowdstrike-falcon' });
});

test('the compliance report prints for both platforms together and for each apart', () => {
  const base = { type: 'compliance', site: 'all', computers: C, mobile: M, sites: { 1: 'North', 2: 'South' }, trackedApps: [], requirements: reqs,
    orgName: 'Example', reportedBy: 'IT', history: [], dataAsOf: Date.parse('2026-12-01T00:00:00Z'), now: new Date('2026-12-01T12:00:00Z') };
  const all = buildReport({ ...base, variant: 'overview', compliancePlatform: 'all' }).html;
  assert.match(all, /By platform/);
  assert.match(all, /CrowdStrike Falcon/);
  assert.match(all, /Wi-Fi/);
  const macs = buildReport({ ...base, variant: 'detailed', compliancePlatform: 'mac' }).html;
  assert.doesNotMatch(macs, /By platform/);
  assert.doesNotMatch(macs, /iPad 11/);
  assert.match(macs, /Mac 2/);
  assert.match(macs, /Version 7\.1; needs 7\.10 or newer/);
  assert.throws(() => buildReport({ ...base, variant: 'overview', requirements: [] }), err => err.userError && /No compliance requirements/.test(err.message));
  assert.throws(() => buildReport({ ...base, variant: 'overview', requirements: reqs.slice(0, 2), compliancePlatform: 'mobile' }), err => err.userError);
});
