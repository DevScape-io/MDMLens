/* Compliance: #/compliance (every requirement) and #/compliance/:id (one).

   A requirement is something every managed Mac, or every managed iPhone and
   iPad, at its sites must have: an app (optionally at a version, optionally
   "running" by an extension attribute), a configuration profile, or an
   extension attribute value. The figures come from fleet.reqStats and
   fleet.complianceRows, the same ones the alerts and the PDF report use.
   Shares are of the devices that can be judged: a device whose inventory
   doesn't say is counted apart, as "can't be judged". */
import { h, bar, chip, emptyState, downloadCsv, icon } from '../ui.js';
import { fleet } from '../fleet.js';
import { state, can } from '../state.js';
import { loadFleet, settings, scope } from '../data.js';
import { fmt, pct, plural, count, fmtDay } from '../format.js';
import { href } from '../pages.js';
import { pageHead, clearPageHead, notConnected, fleetBanners, pager } from './detail-common.js';

const PER_PAGE = 10;
const PLATFORMS = [['all', 'All devices'], ['mac', 'Macs'], ['mobile', 'iPhone and iPad']];
const platformWord = p => (p === 'mac' ? 'Macs' : 'iPhone and iPad');
const STATE_CHIPS = { met: ['Met', 'ok'], failed: ['Not met', 'bad'], unknown: ["Can't be judged", ''] };

export default { render };

async function render(ctx) {
  if (!settings.configured()) {
    clearPageHead();
    ctx.setHeader({ title: 'Compliance', sub: '', refresh: false, actions: null });
    return notConnected();
  }
  const f = await loadFleet();
  const reqs = settings.requirements();
  const manage = can('configure') ? h('a', { class: 'link', href: '#/settings/compliance', dataset: { act: 'manage-requirements' } }, 'Manage requirements') : null;
  if (!reqs.length) {
    clearPageHead();
    ctx.setHeader({ title: 'Compliance', sub: ctx.bp === 'phone' ? '' : 'Apps, profiles and settings every device must have.', refresh: true, actions: null });
    return h('div', { class: 'stack', dataset: { page: 'compliance' } }, fleetBanners(f, ctx), emptyState({
      title: 'No compliance requirements yet',
      text: can('configure')
        ? 'Add what every Mac, iPhone or iPad must have, such as a security agent that is installed and running or a configuration profile, under Settings → Compliance baseline.'
        : 'An administrator can add compliance requirements under Settings → Compliance baseline.',
      action: can('configure') ? { label: 'Add requirements', href: '#/settings/compliance', primary: true } : null,
    }));
  }
  if (ctx.params.id) return requirementPage(ctx, f, reqs, manage);
  return summaryPage(ctx, f, reqs, manage);
}

/* ── Shared pieces ── */
const siteNameOf = f => k => scope.name(k, f.sites);
const modelOf = d => d.model || d.hardwareModel || '';
const pageOf = d => (fleet.isComputer(d) ? 'computers' : 'mobile');
const byName = (a, b) => String(a.name || '').localeCompare(String(b.name || ''), undefined, { numeric: true });
function sitesText(r, siteName) {
  const sites = Array.isArray(r.sites) ? r.sites : [];
  if (!sites.length) return 'all sites';
  return sites.length > 2 ? `${sites.length} sites` : sites.map(siteName).join(', ');
}
function stat(phone, key, label, value, foot, tone) {
  return h('div', { class: 'card stat-card', dataset: { stat: key } },
    h('span', { class: 'label' }, label), h('span', { class: ['num', tone && `t-${tone}`], style: 'overflow-wrap: anywhere' }, value),
    foot ? h('span', { class: phone ? 'label' : 'sub' }, foot) : null);
}
// One row per site: of the judged items there, how many pass.
function siteCard(ctx, { id, title, rows, siteName, empty, bad = 'not compliant', good = 'compliant' }) {
  const desktop = ctx.bp === 'desktop';
  const groups = new Map();
  rows.forEach(x => { const k = fleet.siteKey(x.device); const g = groups.get(k) || groups.set(k, { ok: 0, bad: 0 }).get(k); if (x.ok === true) g.ok++; else if (x.ok === false) g.bad++; });
  const list = [...groups].map(([k, g]) => ({ key: k, name: siteName(k), ...g, n: g.ok + g.bad, share: g.ok + g.bad ? g.ok / (g.ok + g.bad) * 100 : 0 }))
    .filter(s => s.n).sort((a, b) => a.share - b.share || b.n - a.n);
  return h('section', { class: 'card card-pad', 'aria-labelledby': id },
    h('h2', { class: 'h2', id, style: 'margin-bottom: 14px' }, title),
    list.length ? h('div', { class: 'ver-list' }, list.map(s => {
      const note = s.bad ? `${fmt(s.bad)} of ${fmt(s.n)} ${bad}` : `All ${fmt(s.n)} ${good}`;
      const text = pct(s.ok, s.n), fill = bar(s.share, { label: `${text} ${good} at ${s.name}`, tone: s.bad ? (s.share < 90 ? 'bad' : 'warn') : 'ok' });
      return h('div', { class: 'ver', dataset: { site: s.key } }, desktop
        ? [h('div', { class: 'ver-top' }, h('span', { class: 'ver-name' }, s.name), h('span', { class: 'label' }, note), h('span', { style: 'min-width: 44px; text-align: right' }, text)), fill]
        : [h('div', { class: 'ver-top' }, h('span', { class: 'ver-name' }, s.name), h('span', text)), fill, h('span', { class: 'label' }, note)]);
    })) : h('div', { class: 'sub' }, empty));
}
// A device list with paging and a CSV: rows are { device, detail, chips? }.
function deviceCard(ctx, { id, title, summary, rows, empty, csv, detailHead }) {
  const phone = ctx.bp === 'phone', desktop = ctx.bp === 'desktop', ui = ctx.keep, siteName = siteNameOf(ctx.f);
  const key = `page-${id}`;
  ui[key] = Math.min(ui[key] || 0, Math.max(0, Math.ceil(rows.length / PER_PAGE) - 1));
  const start = ui[key] * PER_PAGE, slice = rows.slice(start, start + PER_PAGE);
  const csvBtn = rows.length ? h('button', { type: 'button', class: ['btn', phone && 'btn-touch'], dataset: { act: 'csv' }, onclick: () => downloadCsv(csv()) }, icon('download', 16), 'CSV') : null;
  const head = h('div', { style: `display: flex; flex-wrap: wrap; align-items: center; gap: 10px; padding: ${phone ? '16px 16px 10px' : '18px 20px 6px'}` },
    h('div', { style: 'flex: 1 1 200px; min-width: 0' }, h('h2', { class: 'h2', id }, title),
      h('div', { class: 'sub', style: 'margin-top: 2px' }, summary)),
    csvBtn);
  const foot = rows.length ? pager(ctx, key, start, slice.length, rows.length, PER_PAGE) : null;
  if (phone) {
    return h('section', { class: 'card', 'aria-labelledby': id, dataset: { part: id } }, head,
      slice.length ? slice.map(({ device: d, detail }) => h('a', { class: 'detail-rowlink', href: href(pageOf(d), d.id), dataset: { device: d.id } },
        h('div', { class: 'row-main' }, h('div', { style: 'font-weight: 600; overflow-wrap: anywhere' }, d.name || '(unnamed)'),
          h('div', { class: 'label', style: 'overflow-wrap: anywhere' }, detail),
          h('div', { class: 'label' }, [modelOf(d), siteName(fleet.siteKey(d))].filter(Boolean).join(' · '))))) : h('div', { class: 'row sub' }, empty),
      foot);
  }
  return h('section', { class: 'card', 'aria-labelledby': id, dataset: { part: id } }, head,
    slice.length ? h('div', { class: 'scroll-x' }, h('table', { class: ['tbl', !desktop && 'tight'], style: 'min-width: 640px' },
      h('thead', h('tr', ['Device', detailHead, 'Model', 'Site', 'Last seen'].map(t => h('th', { scope: 'col' }, t)))),
      h('tbody', slice.map(({ device: d, detail }) => h('tr', { dataset: { device: d.id } },
        h('td', h('a', { class: 'link detail-name', href: href(pageOf(d), d.id) }, d.name || '(unnamed)')),
        h('td', { style: 'overflow-wrap: anywhere' }, detail), h('td', modelOf(d) || '—'), h('td', siteName(fleet.siteKey(d))),
        h('td', { style: 'white-space: nowrap' }, fleet.lastSeen(d) ? fmtDay(fleet.lastSeen(d)) : '—')))))) : h('div', { class: 'sub', style: 'padding: 10px 20px 20px' }, empty),
    foot);
}
// "3 devices can't be judged: Extension attributes were not read from Jamf Pro (3)"
function unknownNote(list, noun = 'device') {
  if (!list.length) return null;
  const why = new Map();
  list.forEach(x => why.set(x.reason, (why.get(x.reason) || 0) + 1));
  return h('div', { class: 'banner', role: 'note', dataset: { part: 'unknown' } }, h('span', { style: 'flex: 1 1 260px' },
    `${count(list.length, noun)} can't be judged from the stored inventory: ${[...why].map(([w, n]) => `${w[0].toLowerCase()}${w.slice(1)} (${fmt(n)})`).join('; ')}. `,
    "They aren't counted in the shares. Check the API role's privileges, then refresh."));
}

/* ── #/compliance ── */
function summaryPage(ctx, f, reqs, manage) {
  const phone = ctx.bp === 'phone', desktop = ctx.bp === 'desktop', ui = ctx.keep, siteName = siteNameOf(f);
  ctx.f = f;
  const has = p => reqs.some(r => fleet.reqPlatform(r) === p);
  const both = has('mac') && has('mobile');
  const asked = String(ctx.query.platform || '');
  if (asked && PLATFORMS.some(([k]) => k === asked) && asked !== ui.askedPlatform) { ui.platform = asked; ui.askedPlatform = asked; }
  const platform = both ? (ui.platform || 'all') : (has('mac') ? 'mac' : 'mobile');
  const C = scope.computers(f.computers), M = scope.mobile(f.mobile);
  const shown = reqs.filter(r => platform === 'all' || fleet.reqPlatform(r) === platform);
  const rows = fleet.complianceRows(shown, C, M, platform);
  const n = fleet.complianceCounts(rows);
  const stats = shown.map(r => fleet.reqStats(r, fleet.reqDevices(r, C, M)));
  const failing = rows.filter(x => x.state === 'failing').sort((a, b) => b.failed.length - a.failed.length || byName(a.device, b.device));
  const unknown = rows.filter(x => x.state === 'unknown');

  ctx.setHeader({
    title: 'Compliance',
    sub: phone ? '' : 'Apps, profiles and settings every device must have, checked against the inventory from the last refresh.',
    refresh: true,
    actions: phone ? null : h('a', { class: 'btn', href: href('reports', { type: 'compliance' }) }, icon('download', 16), 'Compliance report'),
  });
  clearPageHead();

  const pills = both ? h('div', { role: 'group', 'aria-label': 'Devices', class: 'pills', dataset: { part: 'platform' }, style: 'flex-wrap: wrap; gap: 8px' },
    PLATFORMS.map(([k, label]) => h('button', { type: 'button', class: ['pill', !desktop && 'pill-touch'], 'aria-pressed': String(k === platform),
      onclick: () => { ui.platform = k; ctx.rerender(); } }, label))) : null;
  const pickRow = pills || manage ? h('div', { style: 'display: flex; flex-wrap: wrap; align-items: center; gap: 12px' }, pills, h('span', { style: 'flex-grow: 1' }), manage) : null;

  const devNoun = platform === 'mac' ? 'Mac' : platform === 'mobile' ? 'device' : 'device';
  const cards = h('section', { class: 'grid-cards', 'aria-label': 'Compliance at a glance' },
    stat(phone, 'compliant', 'Compliant', pct(n.compliant, n.judged), n.judged ? `${fmt(n.compliant)} of ${fmt(n.judged)} managed ${plural(n.judged, devNoun)}` : 'No device to judge yet', n.judged && n.compliant < n.judged ? null : 'ok'),
    stat(phone, 'failing', 'Not compliant', fmt(n.failing), n.failing ? 'Missing one or more requirements' : 'Every device meets its requirements', n.failing ? 'bad' : null),
    stat(phone, 'unknown', "Can't be judged", fmt(n.unknown), n.unknown ? 'The inventory does not say' : 'Every device could be checked'),
    stat(phone, 'requirements', 'Requirements', fmt(shown.length), both && platform === 'all'
      ? `${fmt(reqs.filter(r => fleet.reqPlatform(r) === 'mac').length)} for Macs · ${fmt(reqs.filter(r => fleet.reqPlatform(r) === 'mobile').length)} for iPhone and iPad`
      : platformWord(platform)));

  /* ── The requirements ── */
  const reqTable = h('section', { class: 'card', 'aria-labelledby': 'h-reqs', dataset: { part: 'requirements' } },
    h('div', { style: phone ? 'padding: 16px 16px 10px' : 'padding: 18px 20px 6px' }, h('h2', { class: 'h2', id: 'h-reqs' }, 'Requirements'),
      h('div', { class: 'sub', style: 'margin-top: 2px' }, 'Lowest share met first. Open one for its devices.')),
    (() => {
      const sorted = [...stats].sort((a, b) => (a.judged ? a.met / a.judged : 2) - (b.judged ? b.met / b.judged : 2) || a.name.localeCompare(b.name));
      if (phone) {
        return sorted.map(s => h('a', { class: 'detail-rowlink', href: href('compliance', s.id), dataset: { req: s.id } },
          h('div', { class: 'row-main' }, h('div', { style: 'font-weight: 600; overflow-wrap: anywhere' }, s.name),
            h('div', { class: 'label', style: 'overflow-wrap: anywhere' }, `${platformWord(s.platform)} · ${s.describe}`),
            h('div', { class: 'label' }, s.judged ? `${fmt(s.met)} of ${fmt(s.judged)} met${s.unknown.length ? ` · ${fmt(s.unknown.length)} can't be judged` : ''}` : 'No device to judge')),
          s.failed.length ? chip(`${fmt(s.failed.length)} not met`, 'bad') : (s.judged ? chip('All met', 'ok') : chip('—'))));
      }
      return h('div', { class: 'scroll-x' }, h('table', { class: ['tbl', !desktop && 'tight'], style: 'min-width: 680px' },
        h('thead', h('tr', h('th', { scope: 'col' }, 'Requirement'), h('th', { scope: 'col' }, 'On'), h('th', { scope: 'col', style: 'width: 28%' }, 'Met'), h('th', { scope: 'col', class: 'r' }, 'Not met'), h('th', { scope: 'col', class: 'r' }, "Can't judge"))),
        h('tbody', sorted.map(s => h('tr', { dataset: { req: s.id } },
          h('td', h('a', { class: 'link detail-name', href: href('compliance', s.id) }, s.name), h('div', { class: 'label', style: 'overflow-wrap: anywhere' }, s.describe)),
          h('td', { style: 'white-space: nowrap' }, platformWord(s.platform), h('div', { class: 'label' }, sitesText(s, siteName))),
          h('td', s.judged ? [bar(s.met / s.judged * 100, { label: `${pct(s.met, s.judged)} met`, tone: s.failed.length ? 'bad' : 'ok' }), h('div', { class: 'label', style: 'margin-top: 4px' }, `${pct(s.met, s.judged)} · ${fmt(s.met)} of ${fmt(s.judged)}`)] : h('span', { class: 'muted' }, 'No device to judge')),
          h('td', { class: ['r', s.failed.length && 't-bad'] }, fmt(s.failed.length)),
          h('td', { class: 'r' }, fmt(s.unknown.length)))))));
    })());

  const bySite = siteCard(ctx, { id: 'h-site', title: 'Compliant devices by site', siteName, empty: 'No device to judge in this selection.',
    rows: rows.map(x => ({ device: x.device, ok: x.state === 'compliant' ? true : x.state === 'failing' ? false : null })) });

  const reqWords = x => x.failed.map(r => r.req.name).join(', ');
  const list = deviceCard(ctx, {
    id: 'h-failing', title: 'Devices not compliant', detailHead: 'Not met',
    summary: failing.length ? `${count(failing.length, 'device')} · most requirements missed first` : 'None',
    rows: failing.map(x => ({ device: x.device, detail: reqWords(x) })),
    empty: n.devices ? 'Every device that could be judged meets all of its requirements.' : 'No managed device in this selection has a requirement.',
    csv: () => ({
      name: `compliance-${platform}-not-compliant`, kind: 'compliance-csv',
      header: ['Device', 'Serial number', 'Platform', 'Requirements not met', 'Why', 'Model', 'OS', 'Site', 'Last seen'],
      rows: failing.map(x => [x.device.name || '', x.device.serialNumber || '', x.platform === 'mac' ? 'Mac' : 'iPhone or iPad', reqWords(x),
        x.failed.map(r => `${r.req.name}: ${r.reason}`).join('; '), modelOf(x.device), fleet.osLabel(x.device), siteName(fleet.siteKey(x.device)),
        fleet.lastSeen(x.device) ? new Date(fleet.lastSeen(x.device)).toISOString().slice(0, 10) : '']),
    }),
  });

  return h('div', { class: 'stack', dataset: { page: 'compliance', platform } },
    fleetBanners(f, ctx, platform === 'mac' ? ['computers'] : platform === 'mobile' ? ['mobile'] : ['computers', 'mobile']),
    pickRow,
    cards,
    unknownNote(unknown.flatMap(x => x.results.filter(r => r.state === 'unknown').slice(0, 1))),
    reqTable,
    bySite,
    list);
}

/* ── #/compliance/:id ── */
function requirementPage(ctx, f, reqs, manage) {
  const phone = ctx.bp === 'phone', desktop = ctx.bp === 'desktop', siteName = siteNameOf(f);
  ctx.f = f;
  const r = reqs.find(x => x.id === ctx.params.id);
  const picker = h('div', { role: 'group', 'aria-label': 'Requirements', class: 'pills', dataset: { part: 'picker' },
    style: phone ? 'overflow-x: auto; margin: 0 -16px; padding: 2px 16px 6px; gap: 8px' : 'flex-wrap: wrap; gap: 8px' },
  reqs.map(x => h('button', { type: 'button', class: ['pill', !desktop && 'pill-touch'], style: 'flex: none', 'aria-pressed': String(x === r),
    onclick: () => ctx.navigate(href('compliance', x.id)) }, x.name)));
  const pickRow = phone ? [picker, manage ? h('div', manage) : null]
    : h('div', { style: 'display: flex; flex-wrap: wrap; align-items: center; gap: 12px' }, picker, h('span', { style: 'flex-grow: 1' }), manage);
  if (!r) {
    clearPageHead();
    ctx.setHeader({ title: 'Compliance', sub: '', refresh: true, actions: null });
    return h('div', { class: 'stack', dataset: { page: 'compliance' } }, pickRow, emptyState({
      title: 'This requirement no longer exists',
      text: `No compliance requirement has the address ${ctx.params.id}${scope.limit() ? ', or it does not apply at your sites' : ''}.`,
      action: { label: 'View all requirements', href: '#/compliance', primary: true },
    }));
  }
  const mac = fleet.reqPlatform(r) === 'mac';
  const all = mac ? f.computers : f.mobile, list = scope.devices(all);
  const s = fleet.reqStats(r, list);
  const offSite = state.site !== 'all' && s.sites && !s.sites.includes(state.site);
  const about = `${mac ? 'Macs' : 'iPhone and iPad'} · ${s.kindWord} · at ${sitesText(r, siteName)}`;
  ctx.setHeader({
    title: phone ? 'Compliance' : r.name, sub: phone ? '' : `${s.describe} · ${about}`, refresh: true,
    actions: phone ? null : h('a', { class: 'btn', href: href('reports', { type: 'compliance' }) }, icon('download', 16), 'Compliance report'),
  });
  pageHead(ctx, { crumbs: [{ label: 'Insights', href: '#/insights' }, { label: 'Compliance', href: '#/compliance' }, { label: r.name }] });
  const nameBlock = phone ? h('div', h('div', { style: 'font-size: 18px; font-weight: 600; overflow-wrap: anywhere' }, r.name),
    h('div', { class: 'sub', style: 'margin-top: 2px; overflow-wrap: anywhere' }, s.describe), h('div', { class: 'label', style: 'margin-top: 2px' }, about)) : null;
  const noun = mac ? 'Mac' : 'device';
  const cards = h('section', { class: 'grid-cards', 'aria-label': `${r.name} at a glance` },
    stat(phone, 'met', 'Met', pct(s.met, s.judged), s.judged ? `${fmt(s.met)} of ${fmt(s.judged)} ${plural(s.judged, noun)}` : 'No device to judge', s.judged && !s.failed.length ? 'ok' : null),
    stat(phone, 'failed', 'Not met', fmt(s.failed.length), s.failed.length ? 'Listed below' : 'None', s.failed.length ? 'bad' : null),
    stat(phone, 'unknown', "Can't be judged", fmt(s.unknown.length), s.unknown.length ? 'The inventory does not say' : 'Every device could be checked'),
    stat(phone, 'applies', 'Applies to', fmt(s.applies), `Managed ${plural(s.applies, noun)} at ${sitesText(r, siteName)}`));

  // Why devices fail, most common first.
  const why = new Map();
  s.failed.forEach(x => why.set(x.why || x.reason, (why.get(x.why || x.reason) || 0) + 1));
  const reasons = h('section', { class: 'card card-pad', 'aria-labelledby': 'h-why' },
    h('h2', { class: 'h2', id: 'h-why', style: 'margin-bottom: 14px' }, 'Why devices fail it'),
    s.failed.length ? h('div', { class: 'ver-list' }, [...why].sort((a, b) => b[1] - a[1]).map(([text, n]) => h('div', { class: 'ver' },
      h('div', { class: 'ver-top' }, h('span', { class: 'ver-name', style: 'overflow-wrap: anywhere' }, text), h('span', `${fmt(n)} · ${pct(n, s.failed.length)}`)),
      bar(n / s.failed.length * 100, { label: `${fmt(n)} ${plural(n, 'device')}: ${text}`, tone: 'bad' }))))
      : h('div', { class: 'sub' }, offSite ? `${r.name} doesn't apply at ${siteName(state.site)}.` : (s.judged ? 'Every device it applies to meets it.' : 'No device to judge in this selection.')));
  const bySite = siteCard(ctx, { id: 'h-site', title: 'Met, by site', siteName, bad: 'not met', good: 'met', empty: offSite ? `${r.name} doesn't apply at ${siteName(state.site)}.` : 'No device to judge in this selection.',
    rows: s.rows.map(x => ({ device: x.device, ok: x.state === 'met' ? true : x.state === 'failed' ? false : null })) });

  const failed = [...s.failed].sort((a, b) => siteName(fleet.siteKey(a.device)).localeCompare(siteName(fleet.siteKey(b.device))) || byName(a.device, b.device));
  const list2 = deviceCard(ctx, {
    id: 'h-failed', title: 'Devices that do not meet it', detailHead: 'Why',
    summary: failed.length ? `${count(failed.length, 'device')} · by site, then name` : 'None',
    rows: failed.map(x => ({ device: x.device, detail: x.reason })),
    empty: offSite ? `${r.name} doesn't apply at ${siteName(state.site)}.` : 'Every device it applies to meets it.',
    csv: () => ({
      name: `compliance-${r.id}-not-met`, kind: 'compliance-csv',
      header: ['Device', 'Serial number', 'Requirement', 'Why', 'Model', 'OS', 'Site', 'Last seen'],
      rows: failed.map(x => [x.device.name || '', x.device.serialNumber || '', r.name, x.reason, modelOf(x.device), fleet.osLabel(x.device), siteName(fleet.siteKey(x.device)),
        fleet.lastSeen(x.device) ? new Date(fleet.lastSeen(x.device)).toISOString().slice(0, 10) : '']),
    }),
  });

  return h('div', { class: 'stack', dataset: { page: 'compliance', req: r.id } },
    fleetBanners(f, ctx, [mac ? 'computers' : 'mobile']),
    reqs.length > 1 ? pickRow : (manage ? h('div', manage) : null),
    nameBlock,
    cards,
    unknownNote(s.unknown),
    phone ? [reasons, bySite] : h('div', { class: 'grid-2', style: 'align-items: start' }, reasons, bySite),
    list2);
}

/** The compliance card on a device page: each requirement that applies to the
    device, from the stored inventory. null when none applies. */
export function complianceCard(record, { phone } = {}) {
  const reqs = settings.requirements();
  if (!record || !reqs.length) return null;
  const c = fleet.deviceCompliance(record, reqs);
  if (!c.results.length) return null;
  const managed = fleet.isComputer(record) ? record.mdmManaged : record.managed;
  const head = { compliant: ['Compliant', 'ok'], failing: ['Not compliant', 'bad'], unknown: ["Can't be judged", ''] }[c.state];
  return h('section', { class: 'card', 'aria-labelledby': 'h-compliance', dataset: { part: 'compliance' } },
    h('div', { style: `display: flex; flex-wrap: wrap; align-items: center; gap: 10px; padding: ${phone ? '16px 16px 10px' : '18px 20px 6px'}` },
      h('div', { style: 'flex: 1 1 200px; min-width: 0' }, h('h2', { class: 'h2', id: 'h-compliance' }, 'Compliance'),
        h('div', { class: 'label', style: 'margin-top: 2px' }, managed ? 'From the inventory stored at the last refresh' : 'Not managed, so not counted on the Compliance page')),
      chip(head[0], head[1])),
    c.results.map(x => h('a', { class: 'detail-rowlink', href: href('compliance', x.req.id), dataset: { req: x.req.id } },
      h('div', { class: 'row-main' }, h('div', { style: 'font-weight: 500; overflow-wrap: anywhere' }, x.req.name),
        h('div', { class: 'label', style: 'overflow-wrap: anywhere' }, x.reason)),
      chip(...STATE_CHIPS[x.state]))));
}
