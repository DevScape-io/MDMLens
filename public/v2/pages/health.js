/* Management health: #/health. What keeps Jamf Pro able to manage the fleet,
   whether OS updates are reaching it, and when things run out:
     - devices below the patching target that can reach it, by what Jamf Pro's
       managed software update plans say (fleet.osUpdateProgress)
     - Jamf Pro's own tokens and certificates (Automated Device Enrollment,
       Volume Purchasing, the built-in certificate authority), from
       /api/jamf-services — the same for every site
     - devices whose MDM profile expires soon, for the site picked
     - security updates: devices missing one, by the Apple security feed (SOFA,
       fleet.osExposure), and the patch speed — days each security release took to
       reach fleet.PATCH_SPEED_GOAL % of managed devices (fleet.patchSpeed, from the
       daily snapshots), for the site picked
   The "Needs attention" alerts on the Overview link here and count the same
   way (fleet.serviceExpiries, fleet.mdmProfileExpiring). */
import { h, chip, emptyState, card, bar } from '../ui.js';
import { fleet } from '../fleet.js';
import { state, can } from '../state.js';
import { loadFleet, loadServices, loadUpdatePlans, loadSecurity, loadHistory, settings, scope } from '../data.js';
import { fmt, count, pct, fmtDay, plural } from '../format.js';
import { href } from '../pages.js';
import { ensureStyle, statCard } from './lists-common.js';
import { fleetBanners } from './detail-common.js';

export default { render };

const SOON = fleet.EXPIRY_SOON_DAYS, URGENT = fleet.EXPIRY_URGENT_DAYS;
const daysWord = n => (n === null ? 'No date' : n < 0 ? (n === -1 ? 'Expired yesterday' : `Expired ${-n} days ago`)
  : n === 0 ? 'Expires today' : n === 1 ? 'Expires tomorrow' : `${fmt(n)} days left`);
const toneOf = n => (n === null ? '' : n <= URGENT ? 'bad' : n <= SOON ? 'warn' : 'ok');

async function render(ctx) {
  ensureStyle();
  if (!settings.configured()) {
    ctx.setHeader({ sub: '', refresh: false, actions: null });
    return emptyState({
      title: 'No fleet data yet',
      text: 'MDMLens is not connected to Jamf Pro. An administrator can add the connection in Admin settings.',
      action: can('readSettings') ? { label: 'Open Admin settings', href: '#/settings', primary: true } : null,
    });
  }
  const soft = (p, empty) => p.catch(err => {
    if (err.signInRequired) throw err;
    return { ...empty, error: err.message };
  });
  const [f, services, updates, security, history] = await Promise.all([loadFleet(), soft(loadServices(), { checks: [] }), soft(loadUpdatePlans(), { plans: [] }),
    soft(loadSecurity(), { feed: null }), loadHistory().catch(err => { if (err.signInRequired) throw err; return []; })]);
  const phone = ctx.bp === 'phone', desktop = ctx.bp === 'desktop';
  const site = state.site, siteName = k => scope.name(k, f.sites);
  const C = scope.computers(f.computers), M = scope.mobile(f.mobile);
  const now = Date.now();

  const items = fleet.serviceExpiries(services.checks, now);
  const soon = items.filter(x => x.days !== null && x.days <= SOON);
  const unchecked = (services.checks || []).filter(c => c.status !== 'ok');
  const mdmC = C.filter(c => fleet.mdmProfileExpiring(c, now)), mdmM = M.filter(d => fleet.mdmProfileExpiring(d, now));
  const knownC = C.filter(c => c.mdmManaged && fleet.parseFleetDate(c.mdmProfileExpires)).length;
  const knownM = M.filter(d => d.managed && fleet.parseFleetDate(d.mdmProfileExpires)).length;

  ctx.setHeader({ sub: desktop ? `${siteName(site)} · what keeps Jamf Pro managing your devices` : siteName(site), refresh: true, actions: null });

  const L = f.targets;
  const upC = fleet.osUpdateProgress(C, updates.plans, L, true), upM = fleet.osUpdateProgress(M, updates.plans, L, false);
  const upBehind = upC.behind + upM.behind, upPending = upC.counts.pending + upM.counts.pending;
  const upFailed = upC.counts.failed + upM.counts.failed, upNone = upC.counts.none + upM.counts.none;
  const plansRead = updates.status === 'ok';

  /* ── Headline cards ── */
  const next = items.find(x => x.days !== null);
  const cards = h('section', { class: 'grid-cards', 'aria-label': 'Management health at a glance' },
    statCard(ctx, phone ? 'Tokens and certificates' : 'Jamf Pro tokens and certificates', fmt(soon.length),
      soon.length ? `expire within ${SOON} days` : (next ? `next: ${fmtDay(next.expires)}` : 'none read yet'), soon.some(x => x.days <= URGENT) ? 'bad' : soon.length ? 'warn' : ''),
    statCard(ctx, 'Computer MDM profiles', fmt(mdmC.length), `expire within ${SOON} days`, mdmC.length ? 'warn' : ''),
    statCard(ctx, 'Mobile MDM profiles', fmt(mdmM.length), `expire within ${SOON} days`, mdmM.length ? 'warn' : ''),
    statCard(ctx, phone ? 'Behind, no update sent' : 'Behind with no update sent', plansRead ? fmt(upNone) : '—',
      plansRead ? `of ${count(upBehind, 'device')} below target${upFailed ? ` · ${fmt(upFailed)} failed` : ''}` : 'Update plans not read', plansRead && upNone ? 'warn' : ''));

  /* ── Tokens and certificates ── */
  const serviceRow = x => h('div', { class: 'row', dataset: { service: x.kind } },
    h('div', { class: 'row-main' },
      h('div', { style: 'font-weight: 500' }, x.name),
      h('div', { class: 'label' }, [x.label, x.expires ? `${x.days !== null && x.days < 0 ? 'expired' : 'expires'} ${fmtDay(x.expires)}` : null].filter(Boolean).join(' · '))),
    chip(daysWord(x.days), toneOf(x.days)));
  const uncheckedRow = c => h('div', { class: 'row', dataset: { service: c.kind } },
    h('div', { class: 'row-main' }, h('div', { style: 'font-weight: 500' }, c.label), h('div', { class: 'label' }, c.note)),
    chip('Not checked', ''));
  const okKinds = new Set((services.checks || []).filter(c => c.status === 'ok').map(c => c.kind));
  const noneRows = (services.checks || []).filter(c => c.status === 'ok' && !(c.items || []).length).map(c =>
    h('div', { class: 'row', dataset: { service: c.kind } }, h('div', { class: 'row-main' }, h('div', { style: 'font-weight: 500' }, c.label), h('div', { class: 'label' }, 'None set up in Jamf Pro')), chip('None', '')));
  const servicesCard = card({ title: 'Jamf Pro tokens and certificates', id: 'svc-h' },
    h('div', { class: 'sub', style: phone ? 'padding: 0 16px 12px' : 'padding: 0 20px 12px' },
      `The same for every site. When one lapses, Jamf Pro stops enrolling devices, assigning apps or managing devices through it. Listed on the Overview from ${SOON} days ahead; critical from ${URGENT}.`),
    services.error ? h('div', { class: 'row' }, h('div', { class: 'row-main label' }, `Could not read them: ${services.error}`)) : null,
    items.map(serviceRow), noneRows, unchecked.map(uncheckedRow),
    !services.error && !okKinds.size && !unchecked.length ? h('div', { class: 'row' }, h('div', { class: 'row-main label' }, 'Not read yet. They are read with every refresh.')) : null);

  /* ── MDM profiles ── */
  const mdmRow = (label, n, known, total, page) => h('div', { class: 'row' },
    h('div', { class: 'row-main' },
      n ? h('a', { class: 'link', href: href(page, { filter: 'mdm-expiring' }) }, `${count(n, label)} expiring within ${SOON} days`) : h('div', `No ${label}s expiring within ${SOON} days`),
      h('div', { class: 'label' }, known === total ? `Expiry date known for all ${fmt(total)} managed` : `Expiry date known for ${fmt(known)} of ${fmt(total)} managed`)),
    chip(n ? 'Renew' : 'OK', n ? 'warn' : 'ok'));
  const mdmCard = card({ title: 'Device MDM profiles', id: 'mdm-h' },
    h('div', { class: 'sub', style: phone ? 'padding: 0 16px 12px' : 'padding: 0 20px 12px' },
      'Each device’s MDM profile has its own expiry date. Jamf Pro renews it automatically when the device checks in, so one about to lapse usually means a device that has not been in touch.'),
    mdmRow('computer', mdmC.length, knownC, C.filter(c => c.mdmManaged).length, 'computers'),
    mdmRow('mobile device', mdmM.length, knownM, M.filter(d => d.managed).length, 'mobile'));

  /* ── OS updates ── */
  const STATES = [
    ['pending', 'Update under way', 'ok'], ['done', 'Finished, not yet in inventory', 'neutral'],
    ['failed', 'Last update failed', 'bad'], ['none', 'No update sent', 'warn'],
  ];
  const platformBlock = (label, up, target, listPage) => {
    if (!up.behind) return h('div', { class: 'row' }, h('div', { class: 'row-main' }, h('div', { style: 'font-weight: 500' }, label),
      h('div', { class: 'label' }, `Every managed one that can run ${target} already does.`)), chip('On target', 'ok'));
    return h('div', { class: 'row', style: 'display: block', dataset: { updates: listPage } },
      h('div', { style: 'display: flex; flex-wrap: wrap; align-items: baseline; gap: 8px; margin-bottom: 8px' },
        h('a', { class: 'link', style: 'font-weight: 500', href: href(listPage, { filter: 'behind' }) }, `${count(up.behind, label === 'Computers' ? 'computer' : 'mobile device')} below ${target}`),
        h('span', { class: 'label' }, 'that can run it')),
      h('div', { class: 'bar', role: 'img', style: 'height: 10px', 'aria-label': STATES.map(([k, w]) => `${w}: ${up.counts[k]}`).join(', ') },
        STATES.map(([k, , tone]) => (up.counts[k] ? h('span', { class: `f-${tone}`, style: { width: `${(up.counts[k] / up.behind * 100).toFixed(1)}%` } }) : null))),
      h('div', { style: 'display: flex; flex-wrap: wrap; gap: 6px 16px; margin-top: 8px' },
        STATES.map(([k, w, tone]) => h('span', { class: 'label', dataset: { state: k } }, h('span', { class: 'bar', style: 'display: inline-block; width: 10px; height: 10px; vertical-align: -1px; margin-right: 6px' }, h('span', { class: `f-${tone}`, style: { width: '100%' } })), `${w} `, h('b', fmt(up.counts[k])), ` · ${pct(up.counts[k], up.behind)}`))));
  };
  const failed = [...upC.rows.map(r => ({ ...r, mac: true })), ...upM.rows.map(r => ({ ...r, mac: false }))].filter(r => r.state === 'failed')
    .sort((a, b) => String(a.d.name || '').localeCompare(String(b.d.name || ''), undefined, { numeric: true }));
  const failedRows = failed.slice(0, 50).map(r => h('div', { class: 'row', dataset: { device: r.d.id } },
    h('div', { class: 'row-main' }, h('a', { class: 'link', style: 'font-weight: 500; overflow-wrap: anywhere', href: href(r.mac ? 'computers' : 'mobile', r.d.id) }, r.d.name || '(unnamed)'),
      h('div', { class: 'label' }, [r.mac ? `macOS ${r.d.operatingSystemVersion || '?'}` : fleet.osLabel(r.d), siteName(fleet.siteKey(r.d)),
        r.plan.reasons.length ? r.plan.reasons.join('; ') : (r.plan.stateText || 'Failed')].filter(Boolean).join(' · '))),
    chip('Failed', 'bad')));
  const updatesCard = card({ title: 'OS updates', id: 'upd-h' },
    h('div', { class: 'sub', style: phone ? 'padding: 0 16px 12px' : 'padding: 0 20px 12px' },
      `Managed devices below the patching target (${L.mac.target.label} for computers, ${L.ios.target.label} for mobile devices) whose hardware can run it, by what Jamf Pro's managed software update plans say. Updates enforced some other way, such as a configuration profile, show as "No update sent".`),
    plansRead ? [platformBlock('Computers', upC, L.mac.target.label, 'computers'), platformBlock('Mobile devices', upM, L.ios.target.label, 'mobile')]
      : h('div', { class: 'row' }, h('div', { class: 'row-main' }, h('div', { style: 'font-weight: 500' }, 'Update plans not read'),
        h('div', { class: 'label' }, updates.error || updates.note || 'They are read with every refresh.')), chip('Not checked', '')),
    failed.length ? [h('div', { class: 'row', style: 'font-weight: 500' }, `Failed updates (${fmt(failed.length)})${failed.length > 50 ? ' · first 50' : ''}`), failedRows] : null);

  /* ── Security updates (Apple security feed) ── */
  const feed = fleet.securityFeed();
  const pad = phone ? 'padding: 0 16px 12px' : 'padding: 0 20px 12px';
  const tally = (list, managed) => {
    const t = { current: 0, missing: 0, exploited: 0, ended: 0, unknown: 0 };
    for (const d of list) {
      if (!managed(d)) continue;
      const e = fleet.osExposure(d);
      if (!e) continue;
      t[e.state]++;
      if (e.state === 'missing' && e.exploited.length) t.exploited++;
    }
    return t;
  };
  const secRow = (label, t, page) => {
    const counted = t.current + t.missing + t.ended;
    const parts = [['current', 'Up to date', 'ok'], ['missing', 'Update missing', 'warn'], ['ended', 'OS no longer patched', 'bad']];
    return h('div', { class: 'row', style: 'display: block', dataset: { security: page } },
      h('div', { style: 'display: flex; flex-wrap: wrap; align-items: baseline; gap: 8px; margin-bottom: 8px' },
        h('span', { style: 'font-weight: 500' }, label), h('span', { class: 'label' }, `${count(counted, 'managed device')} counted`),
        t.exploited ? h('a', { class: 'link t-bad', href: href(page, { filter: 'exploited' }) }, `${fmt(t.exploited)} missing a fix for an actively exploited flaw`) : null),
      counted ? h('div', { class: 'bar', role: 'img', style: 'height: 10px', 'aria-label': parts.map(([k, w]) => `${w}: ${t[k]}`).join(', ') },
        parts.map(([k, , tone]) => (t[k] ? h('span', { class: `f-${tone}`, style: { width: `${(t[k] / counted * 100).toFixed(1)}%` } }) : null))) : null,
      h('div', { style: 'display: flex; flex-wrap: wrap; gap: 6px 16px; margin-top: 8px' },
        parts.map(([k, w]) => (k === 'ended' && t[k] ? h('a', { class: 'label link', href: href(page, { filter: 'os-ended' }) }, `${w} `, h('b', fmt(t[k])))
          : h('span', { class: 'label' }, `${w} `, h('b', fmt(t[k])), counted ? ` · ${pct(t[k], counted)}` : '')))));
  };
  const newest = p => (feed ? feed[p].lines.filter(l => l.releases[0]).slice(0, 3).map(l => l.releases[0].v).join(', ') : '');
  const securityCard = card({ title: 'Security updates', id: 'sec-h' },
    h('div', { class: 'sub', style: pad },
      'Managed devices that have every security update Apple has released for their OS version. From SOFA, the Mac admins community feed of Apple security releases, read every 12 hours; Apple TVs are not counted.'),
    !feed ? h('div', { class: 'row' }, h('div', { class: 'row-main' }, h('div', { style: 'font-weight: 500' }, 'The Apple security feed has not been read'),
      h('div', { class: 'label' }, security.enabled === false ? 'It is turned off on this server (APPLE_SECURITY_FEED=off).' : (security.error || 'It is read a minute after the server starts, then every 12 hours.'))), chip('Not checked', ''))
      : [secRow('Computers', tally(C, c => c.mdmManaged), 'computers'), secRow('iPhones and iPads', tally(M, d => d.managed), 'mobile'),
        h('div', { class: 'row' }, h('div', { class: 'row-main' },
          h('div', { class: 'label' }, `Newest: macOS ${newest('mac')} · iOS and iPadOS ${newest('ios')}${feed.xprotect ? ` · XProtect ${feed.xprotect.version}` : ''}`),
          h('div', { class: 'label' }, `Feed read ${fmtDay(feed.fetchedAt)}${security.error ? ` · the last attempt failed: ${security.error}` : ''}`)))]);

  /* ── Time to patch ── */
  const goal = fleet.PATCH_SPEED_GOAL;
  const speed = feed ? fleet.patchSpeed(history, site, [...C, ...M], now) : [];      // newest release day first, per platform
  const speedWord = r => (r.days !== null ? (r.atMost ? `${count(r.days, 'day')} or less` : count(r.days, 'day'))
    : r.now === null ? 'Nothing to count'
    : !r.tracked && r.now >= goal ? `${Math.round(r.now)}% · before tracking began`
    : `Not yet · ${Math.round(r.now)}% after ${count(r.age, 'day')}`);
  const speedTone = r => (r.days === null ? (r.now === null ? '' : !r.tracked && r.now >= goal ? 'ok' : 'warn') : r.days <= 14 ? 'ok' : r.days <= 30 ? '' : 'warn');
  const median = p => fleet.patchSpeedMedian(speed, p);
  const speedRow = r => h('div', { class: 'row', dataset: { release: `${r.platform}:${r.day}` } },
    h('div', { class: 'row-main' },
      h('div', { style: 'font-weight: 500' }, `${r.platform === 'mac' ? 'macOS' : 'iOS and iPadOS'} ${r.versions.map(v => v.v).join(', ')}`),
      h('div', { class: 'label' }, [`Released ${fmtDay(r.day)}`, r.versions.some(v => v.exploited) ? 'fixes actively exploited flaws' : null,
        r.now !== null ? `${Math.round(r.now)}% of ${fmt(r.counted)} have it today` : null].filter(Boolean).join(' · '))),
    chip(speedWord(r), speedTone(r)));
  const firstDay = history.find(d => Object.values(d.sites || {}).some(x => x && x.rd));
  const speedCard = feed ? card({ title: 'Time to patch', id: 'speed-h' },
    h('div', { class: 'sub', style: pad },
      `Days a security release took to reach ${goal}% of managed devices${site === 'all' ? '' : ` at ${siteName(site)}`}, over the last six months. A device counts once it has every update of its OS line up to that release; one on an OS Apple no longer patches never does. Measured from the daily snapshots${firstDay ? ` since ${fmtDay(firstDay.date)}` : ', which start recording it today'}.`),
    speed.length ? [
      // One line per platform: the typical time, and how the newest release is going.
      ...['mac', 'ios'].map(p => {
        const rowsP = speed.filter(r => r.platform === p), newestR = rowsP[0], m = median(p);
        if (!newestR) return null;
        return h('div', { class: 'row', dataset: { speed: p } },
          h('div', { class: 'row-main' },
            h('div', { style: 'font-weight: 500' }, `${p === 'mac' ? 'macOS' : 'iOS and iPadOS'}: ${m ? `typically ${count(m.days, 'day')}` : `no release at ${goal}% yet`}`),
            h('div', { class: 'label' }, `Newest: ${newestR.versions.map(v => v.v).join(', ')}, released ${fmtDay(newestR.day)}${newestR.now !== null ? ` · ${Math.round(newestR.now)}% have it` : ''}`)),
          chip(speedWord(newestR), speedTone(newestR)));
      }),
      h('details', { class: 'health-more' },
        h('summary', { class: 'row link', style: 'cursor: pointer' }, `Show every release in the last six months (${fmt(speed.length)})`),
        [...speed].sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : a.platform.localeCompare(b.platform))).map(speedRow)),
    ] : h('div', { class: 'row' }, h('div', { class: 'row-main label' }, 'No security releases in the last six months.'))) : null;

  return h('div', { class: 'stack', dataset: { page: 'health' } }, fleetBanners(f, ctx), cards, securityCard, speedCard, updatesCard, servicesCard, mdmCard);
}
