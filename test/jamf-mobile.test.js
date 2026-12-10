'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { mobileFromClassic, mobileFromDetail, firstDifference } = require('../lib/jamf-mobile');

const opts = { tracked: new Set(['org.example.app']), roleAttr: 'firstrun role' };

const classicList = { id: 9, device_name: 'iPad-9', serial_number: 'DMP9', managed: 'true', supervised: true, model_display: 'iPad (9th generation)', username: 'list-user' };
const classicSubset = {
  general: { os_version: '18.6', os_type: 'iOS', site: { id: 1 }, last_inventory_update_utc: '2026-11-21T08:00:00.000+0000', initial_entry_date_utc: '2024-01-02T00:00:00.000+0000', capacity_mb: 65536 },
  location: { username: 'jdoe', real_name: 'Jo Doe' },
  purchasing: { po_date_utc: '2024-01-01T00:00:00.000+0000', warranty_expires_utc: '2027-01-01T00:00:00.000+0000' },
  applications: { application: [
    { application_name: 'App', identifier: 'ORG.example.app', application_short_version: '2.1', application_version: '210', application_status: 'Managed' },
    { application_name: 'Other', identifier: 'org.other', application_short_version: '1.0' },
  ] },
  extension_attributes: [{ name: 'FirstRun Role', value: 'Teacher' }, { name: 'Cart', value: 'A' }],
};
const detail = {
  mobileDeviceId: '9', deviceType: 'iOS',
  general: { displayName: 'iPad-9', osVersion: '18.6', siteId: '1', managed: true, supervised: true,
    lastInventoryUpdateDate: '2026-11-21T08:00:00Z', initialEntryTimestamp: '2024-01-02T00:00:00Z' },
  hardware: { serialNumber: 'DMP9', model: 'iPad (9th generation)', capacityMb: 65536 },
  userAndLocation: { username: 'jdoe', realName: 'Jo Doe' },
  purchasing: { poDate: '2024-01-01', warrantyExpiresDate: '2027-01-01' },
  applications: [
    { name: 'App', identifier: 'org.example.app', version: '210', shortVersion: '2.1', managementStatus: 'MANAGED' },
    { name: 'Other', identifier: 'org.other', shortVersion: '1.0' },
  ],
  extensionAttributes: [{ name: 'FirstRun Role', values: ['Teacher'] }],
};

test('the two APIs give the same record for the same device', () => {
  const a = mobileFromClassic(classicList, classicSubset, opts);
  const b = mobileFromDetail(detail, opts);
  for (const k of ['name', 'serialNumber', 'managed', 'supervised', 'osVersion', 'model', 'deviceType', 'realName', 'username', 'capacityMb', 'role']) {
    assert.deepEqual(b[k], a[k], k);
  }
  assert.equal(String(b.id), String(a.id));
  assert.equal(String(b.siteId), String(a.siteId));
  assert.deepEqual(b.applications, a.applications);
  assert.deepEqual(a.applications, [{ name: 'App', version: '2.1', bundleId: 'org.example.app', status: 'Managed' }]);
  assert.equal(firstDifference(a, b, opts), null);
});

test('a Classic device whose detail request failed keeps its list fields', () => {
  const d = mobileFromClassic(classicList, null, opts);
  assert.equal(d.name, 'iPad-9');
  assert.equal(d.osVersion, '');
  assert.equal(d.siteId, '-1');
  assert.equal(d.username, 'list-user');
  assert.equal(d.role, '');
  // Its apps are unknown, not absent: a compliance requirement can't call them missing.
  assert.equal(d.applications, null);
});

test('missing sections and a missing site are handled', () => {
  const d = mobileFromDetail({ mobileDeviceId: '5', general: { osVersion: '26.1' } }, { tracked: new Set(), roleAttr: '' });
  assert.equal(d.id, '5');
  assert.equal(d.siteId, '-1');
  assert.equal(d.managed, false);
  assert.equal(d.capacityMb, null);
  assert.ok(!('role' in d));
});

test('extension attributes are found in any section, multi-value joined', () => {
  const d = mobileFromDetail({ mobileDeviceId: '1', general: { extensionAttributes: [{ name: 'FIRSTRUN ROLE', values: ['A', 'B'] }] } }, opts);
  assert.equal(d.role, 'A, B');
});

test('firstDifference names the field that disagrees', () => {
  const a = mobileFromDetail(detail, opts);
  assert.equal(firstDifference(a, { ...a, model: 'iPad Pro' }, opts), 'model');
  assert.equal(firstDifference(a, { ...a, role: 'Student' }, opts), 'role');
  assert.equal(firstDifference(a, { ...a, role: 'Student' }, { roleAttr: '' }), null);
});

test('free storage comes from either API, and nothing reported stays null (not 0)', () => {
  const opts = { tracked: new Set(), roleAttr: '' };
  assert.equal(mobileFromClassic({ id: 1 }, { general: { available_mb: 3500 } }, opts).freeMb, 3500);
  assert.equal(mobileFromClassic({ id: 1 }, { general: { available_mb: 0 } }, opts).freeMb, 0);
  assert.equal(mobileFromClassic({ id: 1 }, { general: {} }, opts).freeMb, null);
  assert.equal(mobileFromDetail({ mobileDeviceId: '5', hardware: { availableSpaceMb: 12000 } }, opts).freeMb, 12000);
  assert.equal(mobileFromDetail({ mobileDeviceId: '5', hardware: { availableSpaceMb: -1 } }, opts).freeMb, null);
  assert.equal(mobileFromDetail({ mobileDeviceId: '5' }, opts).freeMb, null);
});
