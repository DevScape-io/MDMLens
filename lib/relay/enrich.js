'use strict';

// Adds what MDMLens already knows about a device to an event from Jamf: its
// site, model, OS and compliance. Read from the device cache MDMLens keeps
// (cache/computers.json, cache/mobile.json), never from Jamf, so a burst of
// webhooks costs no Jamf API calls. The cache is indexed by Jamf id and serial
// number, and indexed again only when its file changes.
//
//   create({ files: { computer, mobile }, load(file) → { data: [...] } | null,
//            requirements() → [...], siteName(id) → string|null, fleet })
//   → lookup(kind, { deviceId, serial }) → device | null
//   → describe(event) → { device: {...} } | null   (fields to merge into the event)

const fs = require('fs');

function create({ files, load, requirements = () => [], siteName = () => null, fleet }) {
  const indexes = {};      // kind → { mtimeMs, byId: Map, bySerial: Map }

  function index(kind) {
    const file = files[kind];
    if (!file) return null;
    let mtimeMs;
    try { mtimeMs = fs.statSync(file).mtimeMs; } catch { return null; }
    const known = indexes[kind];
    if (known && known.mtimeMs === mtimeMs) return known;
    const list = load(file)?.data;
    const byId = new Map(), bySerial = new Map();
    for (const d of Array.isArray(list) ? list : []) {
      if (d?.id !== undefined && d.id !== null) byId.set(String(d.id), d);
      if (typeof d?.serialNumber === 'string' && d.serialNumber) bySerial.set(d.serialNumber.toUpperCase(), d);
    }
    return (indexes[kind] = { mtimeMs, byId, bySerial });
  }

  function lookup(kind, { deviceId, serial } = {}) {
    const kinds = kind ? [kind] : ['computer', 'mobile'];
    for (const k of kinds) {
      const ix = index(k);
      if (!ix) continue;
      const hit = (deviceId && ix.byId.get(String(deviceId))) || (serial && ix.bySerial.get(String(serial).toUpperCase()));
      if (hit) return { kind: k, device: hit };
    }
    return null;
  }

  function describe(event) {
    if (!event.deviceId && !event.serial) return null;
    const found = lookup(event.deviceKind, event);
    if (!found) return { known: { inMDMLens: false } };
    const d = found.device;
    const site = fleet.siteKey(d);
    let compliance = null;
    try { compliance = fleet.deviceCompliance(d, requirements()).state; } catch { /* left out */ }
    return {
      known: {
        inMDMLens: true,
        kind: found.kind,
        jamfId: d.id === undefined ? null : String(d.id),
        name: d.name ?? null,
        serial: d.serialNumber ?? null,
        siteId: site,
        site: site === '-1' ? 'Unassigned' : (siteName(site) || `Site ${site}`),
        model: d.hardwareModel ?? d.model ?? null,
        osVersion: d.operatingSystemVersion ?? d.osVersion ?? null,
        user: d.username ?? d.user ?? null,
        lastSeen: d.lastContactTime ?? d.lastInventory ?? null,
        compliance,
      },
    };
  }

  return { lookup, describe };
}

module.exports = { create };
