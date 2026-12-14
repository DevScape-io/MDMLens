/* Tracked apps: #/apps (the first app) and #/apps/:bundleId.

   Patching only: of the devices that HAVE an app, how many are on the target
   version. All of it comes from fleet.appStats(), the same figures the alerts
   and the PDF report use. */
import { h, bar, emptyState, downloadCsv, icon } from '../ui.js';
import { fleet } from '../fleet.js';
import { state, can } from '../state.js';
import { loadFleet, settings, scope } from '../data.js';
import { fmt, pct, plural, count } from '../format.js';
import { href } from '../pages.js';
import { pageHead, clearPageHead, notConnected, fleetBanners, pager } from './detail-common.js';
import { seenOnly, seenNote } from './lists-common.js';

const PER_PAGE = 10;
const VERSIONS_SHOWN = 8;     // more installed versions than this fold behind "Show all"

export default { render };

async function render(ctx) {
  if (!settings.configured()) {
    clearPageHead();
    ctx.setHeader({ title: 'Tracked apps', sub: '', refresh: false, actions: null });
    return notConnected();
  }
  const f = await loadFleet();
  const ui = ctx.keep;
  const phone = ctx.bp === 'phone', desktop = ctx.bp === 'desktop';
  const specs = settings.trackedApps();
  const wanted = String(ctx.params.bundleId || '').toLowerCase();
  const spec = wanted ? specs.find(s => s.bundleId.toLowerCase() === wanted) : specs[0];
  const siteName = k => scope.name(k, f.sites);
  const mac = fleet.appPlatform(spec) === 'mac';
  const banners = fleetBanners(f, ctx, [mac ? 'computers' : 'mobile']);
  const manage = can('configure') ? h('a', { class: 'link', href: '#/settings/apps', dataset: { act: 'manage-apps' } }, 'Manage tracked apps') : null;

  /* ── Nothing tracked ── */
  if (!specs.length) {
    clearPageHead();
    ctx.setHeader({ title: 'Tracked apps', sub: phone ? '' : 'iPhone, iPad and Mac apps, matched by bundle ID.', refresh: true, actions: null });
    return h('div', { class: 'stack', dataset: { page: 'apps' } }, banners, emptyState({
      title: 'No apps are tracked yet',
      text: can('configure')
        ? 'Add your iPhone, iPad or Mac apps under Settings → Tracked apps to see how well patched they are.'
        : 'An administrator can add iPhone, iPad or Mac apps under Settings → Tracked apps.',
      action: can('configure') ? { label: 'Manage tracked apps', href: '#/settings/apps', primary: true } : null,
    }));
  }

  /* ── App picker ── */
  const picker = specs.length > 1 || !spec ? h('div', { role: 'group', 'aria-label': 'Tracked apps', class: 'pills', dataset: { part: 'picker' },
    style: phone ? 'overflow-x: auto; margin: 0 -16px; padding: 2px 16px 6px; gap: 8px' : 'flex-wrap: wrap; gap: 8px' },
    specs.map(s => h('button', { type: 'button', class: ['pill', !desktop && 'pill-touch'], style: 'flex: none', 'aria-pressed': String(s === spec),
      onclick: () => ctx.navigate(href('apps', s.bundleId)) }, s.name))) : null;
  const pickRow = picker || manage ? (phone
    ? [picker, manage ? h('div', manage) : null]
    : h('div', { style: 'display: flex; flex-wrap: wrap; align-items: center; gap: 12px' }, picker, h('span', { style: 'flex-grow: 1' }), manage)) : null;

  /* ── An address for an app that is not tracked (or not at this account's sites) ── */
  if (!spec) {
    clearPageHead();
    ctx.setHeader({ title: 'Tracked apps', sub: '', refresh: true, actions: null });
    return h('div', { class: 'stack', dataset: { page: 'apps' } }, banners, pickRow, emptyState({
      title: 'This app is not tracked',
      text: [`No tracked app has the bundle ID ${ctx.params.bundleId}${scope.limit() ? ', or it is not tracked at your sites' : ''}. `, 'Choose one of the tracked apps instead.'].join(''),
      action: { label: `View ${specs[0].name}`, href: href('apps', specs[0].bundleId), primary: true },
    }));
  }

  /* ── Numbers ── */
  // The devices of the app's platform: Macs for a Mac app, mobile devices otherwise.
  const all = mac ? f.computers : f.mobile, M = seenOnly(ctx, mac ? scope.computers(all) : scope.mobile(all));
  const a = fleet.appStats(spec, M, all);
  const within = fleet.appScope(M).filter(d => fleet.appApplies(spec, d));       // the devices that could report it
  const page = mac ? 'computers' : 'mobile', modelOf = d => d.model || d.hardwareModel || '';
  const word = a.targetSet ? 'target' : 'latest';
  const sitesText = (() => {
    const sites = Array.isArray(spec.sites) ? spec.sites : [];
    if (!sites.length) return 'all sites';
    return sites.length > 2 ? `${sites.length} sites` : sites.map(siteName).join(', ');
  })();
  const siteRows = [...new Set(a.devices.map(r => fleet.siteKey(r.device)))].map(k => {
    const x = fleet.appStats(spec, fleet.bySite(M, k), all);
    return { key: k, name: siteName(k), share: x.installed ? x.latestCount / x.installed * 100 : 0, text: pct(x.latestCount, x.installed), behind: x.outdated.length, n: x.installed };
  }).sort((x, y) => y.n - x.n);
  const offSite = state.site !== 'all' && a.sites && !a.sites.includes(state.site);
  const noneNote = offSite ? `${spec.name} isn't tracked at ${siteName(state.site)}.` : 'Not installed on any device in this selection.';
  const outdated = [...a.outdated].sort((x, y) => fleet.compareVersions(x.version, y.version) || String(x.device.name || '').localeCompare(String(y.device.name || ''), undefined, { numeric: true }));
  ui.page = Math.min(ui.page || 0, Math.max(0, Math.ceil(outdated.length / PER_PAGE) - 1));
  const start = ui.page * PER_PAGE, slice = outdated.slice(start, start + PER_PAGE);

  /* ── Heading ── */
  const about = `${mac ? 'Mac app' : 'iPhone and iPad app'} · tracked at ${sitesText}`;
  ctx.setHeader({
    title: phone ? 'Tracked apps' : spec.name,
    sub: phone ? '' : `${a.bundleId} · ${about}`,
    refresh: true,
    actions: phone ? null : h('a', { class: 'btn', href: href('reports', { type: 'apps' }) }, icon('download', 16), 'Tracked apps report'),
  });
  pageHead(ctx, { crumbs: [{ label: 'Insights', href: '#/insights' }, specs.length > 1 ? { label: 'Tracked apps', href: '#/apps' } : { label: 'Tracked apps' }, { label: spec.name }] });
  const nameBlock = phone ? h('div', h('div', { style: 'font-size: 18px; font-weight: 600; overflow-wrap: anywhere' }, spec.name),
    h('div', { class: 'mono', style: 'margin-top: 2px; overflow-wrap: anywhere' }, a.bundleId),
    h('div', { class: 'sub', style: 'margin-top: 2px' }, about)) : null;

  /* ── Headline cards ── */
  const stat = (key, label, value, foot, tone) => h('div', { class: 'card stat-card', dataset: { stat: key } },
    h('span', { class: 'label' }, label), h('span', { class: ['num', tone && `t-${tone}`], style: 'overflow-wrap: anywhere' }, value), foot ? h('span', { class: phone ? 'label' : 'sub' }, foot) : null);
  const noun = fleet.scopeNoun(within);
  const cards = h('section', { class: 'grid-cards', 'aria-label': `${spec.name} at a glance` },
    stat('installed', 'Installed', fmt(a.installed), phone ? `of ${fmt(within.length)} managed` : `of ${fmt(within.length)} managed ${within.length === 1 ? noun.replace(/s$/, '') : noun}`),
    stat('target', a.targetSet ? 'Target version' : 'Latest version', a.target || '—', a.targetSet
      ? (phone ? 'Set in the patching policy' : `Set in the patching policy${a.highest ? ` · newest installed is ${a.highest}` : ''}`)
      : (a.target ? (phone ? 'Newest in the fleet' : 'Newest installed anywhere in the fleet') : 'Not installed anywhere yet')),
    stat('patched', a.targetSet ? 'On target version or newer' : 'On latest version', pct(a.latestCount, a.installed), a.installed ? `${fmt(a.latestCount)} of ${fmt(a.installed)}` : 'No installs'),
    stat('outdated', 'Need an update', fmt(a.outdated.length), a.target ? (phone ? `Older than ${a.target}` : `On a version older than ${a.target}`) : '', a.outdated.length ? 'warn' : null));

  /* ── Installed versions ── */
  function versions() {
    const all = a.versionRows;
    // What a version is, in words: the colour only repeats it.
    let below = 0;
    const tagged = all.map(v => {
      if (v.label === 'Unknown') return { v, tag: 'Version not reported', tone: 'neutral' };
      if (v.latest) return { v, tag: a.targetSet ? 'Meets target' : 'Latest', tone: 'ok' };
      below++;
      if (a.targetSet) return { v, tag: 'Below target', tone: 'warn' };
      return below === 1 ? { v, tag: 'One behind', tone: 'warn' } : { v, tag: 'Older', tone: 'bad' };
    });
    const expanded = !!ui.allVersions, fold = all.length > VERSIONS_SHOWN + 1;
    const shown = fold && !expanded ? tagged.slice(0, VERSIONS_SHOWN) : tagged;
    const rest = tagged.slice(shown.length), restCount = rest.reduce((n, x) => n + x.v.count, 0);
    const item = (name, n, tag, tone) => {
      const numbers = h('span', { class: 'ver-num' }, `${fmt(n)} · ${pct(n, a.installed)}`);
      const fill = h('div', { class: 'bar' }, h('span', { class: `f-${tone}`, style: { width: `${Math.max(n / a.installed * 100, 1).toFixed(1)}%` } }));
      return h('div', { class: 'ver', dataset: { version: name } }, desktop
        ? [h('div', { class: 'ver-top' }, h('span', { class: 'ver-name' }, name), h('span', { class: 'label' }, tag), numbers), fill]
        : [h('div', { class: 'ver-top' }, h('span', { class: 'ver-name' }, name), numbers), fill, h('span', { class: 'label' }, tag)]);
    };
    return h('section', { class: 'card card-pad', 'aria-labelledby': 'h-ver' },
      h('h2', { class: 'h2', id: 'h-ver', style: 'margin-bottom: 14px' }, 'Installed versions'),
      all.length ? h('div', { class: 'ver-list' },
        shown.map(x => item(x.v.label, x.v.count, x.tag, x.tone)),
        rest.length ? item('Older versions', restCount, `${fmt(rest.length)} more ${plural(rest.length, 'version')}`, 'neutral') : null,
        fold ? h('div', h('button', { type: 'button', class: 'link link-btn', 'aria-expanded': String(expanded), onclick: () => { ui.allVersions = !expanded; ctx.rerender(); } },
          expanded ? 'Show fewer' : `Show all ${fmt(all.length)} versions`)) : null)
        : h('div', { class: 'sub' }, noneNote));
  }

  /* ── On the target version, by site ── */
  function bySite() {
    return h('section', { class: 'card card-pad', 'aria-labelledby': 'h-site' },
      h('h2', { class: 'h2', id: 'h-site', style: 'margin-bottom: 14px' }, `On ${word} version, by site`),
      siteRows.length ? h('div', { class: 'ver-list' }, siteRows.map(s => {
        const note = s.behind ? `${fmt(s.behind)} of ${fmt(s.n)} behind` : `${fmt(s.n)} installed`;
        const fill = bar(s.share, { label: `${s.text} of installs at ${s.name} on the ${word} version` });
        return h('div', { class: 'ver', dataset: { site: s.key } }, desktop
          ? [h('div', { class: 'ver-top' }, h('span', { class: 'ver-name' }, s.name), h('span', { class: 'label' }, note), h('span', { style: 'min-width: 44px; text-align: right' }, s.text)), fill]
          : [h('div', { class: 'ver-top' }, h('span', { class: 'ver-name' }, s.name), h('span', s.text)), fill, h('span', { class: 'label' }, note)]);
      })) : h('div', { class: 'sub' }, noneNote));
  }

  /* ── Devices on an older version ── */
  function older() {
    const csv = outdated.length ? h('button', { type: 'button', class: ['btn', phone && 'btn-touch'], dataset: { act: 'csv' }, onclick: () => downloadCsv({
      name: `tracked-app-${a.bundleId.replace(/[^a-z0-9.-]+/gi, '-')}-older-versions`, kind: 'apps-csv',
      header: ['Device', 'Serial number', 'Installed version', a.targetSet ? 'Target version' : 'Latest version', 'Model', 'OS', 'Site'],
      rows: outdated.map(({ device: d, version }) => [d.name || '', d.serialNumber || '', version, a.target || '', modelOf(d), fleet.osLabel(d), siteName(fleet.siteKey(d))]),
    }) }, icon('download', 16), 'CSV') : null;
    const summary = `${count(outdated.length, 'device')}${a.target ? ` · ${word} is ${a.target}` : ''}${outdated.length > 1 ? ' · oldest version first' : ''}`;
    const empty = a.installed ? `Every device with ${spec.name} is on ${a.targetSet ? 'the target version or newer' : 'the latest version'}.` : noneNote;
    const head = h('div', { style: `display: flex; flex-wrap: wrap; align-items: center; gap: 10px; padding: ${phone ? '16px 16px 10px' : '18px 20px 6px'}` },
      h('div', { style: 'flex: 1 1 200px; min-width: 0' }, h('h2', { class: 'h2', id: 'h-old' }, 'Devices on an older version'),
        h('div', { class: 'sub', style: 'margin-top: 2px', dataset: { part: 'older-summary' } }, summary)),
      csv);
    const foot = outdated.length ? pager(ctx, 'page', start, slice.length, outdated.length, PER_PAGE) : null;
    if (phone) {
      return h('section', { class: 'card', 'aria-labelledby': 'h-old', dataset: { part: 'older' } }, head,
        slice.length ? slice.map(({ device: d, version }) => h('a', { class: 'detail-rowlink', href: href(page, d.id), dataset: { device: d.id } },
          h('div', { class: 'row-main' }, h('div', { style: 'font-weight: 600; overflow-wrap: anywhere' }, d.name || '(unnamed)'),
            h('div', { class: 'label' }, [modelOf(d), siteName(fleet.siteKey(d))].filter(Boolean).join(' · '))),
          h('span', { class: 'chip st-warn' }, version))) : h('div', { class: 'row sub' }, empty),
        foot);
    }
    return h('section', { class: 'card', 'aria-labelledby': 'h-old', dataset: { part: 'older' } }, head,
      slice.length ? h('div', { class: 'scroll-x' }, h('table', { class: ['tbl', !desktop && 'tight'], style: 'min-width: 560px' },
        h('thead', h('tr', ['Device', 'Installed version', 'Model', 'OS', 'Site'].map(t => h('th', { scope: 'col' }, t)))),
        h('tbody', slice.map(({ device: d, version }) => h('tr', { dataset: { device: d.id } },
          h('td', h('a', { class: 'link detail-name', href: href(page, d.id) }, d.name || '(unnamed)')),
          h('td', version), h('td', modelOf(d) || '—'), h('td', fleet.osLabel(d)), h('td', siteName(fleet.siteKey(d)))))))) : h('div', { class: 'sub', style: 'padding: 10px 20px 20px' }, empty),
      foot);
  }

  return h('div', { class: 'stack', dataset: { page: 'apps', app: a.bundleId } },
    seenNote(ctx, { phone }), banners,
    pickRow,
    nameBlock,
    cards,
    phone ? [versions(), bySite()] : h('div', { class: 'grid-2' }, versions(), bySite()),
    older());
}
