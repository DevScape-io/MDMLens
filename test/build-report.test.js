'use strict';
/* The PDF reports' figures, from one small fixed fleet whose numbers are
   checked by hand: 4 Macs (3 managed; 1 of those without FileVault, 1 without
   a Bootstrap token, 1 on macOS 15) and 4 iPads (3 managed, 1 on iPadOS 18),
   at two sites, with a tracked Mac app and a tracked iPad app. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildReport, REPORT_TYPES } = require('../report_download/build-report.js');

const NOW = new Date('2026-11-20T12:00:00Z');
const ago = d => new Date(+NOW - d * 86400000).toISOString();
const mac = (id, site, v, more = {}) => ({ id: String(id), name: `MAC-${id}`, serialNumber: `C0${id}`, mdmManaged: true, operatingSystemVersion: v, hardwareModel: 'MacBook Air (M2, 2022)', siteId: String(site),
  lastContactTime: ago(1), fileVault2Status: 'ALL_ENCRYPTED', fvEnabled: true, bootstrapTokenEscrowedStatus: 'ESCROWED', user: `User ${id}`, username: `u${id}`, email: `u${id}@example.org`,
  purchaseDate: '2023-01-10', warrantyDate: '2026-01-10', enrolledDate: '2023-01-12', applications: [], ...more });
const pad = (id, site, v, more = {}) => ({ id: String(id), name: `iPad-${id}`, serialNumber: `D0${id}`, managed: true, supervised: true, osVersion: v, model: 'iPad (10th generation)', deviceType: 'iPadOS', siteId: String(site),
  lastInventory: ago(1), realName: '', username: '', purchaseDate: '2024-08-01', applications: [], ...more });
const computers = [
  mac(1, 1, '26.1', { applications: [{ bundleId: 'com.google.chrome', version: '131.0' }] }),
  mac(2, 1, '15.6', { fileVault2Status: 'NOT_ENCRYPTED', fvEnabled: false, applications: [{ bundleId: 'com.google.chrome', version: '120.0' }] }),
  mac(3, 2, '26.1', { bootstrapTokenEscrowedStatus: 'NOT_ESCROWED', lastContactTime: ago(60) }),
  mac(4, 2, '26.1', { mdmManaged: false }),
];
const mobile = [
  pad(11, 1, '26.1', { applications: [{ bundleId: 'org.example.forms', version: '2.0' }] }),
  pad(12, 1, '18.6', { applications: [{ bundleId: 'org.example.forms', version: '1.5' }] }),
  pad(13, 2, '26.1'),
  pad(14, 2, '26.1', { managed: false }),
];
const trackedApps = [{ name: 'Chrome', bundleId: 'com.google.chrome', platform: 'mac' }, { name: 'Forms', bundleId: 'org.example.forms' }];
const base = { site: 'all', appBundleIds: null, computers, mobile, sites: { 1: 'North', 2: 'South' }, trackedApps,
  patchPolicy: { mac: { mode: 'latest' }, ios: { mode: 'latest' } }, orgName: 'Example School', reportedBy: 'IT', fiscalYearStartMonth: 7, staleDays: 30,
  roleTool: { enabled: false }, history: [], trendDays: 90, version: 'dev', dataAsOf: +NOW, now: NOW, timeZone: 'UTC' };

const text = html => html.replace(/<style[\s\S]*?<\/style>/g, '').replace(/<[^>]+>/g, ' ').replace(/&[a-z#0-9]+;/g, ' ').replace(/\s+/g, ' ');
const report = (type, variant = 'overview', more = {}) => text(buildReport({ ...base, type, variant, ...more }).html);

test('every report type builds, or says in words why it cannot', () => {
  for (const type of REPORT_TYPES) {
    for (const variant of ['overview', 'detailed']) {
      try {
        const r = buildReport({ ...base, type, variant });
        assert.ok(r.html.length > 1000, `${type} ${variant}`);
        assert.ok(r.pages >= 1, `${type} ${variant} pages`);
      } catch (err) {
        assert.ok(err.userError, `${type} ${variant}: ${err.message}`);
      }
    }
  }
});

test('the over-time reports need history and say so', () => {
  for (const type of ['trends', 'sitetrends', 'monthly', 'growth', 'adoption']) {
    assert.throws(() => buildReport({ ...base, type, variant: 'overview' }), e => e.userError && /history|snapshot/i.test(e.message), type);
  }
});

test('the same input gives the same report', () => {
  assert.equal(buildReport({ ...base, type: 'security', variant: 'detailed' }).html, buildReport({ ...base, type: 'security', variant: 'detailed' }).html);
});

test('computer report: management, OS target, token and FileVault shares', () => {
  const t = report('computers');
  assert.match(t, /Computers 4 3 managed Unmanaged 1 25\.0% of computers On macOS 26 75% 3 computers/);
  assert.match(t, /Bootstrap token escrowed \(of managed\) 2 66\.7% FileVault on \(of managed\) 2 66\.7%/);
});

test('mobile device report: management and OS target', () => {
  assert.match(report('mobile'), /Mobile devices 4 3 managed Unmanaged 1 25\.0% of devices On version 26 75% 3 devices/);
});

test('FileVault report: managed Macs only, by site', () => {
  const t = report('filevault');
  assert.match(t, /66\.7% of managed Macs encrypted 2 encrypted 0 encrypting 1 not enabled/);
  assert.match(t, /North 2 1 0 1 50\.0% South 1 1 0 0 100\.0% All sites 3 2 0 1 66\.7%/);
});

test('tracked app report: a Mac app and an iPad app, each on its own devices, by site', () => {
  const t = report('apps');
  assert.match(t, /Apps tracked 2 iPhone, iPad and Mac apps Installs 4/);
  assert.match(t, /Need an update 2/);
  assert.match(t, /Site Chrome Forms North 50% of 2 50% of 2 All sites 50% of 2 50% of 2/);
  const d = report('apps', 'detailed');
  assert.match(d, /MAC-2 C02 120\.0/);
  assert.match(d, /iPad-12 D012 1\.5/);
});

test('site report: one site, with the devices that need attention', () => {
  const t = report('site', 'detailed');
  assert.match(t, /North .* 2 computers · 2 mobile devices/);
  assert.match(t, /Managed 100\.0% 0 unmanaged/);
  assert.match(t, /FileVault on 50\.0% 1 not enabled/);
  assert.match(t, /MAC-2 .*FileVault not enabled.*Chrome 120\.0 is out of date \(target 131\.0\)/);
});

test('a site filter counts that site only', () => {
  assert.match(report('computers', 'overview', { site: '2' }), /Computers 2 1 managed/);
});

test('executive summary: the whole fleet', () => {
  const t = report('executive');
  assert.match(t, /All sites · 8 devices/);
  assert.match(t, /Under management 75\.0% 2 unmanaged Not seen 30\+ days 1 12\.5% of devices/);
});

test('only the FileVault report carries email addresses', () => {
  for (const type of REPORT_TYPES.filter(t => t !== 'filevault')) {
    for (const variant of ['overview', 'detailed']) {
      let html = '';
      try { html = buildReport({ ...base, type, variant }).html; } catch (err) { if (!err.userError) throw err; }
      assert.ok(!html.includes('@example.org'), `${type} ${variant}`);
    }
  }
});
