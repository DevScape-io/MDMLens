'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const store = require('../lib/relay/store');

const DAY = 24 * 60 * 60 * 1000;
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mdmlens-relay-'));
const raw = (type, extra = {}) => JSON.stringify({ webhook: { webhookEvent: type }, event: extra });

test('an event is stored as sent and read back by its public id', () => {
  const dir = tmp();
  const s = store.open({ dataDir: dir, now: () => 1000 });
  const { id, publicId } = s.addEvent({ type: 'ComputerPolicyFinished', raw: raw('ComputerPolicyFinished', { policyId: 12 }),
    subject: 'LIB-MAC-014', serial: 'C02XK1JHMD6M', deviceKind: 'computer', deviceId: 214, outcome: 'failure', normalized: { policy: { id: 12 } } });
  assert.ok(id > 0);
  assert.match(publicId, /^evt_[A-Za-z0-9_-]{12}$/);
  const e = s.getEvent(publicId);
  assert.equal(e.type, 'ComputerPolicyFinished');
  assert.equal(e.deviceId, '214');
  assert.equal(e.status, 'new');
  assert.equal(e.keepUntil, 1000 + 30 * DAY);
  assert.deepEqual(JSON.parse(e.raw).event, { policyId: 12 });
  assert.deepEqual(e.normalized, { policy: { id: 12 } });
  assert.equal(s.getEvent('evt_nope'), null);
  assert.throws(() => s.addEvent({ raw: '{}' }), /needs a type/);
  assert.throws(() => s.addEvent({ type: 'X', raw: {} }), /raw body as text/);
  s.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('listing filters, searches, pages and counts', () => {
  const dir = tmp();
  let t = 0;
  const s = store.open({ dataDir: dir, now: () => t });
  for (let i = 0; i < 30; i++) {
    t = i * 1000;
    const type = i % 3 ? 'ComputerInventoryCompleted' : 'ComputerPolicyFinished';
    const { id } = s.addEvent({ type, raw: raw(type), subject: `MAC-${String(i).padStart(3, '0')}`, deviceKind: 'computer', deviceId: i % 5 });
    if (i % 10 === 0) s.setEventStatus(id, 'failed');
  }
  const all = s.listEvents({ limit: 10 });
  assert.equal(all.total, 30);
  assert.equal(all.rows.length, 10);
  assert.equal(all.rows[0].subject, 'MAC-029');                    // newest first
  assert.equal(s.listEvents({ limit: 10, offset: 25 }).rows.length, 5);
  assert.equal(s.listEvents({ status: 'failed' }).total, 3);
  assert.equal(s.listEvents({ type: 'ComputerPolicyFinished' }).total, 10);
  assert.equal(s.listEvents({ deviceKind: 'computer', deviceId: 2 }).total, 6);
  assert.equal(s.listEvents({ q: 'mac-01' }).total, 10);
  assert.equal(s.listEvents({ q: '100%' }).total, 0);               // % is literal, not a wildcard
  assert.equal(s.listEvents({ since: 20000 }).total, 10);
  const c = s.eventCounts({ since: 0 });
  assert.equal(c.total, 30);
  assert.equal(c.byStatus.failed, 3);
  assert.deepEqual(c.byType.map(x => [x.type, x.count]), [['ComputerInventoryCompleted', 20], ['ComputerPolicyFinished', 10]]);
  assert.throws(() => s.setEventStatus(1, 'lost'), /Unknown event status/);
  s.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('deliveries queue up, come due and are recorded', () => {
  const dir = tmp();
  let t = 5000;
  const s = store.open({ dataDir: dir, now: () => t });
  const { id: eventId } = s.addEvent({ type: 'MobileDeviceEnrolled', raw: raw('MobileDeviceEnrolled') });
  const a = s.addDelivery({ eventId, body: 'now' });
  const b = s.addDelivery({ eventId, body: 'later', nextAttemptAt: 9000 });
  assert.deepEqual(s.dueDeliveries(6000).map(d => d.id), [a]);
  s.updateDelivery(a, { status: 'retrying', attempts: 1, lastStatus: 502, lastError: 'Bad gateway', nextAttemptAt: 8000 });
  assert.deepEqual(s.dueDeliveries(8500).map(d => d.id), [a]);
  assert.deepEqual(s.dueDeliveries(9500).map(d => d.id), [a, b]);
  s.updateDelivery(a, { status: 'delivered', attempts: 2, lastStatus: 200, doneAt: 9600 });
  const got = s.deliveriesFor(eventId);
  assert.equal(got[0].status, 'delivered');
  assert.equal(got[0].attempts, 2);
  assert.equal(got[1].status, 'queued');
  assert.throws(() => s.updateDelivery(a, { status: 'gone' }), /Unknown delivery status/);
  s.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('pruning removes events past their keep date, and their deliveries', () => {
  const dir = tmp();
  const s = store.open({ dataDir: dir, now: () => 0 });
  const short = s.addEvent({ type: 'ComputerInventoryCompleted', raw: '{}', keepDays: 3 });
  s.addEvent({ type: 'ComputerPolicyFinished', raw: '{}' });
  s.addDelivery({ eventId: short.id });
  assert.deepEqual(s.prune(4 * DAY), { events: 1, throttle: 0 });
  assert.equal(s.listEvents().total, 1);
  assert.equal(s.deliveriesFor(short.id).length, 0);
  s.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a snapshot is a full copy, and a missing relay.db is restored from it', () => {
  const dir = tmp();
  const s = store.open({ dataDir: dir });
  s.addEvent({ type: 'JSSStartup', raw: '{}' });
  const file = s.snapshot();
  assert.equal(path.basename(file), store.SNAPSHOT_FILE);
  s.close();
  for (const f of ['relay.db', 'relay.db-wal', 'relay.db-shm']) fs.rmSync(path.join(dir, f), { force: true });
  const lines = [];
  const again = store.open({ dataDir: dir, log: { log: m => lines.push(m) } });
  assert.equal(again.listEvents().total, 1);
  assert.match(lines.join('\n'), /Restored relay\.db/);
  again.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a database from a newer version is refused, not changed', () => {
  const dir = tmp();
  const s = store.open({ dataDir: dir });
  s.db.exec('PRAGMA user_version = 99');
  s.close();
  assert.throws(() => store.open({ dataDir: dir }), /newer MDMLens/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the snapshot command writes a copy, and says when there is nothing to copy', () => {
  const dir = tmp();
  const cli = path.join(__dirname, '..', 'lib', 'relay', 'snapshot.js');
  let code = 0;
  try { execFileSync(process.execPath, [cli], { env: { ...process.env, DATA_DIR: dir }, stdio: 'pipe' }); } catch (err) { code = err.status; }
  assert.equal(code, 3);
  assert.equal(fs.existsSync(path.join(dir, 'relay.db')), false);   // never creates one
  const s = store.open({ dataDir: dir });
  s.addEvent({ type: 'JSSShutdown', raw: '{}' });
  s.close();
  const out = execFileSync(process.execPath, [cli], { env: { ...process.env, DATA_DIR: dir } }).toString();
  assert.match(out, /Snapshot written/);
  assert.ok(fs.statSync(path.join(dir, store.SNAPSHOT_FILE)).size > 0);
  fs.rmSync(dir, { recursive: true, force: true });
});
