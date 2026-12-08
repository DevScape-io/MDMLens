'use strict';
// Tests for the security measures: the Apple security feed (lib/apple-security.js)
// and what fleet.js counts with it — devices missing security updates, actively
// exploited flaws, OS lines Apple no longer patches, patch speed — plus the Mac
// security settings and free space.
//
//   node --test test/security.test.js

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const F = require(path.join(__dirname, '..', 'public', 'shared', 'fleet.js'));
const S = require(path.join(__dirname, '..', 'lib', 'apple-security.js'));

// A small feed in the shape of SOFA v2 (newest first, as SOFA lists them).
const rel = (ProductVersion, ReleaseDate, ActivelyExploitedCVEs = [], UniqueCVEsCount = 3) => ({
  ProductVersion, ReleaseDate: `${ReleaseDate}T00:00:00Z`, ActivelyExploitedCVEs, UniqueCVEsCount,
  SecurityInfo: `https://support.apple.com/en-us/${ProductVersion.replace(/\./g, '')}`, CVEs: {},
});
const RAW_MAC = {
  OSVersions: [
    { OSVersion: 'Tahoe 26', SecurityReleases: [rel('26.3', '2026-11-09', ['CVE-2026-1003']), rel('26.2', '2026-10-01'), rel('26.1', '2026-09-01', ['CVE-2026-1001']), rel('26.0', '2026-08-01')] },
    { OSVersion: 'Sequoia 15', SecurityReleases: [rel('15.8.1', '2026-11-09'), rel('15.8', '2026-09-01', ['CVE-2026-1001'])] },
    { OSVersion: 'Sonoma 14', SecurityReleases: [rel('14.8.9', '2026-07-01', ['CVE-2026-0900']), rel('14.8.8', '2026-05-01')] },
  ],
  XProtectPlistConfigData: { 'com.apple.XProtect': '5377', ReleaseDate: '2026-11-20T18:01:49Z' },
};
const RAW_IOS = {
  OSVersions: [
    { OSVersion: '26', SecurityReleases: [rel('26.3', '2026-11-09', ['CVE-2026-2002', 'CVE-2026-2003']), rel('26.2', '2026-10-01')] },
    { OSVersion: '18', SecurityReleases: [rel('18.7.4', '2026-11-09'), rel('18.7.3', '2026-10-01')] },
  ],
};
const FEED = { fetchedAt: '2026-12-03T00:00:00.000Z', source: 'test', mac: S.compact(RAW_MAC), ios: S.compact(RAW_IOS), xprotect: S.xprotectOf(RAW_MAC) };
const NOW = Date.parse('2026-12-03T12:00:00Z');

const mac = (v, more = {}) => ({ mdmManaged: true, operatingSystemVersion: v, hardwareModel: 'MacBook Air (M2, 2022)', siteId: '1', ...more });
const phone = (v, more = {}) => ({ managed: true, osVersion: v, model: 'iPhone 15', siteId: '1', ...more });

beforeEach(() => F.setSecurityFeed(FEED));
afterEach(() => F.setSecurityFeed(null));

describe('the feed: what is kept of SOFA', () => {
  test('lines and releases newest first, with dates, exploited CVEs, counts and Apple notes', () => {
    assert.deepEqual(FEED.mac.lines.map(l => [l.major, l.name, l.releases.length]), [['26', 'Tahoe 26', 4], ['15', 'Sequoia 15', 2], ['14', 'Sonoma 14', 2]]);
    assert.deepEqual(FEED.mac.lines[0].releases[0], { v: '26.3', date: '2026-11-09', exploited: ['CVE-2026-1003'], cves: 3, url: 'https://support.apple.com/en-us/263' });
    assert.deepEqual(FEED.ios.lines.map(l => l.major), ['26', '18']);
    assert.deepEqual(FEED.xprotect, { version: '5377', date: '2026-11-20' });
  });

  test('anything that does not look right is dropped, not trusted', () => {
    const c = S.compact({ OSVersions: [{ OSVersion: 'Tahoe 26', SecurityReleases: [
      { ProductVersion: '26.3', ReleaseDate: 'not a date' },
      { ProductVersion: '<script>', ReleaseDate: '2026-01-01' },
      { ProductVersion: '26.2', ReleaseDate: '2026-10-01', ActivelyExploitedCVEs: ['CVE-2026-1', 'CVE-2026-12345', 'javascript:x', 'CVE-2026-12345'], SecurityInfo: 'https://evil.example/x', UniqueCVEsCount: -4 },
    ] }] });
    assert.deepEqual(c.lines[0].releases, [{ v: '26.2', date: '2026-10-01', exploited: ['CVE-2026-12345'], cves: null, url: null }]);
    assert.throws(() => S.compact({}), /no OSVersions/);
    assert.throws(() => S.compact({ OSVersions: [{ OSVersion: 'x', SecurityReleases: [] }] }), /no security releases/);
  });

  test('a stored copy is read back, and a damaged one is ignored', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mdml-sec-'));
    const file = path.join(dir, 'apple-security.json');
    fs.writeFileSync(file, JSON.stringify(FEED));
    assert.deepEqual(S.readStored(file), FEED);
    fs.writeFileSync(file, '{"mac":{}}');
    assert.equal(S.readStored(file), null);
    assert.equal(S.readStored(path.join(dir, 'missing.json')), null);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('turned off with APPLE_SECURITY_FEED=off; only https feeds are fetched', async () => {
    const was = process.env.APPLE_SECURITY_FEED, url = process.env.APPLE_SECURITY_FEED_URL;
    try {
      process.env.APPLE_SECURITY_FEED = 'off';
      assert.equal(S.enabled(), false);
      process.env.APPLE_SECURITY_FEED = '';
      assert.equal(S.enabled(), true);
      process.env.APPLE_SECURITY_FEED_URL = 'http://127.0.0.1:9/feeds';
      assert.equal(S.baseUrl(), 'http://127.0.0.1:9/feeds/');
      await assert.rejects(S.fetchFeed(), /must start with https/);
    } finally {
      if (was === undefined) delete process.env.APPLE_SECURITY_FEED; else process.env.APPLE_SECURITY_FEED = was;
      if (url === undefined) delete process.env.APPLE_SECURITY_FEED_URL; else process.env.APPLE_SECURITY_FEED_URL = url;
    }
  });
});

describe('a device and its security updates', () => {
  test('up to date, missing (with the exploited flaws the missing updates fix), or on a line Apple no longer patches', () => {
    assert.equal(F.osExposure(mac('26.3')).state, 'current');
    const e = F.osExposure(mac('26.0.1'));
    assert.deepEqual([e.state, e.missing, e.exploited, e.since, e.latest, e.cves], ['missing', 3, ['CVE-2026-1001', 'CVE-2026-1003'], '2026-09-01', '26.3', 9]);
    assert.deepEqual(F.osExposure(mac('26.2')).exploited, ['CVE-2026-1003']);
    assert.deepEqual([F.osExposure(mac('15.8')).state, F.osExposure(mac('15.8')).exploited], ['missing', []]);
    // Sonoma's newest release is over 90 days older than the newest of any line: Apple has stopped patching it.
    assert.equal(F.osExposure(mac('14.8.9')).state, 'ended');
    // Older than any line SOFA lists.
    assert.equal(F.osExposure(mac('13.7.8')).state, 'ended');
    assert.equal(F.osExposure(phone('17.6')).state, 'ended');
  });

  test('a version with nothing usable, an Apple TV, or no feed at all', () => {
    assert.equal(F.osExposure(mac('')).state, 'unknown');
    assert.equal(F.osExposure(mac('garbage')).state, 'unknown');
    assert.equal(F.osExposure({ managed: true, osVersion: '26.1', model: 'Apple TV 4K (3rd generation)' }), null);
    F.setSecurityFeed(null);
    assert.equal(F.osExposure(mac('26.0')), null);
    assert.equal(F.exploitedExposed(mac('26.0')), false);
  });

  test('a Rapid Security Response suffix and trailing zeros do not change the answer', () => {
    assert.equal(F.osExposure(mac('26.3 (a)')).state, 'current');
    assert.equal(F.osExposure(mac('26.3.0')).state, 'current');
    assert.equal(F.osExposure(phone('26.2.0')).exploited.length, 2);
  });

  test('days missing an update count from the oldest missing release', () => {
    F.setSecurityFeed(FEED);
    assert.equal(F.daysMissingUpdate(mac('26.2'), NOW), 24);              // 26.3 came out 2026-11-09
    assert.equal(F.daysMissingUpdate(mac('26.3'), NOW), 0);
    assert.equal(F.daysMissingUpdate(mac(''), NOW), null);
  });
});

describe('the alerts', () => {
  const alerts = (computers, mobile) => Object.fromEntries(F.attentionAlerts({
    computers, mobile, targets: F.fleetTargets(computers, mobile), staleDays: 30, trackedApps: [], now: NOW,
  }).map(a => [a.id, a]));

  test('exploited flaws and patched-out lines are counted among managed devices only', () => {
    const a = alerts([mac('26.0'), mac('26.2'), mac('26.3'), mac('26.0', { mdmManaged: false }), mac('14.8.9')],
      [phone('26.2'), phone('26.3'), phone('17.6'), phone('26.2', { managed: false })]);
    assert.equal(a['exploited-computers'].n, 2);
    assert.equal(a['exploited-computers'].title, '2 computers are missing a fix for an actively exploited flaw');
    assert.equal(a['exploited-computers'].tone, 'bad');
    assert.deepEqual(a['exploited-computers'].list, { page: 'computers', query: { filter: 'exploited' } });
    assert.equal(a['exploited-mobile'].n, 1);
    assert.equal(a['os-ended-computers'].n, 1);
    assert.equal(a['os-ended-mobile'].title, '1 mobile device is on an iOS or iPadOS version Apple no longer patches');
  });

  test('without the feed they count nothing and say why', () => {
    F.setSecurityFeed(null);
    const a = alerts([mac('26.0')], []);
    assert.equal(a['exploited-computers'].n, 0);
    assert.match(a['exploited-computers'].note, /has not been loaded yet/);
  });

  test('SIP, the firewall and Gatekeeper off on managed Macs; unknown never counts', () => {
    const a = alerts([
      mac('26.3', { sipStatus: 'DISABLED', firewallEnabled: false, gatekeeperStatus: 'DISABLED' }),
      mac('26.3', { sipStatus: 'ENABLED', firewallEnabled: true, gatekeeperStatus: 'APP_STORE_AND_IDENTIFIED_DEVELOPERS' }),
      mac('26.3', { sipStatus: 'NOT_COLLECTED', firewallEnabled: null }),
      mac('26.3', { mdmManaged: false, sipStatus: 'DISABLED', firewallEnabled: false, gatekeeperStatus: 'DISABLED' }),
    ], []);
    assert.deepEqual([a['sip-off'].n, a['firewall-off'].n, a['gatekeeper-off'].n], [1, 1, 1]);
    assert.equal(a['sip-off'].title, '1 computer has System Integrity Protection off');
    assert.equal(a['firewall-off'].title, '1 computer has the firewall off');
    assert.equal(F.gatekeeperState({ gatekeeperStatus: 'APP_STORE' }), 'on');
  });

  test('low on space: under 20 GB on a Mac, under 5 GB on a mobile device, managed only', () => {
    const a = alerts([mac('26.3', { freeMb: 19 * 1024 }), mac('26.3', { freeMb: 21 * 1024 }), mac('26.3', { freeMb: null }), mac('26.3', { freeMb: 1, mdmManaged: false })],
      [phone('26.3', { freeMb: 4 * 1024 }), phone('26.3', { freeMb: 0 }), phone('26.3', { freeMb: 6 * 1024 })]);
    assert.equal(a['low-disk-computers'].n, 1);
    assert.equal(a['low-disk-computers'].title, '1 computer has less than 20 GB free');
    assert.equal(a['low-disk-mobile'].n, 2);
    assert.equal(F.freeGb({ freeMb: 2048 }), 2);
    assert.equal(F.freeGb({}), null);
  });

  test('XProtect is behind only when both versions are known', () => {
    assert.equal(F.xprotectBehind({ xprotectVersion: '5376' }), true);
    assert.equal(F.xprotectBehind({ xprotectVersion: '5377' }), false);
    assert.equal(F.xprotectBehind({}), null);
  });
});

describe('patch speed', () => {
  // Snapshots carry per release day [patched, counted] managed devices.
  const day = (date, rd, site = '1') => ({ date, sites: { [site]: { rd } } });

  test('the release days of the last six months, newest first', () => {
    assert.deepEqual(F.releaseDays(NOW), { mac: ['2026-11-09', '2026-10-01', '2026-09-01', '2026-08-01', '2026-07-01'], ios: ['2026-11-09', '2026-10-01'] });
  });

  test('a device is patched for a day when it has every update of its line released up to then', () => {
    assert.equal(F.patchedFor(mac('26.2'), '2026-10-01'), true);
    assert.equal(F.patchedFor(mac('26.2'), '2026-11-09'), false);
    assert.equal(F.patchedFor(mac('15.8.1'), '2026-11-09'), true);
    assert.equal(F.patchedFor(mac('14.8.9'), '2026-07-01'), false, 'a line Apple has stopped patching never counts as patched');
    assert.equal(F.patchedFor(mac('26.3', { mdmManaged: false }), '2026-11-09'), null);
    assert.equal(F.patchedFor(mac(''), '2026-11-09'), null);
  });

  test('days to reach the goal from the daily snapshots, with "at most" when it was already met on the first one', () => {
    const history = [
      day('2026-10-01', { mac: { '2026-10-01': [10, 100] } }),
      day('2026-10-05', { mac: { '2026-10-01': [80, 100] } }),
      day('2026-10-08', { mac: { '2026-10-01': [92, 100] } }),
      day('2026-11-20', { mac: { '2026-11-09': [50, 100], '2026-09-01': [99, 100] } }),
    ];
    const devices = [mac('26.3'), mac('26.2'), phone('26.3')];
    const rows = F.patchSpeed(history, 'all', devices, NOW);
    const by = (p, d) => rows.find(r => r.platform === p && r.day === d);
    assert.deepEqual(['days', 'atMost', 'reached'].map(k => by('mac', '2026-10-01')[k]), [7, false, '2026-10-08']);
    assert.deepEqual(['days', 'atMost'].map(k => by('mac', '2026-09-01')[k]), [80, true]);
    assert.deepEqual(['days', 'now', 'counted', 'age'].map(k => by('mac', '2026-11-09')[k]), [null, 50, 2, 24]);
    assert.deepEqual(by('mac', '2026-11-09').versions, [{ v: '26.3', exploited: 1 }, { v: '15.8.1', exploited: 0 }]);
    assert.equal(by('ios', '2026-11-09').now, 100);
    assert.deepEqual(F.patchSpeedMedian(rows, 'mac'), { days: 7, of: 1 });          // the "at most 80" is left out
    assert.equal(by('mac', '2026-10-01').tracked, true);
    assert.equal(F.patchSpeedMedian(rows, 'ios'), null);
  });

  test('a site is measured on its own', () => {
    const history = [{ date: '2026-10-02', sites: { 1: { rd: { mac: { '2026-10-01': [95, 100] } } }, 2: { rd: { mac: { '2026-10-01': [5, 100] } } } } }];
    const rows = site => F.patchSpeed(history, site, [], NOW).find(r => r.platform === 'mac' && r.day === '2026-10-01');
    assert.equal(rows('1').days, 1);
    assert.equal(rows('2').days, null);
    assert.equal(rows('all').days, null, '100 of 200 is 50%');
  });
});

describe('the stats dashboard', () => {
  test('exposure, firewall and patch speed figures, and none of them without the feed', () => {
    const computers = [mac('26.0', { firewallEnabled: true }), mac('26.3', { firewallEnabled: false })];
    const d = F.dashboardNumbers({ computers, mobile: [phone('26.2')], history: [], now: NOW });
    assert.deepEqual([d.now.exploited, d.now.exploitedComputers, d.now.exploitedMobile, d.now.securityCounted, d.now.fwOn, d.now.fwKnown], [2, 1, 1, 3, 1, 2]);
    assert.equal(d.patchSpeed.goal, 90);
    assert.equal(d.patchSpeed.mac.latest.day, '2026-11-09');
    assert.equal(d.patchSpeed.mac.latest.now, 50);
    F.setSecurityFeed(null);
    const none = F.dashboardNumbers({ computers, mobile: [], history: [], now: NOW });
    assert.deepEqual([none.now.exploited, none.patchSpeed.mac], [null, null]);
  });

  test('the new tiles and By site measures are offered and kept in a layout', () => {
    const layout = F.cleanDashboardLayout({ title: 'x', tiles: [{ tile: 'exploited' }, { tile: 'firewall' }, { tile: 'patchspeed', options: { platform: 'ios' } }, { tile: 'sites', options: { measure: 'exploited' } }] });
    assert.deepEqual(layout.tiles.map(t => [t.tile, t.options]), [['exploited', {}], ['firewall', {}], ['patchspeed', { platform: 'ios' }], ['sites', { measure: 'exploited' }]]);
  });

  test('trend measures recorded from today give no value for days before', () => {
    const ex = F.TREND_METRICS.find(m => m.id === 'exploited'), fw = F.TREND_METRICS.find(m => m.id === 'firewall');
    const old = F.dayCounts({ sites: { 1: { c: 3 } } }, 'all'), fresh = F.dayCounts({ sites: { 1: { xK: 1, cX: 2, mX: 1, fwOn: 3, fwK: 4 } } }, 'all');
    assert.deepEqual([ex.value(old), fw.value(old)], [null, null]);
    assert.deepEqual([ex.value(fresh), fw.value(fresh)], [3, 75]);
  });
});
