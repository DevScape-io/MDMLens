'use strict';
// Tests for public/shared/fleet.js: the calculations behind every number on the
// page and in the PDF reports (versions, patching targets, what hardware can
// run, stale devices, FileVault, tracked apps, trends).
//
//   node --test test/fleet.test.js

const { describe, test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const F = require(path.join(__dirname, '..', 'public', 'shared', 'fleet.js'));
const PRODUCTS = require(path.join(__dirname, '..', 'public', 'shared', 'apple-products.json'));
const rows = PRODUCTS.products || PRODUCTS;

const mac = (operatingSystemVersion, hardwareModel = 'MacBook Air (M2, 2022)', more = {}) => ({ operatingSystemVersion, hardwareModel, ...more });
const pad = (osVersion, model = 'iPad (9th generation)', more = {}) => ({ osVersion, model, ...more });
const bits = (list, fn) => list.map(d => (fn(d) ? '1' : '0')).join('');

beforeEach(() => F.setProductDb(rows));

describe('versions', () => {
  test('trailing zeros are dropped so one release is one row', () => {
    assert.equal(F.normalizeVersion('26.5.0'), '26.5');
    assert.equal(F.normalizeVersion('26.0'), '26');
    assert.equal(F.normalizeVersion('26.0.1'), '26.0.1');
    assert.equal(F.normalizeVersion('0'), '0');
  });

  test('versions compare number by number, not as text', () => {
    assert.equal(F.compareVersions('2.4.10', '2.4.9'), 1);
    assert.equal(F.compareVersions('2.4', '2.4.0'), 0);
    assert.equal(F.compareVersions('17.7.2', '18'), -1);
  });

  test('major versions: macOS 10.x keeps its second number', () => {
    assert.equal(F.getMacMajor('10.15.7'), '10.15');
    assert.equal(F.getMacMajor('14.7.1'), '14');
    assert.equal(F.getIOSMajor('18.6.2'), '18');
    assert.equal(F.getMacMajor(''), 'Unknown');
  });

  test('the jump from 15 to 26 (macOS) and 18 to 26 (iOS) is one step', () => {
    assert.equal(F.macOrd('26') - F.macOrd('15'), 1);
    assert.equal(F.iosOrd('26') - F.iosOrd('18'), 1);
    assert.equal(F.macOrd('27') - F.macOrd('26'), 1);
    assert.ok(F.macOrd('10.15') < F.macOrd('11'));
    assert.equal(F.macOrd('nonsense'), -1);
    assert.equal(F.macMajorAt(F.macOrd('26') - 1), 15);
    assert.equal(F.iosMajorAt(F.iosOrd('26') - 1), 18);
  });

  test('version stats: newest first, Unknown last, latest major found from the fleet', () => {
    const s = F.versionStats([mac('15.6'), mac('26.1'), mac('26.1.0'), mac(''), mac('14.7')], 'operatingSystemVersion', 'mac');
    assert.deepEqual(s.all.map(r => [r.label, r.count]), [['26.1', 2], ['15.6', 1], ['14.7', 1], ['Unknown', 1]]);
    assert.equal(s.latestMajor, '26');
    assert.equal(s.onLatest, 2);
    assert.equal(s.total, 5);
  });
});

describe('patching target', () => {
  const C = [mac('26.1'), mac('15.6'), mac('14.7'), mac('')];
  const M = [pad('26.1'), pad('18.6'), pad('17.7'), pad('')];

  test('default: only the newest major version meets it', () => {
    const L = F.fleetTargets(C, M);
    assert.equal(L.mac.target.mode, 'latest');
    assert.ok(L.mac.target.isDefault);
    assert.equal(bits(C, c => F.meetsMacTarget(c, L)), '1000');
    assert.equal(bits(M, d => F.meetsIOSTarget(d, L)), '1000');
  });

  test('"previous": the newest major or the one before, across the version jump', () => {
    const L = F.fleetTargets(C, M, { mac: { mode: 'previous' }, ios: { mode: 'previous' } });
    assert.equal(bits(C, c => F.meetsMacTarget(c, L)), '1100');
    assert.equal(bits(M, d => F.meetsIOSTarget(d, L)), '1100');
    assert.match(L.mac.target.label, /macOS 15 or newer/);
  });

  test('"minimum": a set version or anything newer', () => {
    const L = F.fleetTargets(C, M, { mac: { mode: 'minimum', version: '15.6' }, ios: { mode: 'minimum', version: '18.6.1' } });
    assert.equal(bits(C, c => F.meetsMacTarget(c, L)), '1100');
    assert.equal(bits(M, d => F.meetsIOSTarget(d, L)), '1000');
  });

  test('a minimum that is not a version falls back to the default', () => {
    const L = F.fleetTargets(C, M, { mac: { mode: 'minimum', version: 'latest please' } });
    assert.equal(L.mac.target.mode, 'latest');
  });

  test('an unknown version never meets a target; an empty fleet meets nothing', () => {
    const L = F.fleetTargets([], []);
    assert.equal(F.meetsMacTarget(mac('26.1'), L), false);
    assert.equal(F.meetsIOSTarget(pad(''), F.fleetTargets(C, M)), false);
  });

  test('"behind" means two or more major versions back', () => {
    const L = F.fleetTargets(C, M);
    assert.equal(bits(M, d => F.isBehind(d, L)), '0010');
  });
});

describe('what the hardware can run', () => {
  test('the product table gives each model its newest OS', () => {
    assert.equal(F.osCeilingForModel('iPad (7th generation)', 'mobile'), 'iPadOS 18');
    assert.equal(F.osCeilingForModel('iPad (6th generation)', 'mobile'), 'iPadOS 17');
    assert.equal(F.osCeilingForModel('MacBook Air (Retina, 13-inch, 2018)', 'computer'), 'macOS 14 Sonoma');
    assert.equal(F.osCeilingForModel('iPad (9th generation)', 'mobile'), null);       // runs the current OS
    assert.equal(F.osCeilingForModel('Some Future Device', 'mobile'), null);          // nothing known: not capped
  });

  test('without the product table the built-in rules still cap old hardware', () => {
    F.setProductDb([]);
    assert.match(F.osCeilingForModel('iPad Air 2', 'mobile'), /^iPadOS \d+$/);
    assert.equal(F.osCeilingForModel('MacBook Pro (15-inch, 2018)', 'computer'), 'macOS 14 Sonoma');
    assert.equal(F.osCeilingForModel('MacBook Air (M2, 2022)', 'computer'), null);
  });

  test('capped hardware cannot meet a target above its ceiling; everything else can', () => {
    const M = [pad('18.7', 'iPad (7th generation)'), pad('17.7', 'iPad (6th generation)'), pad('18.6'), pad('26.1'), pad('18.6', 'Some Future Device')];
    const C = [mac('14.7', 'MacBook Air (Retina, 13-inch, 2018)'), mac('15.6'), mac('26.1')];
    const L = F.fleetTargets(C, M);
    assert.equal(bits(M, d => F.iosCanMeetTarget(d, L)), '00111');
    assert.equal(bits(C, c => F.macCanMeetTarget(c, L)), '011');
  });

  test('a looser target brings older hardware back in', () => {
    const M = [pad('18.7', 'iPad (7th generation)'), pad('17.7', 'iPad (7th generation)'), pad('17.7', 'iPad (6th generation)'), pad('26.1')];
    const L = F.fleetTargets([], M, { ios: { mode: 'previous' } });
    assert.equal(bits(M, d => F.meetsIOSTarget(d, L)), '1001');
    assert.equal(bits(M, d => F.iosCanMeetTarget(d, L)), '1101');      // a 7th generation on 17 can still reach 18; a 6th cannot
  });

  test('a device that already meets the target counts as able, whatever the table says', () => {
    const d = pad('26.1', 'iPad (7th generation)');
    assert.equal(F.iosCanMeetTarget(d, F.fleetTargets([], [d])), true);
  });
});

describe('device state', () => {
  const NOW = Date.parse('2026-11-26T12:00:00Z');

  test('stale: not seen for the set number of days; no date means not flagged', () => {
    const seen = days => ({ lastContactTime: new Date(NOW - days * 86400000).toISOString() });
    assert.equal(F.isStale(seen(29), 30, NOW), false);
    assert.equal(F.isStale(seen(30), 30, NOW), true);
    assert.equal(F.isStale({}, 30, NOW), false);
    assert.equal(F.daysSinceSeen({ lastInventory: '2026-11-16T12:00:00+0000' }, NOW), 10);   // Jamf's offset without a colon
    assert.equal(F.parseFleetDate('1970-01-01T00:00:00Z'), null);                            // Jamf's "never"
  });

  test('sites: a missing, zero or empty site is "no site"', () => {
    assert.deepEqual([{ siteId: 3 }, { siteId: '0' }, { siteId: null }, {}, { siteId: '' }].map(F.siteKey), ['3', '-1', '-1', '-1', '-1']);
    const list = [{ siteId: 1 }, { siteId: 2 }, {}];
    assert.equal(F.bySite(list, 'all').length, 3);
    assert.equal(F.bySite(list, '-1').length, 1);
    assert.equal(F.bySite(list, '2').length, 1);
  });

  test('FileVault, recovery key and bootstrap token states', () => {
    assert.equal(F.fvState({ fileVault2Status: 'ALL_ENCRYPTED' }), 'encrypted');
    assert.equal(F.fvState({ fvPartitionState: 'ENCRYPTING', fileVault2Status: 'ALL_ENCRYPTED' }), 'encrypting');
    assert.equal(F.fvState({ fileVault2Status: 'NOT_ENCRYPTED' }), 'off');
    assert.equal(F.fvState({ fvEnabled: false }), 'off');
    assert.equal(F.fvState({}), 'unknown');
    assert.deepEqual(['VALID', 'INVALID', '', 'NOT_APPLICABLE'].map(s => F.recoveryKeyState({ recoveryKeyStatus: s })), ['escrowed', 'invalid', 'unknown', 'none']);
    assert.equal(F.tokenState({ mdmManaged: false, bootstrapTokenEscrowedStatus: 'ESCROWED' }), null);
    assert.equal(F.tokenState({ mdmManaged: true, bootstrapTokenEscrowedStatus: 'NOT_ESCROWED' }), 'warn');
    assert.equal(F.tokenState({ mdmManaged: true }), 'unknown');
  });

  test('roles: counted per role, biggest first, "no role" last', () => {
    const M = [pad('26.1', undefined, { role: 'Student', managed: true }), pad('18.6', undefined, { role: 'Student' }), pad('26.1', undefined, { role: ' Teacher ' }), pad('26.1'), pad('26.1'), pad('26.1')];
    const stats = F.roleStats(M, F.fleetTargets([], M), 30);
    assert.deepEqual(stats.map(s => [s.role, s.count]), [['Student', 2], ['Teacher', 1], ['', 3]]);
    assert.deepEqual([stats[0].managed, stats[0].onTarget], [1, 1]);
  });
});

describe('tracked apps', () => {
  const app = (bundleId, version) => ({ bundleId, version });
  const dev = (id, siteId, apps, managed = true) => ({ id, siteId, managed, model: 'iPad (9th generation)', applications: apps });
  const M = [
    dev(1, 1, [app('org.Example.A', '2.0')]),
    dev(2, 1, [app('org.example.a', '1.9')]),
    dev(3, 2, [app('org.example.a', '2.1')]),
    dev(4, 2, [app('org.example.b', '1.0')]),
    dev(5, 1, [app('org.example.a', '1.0')], false),      // unmanaged devices report no apps
  ];

  test('installs match the bundle id whatever its capitals; older than the target is outdated', () => {
    const s = F.appStats({ name: 'A', bundleId: 'org.example.a', targetVersion: '2.0' }, M);
    assert.deepEqual(s.devices.map(r => r.device.id), [1, 2, 3]);
    assert.deepEqual(s.outdated.map(r => r.device.id), [2]);
  });

  test('an app limited to some sites ignores the others', () => {
    const s = F.appStats({ name: 'A', bundleId: 'org.example.a', targetVersion: '2.0', sites: ['2'] }, M);
    assert.deepEqual(s.devices.map(r => r.device.id), [3]);
    assert.equal(s.outdated.length, 0);
  });
});

describe('trends', () => {
  const day = { sites: {
    1: { c: 4, cM: 3, cT: 2, cC: 3, cS: 1, fvOn: 2, fvK: 3, m: 10, mM: 9, mT: 5, mC: 8, mS: 2, aI: 6, aT: 3 },
    2: { c: 1, cM: 1, cT: 1, cS: 0, fvOn: 1, fvK: 1, m: 0, mM: 0, mT: 0, mS: 0, aI: 0, aT: 0 },      // an older day: no cC / mC
  } };
  const value = (id, counts) => F.TREND_METRICS.find(m => m.id === id).value(counts);

  test('a day adds up for all sites or gives one site; missing fields count as zero', () => {
    const all = F.dayCounts(day, 'all'), south = F.dayCounts(day, '2');
    assert.deepEqual([all.c, all.cT, all.m, all.mT, all.cC, all.mC], [5, 3, 10, 5, 3, 8]);
    assert.deepEqual([south.c, south.m, south.cC], [1, 0, 0]);
    assert.equal(F.dayCounts(day, '9').c, 0);
  });

  test('each measure is worked out from the counts; nothing to divide by gives no value', () => {
    const all = F.dayCounts(day, 'all'), south = F.dayCounts(day, '2');
    assert.equal(value('mac', all), 60);
    assert.equal(value('ios', all), 50);
    assert.equal(value('mgd', all), 13 / 15 * 100);
    assert.equal(value('fv', all), 75);
    assert.equal(value('apps', all), 50);
    assert.equal(value('stale', all), 3);
    assert.equal(value('ios', south), null);
    assert.equal(value('apps', south), null);
  });

  test('every measure has an id and a label, and only the two counts are lower-is-better', () => {
    assert.deepEqual(F.TREND_METRICS.map(m => m.id).sort(), ['apps', 'exploited', 'firewall', 'fv', 'ios', 'mac', 'mgd', 'stale']);
    assert.ok(F.TREND_METRICS.every(m => m.label && typeof m.value === 'function'));
    assert.deepEqual(F.TREND_METRICS.filter(m => m.lowerIsBetter).map(m => m.id), ['stale', 'exploited']);
  });
});

test('ableTrend: the second OS number over time skips days saved before it was recorded', () => {
  const mac = F.TREND_METRICS.find(m => m.id === 'mac'), stale = F.TREND_METRICS.find(m => m.id === 'stale');
  const day = (t, cT, c, cC) => ({ t, counts: { cT, c, cC } });
  assert.equal(F.ableTrend(stale, [day(1, 5, 10, 8)]), null);                      // not an OS measure
  assert.equal(F.ableTrend(mac, [day(1, 5, 10, 0), day(2, 6, 10, 0)]), null);      // never recorded
  const t = F.ableTrend(mac, [day(1, 5, 10, 0), day(2, 6, 10, 8), day(3, 7, 10, 8)]);
  assert.equal(t.days, 2);
  assert.equal(t.first.t, 2);
  assert.equal(t.last.v, 87.5);
  assert.equal(t.diff, 12.5);
});

test('replacementList: only hardware that cannot run an OS meeting the target, with what it can run', () => {
  const computers = [mac('26.1'), mac('12.7.6', 'MacBook Air (13-inch, 2017)', { name: 'old-air' }), mac('15.2')];
  const mobile = [pad('17.7.2', 'iPad (6th generation)', { name: 'old-pad' }), pad('18.1'), pad('26.0')];
  const L = F.fleetTargets(computers, mobile);
  const list = F.replacementList(computers, mobile, L);
  assert.deepEqual(list.map(x => x.d.name), ['old-air', 'old-pad']);
  assert.deepEqual(list.map(x => [x.mac, x.type]), [[true, 'Mac laptop'], [false, 'iPad']]);
  assert.ok(list.every(x => x.cap && x.model));
  // The same test as the "can run it" figure: the two always add up.
  assert.equal(list.filter(x => x.mac).length, computers.length - computers.filter(c => F.macCanMeetTarget(c, L)).length);
  assert.equal(list.filter(x => !x.mac).length, mobile.length - mobile.filter(d => F.iosCanMeetTarget(d, L)).length);
  // A looser target keeps more hardware in line.
  const loose = F.fleetTargets(computers, mobile, { mac: { mode: 'minimum', version: '12' }, ios: { mode: 'minimum', version: '17' } });
  assert.deepEqual(F.replacementList(computers, mobile, loose), []);
});

describe('needs attention: the alert list the page shows and the server sends notices about', () => {
  const NOW = Date.parse('2026-11-20T12:00:00Z'), ago = days => new Date(NOW - days * 86400000).toISOString();
  const computers = [
    mac('26.1', undefined, { mdmManaged: true, bootstrapTokenEscrowedStatus: 'ESCROWED', lastContactTime: ago(1), siteId: '1' }),
    mac('26.1', undefined, { mdmManaged: true, bootstrapTokenEscrowedStatus: 'NOT_ESCROWED', lastContactTime: ago(45), siteId: '1' }),
    mac('15.6', undefined, { mdmManaged: false, lastContactTime: ago(2), siteId: '2' }),
  ];
  const app = (version, bundleId = 'com.example.forms') => [{ name: 'Forms', version, bundleId }];
  const mobile = [
    pad('26.1', undefined, { managed: true, lastInventory: ago(1), siteId: '1', applications: app('2.0') }),
    pad('18.6', undefined, { managed: true, lastInventory: ago(1), siteId: '1', applications: app('1.4') }),
    pad('17.7', undefined, { managed: true, lastInventory: ago(31), siteId: '2', applications: app('1.4') }),
    pad('16.7', undefined, { managed: false, lastInventory: ago(1), siteId: '2' }),
  ];
  const trackedApps = [{ name: 'Forms', bundleId: 'com.example.forms' }];
  const list = (more = {}) => F.attentionAlerts({ computers, mobile, targets: F.fleetTargets(computers, mobile), staleDays: 30, trackedApps, now: NOW, ...more });

  test('the fixed alerts come first, in order, then one per tracked app', () => {
    assert.deepEqual(list().map(a => a.id), ['exploited-computers', 'exploited-mobile', 'unmanaged-computers', 'bootstrap-token', 'unmanaged-mobile', 'mobile-behind', 'stale-computers', 'stale-mobile',
      'mdm-profile-computers', 'mdm-profile-mobile', 'jamf-services', 'os-ended-computers', 'os-ended-mobile',
      'sip-off', 'firewall-off', 'gatekeeper-off', 'low-disk-computers', 'low-disk-mobile', 'app:com.example.forms']);
    assert.equal(list({ trackedApps: [] }).length, 18);
  });

  test('counts, titles and notes are worded as the Overview words them', () => {
    const by = Object.fromEntries(list().map(a => [a.id, a]));
    assert.deepEqual(Object.fromEntries(list().map(a => [a.id, a.n])), {
      'unmanaged-computers': 1, 'bootstrap-token': 1, 'unmanaged-mobile': 1, 'mobile-behind': 2, 'stale-computers': 1, 'stale-mobile': 1,
      'mdm-profile-computers': 0, 'mdm-profile-mobile': 0, 'jamf-services': 0, 'app:com.example.forms': 2,
      'exploited-computers': 0, 'exploited-mobile': 0, 'os-ended-computers': 0, 'os-ended-mobile': 0,
      'sip-off': 0, 'firewall-off': 0, 'gatekeeper-off': 0, 'low-disk-computers': 0, 'low-disk-mobile': 0,
    });
    assert.equal(by['unmanaged-computers'].title, '1 computer is unmanaged');
    assert.equal(by['bootstrap-token'].title, '1 computer has no Bootstrap token escrowed');
    assert.equal(by['unmanaged-mobile'].title, '1 mobile device is unmanaged');
    assert.equal(by['mobile-behind'].title, '2 mobile devices are two or more major versions behind');
    assert.equal(by['mobile-behind'].note, 'Latest in the fleet is version 26');
    assert.equal(by['stale-computers'].title, '1 computer not seen in 30+ days');
    assert.equal(by['stale-computers'].name, 'Computers not seen in 30+ days');
    assert.equal(by['stale-mobile'].title, '1 mobile device not seen in 30+ days');
    assert.equal(by['app:com.example.forms'].title, 'Forms is out of date on 2 mobile devices');
    assert.equal(by['app:com.example.forms'].note, 'Tracked app · installed version is older than 2.0');
    assert.equal(by['app:com.example.forms'].name, 'Forms out of date');
    assert.deepEqual(list().map(a => a.tone), ['bad', 'bad', 'bad', 'warn', 'bad', 'warn', 'warn', 'warn', 'warn', 'warn', 'warn', 'warn', 'warn', 'bad', 'warn', 'warn', 'warn', 'warn', 'warn']);
  });


  test('MDM profiles expiring within 30 days are counted on managed devices only', () => {
    const day = 86400000, at = n => new Date(+NOW + n * day).toISOString();
    const macs = [
      { mdmManaged: true, mdmProfileExpires: at(10) }, { mdmManaged: true, mdmProfileExpires: at(-2) },
      { mdmManaged: true, mdmProfileExpires: at(45) }, { mdmManaged: false, mdmProfileExpires: at(3) }, { mdmManaged: true },
    ];
    const pads = [{ managed: true, mdmProfileExpires: at(30) }, { managed: true, mdmProfileExpires: at(31) }];
    const by = Object.fromEntries(F.attentionAlerts({ computers: macs, mobile: pads, targets: F.fleetTargets(macs, pads), staleDays: 30, trackedApps: [], now: NOW }).map(a => [a.id, a]));
    assert.equal(by['mdm-profile-computers'].n, 2);
    assert.equal(by['mdm-profile-computers'].title, '2 computers have their MDM profile expiring within 30 days');
    assert.deepEqual(by['mdm-profile-computers'].list, { page: 'computers', query: { filter: 'mdm-expiring' } });
    assert.equal(by['mdm-profile-mobile'].n, 1);
    assert.equal(by['mdm-profile-mobile'].title, '1 mobile device has its MDM profile expiring within 30 days');
  });

  test('Jamf Pro tokens and certificates: within 30 days warns, within 7 is critical', () => {
    const day = 86400000, at = n => new Date(+NOW + n * day + 3600000).toISOString();
    const services = (...days) => [{ kind: 'ade', label: 'Automated Device Enrollment token', items: days.map((d, i) => ({ name: `T${i}`, expires: at(d) })) }];
    const svc = s => list({ services: s }).find(a => a.id === 'jamf-services');
    assert.equal(svc(services(40)).n, 0);
    assert.equal(svc(services(20)).tone, 'warn');
    assert.equal(svc(services(20)).title, 'Automated Device Enrollment token “T0” expires in 20 days');
    assert.equal(svc(services(5)).tone, 'bad');
    assert.equal(svc(services(-3)).title, 'Automated Device Enrollment token “T0” expired 3 days ago');
    const two = svc(services(25, 6, 90));
    assert.equal(two.n, 2);
    assert.equal(two.tone, 'bad');
    assert.equal(two.title, '2 Jamf Pro tokens or certificates expire within 30 days');
    assert.equal(svc([{ kind: 'vpp', status: 'refused', items: [] }]).n, 0);
    assert.deepEqual(F.serviceExpiries(services(25, 6), NOW).map(x => x.name), ['T1', 'T0']);
  });
  test('each alert says where its devices are listed', () => {
    const by = Object.fromEntries(list().map(a => [a.id, a.list]));
    assert.deepEqual(by['unmanaged-computers'], { page: 'computers', query: { filter: 'unmanaged' } });
    assert.deepEqual(by['bootstrap-token'], { page: 'computers', query: { filter: 'token' } });
    assert.deepEqual(by['mobile-behind'], { page: 'mobile', query: { filter: 'behind' } });
    assert.deepEqual(by['stale-mobile'], { page: 'mobile', query: { filter: 'stale' } });
    assert.deepEqual(by['app:com.example.forms'], { page: 'apps', id: 'com.example.forms' });
  });

  test('plurals, large numbers and a caller-supplied number format', () => {
    const many = Array.from({ length: 1284 }, () => mac('26.1', undefined, { mdmManaged: false }));
    const a = F.attentionAlerts({ computers: many, mobile: [], targets: F.fleetTargets(many, []), staleDays: 45, trackedApps: [] });
    const by = list => Object.fromEntries(list.map(x => [x.id, x]));
    assert.equal(by(a)['unmanaged-computers'].title, '1,284 computers are unmanaged');
    assert.equal(by(a)['bootstrap-token'].title, '0 computers have no Bootstrap token escrowed');
    assert.equal(by(a)['stale-computers'].title, '0 computers not seen in 45+ days');
    const b = F.attentionAlerts({ computers: many, mobile: [], targets: F.fleetTargets(many, []), staleDays: 45, trackedApps: [], fmt: n => `#${n}` });
    assert.equal(by(b)['unmanaged-computers'].title, '#1284 computers are unmanaged');
  });

  test('one site in view: an app is still measured against the newest version in the whole fleet', () => {
    const south = mobile.filter(d => d.siteId === '2'), targets = F.fleetTargets(computers, mobile);
    const alone = F.attentionAlerts({ computers: [], mobile: south, targets, staleDays: 30, trackedApps, now: NOW }).pop();
    const inFleet = F.attentionAlerts({ computers: [], mobile: south, fleetMobile: mobile, targets, staleDays: 30, trackedApps, now: NOW }).pop();
    assert.equal(alone.n, 0);
    assert.equal(inFleet.n, 1);
  });

  test('seenDays leaves out devices not seen for longer, and the lists it links to carry ?seen=', () => {
    const all = Object.fromEntries(list().map(a => [a.id, a])), by = Object.fromEntries(list({ seenDays: 30 }).map(a => [a.id, a]));
    // The Mac last seen 45 days ago (no Bootstrap token) and the iPad seen 31 days ago (old Forms) drop out.
    assert.equal(by['bootstrap-token'].n, 0);
    assert.equal(by['stale-computers'].n, 0);
    assert.equal(by['stale-mobile'].n, 0);
    assert.equal(by['app:com.example.forms'].n, all['app:com.example.forms'].n - 1);
    assert.equal(by['unmanaged-computers'].n, 1);
    assert.equal(by['unmanaged-mobile'].n, 1);
    assert.deepEqual(by['unmanaged-computers'].list, { page: 'computers', query: { filter: 'unmanaged', seen: 30 } });
    assert.deepEqual(by['app:com.example.forms'].list, { page: 'apps', id: 'com.example.forms', query: { seen: 30 } });
    assert.equal(by['jamf-services'].list.query, undefined);
    // A device with no date is kept; off, empty or out of range is every device.
    assert.equal(list({ seenDays: 30, computers: [mac('26.1', undefined, { mdmManaged: false, siteId: '1' })] }).find(a => a.id === 'unmanaged-computers').n, 1);
    for (const v of [null, 0, '', 4000, 2.5]) assert.equal(list({ seenDays: v }).find(a => a.id === 'bootstrap-token').n, 1, String(v));
    assert.equal(F.seenLimit('30'), 30);
  });

  test('each alert has an area, one of the tiles on the page', () => {
    const by = Object.fromEntries(list().map(a => [a.id, a.area]));
    assert.equal(by['exploited-computers'], 'Security');
    assert.equal(by['firewall-off'], 'Security');
    assert.equal(by['unmanaged-mobile'], 'Management');
    assert.equal(by['stale-computers'], 'Management');
    assert.equal(by['low-disk-computers'], 'Apps and storage');
    assert.equal(by['app:com.example.forms'], 'Apps and storage');
    assert.equal(by['jamf-services'], 'Jamf Pro');
    assert.ok(list().every(a => F.ATTENTION_AREAS.includes(a.area)));
  });
});

test('tracked Mac apps are counted on managed Macs', () => {
  const mac = (id, version, more = {}) => ({ id, mdmManaged: true, siteId: '1', operatingSystemVersion: '26.1', applications: version ? [{ bundleId: 'com.google.chrome', version }] : [], ...more });
  const C = [mac(1, '131.0'), mac(2, '120.0'), mac(3, null), mac(4, '100.0', { mdmManaged: false })];
  const M = [{ id: 9, managed: true, model: 'iPad (9th generation)', applications: [{ bundleId: 'com.google.chrome', version: '1.0' }] }];
  const spec = { name: 'Chrome', bundleId: 'com.google.chrome', platform: 'mac' };
  assert.equal(F.appPlatform(spec), 'mac');
  assert.equal(F.appPlatform({ bundleId: 'x' }), 'mobile');
  assert.equal(F.appDevices(spec, C, M), C);
  const a = F.appStats(spec, F.appDevices(spec, C, M));
  assert.equal(a.installed, 2);                     // the unmanaged Mac is not counted, the iPad never is
  assert.equal(a.target, '131.0');
  assert.deepEqual(a.outdated.map(r => r.device.id), [2]);
  assert.equal(F.scopeNoun(F.appScope(C)), 'Macs');
  assert.equal(F.osLabel(C[0]), 'macOS 26.1');
  const alert = F.attentionAlerts({ computers: C, mobile: M, targets: F.fleetTargets(C, M), staleDays: 30, trackedApps: [spec] }).pop();
  assert.equal(alert.title, 'Chrome is out of date on 1 computer');
  assert.equal(alert.noun, 'computer');
});

test('OS update progress: devices below target that can reach it, by their update plan', () => {
  const pad = (id, v, more = {}) => ({ id, managed: true, model: 'iPad (10th generation)', osVersion: v, ...more });
  const M = [pad(1, '18.6'), pad(2, '18.6'), pad(3, '18.6'), pad(4, '18.6'), pad(5, '26.1'), pad(6, '18.6', { managed: false })];
  const L = F.fleetTargets([], M);
  const plans = [
    { type: 'mobile', id: '1', state: 'pending' }, { type: 'mobile', id: '2', state: 'failed', reasons: ['x'] },
    { type: 'mobile', id: '3', state: 'canceled' }, { type: 'computer', id: '4', state: 'pending' }, { type: 'mobile', id: '5', state: 'done' },
  ];
  const up = F.osUpdateProgress(M, plans, L, false);
  assert.equal(up.behind, 4);                       // on target (5) and unmanaged (6) are left out
  assert.deepEqual(up.counts, { pending: 1, failed: 1, done: 0, none: 2 });   // canceled and another platform's plan count as none
  assert.deepEqual(F.osUpdateProgress([], plans, L, true).counts, { pending: 0, failed: 0, done: 0, none: 0 });
});
