'use strict';

/* Compliance requirements: what every managed Mac, or every managed iPhone and
   iPad, at the chosen sites must have. Kept in config.display.requirements; the
   pages, alerts and reports judge devices with the shared fleet logic
   (public/shared/fleet.js, "Compliance requirements"). This file holds the
   server's half: checking what an admin saved, working out which parts of the
   Jamf Pro inventory the requirements need, and picking those parts out of a
   device record.

   A requirement:
     { id, name, platform: 'mac' | 'mobile', kind, sites?, … }
     kind 'app'        bundleId, minVersion?, check?   installed (at a version), and
                                                       optionally "running" by an
                                                       extension attribute
     kind 'profile'    profile                         a configuration profile, by its
                                                       identifier or its name
     kind 'attribute'  check                           an extension attribute's value
   check: { attribute, match: 'is' | 'contains' | 'any', value }  (value unused for 'any') */

const MAX_REQUIREMENTS = 50;
const KINDS = ['app', 'profile', 'attribute'];
const MATCHES = ['is', 'contains', 'any'];
const VERSION_RE = /^\d{1,5}(\.\d{1,5}){0,3}$/;
// Bundle IDs keep the case they were typed in; they are matched ignoring case.
const BUNDLE_RE = /^[a-z0-9][a-z0-9._-]{1,200}$/i;
const ID_RE = /^[a-z0-9][a-z0-9-]{0,59}$/;

const userError = text => Object.assign(new Error(text), { userError: true });
const clean = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const slug = text => String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'requirement';

function parseCheck(raw, label) {
  const attribute = clean(raw?.attribute, 200);
  if (!attribute) throw userError(`"${label}": name the extension attribute to check.`);
  const match = MATCHES.includes(raw?.match) ? raw.match : 'is';
  const value = clean(raw?.value, 200);
  if (match !== 'any' && !value) throw userError(`"${label}": enter the value ${attribute} must ${match === 'contains' ? 'contain' : 'show'}.`);
  return { attribute, match, ...(match === 'any' ? {} : { value }) };
}

/** What an admin sent → a cleaned list, or throws an Error (userError) with a message for them. */
function normalizeRequirements(list) {
  if (!Array.isArray(list)) throw userError('Requirements must be a list.');
  if (list.length > MAX_REQUIREMENTS) throw userError(`Set at most ${MAX_REQUIREMENTS} requirements.`);
  const out = [], ids = new Set();
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const kind = raw.kind;
    if (!KINDS.includes(kind)) throw userError('Each requirement is an app, a configuration profile or an extension attribute.');
    const platform = raw.platform === 'mac' ? 'mac' : 'mobile';
    const item = { platform, kind };
    let fallbackName = '';
    if (kind === 'app') {
      const bundleId = String(raw.bundleId || '').trim();
      if (!bundleId) throw userError("Enter the app's bundle ID.");
      if (!BUNDLE_RE.test(bundleId)) throw userError(`"${bundleId}" doesn't look like a bundle ID (e.g. com.example.app).`);
      item.bundleId = bundleId;
      const minVersion = String(raw.minVersion ?? '').trim();
      if (minVersion && !VERSION_RE.test(minVersion)) throw userError(`The minimum version for "${clean(raw.name, 80) || bundleId}" should be numbers and dots, e.g. 7.10.`);
      if (minVersion) item.minVersion = minVersion;
      if (raw.check) item.check = parseCheck(raw.check, clean(raw.name, 80) || bundleId);
      fallbackName = bundleId;
    } else if (kind === 'profile') {
      const profile = clean(raw.profile, 200);
      if (!profile) throw userError("Enter the configuration profile's identifier or name.");
      item.profile = profile;
      fallbackName = profile;
    } else {
      item.check = parseCheck(raw.check, clean(raw.name, 80) || clean(raw.check?.attribute, 80) || 'Extension attribute');
      fallbackName = item.check.attribute;
    }
    const name = clean(raw.name, 80) || fallbackName;
    // A requirement keeps its id (decisions about its alert and links to its page hang on it).
    let id = typeof raw.id === 'string' && ID_RE.test(raw.id) ? raw.id : slug(name);
    if (ids.has(id)) { let n = 2; while (ids.has(`${id}-${n}`)) n++; id = `${id}-${n}`; }
    ids.add(id);
    const sites = [...new Set((Array.isArray(raw.sites) ? raw.sites : []).map(x => String(x).trim()))];
    if (sites.length > 500 || sites.some(x => !/^-?\d{1,10}$/.test(x))) throw userError(`The site list for "${name}" isn't valid.`);
    out.push({ id, name, ...item, ...(sites.length ? { sites } : {}) });
  }
  return out;
}

/** What one platform's requirements need from the inventory: lower-case bundle IDs,
    profile identifiers or names, and extension attribute names. */
function needsOf(requirements, platform) {
  const apps = new Set(), profiles = new Set(), attributes = new Set();
  for (const r of requirements || []) {
    if ((r.platform === 'mac' ? 'mac' : 'mobile') !== platform) continue;
    if (r.kind === 'app' && r.bundleId) apps.add(r.bundleId.toLowerCase());
    if (r.kind === 'profile' && r.profile) profiles.add(r.profile.toLowerCase());
    if (r.check && r.check.attribute) attributes.add(r.check.attribute.toLowerCase());
  }
  return { apps, profiles, attributes };
}
/** Changes when what one platform's cache must hold changes (sites and names don't matter to it). */
function needsKey(requirements, platform) {
  const n = needsOf(requirements, platform);
  return JSON.stringify([[...n.apps].sort(), [...n.profiles].sort(), [...n.attributes].sort()]);
}

// Jamf returns a repeated element as an array, as { key: [...] }, or as a bare object.
function asList(x, key) {
  if (Array.isArray(x)) return x;
  if (!x || typeof x !== 'object') return [];
  if (key && key in x) return asList(x[key]);
  return Object.keys(x).length ? [x] : [];
}

/** The installed profiles a requirement asks for, from any of Jamf's shapes:
    Jamf Pro API computers ({ displayName, profileIdentifier }), mobile devices
    ({ displayName, identifier }) or Classic ({ display_name, identifier }). */
function pickProfiles(list, wanted) {
  const out = [];
  for (const p of asList(list, 'configuration_profile')) {
    const name = clean(p?.displayName ?? p?.display_name ?? p?.name, 200);
    const identifier = clean(p?.profileIdentifier ?? p?.identifier ?? p?.payloadIdentifier, 200);
    if ((name && wanted.has(name.toLowerCase())) || (identifier && wanted.has(identifier.toLowerCase()))) out.push({ name, identifier });
  }
  return out;
}

/** { lower-case name: value } for the wanted extension attributes, from one or
    more lists ({ name, values: [] } or { name, value }). A wanted attribute the
    device does not report is left out (it reads as no value). */
function pickAttributes(lists, wanted) {
  const out = {};
  for (const ea of lists.flatMap(l => asList(l, 'extension_attribute'))) {
    const key = String(ea?.name ?? '').trim().toLowerCase();
    if (!key || !wanted.has(key) || key in out) continue;
    const raw = ea.values !== undefined ? ea.values : ea.value;
    out[key] = (Array.isArray(raw) ? raw : [raw]).map(v => String(v ?? '').trim()).filter(Boolean).join(', ').slice(0, 200);
  }
  return out;
}

module.exports = { normalizeRequirements, needsOf, needsKey, pickProfiles, pickAttributes, MAX_REQUIREMENTS, MATCHES };
