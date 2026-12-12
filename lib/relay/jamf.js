'use strict';

// Reads a Jamf Pro webhook (JSON) into the fields every route and message can
// rely on. Jamf Pro sends { webhook: { id, name, webhookEvent, eventTimestamp },
// event: { … } }, where the shape of `event` depends on the event type.
//
//   parse(text, { now }) → { type, eventTime, subject, serial, deviceKind,
//                            deviceId, outcome, details, webhook }
//   throws an Error with .status (400 or 415-like reasons) and a message
//   meant for the admin reading the Event log or Jamf Pro's webhook log.
//
// Only fields needed to route and describe an event are lifted into `details`;
// the full body is stored as sent, so nothing is lost.

const DEVICE_KIND = {
  computer: ['ComputerAdded', 'ComputerCheckIn', 'ComputerInventoryCompleted', 'ComputerPatchPolicyCompleted',
    'ComputerPolicyFinished', 'ComputerPushCapabilityChanged'],
  mobile: ['MobileDeviceCheckIn', 'MobileDeviceCommandCompleted', 'MobileDeviceEnrolled', 'MobileDeviceInventoryCompleted',
    'MobileDevicePushSent', 'MobileDeviceUnEnrolled'],
};
const OTHER = ['DeviceAddedToDEP', 'JSSShutdown', 'JSSStartup', 'PatchSoftwareTitleUpdated', 'PushSent', 'RestAPIOperation',
  'SCEPChallenge', 'SmartGroupComputerMembershipChange', 'SmartGroupMobileDeviceMembershipChange', 'SmartGroupUserMembershipChange'];

/** Every event type Jamf Pro documents. An unknown type is still accepted and stored. */
const EVENT_TYPES = [...DEVICE_KIND.computer, ...DEVICE_KIND.mobile, ...OTHER].sort();

/** Events that arrive for every device many times a day: kept for a shorter time by default. */
const HIGH_VOLUME = new Set(['ComputerCheckIn', 'ComputerInventoryCompleted', 'MobileDeviceCheckIn',
  'MobileDeviceCommandCompleted', 'MobileDeviceInventoryCompleted', 'MobileDevicePushSent', 'PushSent']);

const kindOf = type => (DEVICE_KIND.computer.includes(type) ? 'computer' : DEVICE_KIND.mobile.includes(type) ? 'mobile' : null);

function fail(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

const str = v => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 300) : null);
const id = v => (typeof v === 'number' && Number.isFinite(v) ? String(v) : typeof v === 'string' && /^\d+$/.test(v.trim()) ? v.trim() : null);
const bool = v => (v === true || v === 'true' ? true : v === false || v === 'false' ? false : null);

function eventTime(ts, now) {
  const n = typeof ts === 'string' ? Number(ts) : ts;
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return now;
  const ms = n < 1e12 ? n * 1000 : n;          // seconds or milliseconds
  return Math.abs(ms - now) > 366 * 24 * 60 * 60 * 1000 ? now : ms;   // a clock that far off is not believed
}

function parse(text, { now = Date.now() } = {}) {
  let body;
  try { body = JSON.parse(text); } catch {
    throw fail(400, 'The body is not JSON. In the Jamf Pro webhook, set Content Type to JSON.');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw fail(400, 'Expected a Jamf Pro webhook: a JSON object.');
  const webhook = body.webhook && typeof body.webhook === 'object' ? body.webhook : {};
  const type = str(webhook.webhookEvent);
  if (!type || !/^[A-Za-z][A-Za-z0-9]{1,79}$/.test(type)) throw fail(400, 'No event type: webhook.webhookEvent is missing.');
  const e = body.event && typeof body.event === 'object' && !Array.isArray(body.event) ? body.event : {};
  const kind = kindOf(type);
  // Computer events carry the computer in event.computer; mobile device events carry the device in event itself.
  const device = kind === 'computer' ? (e.computer && typeof e.computer === 'object' ? e.computer : e) : kind === 'mobile' ? e : null;

  const details = {};
  let subject = null, serial = null, deviceId = null, outcome = 'info';
  if (device) {
    subject = str(device.deviceName) || str(device.name);
    serial = str(device.serialNumber);
    deviceId = id(device.jssID ?? device.jssId ?? device.id);
    details.device = { name: subject, serial, jamfId: deviceId, udid: str(device.udid), model: str(device.model) || str(device.modelDisplay),
      osVersion: str(device.osVersion) || str(device.version) };
  }
  switch (type) {
    case 'ComputerPolicyFinished':
      details.policy = { id: id(e.policyId) };
      break;
    case 'ComputerPatchPolicyCompleted':
      subject ||= str(e.deviceName);
      details.patch = { policyId: id(e.patchPolicyId), policyName: str(e.patchPolicyName), titleId: id(e.softwareTitleId) };
      break;
    case 'ComputerCheckIn':
      details.trigger = str(e.trigger);
      break;
    case 'MobileDeviceCommandCompleted':
      details.command = str(e.command) || str(e.commandName);
      break;
    case 'PatchSoftwareTitleUpdated':
      subject = str(e.name);
      details.patch = { title: str(e.name), latestVersion: str(e.latestVersion), titleId: id(e.jssID) };
      break;
    case 'SmartGroupComputerMembershipChange':
    case 'SmartGroupMobileDeviceMembershipChange':
    case 'SmartGroupUserMembershipChange': {
      subject = str(e.name);
      const ids = v => (Array.isArray(v) ? v.map(id).filter(Boolean) : []);
      const added = ids(e.groupAddedDevicesIds), removed = ids(e.groupRemovedDevicesIds);
      details.group = { name: subject, jamfId: id(e.jssid ?? e.jssID), smart: bool(e.smartGroup), added, removed };
      break;
    }
    case 'DeviceAddedToDEP':
      serial = str(e.serialNumber);
      subject = serial;
      details.device = { serial, model: str(e.deviceModel) || str(e.model), assetTag: str(e.assetTag) };
      break;
    case 'RestAPIOperation':
      subject = str(e.objectName) || str(e.objectTypeName);
      details.api = { operation: str(e.restAPIOperationType), objectType: str(e.objectTypeName), objectId: id(e.objectID), by: str(e.authorizedUsername) };
      break;
    case 'JSSStartup':
    case 'JSSShutdown':
      subject = str(e.jssUrl) || str(e.hostAddress);
      break;
    default:
      subject ||= str(e.name) || str(e.deviceName);
  }
  const ok = bool(e.successful ?? e.operationSuccessful);
  if (ok !== null) outcome = ok ? 'success' : 'failure';

  return {
    type,
    known: EVENT_TYPES.includes(type),
    eventTime: eventTime(webhook.eventTimestamp, now),
    subject, serial, deviceKind: kind, deviceId, outcome, details,
    webhook: { id: id(webhook.id), name: str(webhook.name) },
  };
}

module.exports = { parse, EVENT_TYPES, HIGH_VOLUME, kindOf };
