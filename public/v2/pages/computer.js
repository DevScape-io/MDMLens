/* One computer: #/computers/:id.

   The record is read live from Jamf Pro (GET /api/computers/:id) when the page
   is opened and when its own Refresh button is used. A computer at a site the
   account does not include answers 404, like one that does not exist. */
import { h, chip, bar, errorState } from '../ui.js';
import { fleet } from '../fleet.js';
import { loadFleet, loadComputers, settings } from '../data.js';
import { fmtDate, fmtStorage, humanize } from '../format.js';
import { href } from '../pages.js';
import { complianceCard } from './compliance.js';
import { deviceEventsCard } from './settings-relay.js';
import {
  pageHead, clearPageHead, notConnected, liveDevice, refreshButton, deviceProblem, kvCard, networkCard, inventorySections,
  jamfLink, whenText, siteOf, assignedUser, supportsUpTo, behindText, onOff, securityUpdatesCard,
} from './detail-common.js';

export default { render };

async function render(ctx) {
  const id = ctx.params.id, phone = ctx.bp === 'phone';
  const url = `/api/computers/${encodeURIComponent(id)}`;
  const list = { noun: 'computer', listHref: '#/computers', listLabel: 'Back to computers' };
  if (!settings.configured()) {
    clearPageHead();
    ctx.setHeader({ title: 'Computer', sub: '', refresh: false, actions: null });
    return notConnected();
  }
  // The name from the list, if it is already in memory, while the record loads.
  const known = (loadComputers.peek()?.list || []).find(c => String(c.id) === String(id));
  if (!ctx.keep.d) ctx.setHeader({ title: known?.name || 'Computer', sub: '', refresh: false, actions: null });

  const [{ d, err }, f] = await Promise.all([liveDevice(ctx, url), loadFleet()]);
  if (!d) {
    clearPageHead();
    ctx.setHeader({ title: 'Computer', sub: '', refresh: false, actions: null });
    return deviceProblem(ctx, err, list);
  }

  const name = d.name || known?.name || `Computer ${id}`;
  const site = siteOf(d, f.sites);
  const mac = f.targets.mac;
  const token = String(d.bootstrapTokenEscrowedStatus || '').toUpperCase();
  const fv = String(d.fileVault || '').toUpperCase();
  const st = d.storage && d.storage.totalMb ? d.storage : null;
  const usedMb = st ? (st.availableMb !== null ? st.totalMb - st.availableMb : (st.percentUsed !== null ? st.totalMb * st.percentUsed / 100 : null)) : null;
  const usedPct = st && usedMb !== null ? Math.min(100, Math.max(0, usedMb / st.totalMb * 100)) : null;
  const behindShort = behindText(d.osVersion, mac, 'mac', { short: true });
  const behindLong = behindText(d.osVersion, mac, 'mac', { short: phone });

  const chips = h('div', { class: 'detail-chips' },
    chip(d.managed ? 'Managed' : 'Unmanaged', d.managed ? 'ok' : 'bad'),
    d.osVersion ? chip(`macOS ${d.osVersion}${behindShort ? ` · ${behindShort}` : ''}`, behindShort ? 'warn' : '') : null,
    chip(site),
    d.model ? chip(d.model) : null);
  const seen = h('div', { class: 'sub', dataset: { part: 'seen' } },
    `${d.lastContactTime ? `Last check-in ${whenText(d.lastContactTime)}` : 'No check-in recorded'} · loaded live from Jamf Pro`);
  const jamf = jamfLink('computers.html', d.id ?? id, phone);

  ctx.setHeader({ title: name, sub: '', refresh: false, actions: [refreshButton(ctx, url, ctx.bp !== 'desktop'), phone ? null : jamf] });
  const top = pageHead(ctx, {
    crumbs: [{ label: 'Computers', href: '#/computers' }, { label: name }],
    under: [chips, seen, phone ? jamf : null],
  });

  const tone = v => (v === 'warn' ? 'bad' : v);     // a security setting that is off reads as critical
  const boolTone = v => (v === null || v === undefined ? null : (v ? 'ok' : 'bad'));
  const ceiling = supportsUpTo(d.model, 'computer', 'macOS');
  const cards = [
    kvCard('General', 'h-gen', [
      phone ? null : ['Computer name', name], ['Serial number', d.serialNumber, null, 'mono'], ['Asset tag', d.assetTag, null, 'mono'], ['Site', site],
      ['Assigned user', assignedUser(d)], [phone ? 'Last inventory' : 'Last inventory update', d.reportDate ? whenText(d.reportDate) : ''], ['Last enrolled', fmtDate(d.lastEnrolledDate)],
    ]),
    kvCard('Hardware', 'h-hw', [
      ['Model', d.model], ['Model identifier', d.modelIdentifier, null, 'mono'],
      ['Processor', [d.processor, d.coreCount ? `${d.coreCount}-core` : ''].filter(Boolean).join(', ')],
      ['Memory', d.ramMb ? `${Math.round(d.ramMb / 1024)} GB` : ''],
      ['Storage', st ? fmtStorage(st.totalMb) : ''],
      ['Battery capacity', d.batteryCapacityPercent !== null && d.batteryCapacityPercent !== undefined ? `${d.batteryCapacityPercent}%` : ''],
      ceiling ? ['Supports up to', ceiling[0], ceiling[1]] : null,
    ]),
    kvCard('Operating system', 'h-os', [
      ['macOS version', d.osVersion ? (behindLong ? [d.osVersion, ' ', h('span', { class: 'label' }, `· ${behindLong}`)] : d.osVersion) : '', behindLong ? 'warn' : null],
      ['Build', d.osBuild, null, 'mono'], ['Rapid Security Response', d.rapidSecurityResponse],
    ]),
    kvCard('Security', 'h-sec', [
      ['Bootstrap token', token ? humanize(token) : '', token === 'ESCROWED' ? 'ok' : (token === 'NOT_ESCROWED' ? 'bad' : null)],
      ['FileVault', humanize(d.fileVault), fv ? tone(/^(ALL_ENCRYPTED|BOOT_ENCRYPTED|ENCRYPTED)$/.test(fv) ? 'ok' : (/NOT_ENCRYPTED|DECRYPT/.test(fv) ? 'warn' : null)) : null],
      ['System Integrity Protection', humanize(d.sip), d.sip ? (String(d.sip).toUpperCase() === 'ENABLED' ? 'ok' : 'bad') : null],
      ['Gatekeeper', humanize(d.gatekeeper)],
      ['Firewall', onOff(d.firewallEnabled), boolTone(d.firewallEnabled)],
      ['Secure boot', humanize(d.secureBootLevel)],
      ['Activation Lock', onOff(d.activationLockEnabled)],
      ['Recovery Lock', onOff(d.recoveryLockEnabled)],
      ['XProtect', d.xprotectVersion ? (fleet.xprotectBehind({ xprotectVersion: d.xprotectVersion }) ? `${d.xprotectVersion} · newest is ${fleet.securityFeed().xprotect.version}` : d.xprotectVersion) : '',
        fleet.xprotectBehind({ xprotectVersion: d.xprotectVersion }) ? 'warn' : null, 'mono'],
    ]),
    securityUpdatesCard({ mdmManaged: true, operatingSystemVersion: d.osVersion }, { phone }),
    networkCard(d.network),
    st && usedPct !== null ? h('section', { class: 'card card-pad', 'aria-labelledby': 'h-disk', style: 'display: flex; flex-direction: column; gap: 12px' },
      h('h2', { class: 'h2', id: 'h-disk' }, 'Storage'),
      h('div', { style: 'display: flex; flex-wrap: wrap; align-items: baseline; gap: 8px' },
        h('span', { style: 'font-size: 22px; font-weight: 600' }, fmtStorage(usedMb)), h('span', { class: 'sub' }, `used of ${fmtStorage(st.totalMb)}`)),
      bar(usedPct, { label: `${usedPct.toFixed(0)}% of storage used`, tone: usedPct > 90 ? 'warn' : null }),
      h('div', { class: ['label', usedPct > 90 && 't-warn'] }, usedPct > 90 ? `${usedPct.toFixed(0)}% used · nearly full` : `${usedPct.toFixed(0)}% used`)) : null,
  ];

  /* ── Tracked Mac apps on this computer (from the stored inventory) ── */
  const cachedRecord = (f.computers || []).find(c => String(c.id) === String(id));
  const macSpecs = settings.trackedApps().filter(spec => fleet.appPlatform(spec) === 'mac');
  const appRows = cachedRecord ? macSpecs.filter(spec => fleet.appApplies(spec, cachedRecord) || fleet.appHit(cachedRecord, spec.bundleId.toLowerCase())).map(spec => {
    const hit = fleet.appHit(cachedRecord, spec.bundleId.toLowerCase());
    const latest = fleet.appStats(spec, f.computers).target;
    const ver = hit ? String(hit.version || '') : '';
    const old = !!(ver && latest && fleet.compareVersions(ver, latest) < 0);
    return { spec, hit, ver, old, latest, word: spec.targetVersion ? 'target' : 'latest' };
  }) : [];
  const appsCard = macSpecs.length ? h('section', { class: 'card', 'aria-labelledby': 'h-apps', dataset: { part: 'tracked' } },
    h('div', { style: phone ? 'padding: 16px 16px 10px' : 'padding: 18px 20px 6px' }, h('h2', { class: 'h2', id: 'h-apps' }, 'Tracked apps on this Mac'),
      h('div', { class: 'label', style: 'margin-top: 2px' }, 'From the inventory stored at the last refresh')),
    appRows.length ? appRows.map(a => h('a', { class: 'detail-rowlink', href: href('apps', a.spec.bundleId), dataset: { app: a.spec.bundleId } },
      h('div', { class: 'row-main' }, h('div', { style: 'font-weight: 500; overflow-wrap: anywhere' }, a.spec.name),
        h('div', { class: 'label' }, a.hit ? `${a.ver || 'Unknown version'} installed${a.old ? ` · ${a.word} is ${a.latest}` : ''}` : a.spec.bundleId)),
      a.hit ? (a.old ? chip('Older version', 'warn') : chip('Up to date', 'ok')) : chip('Not installed')))
      : h('div', { class: 'row sub' }, "No tracked Mac apps apply to this computer's site.")) : null;

  return h('div', { class: 'stack', dataset: { page: 'computer' } },
    top,
    ctx.keep.refreshErr ? errorState(ctx.keep.refreshErr, { what: "Couldn't refresh this computer, so this is the earlier answer" }) : null,
    h('div', { class: 'detail-grid' }, cards),
    complianceCard(cachedRecord, { phone }),
    deviceEventsCard('computer', d.id ?? id, { phone }),
    appsCard,
    inventorySections(d, ctx));
}
