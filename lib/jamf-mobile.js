'use strict';

/* Mobile device records from Jamf Pro, in the one shape MDMLens caches and
   counts, whichever API they were read from:
   - mobileFromClassic: a Classic API list entry plus its per-device subset record
   - mobileFromDetail:  one result of the Jamf Pro API's /api/v2/mobile-devices/detail
   opts: { tracked: Set of lower-case bundle IDs to keep, roleAttr: lower-case
   extension attribute name for the role, or '', and for the compliance
   requirements profiles / attributes: Sets of lower-case profile identifiers or
   names and attribute names to keep, readProfiles: whether profiles were asked for }.
   A record carries `profiles` and `attributes` only when they were read. */
const { pickProfiles, pickAttributes } = require('./requirements');

// Jamf returns a repeated element as an array, as { key: [...] }, or as a bare object.
function asList(x, key) {
  if (Array.isArray(x)) return x;
  if (!x || typeof x !== 'object') return [];
  if (key && key in x) return asList(x[key]);
  return Object.keys(x).length ? [x] : [];
}
const eaValueText = v => (Array.isArray(v) ? v.join(', ') : String(v ?? '')).trim().slice(0, 120);
// "MANAGED" / "Managed" / "managed_but_removable" → "Managed" / "Managed but removable".
const appStatusText = s => {
  const t = String(s ?? '').trim().replace(/_/g, ' ').toLowerCase();
  return t ? t[0].toUpperCase() + t.slice(1) : '';
};
const positiveOrNull = v => (Number(v) > 0 ? Number(v) : null);
const nonNegativeOrNull = v => (v === null || v === undefined || v === '' || !(Number(v) >= 0) ? null : Number(v));
const boolish = v => v === true || v === 'true';

// The compliance parts of a record: profiles and extension attributes, when asked for.
function complianceParts(profileList, eaLists, { profiles, attributes, readProfiles }, read = true) {
  return {
    ...(read && readProfiles && profiles?.size ? { profiles: pickProfiles(profileList, profiles) } : {}),
    ...(read && attributes?.size ? { attributes: pickAttributes(eaLists, attributes) } : {}),
  };
}

// One device from the Classic list entry plus its Classic subset record (null when it could not be read).
function mobileFromClassic(d, md, opts) {
  const { tracked, roleAttr } = opts;
  const g = md?.general ?? {}, pu = md?.purchasing ?? {}, loc = md?.location ?? {};
  const eas = asList(md?.extension_attributes, 'extension_attribute');
  const apps = asList(md?.applications, 'application');
  return {
    id:            d.id,
    name:          d.device_name ?? d.name ?? '',
    serialNumber:  d.serial_number ?? d.serialNumber ?? '',
    managed:       boolish(d.managed),
    osVersion:     g.os_version ?? '',
    model:         d.model_display ?? d.modelDisplay ?? d.model ?? '',
    deviceType:    g.os_type ?? '',
    // null when the device's record could not be read: its apps are unknown, not absent.
    applications:  !md ? null : apps.map(a => ({
      name:     a?.application_name ?? a?.name ?? '',
      version:  a?.application_short_version ?? a?.application_version ?? a?.version ?? '',
      // Jamf Classic returns the bundle ID under various names depending
      // on instance version — accept any of them.
      bundleId: String(a?.application_identifier ?? a?.applicationIdentifier ?? a?.identifier ?? a?.bundle_id ?? a?.bundleId ?? '').trim().toLowerCase(),
      // Install status as Jamf reports it ("Managed", "Unmanaged", …).
      status:   String(a?.application_status ?? a?.status ?? '').trim(),
    })).filter(a => tracked.has(a.bundleId)),
    siteId:        g.site?.id ?? g.site_id ?? '-1',
    supervised:    boolish(d.supervised),
    realName:      loc.real_name ?? loc.realname ?? '',
    username:      loc.username || d.username || '',
    lastInventory: g.last_inventory_update_utc || g.last_inventory_update || null,
    enrolledDate:  g.initial_entry_date_utc || g.last_enrollment_utc || null,
    purchaseDate:  pu.po_date_utc || pu.po_date || null,
    warrantyDate:  pu.warranty_expires_utc || pu.warranty_expires || null,
    capacityMb:    positiveOrNull(g.capacity_mb ?? g.capacity),
    freeMb:        nonNegativeOrNull(g.available_mb ?? g.available),
    mdmProfileExpires: g.mdm_profile_expiration_utc || null,
    ...(roleAttr ? { role: eaValueText(eas.find(x => String(x?.name ?? '').trim().toLowerCase() === roleAttr)?.value) } : {}),
    ...complianceParts(md?.configuration_profiles, [eas], opts, !!md),
  };
}

// One device from a /api/v2/mobile-devices/detail result, in the same shape.
function mobileFromDetail(x, opts) {
  const { tracked, roleAttr } = opts;
  const g = x?.general ?? {}, hw = x?.hardware ?? {}, ul = x?.userAndLocation ?? {}, pu = x?.purchasing ?? {};
  const eas = [x?.extensionAttributes, g.extensionAttributes, hw.extensionAttributes, ul.extensionAttributes, pu.extensionAttributes]
    .flatMap(l => asList(l));
  const roleEa = roleAttr ? eas.find(e => String(e?.name ?? '').trim().toLowerCase() === roleAttr) : null;
  return {
    id:            x?.mobileDeviceId ?? x?.id ?? g.id,
    name:          g.displayName ?? g.name ?? x?.name ?? '',
    serialNumber:  hw.serialNumber ?? g.serialNumber ?? '',
    managed:       boolish(g.managed),
    osVersion:     g.osVersion ?? '',
    model:         hw.model ?? hw.modelDisplay ?? '',
    deviceType:    x?.deviceType ?? g.deviceType ?? '',
    applications:  asList(x?.applications).map(a => ({
      name:     a?.name ?? '',
      version:  a?.shortVersion || a?.version || '',
      bundleId: String(a?.identifier ?? a?.bundleId ?? '').trim().toLowerCase(),
      status:   appStatusText(a?.managementStatus ?? a?.status),
    })).filter(a => tracked.has(a.bundleId)),
    siteId:        g.siteId ?? g.site?.id ?? '-1',
    supervised:    boolish(g.supervised),
    realName:      ul.realName ?? ul.realname ?? '',
    username:      ul.username ?? '',
    lastInventory: g.lastInventoryUpdateDate ?? g.lastInventoryUpdateTimestamp ?? null,
    enrolledDate:  g.initialEntryTimestamp ?? g.initialEntryDate ?? g.lastEnrolledDate ?? null,
    purchaseDate:  pu.poDate ?? null,
    warrantyDate:  pu.warrantyExpiresDate ?? pu.warrantyExpires ?? null,
    capacityMb:    positiveOrNull(hw.capacityMb ?? hw.capacityMB),
    freeMb:        nonNegativeOrNull(hw.availableSpaceMb ?? hw.availableSpaceMB),
    mdmProfileExpires: g.mdmProfileExpirationDate ?? g.mdmProfileExpiration ?? null,
    ...(roleAttr ? { role: eaValueText(roleEa ? (roleEa.values ?? roleEa.value) : '') } : {}),
    ...complianceParts(x?.profiles, [eas], opts),
  };
}

// The fields a spot check compares: what the pages, reports and alerts count by.
const MOBILE_CHECKED_FIELDS = ['serialNumber', 'osVersion', 'siteId', 'managed', 'supervised', 'model'];
// The first checked field on which two records of the same device disagree, or null.
function firstDifference(a, b, { roleAttr } = {}) {
  for (const f of [...MOBILE_CHECKED_FIELDS, ...(roleAttr ? ['role'] : [])]) {
    if (String(a[f] ?? '') !== String(b[f] ?? '')) return f;
  }
  return null;
}

module.exports = { mobileFromClassic, mobileFromDetail, firstDifference, MOBILE_CHECKED_FIELDS };
