/* One mobile device: #/mobile/:id.

   The record is read live from Jamf Pro (GET /api/mobile-devices/:id) when the
   page is opened and when its own Refresh button is used. A device at a site
   the account does not include answers 404, like one that does not exist. */
import { h, chip, errorState } from '../ui.js';
import { fleet } from '../fleet.js';
import { loadFleet, loadMobile, settings } from '../data.js';
import { fmt, plural, fmtDate, fmtStorage } from '../format.js';
import { href } from '../pages.js';
import { complianceCard } from './compliance.js';
import { deviceEventsCard } from './settings-relay.js';
import {
  pageHead, clearPageHead, notConnected, liveDevice, refreshButton, deviceProblem, kvCard, networkCard, inventorySections,
  jamfLink, whenText, siteOf, assignedUser, supportsUpTo, behindText, yesNo, onOff, NO_ROLE, securityUpdatesCard,
} from './detail-common.js';

export default { render };

async function render(ctx) {
  const id = ctx.params.id, phone = ctx.bp === 'phone';
  const url = `/api/mobile-devices/${encodeURIComponent(id)}`;
  const list = { noun: 'mobile device', listHref: '#/mobile', listLabel: 'Back to mobile devices' };
  if (!settings.configured()) {
    clearPageHead();
    ctx.setHeader({ title: 'Mobile device', sub: '', refresh: false, actions: null });
    return notConnected();
  }
  const find = () => (loadMobile.peek()?.list || []).find(x => String(x.id) === String(id));
  if (!ctx.keep.d) ctx.setHeader({ title: find()?.name || 'Mobile device', sub: '', refresh: false, actions: null });

  const [{ d, err }, f] = await Promise.all([liveDevice(ctx, url), loadFleet()]);
  if (!d) {
    clearPageHead();
    ctx.setHeader({ title: 'Mobile device', sub: '', refresh: false, actions: null });
    return deviceProblem(ctx, err, list);
  }

  const known = f.mobile.find(x => String(x.id) === String(id));
  const name = d.name || known?.name || `Device ${id}`;
  const type = fleet.mobileType(d);
  const osName = d.osType || (type === 'iPad' ? 'iPadOS' : (type === 'Apple TV' ? 'tvOS' : 'iOS'));
  const site = siteOf(d, f.sites);
  const ios = f.targets.ios, rt = settings.roleTool();
  const behind = behindText(d.osVersion, ios, 'ios', { short: true });
  const managedLabel = d.managed ? (d.supervised ? 'Managed · Supervised' : 'Managed') : 'Unmanaged';
  // Apps tracked at this device's site (plus any other tracked app it happens to have).
  const specs = settings.trackedApps().filter(spec => fleet.appPlatform(spec) === 'mobile');
  const tracked = specs.filter(spec => fleet.appApplies(spec, d) || fleet.appHit(d, spec.bundleId.toLowerCase()));

  const chips = h('div', { class: 'detail-chips' },
    chip(managedLabel, d.managed ? 'ok' : 'bad'),
    d.osVersion ? chip(`${osName} ${d.osVersion}${behind ? ` · ${behind}` : ''}`, behind ? 'warn' : '') : null,
    chip(site),
    d.model ? chip(d.model) : null);
  const seen = h('div', { class: 'sub', dataset: { part: 'seen' } },
    `${d.lastInventoryUpdate ? `Last inventory update ${whenText(d.lastInventoryUpdate)}` : 'No inventory update recorded'} · loaded live from Jamf Pro`);
  const jamf = jamfLink('mobileDevices.html', d.id ?? id, phone);

  ctx.setHeader({ title: name, sub: '', refresh: false, actions: [refreshButton(ctx, url, ctx.bp !== 'desktop'), phone ? null : jamf] });
  const top = pageHead(ctx, {
    crumbs: [{ label: 'Mobile devices', href: '#/mobile' }, { label: name }],
    under: [chips, seen, phone ? jamf : null],
  });

  const ceiling = supportsUpTo(d.model, 'mobile', type === 'iPad' ? 'iPadOS' : (type === 'Apple TV' ? 'tvOS' : 'iOS'));
  const passcode = d.passcodePresent === false ? 'Not set' : (d.passcodeCompliant === true ? 'Compliant' : (d.passcodeCompliant === false ? 'Not compliant' : (d.passcodePresent ? 'Set' : '')));
  const cards = [
    kvCard('General', 'h-gen', [
      phone ? null : ['Device name', name], ['Serial number', d.serialNumber, null, 'mono'], ['Asset tag', d.assetTag, null, 'mono'], ['Site', site],
      ['Assigned user', assignedUser(d)], ['Enrolled', fmtDate(d.lastEnrollment)],
      rt.enabled && known ? [`${rt.name} role`, fleet.roleOf(known) || NO_ROLE] : null,
    ]),
    kvCard('Hardware', 'h-hw', [
      ['Device type', type], ['Model', d.model], ['Model identifier', d.modelIdentifier, null, 'mono'],
      ['Capacity', fmtStorage(d.capacityMb)], ['Available', fmtStorage(d.availableMb)],
      ['Battery', d.batteryLevel !== null && d.batteryLevel !== undefined ? `${d.batteryLevel}%` : ''],
      ceiling ? ['Supports up to', ceiling[0], ceiling[1]] : null,
    ]),
    kvCard('Operating system', 'h-os', [
      [`${osName} version`, d.osVersion, behind ? 'warn' : null], ['Build', d.osBuild, null, 'mono'],
      ['Supervised', yesNo(d.supervised), d.supervised === true ? 'ok' : null],
      ['Passcode', passcode, d.passcodePresent === false || d.passcodeCompliant === false ? 'warn' : (d.passcodeCompliant === true ? 'ok' : null)],
      ['Shared iPad', typeof d.shared === 'boolean' ? yesNo(d.shared) : (d.shared || '')],
      ['Activation Lock', onOff(d.activationLockEnabled)],
      ['Lost Mode', typeof d.lostModeEnabled === 'boolean' ? onOff(d.lostModeEnabled) : (d.lostModeEnabled || '')],
    ]),
    securityUpdatesCard({ osVersion: d.osVersion, model: d.model, deviceType: d.osType, managed: true }, { phone }),
    networkCard(d.network),
  ];

  /* ── Tracked apps on this device ── */
  const apps = tracked.map(spec => {
    const hit = fleet.appHit(d, spec.bundleId.toLowerCase());
    const latest = fleet.appStats(spec, f.mobile).target;
    const ver = hit ? String(hit.version || hit.short_version || '') : '';
    const old = !!(ver && latest && fleet.compareVersions(ver, latest) < 0);
    const word = spec.targetVersion ? 'target' : 'latest';
    return { spec, hit, ver, old, latest, word, link: href('apps', spec.bundleId) };
  });
  const total = d.totalApps !== null && d.totalApps !== undefined ? `${fmt(d.totalApps)} ${plural(d.totalApps, 'app')} installed in total` : '';
  const noApps = specs.length ? "No tracked apps apply to this device's site." : 'No apps are tracked yet.';
  const status = a => (a.hit ? (a.old ? chip(phone ? 'Older version' : `Older version · ${a.word} is ${a.latest}`, 'warn') : chip('Up to date', 'ok')) : chip('Not installed'));
  const appsCard = phone
    ? h('section', { class: 'card', 'aria-labelledby': 'h-apps', dataset: { part: 'tracked' } },
      h('div', { style: 'padding: 16px 16px 10px' }, h('h2', { class: 'h2', id: 'h-apps' }, 'Tracked apps on this device'), total ? h('div', { class: 'label', style: 'margin-top: 2px' }, total) : null),
      apps.length ? apps.map(a => h('a', { class: 'detail-rowlink', href: a.link, dataset: { app: a.spec.bundleId } },
        h('div', { class: 'row-main' }, h('div', { style: 'font-weight: 500; overflow-wrap: anywhere' }, a.spec.name),
          h('div', { class: 'mono', style: 'overflow-wrap: anywhere' }, a.spec.bundleId),
          a.hit ? h('div', { class: 'label' }, `${a.hit.version || 'Unknown version'} installed${a.old ? ` · ${a.word} is ${a.latest}` : ''}`) : null),
        status(a))) : h('div', { class: 'row sub' }, noApps))
    : h('section', { class: 'card card-scroll', 'aria-labelledby': 'h-apps', dataset: { part: 'tracked' } },
      h('div', { style: 'display: flex; flex-wrap: wrap; align-items: baseline; gap: 10px; padding: 18px 20px 6px' },
        h('h2', { class: 'h2', id: 'h-apps', style: 'flex-grow: 1' }, 'Tracked apps on this device'), total ? h('span', { class: 'label' }, total) : null),
      apps.length ? h('table', { class: 'tbl' },
        h('thead', h('tr', h('th', { scope: 'col' }, 'App'), h('th', { scope: 'col' }, 'Bundle ID'), h('th', { scope: 'col' }, 'Version'), h('th', { scope: 'col' }, 'Patching'))),
        h('tbody', apps.map(a => h('tr', { dataset: { app: a.spec.bundleId } },
          h('td', h('a', { class: 'link detail-name', href: a.link }, a.spec.name)),
          h('td', { class: 'mono' }, a.spec.bundleId),
          a.hit && a.hit.version ? h('td', a.hit.version) : h('td', { class: 'muted' }, '–'),
          h('td', status(a))))))
        : h('div', { class: 'sub', style: 'padding: 10px 20px 20px' }, noApps));

  return h('div', { class: 'stack', dataset: { page: 'mobile-device' } },
    top,
    ctx.keep.refreshErr ? errorState(ctx.keep.refreshErr, { what: "Couldn't refresh this device, so this is the earlier answer" }) : null,
    h('div', { class: 'detail-grid' }, cards),
    complianceCard(known, { phone }),
    deviceEventsCard('mobile', d.id ?? id, { phone }),
    appsCard,
    inventorySections(d, ctx));
}
