/* PDF reports: pick a report, set its options, download.

   The server builds every PDF from its own cached inventory (POST /api/reports)
   and records the download in the access history itself; this page only says
   which report. The page estimate and the "cannot be made yet" tags come from
   POST /api/reports/estimate, which builds the report without printing it.

   Keep the report definitions below in step with
   report_download/build-report.js. */
import { h, emptyState, setChildren } from '../ui.js';
import { state, can } from '../state.js';
import { loadFleet, loadHistory, settings, scope, cacheTime } from '../data.js';
import { api } from '../api.js';
import { fmt, fmtTime, shortDay } from '../format.js';
import { href } from '../pages.js';

const FY_MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const REPORT_TYPES = [
  { id: 'computers', group: 'fleet', title: 'Computer report', desc: 'macOS versions, models, management and security',
    overview: { title: 'Computers', parts: ['Headline numbers', 'macOS versions in use', 'Management & security', 'Models', 'Key points'] },
    detailed: { title: 'macOS versions', parts: ['Versions in use, with managed and unmanaged counts', 'Breakdown by site', 'Every computer not on the latest major version'] } },
  { id: 'mobile', group: 'fleet', title: 'Mobile device report', desc: 'iOS, iPadOS and tvOS versions, device types and models',
    overview: { title: 'Mobile devices', parts: ['Headline numbers', 'iOS, iPadOS & tvOS versions in use', 'Device types', 'Models', 'Key points'] },
    detailed: { title: 'iOS, iPadOS & tvOS versions', parts: ['Versions in use, with managed and unmanaged counts', 'Breakdown by site', 'Every device not on the latest major version'] } },
  { id: 'apps', group: 'fleet', title: 'Tracked app report', desc: 'How well patched your in-house apps are',
    overview: { title: 'In-house app patching', parts: ['Headline patching numbers', 'Share on the latest version, by app', 'Patching by site', 'Key points'] },
    detailed: { title: 'One chapter per app', parts: ['Installed versions', 'Patching by site', 'Every device on an older version'] } },
  { id: 'compliance', group: 'health', first: true, title: 'Compliance report', desc: 'Required apps, profiles and settings: which devices meet them and which do not', platforms: true,
    overview: { title: 'Compliance at a glance', parts: ['Share of devices meeting every requirement', 'Each requirement: met, not met and why', 'Compliance by site', 'Key points'] },
    detailed: { title: 'Every device that is not compliant', parts: ['Every requirement: met, not met and why', 'Compliance by platform and by site', 'Every device not compliant, with what it misses and why'] } },
  { id: 'site', group: 'fleet', title: 'Site report', desc: 'One Jamf site: device mix, OS currency and health',
    overview: { title: 'Site at a glance', parts: ['Headline numbers', 'Device mix', 'macOS and iOS / iPadOS currency', 'Health compared with the whole organization'] },
    detailed: { title: 'Site compliance', parts: ['Compliance summary', 'Computers and mobile devices by model', 'Every device needing attention, with the reason'] } },
  { id: 'lifecycle', group: 'health', title: 'Device life cycle report', desc: 'Fleet age, warranty and what is due for replacement',
    overview: { title: 'Fleet age & refresh outlook', parts: ['Average age and devices past 5 years', 'Macs and mobile devices by age', 'Mac warranty status', 'Replacement forecast by fiscal year'] },
    detailed: { title: 'Age, warranty & replacement', parts: ['Age, warranty and newest supported OS by model', 'Every device due for replacement this fiscal year'] } },
  { id: 'filevault', group: 'health', title: 'FileVault report', desc: 'Disk encryption and recovery-key status for managed Macs',
    overview: { title: 'Disk encryption status', parts: ['Share of managed Macs encrypted', 'Recovery-key escrow', 'Breakdown by site', 'Key points'] },
    detailed: { title: 'Encryption status by device & user', parts: ['Every managed Mac with its user, email, FileVault and recovery-key status', 'Confidential: contains names and email addresses'] } },
  { id: 'trends', group: 'time', period: true, title: 'Trends report', desc: 'How patching, management, encryption and stale devices have moved over time',
    overview: { title: 'Fleet trends', parts: ['Fleet size at the start and end of the period', 'One chart per measure, with the change over the period', 'Key points'] },
    detailed: { title: 'Trends in detail', parts: ['Start, end, change, lowest and highest for every measure', 'Change by site', 'The snapshot figures behind the charts'] } },
  { id: 'sitetrends', group: 'time', period: true, allSites: true, title: 'Site comparison', desc: 'Which sites are catching up and which are slipping, measure by measure',
    overview: { title: 'Sites over time', parts: ['For each measure: the three most improved sites and the three slipping most', 'Key points'] },
    detailed: { title: 'Every site, ranked by measure', parts: ['One table per measure', 'Every site ranked from most improved to most slipped, with start, latest and change'] } },
  { id: 'monthly', group: 'time', title: 'Monthly summary', desc: 'One row per month for each measure, for a recurring update',
    overview: { title: 'Month over month', parts: ['Month-end figures for up to 12 months', 'Change against the previous month', 'Key points'] },
    detailed: { title: 'Month over month, by measure', parts: ['One table per measure', 'Month end, change, lowest and highest in each month'] } },
  { id: 'growth', group: 'time', title: 'Fleet growth', desc: 'Net change in computers and mobile devices per month',
    overview: { title: 'Devices added and lost', parts: ['Fleet size now and at the start', 'Month-end counts and net change per month', 'Key points'] },
    detailed: { title: 'Growth by site', parts: ['Then, now and net change for every site', 'Net change by month and site'] } },
  { id: 'adoption', group: 'time', period: true, title: 'OS adoption', desc: 'How quickly a new macOS or iOS release is taken up',
    overview: { title: 'How quickly new versions are taken up', parts: ['Share of devices on each major version over time, for macOS and for iOS / iPadOS / tvOS', 'Key points'] },
    detailed: { title: 'Version share over time', parts: ['Share on each major version, day by day or week by week'] } },
  { id: 'executive', group: 'fleet', first: true, title: 'Executive summary', desc: 'One page across everything, with the top items needing attention',
    overview: { title: 'Fleet at a glance', parts: ['Fleet size, management, patching, encryption and stale devices', 'Change over the last 30 days', 'Top items needing attention', 'Health by site'] },
    detailed: { title: 'Fleet at a glance', parts: ['Everything in the overview', 'Every item needing attention', 'Change over 90 days', 'Hardware age and limits', 'Every site'] } },
  { id: 'hardware', group: 'fleet', title: 'Hardware inventory', desc: 'Models, storage and counts by site, for asset audits',
    overview: { title: 'What the fleet is made of', parts: ['Headline counts', 'Computer and mobile device models', 'Storage sizes', 'Device types by site'] },
    detailed: { title: 'Models and storage', parts: ['Every model with its storage mix', 'Model and storage counts at each site'] } },
  { id: 'security', group: 'health', first: true, title: 'Security posture', desc: 'FileVault, recovery keys, bootstrap tokens, supervision and OS currency together',
    overview: { title: 'Security controls', parts: ['Headline numbers', 'Each control: how many devices it applies to and how many meet it', 'Breakdown by site', 'Key points'] },
    detailed: { title: 'Every device with a security gap', parts: ['Counts by kind of gap', 'Each device with a gap and what is wrong with it'] } },
  { id: 'eligibility', group: 'health', title: 'OS upgrade eligibility', desc: 'Devices that can run the newest OS but do not, and devices held back by hardware',
    overview: { title: 'Upgrade eligibility', parts: ['On the newest version, can upgrade now, limited by hardware', 'Both groups by model', 'Key points'] },
    detailed: { title: 'Upgrade eligibility by device', parts: ['Breakdown by site', 'Every device that can upgrade now', 'Every device limited by its hardware, with the newest OS it supports'] } },
  { id: 'assignments', group: 'people', title: 'Device assignments', desc: 'People with more than one device assigned',
    overview: { title: 'Multiple devices per person', parts: ['How many people hold two or more devices', 'By number of devices and by mix', 'The 8 people with the most', 'Contains names and usernames'] },
    detailed: { title: 'Every person with more than one device', parts: ['Each person with every device assigned to them: model, serial number, site and last seen', 'Contains names and usernames'] } },
  // Only offered when roles are turned on; its title carries the tool's own name.
  { id: 'roles', group: 'fleet', needsRoles: true, title: 'Device roles', desc: 'Mobile devices by the role they were given',
    overview: { title: 'Devices by role', parts: ['Share of devices with a role', 'Every role: devices, share, management, OS currency and stale devices', 'Key points'] },
    detailed: { title: 'Every device by role', parts: ['Every role with its figures', 'Roles by site', 'Every device, grouped by role'] } },
];
const REPORT_GROUPS = [['fleet', 'Fleet'], ['health', 'Security & life cycle'], ['people', 'People'], ['time', 'Over time']];
// Days, the button's label, and how the report itself words the period.
export const TREND_PERIODS = [[30, '30 days', 'last 30 days'], [90, '90 days', 'last 90 days'], [365, '1 year', 'last 12 months']];

const STYLE_ID = 'reports-style';
function ensureStyle() {
  if (document.getElementById(STYLE_ID)) return;
  // The paper is white in every scheme because the PDF is, so its colours are fixed.
  document.head.appendChild(h('style', { id: STYLE_ID }, `
.mdm .reports-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(380px, 100%), 1fr)); gap: 16px; align-items: start; }
.mdm .reports-list { padding: 18px 20px 12px; display: flex; flex-direction: column; gap: 14px; min-width: 0; }
.mdm .reports-group { border: 0; padding: 0; margin: 0; display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.mdm .reports-group > legend { padding: 0 0 6px; }
.mdm .reports-row { min-height: 44px; height: auto; padding: 6px 10px; }
.mdm .reports-row > input { width: 16px; height: 16px; flex: none; accent-color: var(--accent); }
.mdm .reports-row:has(input:checked) { background: var(--accent-soft); }
.mdm .reports-row:has(input:focus-visible) { outline: 2px solid var(--accent); outline-offset: -2px; }
.mdm .reports-row .chip { flex: none; }
.mdm .reports-side { display: flex; flex-direction: column; gap: 16px; min-width: 0; }
.mdm .reports-opts { display: flex; flex-direction: column; gap: 18px; min-width: 0; }
.mdm .reports-opts.card { padding: 20px 24px 24px; }
.mdm .reports-pills { display: flex; flex-wrap: wrap; gap: 8px; }
.mdm .reports-pills.touch > .pill { min-height: 44px; flex: 1 1 0; justify-content: center; }
.mdm .reports-check { display: flex; align-items: center; gap: 10px; min-height: 28px; overflow-wrap: anywhere; }
.mdm .reports-check > input { width: 16px; height: 16px; flex: none; accent-color: var(--accent); }
.mdm .reports-check.touch { gap: 12px; min-height: 44px; }
.mdm .reports-check.touch > input { width: 20px; height: 20px; }
.mdm .reports-hints { display: flex; flex-direction: column; gap: 4px; overflow-wrap: anywhere; }
.mdm .reports-go { min-height: 44px; padding: 0 22px; align-self: flex-start; }
.mdm .reports-go.touch { min-height: 48px; font-size: 16px; align-self: stretch; justify-content: center; }
.mdm .reports-done { color: var(--ok); font-weight: 500; overflow-wrap: anywhere; }
.mdm .reports-paper { padding: 28px 32px; display: flex; flex-direction: column; gap: 12px; max-width: 520px; overflow-wrap: anywhere; }
.mdm .reports-paper.touch { padding: 20px; max-width: none; }
.mdm .reports-paper .p-top { display: flex; justify-content: space-between; gap: 12px; font-size: 11px; color: #4A5361; }
.mdm .reports-paper .p-eyebrow { font-size: 11px; font-weight: 600; letter-spacing: .04em; text-transform: uppercase; color: #2453E6; }
.mdm .reports-paper .p-title { font-size: 20px; font-weight: 700; }
.mdm .reports-paper .p-sub { font-size: 12px; color: #4A5361; }
.mdm .reports-paper .p-pages { font-size: 12px; font-weight: 600; color: #4A5361; }
.mdm .reports-paper ol { margin: 4px 0 0; padding: 0 0 0 18px; font-size: 13px; display: flex; flex-direction: column; gap: 4px; }
.mdm .reports-paper .p-foot { border-top: 1px solid #DFE3E8; padding-top: 10px; font-size: 11px; color: #4A5361; }
`));
}

/** The reports on offer, in list order: by group, a group's pinned report first.
    Also used by Settings → Scheduled reports (settings-notify.js). */
export function offered() {
  const rt = settings.roleTool();
  const types = REPORT_TYPES.filter(d => !d.needsRoles || rt.enabled)
    .map(d => (d.needsRoles ? { ...d, title: `${rt.name} roles` } : d));
  const groups = REPORT_GROUPS.map(([id, label]) => ({
    id, label,
    items: [...types.filter(d => d.group === id && d.first), ...types.filter(d => d.group === id && !d.first)],
  })).filter(g => g.items.length);
  return { types, groups };
}
const tagFor = def => (def.group === 'time' ? 'Needs more history' : 'Nothing to report');

export default { render };

async function render(ctx) {
  ensureStyle();
  const t = cacheTime();
  ctx.setHeader({ title: 'PDF reports', refresh: false, actions: null,
    sub: `Print-ready summaries of your fleet${t ? `, from data cached at ${fmtTime(t)}` : ''}. Every download is recorded in access history.` });
  if (!settings.configured()) {
    return emptyState({
      title: 'No fleet data yet',
      text: 'MDMLens is not connected to Jamf Pro. An administrator can add the connection in Settings.',
      action: can('readSettings') ? { label: 'Open Settings', href: '#/settings/jamf', primary: true } : null,
    });
  }
  const softHistory = loadHistory().catch(err => { if (err && (err.signInRequired || err.mustChangePassword)) throw err; return []; });
  const [f, history] = await Promise.all([loadFleet(), softHistory]);
  if (f.errors.computers && f.errors.mobile) {
    return emptyState({ title: 'Reports need fleet data', text: f.errors.computers });
  }
  const at = f.cachedAt || cacheTime();
  ctx.setHeader({ sub: `Print-ready summaries of your fleet${at ? `, from data cached at ${fmtTime(at)}` : ''}. Every download is recorded in access history.` });

  const phone = ctx.bp === 'phone';
  const status = state.status || {};
  const { types, groups } = offered();
  const apps = settings.trackedApps();
  const org = settings.orgName() || 'Your organization';
  const by = String(status.reportedBy || '').trim() || 'Endpoint Engineering';
  const mayConfigure = can('configure');
  const siteKeys = scope.keys(f.computers, f.mobile, f.sites);
  // An account limited to one site has nothing to choose between.
  const limit = scope.limit();
  const siteChoices = limit && limit.length === 1 && siteKeys.length <= 1 ? (siteKeys.length ? siteKeys : limit) : ['all', ...siteKeys];

  /* ── What was picked (kept while the app is open) ── */
  const R = ctx.keep;
  if (!R.ready) Object.assign(R, { ready: true, type: types[0] && groups[0].items[0].id, variant: 'overview', days: 90, site: ctx.site, shellSite: ctx.site, skip: new Set(), q: '', status: null, meta: {}, blocked: {}, busy: null });
  // The shell's site picker moved: the report follows it.
  if (R.shellSite !== ctx.site) { R.shellSite = ctx.site; R.site = ctx.site; R.status = null; }
  // #/reports?type=trends opens with that report picked.
  const asked = String(ctx.query.type || '').toLowerCase();
  if (asked && asked !== R.asked && types.some(d => d.id === asked)) { R.type = asked; R.status = null; }
  R.asked = asked;
  if (!types.some(d => d.id === R.type)) R.type = groups[0].items[0].id;
  if (!siteChoices.includes(R.site)) R.site = siteChoices[0];

  const defOf = id => types.find(d => d.id === id);
  const payload = () => {
    const p = { type: R.type, variant: R.variant === 'detailed' ? 'detailed' : 'overview', site: R.site };
    if (R.type === 'apps') p.appBundleIds = apps.filter(a => !R.skip.has(a.bundleId)).map(a => a.bundleId);
    if (defOf(R.type).platforms) p.platform = R.platform || 'all';
    if (defOf(R.type).period) p.days = R.days;
    return p;
  };
  const metaKey = p => JSON.stringify([p, at, history.length]);

  /* ── Nodes that outlive a change of options ── */
  const side = h('div', { class: phone ? 'stack' : 'reports-side' });
  const tags = new Map();        // report id → { chip, row } (list) or { option } (phone)
  let pagesEl = null, whyEl = null, goBtn = null;

  function set(patch) {
    Object.assign(R, patch, { status: null });
    if (patch.type) {
      R.asked = patch.type;
      // Keep the address in step, so a link to another report still works later.
      try { window.history.replaceState(window.history.state, '', href('reports', { type: patch.type })); } catch { /* the address is a nicety */ }
      for (const [id, t2] of tags) if (t2.radio) t2.radio.checked = id === R.type;
      if (picker) picker.value = R.type;
    }
    drawSide();
    // Where the options sit below the list (tablet), bring them into view after a pick.
    if (patch.type && listCard && side.offsetTop > listCard.offsetTop + 10) side.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  /* ── The list (desktop and tablet) or the select (phone) ── */
  let picker = null, listCard = null;
  if (phone) {
    picker = h('select', { id: 'reports-kind', class: 'field btn-touch', onchange: e => set({ type: e.target.value }) },
      groups.map(g => h('optgroup', { label: g.label }, g.items.map(d => {
        const option = h('option', { value: d.id, selected: d.id === R.type }, d.title);
        tags.set(d.id, { option, def: d });
        return option;
      }))));
    picker.value = R.type;
  } else {
    const none = h('div', { class: 'sub', id: 'reports-none', hidden: true }, 'No report matches that search.');
    const sets = groups.map(g => {
      const rows = g.items.map(d => {
        const radio = h('input', { type: 'radio', name: 'reports-kind', value: d.id, checked: d.id === R.type, onchange: () => set({ type: d.id }) });
        radio.checked = d.id === R.type;
        const chipEl = h('span', { class: 'chip st-warn', hidden: true });
        const why = h('span', { class: 'sr-only' });
        const row = h('label', { class: 'menu-item reports-row', title: d.desc, dataset: { find: `${d.title} ${d.desc} ${g.label}`.toLowerCase() } },
          radio,
          h('span', { style: 'flex: 1 1 auto; min-width: 0' }, h('span', { style: 'font-weight: 500; display: block' }, d.title), h('span', { class: 'label' }, d.desc), why),
          chipEl);
        tags.set(d.id, { chip: chipEl, row, radio, why, def: d });
        return row;
      });
      return { el: h('fieldset', { class: 'reports-group' }, h('legend', { class: 'caption' }, g.label), rows), rows };
    });
    // Narrow the list as you type, without redrawing (that would drop the cursor).
    const filter = text => {
      R.q = text;
      const want = text.trim().toLowerCase().split(/\s+/).filter(Boolean);
      let any = false;
      for (const s of sets) {
        let seen = false;
        for (const row of s.rows) { row.hidden = !want.every(w => row.dataset.find.includes(w)); if (!row.hidden) seen = true; }
        s.el.hidden = !seen;
        if (seen) any = true;
      }
      none.hidden = any;
    };
    const search = h('input', { class: 'field', type: 'search', 'aria-label': 'Find a report', placeholder: 'Find a report', value: R.q, oninput: e => filter(e.target.value) });
    listCard = h('section', { class: 'card reports-list', 'aria-label': 'Choose a report' }, search, sets.map(s => s.el), none);
    filter(R.q || '');
  }

  /* ── Options and preview for the picked report ── */
  function drawSide() {
    const def = defOf(R.type);
    const detailed = R.variant === 'detailed';
    const v = def[detailed ? 'detailed' : 'overview'];
    const where = scope.name(R.site, f.sites);
    const needsAdmin = def.id === 'filevault' && detailed && !can('fileVaultDetail');
    const T = f.targets;
    const both = `macOS: ${T.mac.target.describe}; iOS, iPadOS & tvOS: ${T.ios.target.describe}`;
    // Only the reports that print the patching target say what it is.
    const targetHint = {
      computers: `macOS: ${T.mac.target.describe}`, mobile: `iOS, iPadOS & tvOS: ${T.ios.target.describe}`,
      site: both, executive: both, security: both, roles: `iOS, iPadOS & tvOS: ${T.ios.target.describe}`,
      apps: apps.some(a => a.targetVersion) ? apps.map(a => `${a.name}: ${a.targetVersion ? `${a.targetVersion} or newer` : 'newest installed'}`).join('; ') : 'the newest version of each app installed in the fleet',
    }[def.id];

    let sub = `${org} · ${where}`;
    let title = v.title;
    if (def.id === 'site') { title = R.site === 'all' ? 'One chapter per site' : where; sub = org; }
    if (def.id === 'apps' && detailed) title = apps.length === 1 ? apps[0].name : 'One chapter per app';
    if (def.allSites) sub = `${org} · All sites`;
    if (def.period) sub += ` · ${TREND_PERIODS.find(p => p[0] === R.days)[2]}`;
    if (def.id === 'monthly' || def.id === 'growth') sub += ' · up to 12 months';

    const focused = document.activeElement && side.contains(document.activeElement) ? document.activeElement.dataset.key : null;
    const change = section => (mayConfigure ? [' · ', h('a', { class: 'link', href: `#/settings/${section}` }, 'change this in Settings')] : null);
    const pills = (labelId, items) => h('div', { role: 'group', 'aria-labelledby': labelId, class: ['reports-pills', phone && 'touch'] },
      items.map(([key, label, on, patch]) => h('button', { type: 'button', class: 'pill', 'aria-pressed': on ? 'true' : 'false', dataset: { key }, onclick: () => set(patch) }, label)));

    const depth = h('div', null,
      h('div', { class: 'field-label', id: 'reports-l-depth' }, 'Depth'),
      pills('reports-l-depth', [['d-ov', 'Overview', !detailed, { variant: 'overview' }], ['d-dt', 'Detailed', detailed, { variant: 'detailed' }]]),
      h('div', { class: 'field-help' }, detailed ? 'Tables down to the individual device; usually several pages.' : 'A one-page summary for sharing.'));

    const appPick = def.id !== 'apps' ? null : (apps.length
      ? h('fieldset', { style: 'border: 0; padding: 0; margin: 0; display: flex; flex-direction: column; gap: 6px; min-width: 0' },
        h('legend', { class: 'field-label', style: 'padding: 0' }, 'Apps to include'),
        apps.map(a => {
          const box = h('input', { type: 'checkbox', dataset: { key: `app-${a.bundleId}` }, onchange: e => {
            if (e.target.checked) R.skip.delete(a.bundleId); else R.skip.add(a.bundleId);
            set({});
          } });
          box.checked = !R.skip.has(a.bundleId);
          return h('label', { class: ['reports-check', phone && 'touch'] }, box, a.name);
        }))
      : h('div', { class: 'sub' }, mayConfigure
        ? ['No apps are tracked yet — add them under ', h('a', { class: 'link', href: '#/settings/apps' }, 'Settings → Tracked apps'), '.']
        : 'No apps are tracked yet. An administrator can add them under Settings → Tracked apps.'));

    const reqs = settings.requirements();
    const reqBoth = reqs.some(r => r.platform === 'mac') && reqs.some(r => r.platform !== 'mac');
    const platformPick = !def.platforms ? null : (reqs.length
      ? (reqBoth ? h('div', null,
        h('div', { class: 'field-label', id: 'reports-l-platform' }, 'Devices'),
        pills('reports-l-platform', [['pl-all', 'Macs, iPhone and iPad', (R.platform || 'all') === 'all', { platform: 'all' }], ['pl-mac', 'Macs', R.platform === 'mac', { platform: 'mac' }],
          ['pl-mobile', 'iPhone and iPad', R.platform === 'mobile', { platform: 'mobile' }]]),
        h('div', { class: 'field-help' }, (R.platform || 'all') === 'all' ? 'Both together, with Macs and mobile devices also shown apart.' : 'Only these devices and their requirements.'))
        : null)
      : h('div', { class: 'sub' }, mayConfigure
        ? ['No compliance requirements yet — add them under ', h('a', { class: 'link', href: '#/settings/compliance' }, 'Settings → Compliance baseline'), '.']
        : 'No compliance requirements yet. An administrator can add them under Settings → Compliance baseline.'));

    const period = !def.period ? null : h('div', null,
      h('div', { class: 'field-label', id: 'reports-l-period' }, 'Period'),
      pills('reports-l-period', TREND_PERIODS.map(([n, label]) => [`p-${n}`, label, R.days === n, { days: n }])),
      h('div', { class: 'field-help' }, history.length < 2 ? 'One snapshot is saved each day; this report needs at least two.' : `Daily snapshots go back to ${shortDay(history[0].date)}.`));

    let sitePick;
    if (def.allSites) sitePick = h('div', { class: 'sub' }, 'This report always compares every site.');
    else {
      const select = h('select', { id: 'reports-site', class: ['field', phone && 'btn-touch'], dataset: { key: 'site' }, onchange: e => set({ site: e.target.value }) },
        siteChoices.map(k => h('option', { value: k }, scope.name(k, f.sites))));
      select.value = R.site;
      sitePick = h('div', { style: phone ? null : 'max-width: 320px' },
        h('label', { class: 'field-label', for: 'reports-site' }, 'Site'),
        select,
        def.id === 'site' && R.site === 'all' ? h('div', { class: 'field-help' }, 'With all sites selected, the report has one chapter per site.') : null);
    }

    const fyMonth = FY_MONTHS[(Number(status.fiscalYearStartMonth) || 7) - 1] || 'July';
    const hints = h('div', { class: 'sub reports-hints' },
      targetHint ? h('div', null, `Update target · ${targetHint}`, change('updates')) : null,
      def.id === 'lifecycle' ? h('div', null, `Fiscal years start in ${fyMonth}`, change('organization')) : null,
      h('div', null, `Reported by ${by}`, change('organization')));

    whyEl = h('div', { class: 'banner st-warn', role: 'status', id: 'reports-why', hidden: true });
    const restricted = needsAdmin ? h('div', { class: 'banner st-warn', role: 'note', id: 'reports-restricted' },
      h('span', { style: 'flex: 1 1 260px' }, 'This report lists user names and email addresses, so it is for administrators only. Ask an administrator if you need it.')) : null;
    goBtn = h('button', { type: 'button', class: ['btn btn-primary reports-go', phone && 'btn-touch touch'], id: 'reports-go', disabled: needsAdmin, dataset: { key: 'go' }, onclick: download }, 'Download PDF');
    const st = R.status;
    const statusEl = h('div', { id: 'reports-status', role: 'status', 'aria-live': 'polite', class: st ? (st.ok ? 'reports-done' : 'alert') : null, hidden: !st }, st ? st.text : '');

    const options = [depth, appPick, platformPick, period, sitePick, hints, whyEl, restricted, goBtn, statusEl];

    pagesEl = h('div', { class: 'p-pages', id: 'reports-pages', hidden: true });
    const paper = h('div', { class: ['paper reports-paper', phone && 'touch'] },
      h('div', { class: 'p-top' }, h('span', org), h('span', new Date().toLocaleDateString([], { dateStyle: 'medium' }))),
      h('div', { class: 'p-eyebrow' }, `${def.title.replace(/ report$/, '')} · ${detailed ? 'Detailed' : 'Overview'}`),
      h('div', { class: 'p-title' }, title),
      h('div', { class: 'p-sub' }, sub),
      pagesEl,
      h('ol', null, v.parts.map(x => h('li', x))),
      h('div', { class: 'p-foot' }, `Reported by ${by} · MDMLens`));
    const preview = h('section', { 'aria-labelledby': 'reports-h-prev', style: 'display: flex; flex-direction: column; gap: 10px; min-width: 0' },
      h('h2', { class: 'h2', id: 'reports-h-prev' }, 'What this report covers'),
      paper,
      phone ? null : h('div', { class: 'label' }, 'The preview paper stays white in every colour scheme, because the PDF does.'));

    if (phone) {
      setChildren(side,
        h('div', null,
          h('label', { class: 'field-label', for: 'reports-kind' }, 'Report'),
          picker,
          h('div', { class: 'field-help', id: 'reports-note' }, `${def.desc}.`)),
        options, preview);
    } else {
      setChildren(side,
        h('section', { class: 'card reports-opts', 'aria-labelledby': 'reports-h-opt' },
          h('div', null,
            h('h2', { class: 'h2', id: 'reports-h-opt' }, def.title),
            h('div', { class: 'sub', style: 'margin-top: 2px' }, `${def.desc}.`)),
          options),
        preview);
    }
    if (focused) { const el = [...side.querySelectorAll('[data-key]')].find(x => x.dataset.key === focused); if (el) el.focus({ preventScroll: true }); }
    paintMeta();
    loadMeta();
  }

  /* ── Page estimate, the not-ready reason, and the tags in the list ── */
  function paintMeta() {
    const m = R.meta[metaKey(payload())];
    if (pagesEl) {
      pagesEl.textContent = m && m.pages ? (m.pages === 1 ? '1 page' : `About ${fmt(m.pages)} pages`) : '';
      pagesEl.hidden = !(m && m.pages);
    }
    if (whyEl) { whyEl.textContent = m && m.error ? m.error : ''; whyEl.hidden = !(m && m.error); }
    for (const [id, t2] of tags) {
      const reason = (R.blocked || {})[id];
      const tag = tagFor(t2.def);
      if (t2.option) { t2.option.textContent = reason ? `${t2.def.title} (${tag.toLowerCase()})` : t2.def.title; continue; }
      t2.chip.hidden = !reason;
      t2.chip.textContent = reason ? tag : '';
      t2.row.title = reason || t2.def.desc;
      t2.why.textContent = reason ? ` ${reason}` : '';
    }
  }
  async function loadMeta() {
    const p = payload(), key = metaKey(p);
    if (R.meta[key] || R.busy === key) return;
    R.busy = key;
    try {
      const j = await api.post('/api/reports/estimate', p);
      R.meta[key] = { pages: j.pages, error: j.error };
      R.blocked = j.blocked || {};
    } catch (err) {
      if (err && (err.signInRequired || err.mustChangePassword)) return;
      R.meta[key] = {};          // no estimate is fine; the download still explains any problem
    } finally { if (R.busy === key) R.busy = null; }
    if (ctx.alive() && side.isConnected) paintMeta();
  }

  /* ── Download ── */
  async function download() {
    const p = payload();
    if (R.type === 'apps' && !p.appBundleIds.length) { R.status = { ok: false, text: 'Select at least one tracked app.' }; return drawSide(); }
    try { p.timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { /* server default */ }
    const btn = goBtn;
    btn.disabled = true;
    btn.textContent = 'Generating…';
    R.status = null;
    const shown = side.querySelector('#reports-status');
    if (shown) shown.hidden = true;
    try {
      const res = await api.post('/api/reports', p, { raw: true });
      let filename = `MDMLens-Report-${new Date().toISOString().slice(0, 10)}.pdf`;
      const cd = res.headers.get('Content-Disposition');
      const m = cd && /filename="?([^"]+)"?/.exec(cd);
      if (m) filename = m[1];
      const url = URL.createObjectURL(await res.blob());
      const a = h('a', { href: url, download: filename, style: 'display: none' });
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      R.status = { ok: true, text: `${filename} downloaded` };
    } catch (err) {
      if (err && (err.signInRequired || err.mustChangePassword)) return;
      R.status = { ok: false, text: (err && err.message) || 'The report could not be made.' };
    }
    if (ctx.alive() && side.isConnected) {
      const hadFocus = !document.activeElement || document.activeElement === document.body || document.activeElement === btn;
      drawSide();
      if (hadFocus && goBtn) goBtn.focus({ preventScroll: true });
    }
  }

  drawSide();
  return phone ? side : h('div', { class: 'reports-grid' }, listCard, side);

}
