/* Home (the Overview): headline numbers, Needs attention, By site, Trends, OS versions
   and (when the roles feature is on) roles by site.

   Every number comes from shared/fleet.js. The alerts are fleet.attentionAlerts,
   the same list the server's alert notices use; decisions made about them
   (/api/alerts, POST /api/admin/alerts) apply to everyone. */
import { h, chip, bar, emptyState, errorState, actionMenu, dotsIcon, toast, anchor, icon } from '../ui.js';
import { fleet } from '../fleet.js';
import { state, can, setSite } from '../state.js';
import { loadFleet, loadHistory, loadAlerts, loadServices, setAlerts, settings, scope } from '../data.js';
import { api } from '../api.js';
import { fmt, pct, plural, count, shortDay, relTime } from '../format.js';
import { href } from '../pages.js';

const TREND_PERIODS = [[30, '30 days'], [90, '90 days'], [365, '1 year']];
const TREND_ORDER = ['mgd', 'mac', 'ios', 'fv', 'apps', 'stale'];
const TREND_SPAN = 20;        // percentage charts never zoom in closer than this many points
const ROLE_COLS = 8;          // roles with their own column; smaller ones fold into "Other roles"
const NUMBER_WORDS = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine'];

// A list that failed still lets the rest of the page draw; a session that ended does not.
const soft = (promise, fallback) => promise.catch(err => {
  if (err && (err.signInRequired || err.mustChangePassword)) throw err;
  console.warn('[overview]', err && err.message);
  return fallback;
});

export default { render };

async function render(ctx) {
  if (!settings.configured()) {
    ctx.setHeader({ sub: '', refresh: false, actions: null });
    return emptyState({
      title: 'No fleet data yet',
      text: 'MDMLens is not connected to Jamf Pro. An administrator can add the connection in Settings.',
      action: can('readSettings') ? { label: 'Open Settings', href: '#/settings/jamf', primary: true } : null,
    });
  }
  const [f, history, alerts, services, relay] = await Promise.all([
    loadFleet(), soft(loadHistory(), []), soft(loadAlerts(), { marks: {}, disabled: [] }), soft(loadServices(), { checks: [] }),
    // Jamf webhook messages that could not be sent (the relay): shown under Needs attention.
    can('readSettings') && can('seeAlerts') ? soft(api.get('/api/admin/relay/summary'), null) : null,
  ]);
  const ui = ctx.keep;
  if (!ui.trendDays) Object.assign(ui, { trendDays: 90, showHidden: false, alertErr: '', expand: {} });

  const phone = ctx.bp === 'phone', desktop = ctx.bp === 'desktop';
  const site = state.site, L = f.targets, stale = settings.staleDays();
  const C = scope.computers(f.computers), M = scope.mobile(f.mobile);
  const cManaged = C.filter(c => c.mdmManaged).length, mManaged = M.filter(d => d.managed).length;
  const cLatest = C.filter(c => fleet.meetsMacTarget(c, L)).length, mLatest = M.filter(d => fleet.meetsIOSTarget(d, L)).length;
  const cAble = C.filter(c => fleet.macCanMeetTarget(c, L)).length, mAble = M.filter(d => fleet.iosCanMeetTarget(d, L)).length;
  const siteName = k => scope.name(k, f.sites);
  const total = C.length + M.length;

  ctx.setHeader({
    sub: ctx.bp === 'tablet' ? count(total, 'device') : `${siteName(site)} · ${count(total, 'device')}`,
    refresh: true,
    actions: [can('viewDashboard') ? h('a', { class: ['btn', !desktop && 'btn-touch'], href: '#/dashboard', dataset: { act: 'dashboard' } }, icon('dashboard', 16), 'Dashboard') : null,
      desktop ? h('a', { class: 'btn', href: '#/reports' }, icon('download', 16), 'PDF report') : null],
  });

  /* ── Headline cards ── */
  // A card with a tip can be focused (keyboard, tap) so the tip is not hover-only; the tip is also its description.
  const statCard = (label, value, foot, link, tip) => h(link ? 'a' : 'div', { class: ['card stat-card', link && 'stat-link', tip && 'has-tip'], href: link || null,
    tabindex: tip && !link ? '0' : null, 'aria-describedby': tip ? tip.id : null },
    h('span', { class: 'label' }, label), h('span', { class: 'num' }, value), h('span', { class: [phone ? 'label' : 'sub', tip && 'stat-hint'] }, foot), tip || null);
  // The second number, kept off the card and shown on hover or focus: the same share,
  // counted only among hardware that can run an OS meeting the target.
  const ableTip = (id, n, able, of, noun) => (!of ? null : h('span', { class: 'stat-tip', id, role: 'tooltip' },
    able === of ? `Every ${noun} can run it.`
      : [h('strong', pct(n, able)), ` of the ${fmt(able)} that can run it. ${fmt(of - able)} cannot.`]));
  const managedFoot = (n, of) => (phone ? `${fmt(n)} managed` : `${fmt(n)} managed · ${pct(n, of)}`);
  const latestFoot = (n, of, target) => (!of ? 'No devices' : (phone ? `${fmt(n)} of ${fmt(of)}` : `${fmt(n)} of ${fmt(of)} on ${target.label}`));
  const macLabel = L.mac.target.isDefault ? (phone ? 'On latest macOS' : 'macOS on latest major') : 'macOS meeting patch target';
  const iosLabel = L.ios.target.isDefault ? (phone ? 'iOS and iPadOS on latest' : 'iOS and iPadOS on latest major') : 'iOS and iPadOS meeting patch target';
  const cards = h('section', { class: 'grid-cards', 'aria-label': site === 'all' ? 'Fleet at a glance' : `${siteName(site)} at a glance` },
    statCard('Computers', fmt(C.length), managedFoot(cManaged, C.length), '#/computers'),
    statCard('Mobile devices', fmt(M.length), managedFoot(mManaged, M.length), '#/mobile'),
    statCard(macLabel, pct(cLatest, C.length), latestFoot(cLatest, C.length, L.mac.target), null, ableTip('mac-able-tip', cLatest, cAble, C.length, 'computer')),
    statCard(iosLabel, pct(mLatest, M.length), latestFoot(mLatest, M.length, L.ios.target), null, ableTip('ios-able-tip', mLatest, mAble, M.length, 'device')));

  /* ── Needs attention ──────────────────────────────────────────
     Each alert has a fixed id so a decision about it can be remembered.
     n = how many devices; href = where its list is. The list itself
     comes from shared/fleet.js: the server sends notices about the same alerts. */
  function alertList() {
    return fleet.attentionAlerts({ computers: C, mobile: M, fleetMobile: f.mobile, fleetComputers: f.computers, targets: L, staleDays: stale, seenDays: settings.attentionSeenDays(), trackedApps: settings.trackedApps(), requirements: settings.requirements(), services: services.checks, fmt })
      .map(a => ({ ...a, href: a.list.id ? href(a.list.page, a.list.id, a.list.query || {}) : href(a.list.page, a.list.query || {}) }));
  }

  async function alertAction(a, action, undo) {
    try {
      const data = await api.post('/api/admin/alerts', { id: a.id, action, site, count: a.n });
      setAlerts(data);
      ui.alertErr = '';
      const said = { ack: 'Alert acknowledged', dismiss: 'Alert dismissed', disable: 'Alert turned off for everyone', enable: 'Alert turned on', clear: 'Alert reopened' }[action];
      toast(said, undo ? { action: { label: 'Undo', onClick: () => alertAction(a, undo) } } : {});
    } catch (err) {
      if (err.signInRequired) return;
      ui.alertErr = `That change was not saved: ${err.message}`;
    }
    ctx.rerender();
  }

  function attention() {
    const all = alertList(), off = new Set(alerts.disabled || []);
    const act = can('actOnAlerts'), configure = can('configure');
    const live = [], acked = [], dismissed = [], disabled = [];
    for (const a of all) {
      if (off.has(a.id)) { disabled.push(a); continue; }
      if (!a.n) continue;
      // A mark holds while the number is no higher than it was when the mark was made.
      const m = (alerts.marks || {})[`${a.id}|${site}`];
      a.mark = m && a.n <= m.count ? m : null;
      (!a.mark ? live : a.mark.status === 'ack' ? acked : dismissed).push(a);
    }
    const menuFor = (a, button) => actionMenu(button, {
      title: a.title, sub: `${a.mark ? 'Acknowledged' : level(a)} · ${a.note}`,
      items: [
        { label: `Open the list of ${count(a.n, a.noun, a.nouns)}`, href: a.href },
        'divider',
        a.mark ? { label: 'Remove acknowledgement', hint: 'List it as open again', onSelect: () => alertAction(a, 'clear') }
          : { label: 'Acknowledge', hint: 'Keep it listed, greyed out, until the count rises', onSelect: () => alertAction(a, 'ack', 'clear') },
        { label: 'Dismiss', hint: `Hide it until the count rises above ${fmt(a.n)}`, onSelect: () => alertAction(a, 'dismiss', 'clear') },
        configure ? 'divider' : null,
        configure ? { label: 'Turn this alert off', hint: `Stop checking for ${a.kind}, for everyone`, onSelect: () => alertAction(a, 'disable', 'enable') } : null,
      ],
    });
    const level = a => (a.tone === 'bad' ? 'Critical' : 'Warning');
    const row = a => {
      const word = a.mark ? 'Acknowledged' : level(a);
      const note = a.mark ? `Acknowledged ${relTime(a.mark.at)} · ${a.note}` : a.note;
      const btn = act ? h('button', { type: 'button', class: ['btn btn-icon', !desktop && 'btn-touch'], 'aria-label': `Actions for: ${a.title}`, 'aria-haspopup': 'true', 'aria-expanded': 'false',
        onclick: e => menuFor(a, e.currentTarget) }, dotsIcon()) : null;
      return h('div', { class: ['row attn-row', a.mark && 'is-acked'], dataset: { alert: a.id } },
        h('div', { class: 'row-main' },
          h('a', { class: 'link attn-link', href: a.href }, a.title),
          h('div', { class: 'label' }, phone ? `${word} · ${note}` : note)),
        phone ? null : chip(word, a.mark ? '' : a.tone),
        btn ? anchor(btn) : null);
    };
    const hiddenRow = (a, note, label, action, allowed) => h('div', { class: 'row attn-hidden', dataset: { alert: a.id } },
      h('div', { class: 'row-main' }, h('span', { style: 'font-weight: 500' }, a.n && action === 'clear' ? a.title : a.name), h('div', { class: 'label' }, note)),
      allowed ? h('button', { type: 'button', class: ['btn', phone && 'btn-touch'], onclick: () => alertAction(a, action) }, label) : null);
    const parts = [dismissed.length ? `${fmt(dismissed.length)} dismissed` : '', disabled.length ? `${fmt(disabled.length)} turned off` : ''].filter(Boolean);
    const hidden = parts.length ? [
      h('div', { class: ['row label attn-more', ui.showHidden && 'is-open'] }, h('span', parts.join(' · ')),
        h('button', { type: 'button', class: 'link link-btn', 'aria-expanded': String(!!ui.showHidden), onclick: () => { ui.showHidden = !ui.showHidden; ctx.rerender(); } }, ui.showHidden ? 'Hide' : 'Show')),
      ui.showHidden ? [
        dismissed.map(a => hiddenRow(a, `Dismissed ${relTime(a.mark.at)} · returns if the count rises above ${fmt(a.mark.count)}`, 'Restore', 'clear', act)),
        disabled.map(a => hiddenRow(a, `Turned off · not checked for anyone${a.n ? ` · ${fmt(a.n)} now` : ''}`, 'Turn on', 'enable', configure)),
      ] : null,
    ] : null;
    const shown = [...live, ...acked];
    // Messages for Jamf webhooks that failed in the last day (Settings › Event log).
    const relayRow = relay && relay.failed24h ? h('div', { class: 'row attn-row', dataset: { alert: 'relay' } },
      h('div', { class: 'row-main' },
        h('a', { class: 'link attn-link', href: '#/settings/events?status=problems' }, `${count(relay.failed24h, 'webhook message')} could not be sent`),
        h('div', { class: 'label' }, `In the last 24 hours, to ${count(relay.destinations, 'destination')} · see the event log`)),
      phone ? null : chip('Failed', 'bad')) : null;
    const open = shown.length + (relayRow ? 1 : 0);
    return h('section', { class: 'card', 'aria-labelledby': 'attn-h' },
      h('div', { class: 'card-head' }, h('h2', { class: 'h2', id: 'attn-h', style: 'flex-grow: 1' }, 'Needs attention'),
        open ? chip(`${fmt(open)} open`) : chip('All clear', 'ok')),
      // Settings › Organization can leave out devices not seen for a while: say so, so the counts aren't a surprise.
      settings.attentionSeenDays() ? h('div', { class: 'label attn-seen', style: 'padding: 0 20px 10px' },
        `Counting devices seen in the last ${fmt(settings.attentionSeenDays())} days`,
        can('readSettings') ? [' · ', h('a', { class: 'link', href: '#/settings/organization' }, 'Change')] : null) : null,
      ui.alertErr ? h('div', { class: 'alert', role: 'alert', style: 'margin: 0 20px 12px' }, ui.alertErr) : null,
      relayRow,
      shown.length ? shown.map(row) : relayRow ? null : h('div', { class: 'row attn-clear' },
        h('div', { style: 'font-weight: 500' }, `Nothing ${parts.length ? 'else ' : ''}needs attention${site === 'all' ? '' : ' at this site'} right now.`),
        h('div', { class: 'sub' }, 'Every device is managed, checking in and within the rules you set.')),
      hidden);
  }

  /* ── By site: always the whole fleet, so the picked site can be compared ── */
  function bySite() {
    const keys = scope.keys(f.computers, f.mobile, f.sites);
    const targetWord = L.mac.target.isDefault && L.ios.target.isDefault ? 'On latest OS' : 'Meeting OS target';
    const numbers = k => {
      const sc = fleet.bySite(f.computers, k), sm = fleet.bySite(f.mobile, k);
      const latest = sc.filter(c => fleet.meetsMacTarget(c, L)).length + sm.filter(d => fleet.meetsIOSTarget(d, L)).length;
      const able = sc.filter(c => fleet.macCanMeetTarget(c, L)).length + sm.filter(d => fleet.iosCanMeetTarget(d, L)).length;
      const of = sc.length + sm.length;
      // The second number (shown on hover), only where some hardware at the site cannot run an OS meeting the target.
      return { c: sc.length, m: sm.length, share: of ? latest / of * 100 : null, text: pct(latest, of),
        second: able && able < of ? `${pct(latest, able)} of the ${fmt(able)} that can run it` : '' };
    };
    const share = n => h('div', { class: 'share', title: n.second || null },
      bar(n.share || 0, { label: n.share === null ? 'No devices' : `${n.text} ${targetWord.toLowerCase()}${n.second ? `; ${n.second}` : ''}` }), h('span', { class: 'share-num' }, n.text));
    const pick = k => h('button', { type: 'button', class: 'link link-btn link-plain', title: `Show only ${siteName(k)}`, onclick: () => setSite(k) }, siteName(k));
    const head = h('div', { class: 'card-head card-head-table' }, h('div', h('h2', { class: 'h2', id: 'site-h' }, 'By site'),
      phone ? h('div', { class: 'label', style: 'margin-top: 2px' }, `Bar shows share ${targetWord === 'On latest OS' ? 'on the latest OS' : 'meeting the OS target'}`) : null));
    if (!keys.length) return h('section', { class: 'card', 'aria-labelledby': 'site-h' }, head, h('div', { class: 'row sub' }, 'No devices.'));
    if (phone) {
      return h('section', { class: 'card', 'aria-labelledby': 'site-h' }, head, keys.map(k => {
        const n = numbers(k);
        return h('div', { class: ['site-item', k === site && 'is-here'], 'aria-current': k === site ? 'true' : null },
          h('div', { class: 'site-item-top' }, h('span', { style: 'flex-grow: 1; font-weight: 500' }, pick(k)), h('span', { class: 'label' }, `${count(n.c, 'computer')} · ${fmt(n.m)} mobile`)),
          share(n));
      }));
    }
    const line = (k, label, cls) => {
      const n = numbers(k);
      return h('tr', { class: [cls, k === site && k !== 'all' && 'is-here'], 'aria-current': k === site && k !== 'all' ? 'true' : null },
        h(cls ? 'td' : 'th', { scope: cls ? null : 'row' }, label), h('td', { class: 'r' }, fmt(n.c)), h('td', { class: 'r' }, fmt(n.m)), h('td', share(n)));
    };
    return h('section', { class: 'card card-scroll', 'aria-labelledby': 'site-h' }, head,
      h('table', { class: 'tbl' },
        h('thead', h('tr', h('th', { scope: 'col' }, 'Site'), h('th', { scope: 'col', class: 'r' }, 'Computers'), h('th', { scope: 'col', class: 'r' }, 'Mobile'), h('th', { scope: 'col', style: 'width: 34%' }, targetWord))),
        h('tbody', keys.map(k => line(k, pick(k))), keys.length > 1 ? line('all', 'All sites', 'total') : null)));
  }

  /* ── Trends: one small chart per measure, from the daily snapshots ── */
  function trends() {
    const all = history, range = ui.trendDays;
    const periods = h('div', { role: 'group', 'aria-label': 'Trend period', class: 'pills' }, TREND_PERIODS.map(([n, label]) =>
      h('button', { type: 'button', class: ['pill', !desktop && 'pill-touch'], 'aria-pressed': String(range === n), onclick: () => { ui.trendDays = n; ctx.rerender(); } }, label)));
    const head = h('div', { class: 'trend-head' }, h('h2', { class: 'h2', id: 'trend-h', style: 'flex-grow: 1' }, 'Trends'),
      all.length > 1 ? [desktop ? h('a', { class: 'link', href: href('reports', { type: 'trends' }) }, 'PDF report') : null, periods] : null);
    const wrap = (...kids) => h('section', { class: 'card card-pad trend-card', 'aria-labelledby': 'trend-h' }, head, kids);
    if (all.length < 2) {
      return wrap(h('div', { class: 'sub' }, all.length
        ? `Tracking started on ${shortDay(all[0].date)}. One snapshot is saved each day, so the first trend appears tomorrow.`
        : 'One snapshot of the fleet is saved each day. Trends appear here once there are two days to compare.'));
    }
    const since = Date.now() - range * 86400000;
    let days = all.filter(d => Date.parse(d.date) >= since);
    if (days.length < 2) days = all.slice(-2);
    const t0 = Date.parse(days[0].date), t1 = Date.parse(days[days.length - 1].date);
    const rows = days.map(d => ({ t: Date.parse(d.date), counts: fleet.dayCounts(d, site) }));
    const show = (m, v) => (v === null || !isFinite(v) ? '—' : (m.count ? fmt(Math.round(v)) : v.toFixed(1) + '%'));
    const nameOf = m => ({
      mac: L.mac.target.isDefault ? (phone ? 'On latest macOS' : 'Computers on latest macOS') : m.label,
      ios: L.ios.target.isDefault ? (phone ? 'iOS and iPadOS on latest' : 'iOS and iPadOS on latest major') : 'iOS and iPadOS meeting patch target',
      mgd: 'Devices managed',
      stale: phone ? `Not seen ${stale}+ days` : `Not seen in ${stale}+ days`,
    }[m.id] || m.label);

    const drawn = [];
    const day = t => new Date(t).toLocaleDateString([], { dateStyle: 'medium', timeZone: 'UTC' });
    // The design's order; a measure added to fleet.js later simply follows these.
    const at = m => { const i = TREND_ORDER.indexOf(m.id); return i < 0 ? TREND_ORDER.length : i; };
    const tiles = [...fleet.TREND_METRICS].sort((a, b) => at(a) - at(b)).map(m => {
      const pts = rows.map(r => ({ t: r.t, v: m.value(r.counts), counts: r.counts })).filter(p => p.v !== null && isFinite(p.v));
      if (pts.length < 2) return null;
      drawn.push(m);
      const lo = Math.min(...pts.map(p => p.v)), hi = Math.max(...pts.map(p => p.v));
      // Scale, on round numbers: counts start at zero; percentages get a window of at least TREND_SPAN points.
      let y0 = 0, y1, step;
      if (m.count) {
        const raw = Math.max(hi, 1) / 3, pow = 10 ** Math.floor(Math.log10(raw)), f = raw / pow;
        step = Math.max(1, (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * pow);
        y1 = Math.max(step, Math.ceil(hi / step) * step);
      } else {
        step = hi - lo > 50 ? 25 : 10;
        y0 = Math.floor(lo / step) * step; y1 = Math.min(100, Math.max(y0 + step, Math.ceil(hi / step) * step));
        while (y1 - y0 < TREND_SPAN) { if (y1 < 100) y1 += step; else y0 -= step; }
        y0 = Math.max(0, y0);
      }
      const ticks = []; for (let v = y0; v <= y1 + 1e-9; v += step) ticks.push(v);
      const X = p => (t1 > t0 ? (p.t - t0) / (t1 - t0) * 100 : 50);
      const Y = p => (1 - (p.v - y0) / (y1 - y0)) * 100;
      const first = pts[0], last = pts[pts.length - 1], diff = last.v - first.v;
      const flat = Math.abs(diff) < (m.count ? 0.5 : 0.05);
      const amount = m.count ? count(Math.abs(Math.round(diff)), 'device') : `${Math.abs(diff).toFixed(1)} ${plural(Number(Math.abs(diff).toFixed(1)), 'point')}`;
      const delta = flat ? 'No change' : `${diff > 0 ? 'Up' : 'Down'} ${amount}`;
      const better = !flat && (diff > 0) !== !!m.lowerIsBetter;
      // The second number (OS measures): the share among hardware that can run it, and how it moved.
      const ab = fleet.ableTrend(m, rows);
      const ableAt = p => { const v = m.able ? m.able(p.counts) : null; return v === null || !isFinite(v) ? '' : `${show(m, v)} of hardware that can run it`; };
      const name = nameOf(m), from = shortDay(first.t);
      const aria = `${name}: ${show(m, last.v)}, ${flat ? 'no change' : `${diff > 0 ? 'up' : 'down'} from ${show(m, first.v)}`} since ${from}.${ab ? ` ${show(m, ab.last.v)} of hardware that can run it.` : ''} Left and right arrow keys read each day.`;
      const xy = pts.map(p => `${X(p).toFixed(2)},${Y(p).toFixed(2)}`);
      const tick = v => (m.count ? fmt(v) : `${v}%`);

      // Hover, touch and arrow keys read one day at a time; the same numbers are in the table below.
      const cross = h('div', { class: 'trend-cross', hidden: true });
      const mark = h('div', { class: 'trend-dot trend-dot-at', hidden: true });
      const tipVal = h('strong'), tipDay = h('span'), tipAble = h('div', { class: 'trend-tip-able' });
      const tip = h('div', { class: 'trend-tip', hidden: true, 'aria-hidden': 'true' }, h('div', { class: 'trend-tip-main' }, tipVal, tipDay), tipAble);
      let cur = -1;
      const point = i => {
        cur = i;
        [cross, mark, tip].forEach(el => { el.hidden = i < 0; });
        if (i < 0) return;
        const p = pts[i], x = X(p);
        cross.style.left = mark.style.left = `${x}%`; mark.style.top = `${Y(p)}%`;
        tipVal.textContent = show(m, p.v); tipDay.textContent = day(p.t);
        tipAble.textContent = ableAt(p); tipAble.hidden = !tipAble.textContent;
        tip.style.left = `${x}%`;
        tip.style.transform = `translateX(${x < 22 ? '-12px' : x > 78 ? 'calc(-100% + 12px)' : '-50%'})`;
      };
      const nearest = e => {
        const box = e.currentTarget.getBoundingClientRect(), x = (e.clientX - box.left) / box.width * 100;
        let best = 0; pts.forEach((p, i) => { if (Math.abs(X(p) - x) < Math.abs(X(pts[best]) - x)) best = i; });
        point(best);
      };
      const keys = e => {
        const to = { ArrowLeft: cur - 1, ArrowRight: cur + 1, Home: 0, End: pts.length - 1 }[e.key];
        if (to === undefined) { if (e.key === 'Escape') point(-1); return; }
        e.preventDefault(); point(Math.max(0, Math.min(pts.length - 1, cur < 0 ? pts.length - 1 : to)));
      };
      const plot = h('div', { class: 'trend-plot', tabindex: '0', role: 'img', 'aria-label': aria,
        onpointermove: nearest, onpointerdown: nearest, onpointerleave: () => point(-1),
        onfocus: () => { if (cur < 0) point(pts.length - 1); }, onblur: () => point(-1), onkeydown: keys },
        ticks.map(v => h('div', { class: 'trend-grid-line', style: { top: `${Y({ v })}%` } }, h('span', { class: 'trend-tick' }, tick(v)))),
        h('svg', { viewBox: '0 0 100 100', preserveAspectRatio: 'none', class: 'trend-line', 'aria-hidden': 'true' },
          h('path', { class: 'trend-area', d: `M${xy[0]} L${xy.join(' L')} L${X(last).toFixed(2)},100 L${X(first).toFixed(2)},100 Z` }),
          h('polyline', { points: xy.join(' '), fill: 'none', 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round', 'vector-effect': 'non-scaling-stroke' })),
        h('div', { class: 'trend-dot', style: { left: `${X(last)}%`, top: `${Y(last)}%` } }),
        cross, mark, tip);
      return h('div', { class: 'trend-tile', dataset: { metric: m.id } },
        h('div', { class: 'trend-name' }, name),
        h('div', { class: 'trend-top' }, h('span', { class: 'trend-now' }, show(m, last.v)),
          chip(delta, flat ? '' : better ? 'ok' : 'bad')),
        h('div', { class: 'label trend-from' }, flat ? `since ${from}` : `from ${show(m, first.v)} on ${from}`),
        plot,
        h('div', { class: 'label trend-ends' }, h('span', from), h('span', shortDay(last.t))));
    }).filter(Boolean);
    if (!tiles.length) return wrap(h('div', { class: 'sub' }, 'No history for this site yet.'));

    const table = h('details', { class: 'trend-table', open: ui.trendTable ? true : null, ontoggle: e => { ui.trendTable = e.currentTarget.open; } },
      h('summary', { class: 'link' }, 'Show these numbers as a table'),
      h('div', { class: 'scroll-x', style: 'margin-top: 8px', tabindex: '0', role: 'region', 'aria-label': 'Trend numbers' }, h('table', { class: 'tbl' },
        h('thead', h('tr', h('th', { scope: 'col' }, 'Date'), drawn.map(m => h('th', { scope: 'col', class: 'r' }, nameOf(m))))),
        h('tbody', [...rows].reverse().map(r => h('tr', h('td', day(r.t)), drawn.map(m => h('td', { class: 'r' }, show(m, m.value(r.counts))))))))));
    return wrap(
      h('div', { class: 'trend-grid' }, tiles),
      table);
  }

  /* ── OS versions: the five most common (newest first), the rest as "Other" ── */
  function versions(kind, id, title, list, field, link) {
    const mac = kind === 'mac', fleetStats = mac ? L.mac : L.ios;
    const stats = fleet.versionStats(list, field, kind, fleetStats.target);
    const ord = mac ? fleet.macOrd : fleet.iosOrd, majorOf = mac ? fleet.getMacMajor : fleet.getIOSMajor;
    // What a version is, in words: the colour only repeats it.
    const tagOf = r => {
      if (r.label === 'Unknown') return ['Version not reported', 'neutral'];
      if (!fleetStats.target.isDefault) return r.latest ? ['Meets target', 'ok'] : ['Below target', 'warn'];
      if (r.latest) return ['Latest major', 'ok'];
      const behind = Math.floor(fleetStats.latestOrd) - Math.floor(ord(majorOf(r.label)));
      return behind <= 1 ? ['One behind', 'warn'] : [`${NUMBER_WORDS[behind] || behind} behind`, 'bad'];
    };
    const expanded = !!ui.expand[id], collapsible = stats.all.length > 6;
    let rows = stats.all, other = 0, otherKinds = 0;
    if (collapsible && !expanded) {
      const top = new Set([...stats.all].sort((a, b) => b.count - a.count).slice(0, 5));
      rows = stats.all.filter(r => top.has(r));
      other = stats.all.reduce((n, r) => n + (top.has(r) ? 0 : r.count), 0);
      otherKinds = stats.all.length - rows.length;
    }
    const item = (name, n, tag, tone) => {
      const numbers = h('span', { class: 'ver-num' }, `${fmt(n)} · ${pct(n, stats.total)}`);
      const fill = h('div', { class: 'bar' }, h('span', { class: `f-${tone}`, style: { width: `${Math.max(n / stats.total * 100, 1).toFixed(1)}%` } }));
      return h('div', { class: 'ver' }, desktop
        ? [h('div', { class: 'ver-top' }, h('span', { class: 'ver-name' }, name), h('span', { class: 'label' }, tag), numbers), fill]
        : [h('div', { class: 'ver-top' }, h('span', { class: 'ver-name' }, name), numbers), fill, h('span', { class: 'label' }, tag)]);
    };
    const nameOf = r => (r.label === 'Unknown' ? 'Unknown' : `${mac ? 'macOS' : 'iOS/iPadOS'} ${r.label}`);
    return h('section', { class: 'card card-pad', 'aria-labelledby': `${id}-h` },
      h('div', { class: 'ver-head' }, h('h2', { class: 'h2', id: `${id}-h`, style: 'flex-grow: 1' }, title), desktop ? h('a', { class: 'link', href: link.href }, link.text) : null),
      !stats.total ? h('div', { class: 'sub' }, 'No devices.') : h('div', { class: 'ver-list' },
        rows.map(r => item(nameOf(r), r.count, ...tagOf(r))),
        other ? item('Other', other, `${fmt(otherKinds)} more ${plural(otherKinds, 'version')}`, 'neutral') : null,
        collapsible ? h('div', h('button', { type: 'button', class: 'link link-btn', 'aria-expanded': String(expanded), onclick: () => { ui.expand[id] = !expanded; ctx.rerender(); } },
          expanded ? 'Show fewer' : `Show all ${fmt(stats.all.length)} versions`)) : null));
  }

  /* ── Roles by site (mobile devices): whole fleet, one row per site ── */
  function roles() {
    const rt = settings.roleTool(), all = f.mobile;
    if (!rt.enabled || !all.length) return null;
    const stats = fleet.roleStats(all, L, stale);
    const names = stats.filter(x => x.role).map(x => x.role);
    const lead = names.slice(0, ROLE_COLS), folded = names.length - lead.length;
    // Columns: label, where a count links to (null = no list for it), test
    const cols = lead.map(x => ({ label: x, query: { role: x }, test: y => y === x }));
    if (folded > 0) cols.push({ label: `Other roles (${fmt(folded)})`, query: null, test: y => !!y && !lead.includes(y) });
    if (stats.some(x => !x.role)) cols.push({ label: 'No role', query: { norole: 1 }, test: y => !y });
    const keys = scope.keys([], all, f.sites);
    const line = (k, label, isTotal) => {
      const devices = fleet.bySite(all, k);
      return h('tr', { class: [isTotal && 'total', k === site && !isTotal && 'is-here'], 'aria-current': k === site && !isTotal ? 'true' : null },
        h(isTotal ? 'td' : 'th', { scope: isTotal ? null : 'row' }, label),
        cols.map(c => {
          const n = devices.filter(d => c.test(fleet.roleOf(d))).length;
          if (!n) return h('td', { class: 'r muted' }, h('span', { 'aria-hidden': 'true' }, '–'), h('span', { class: 'sr-only' }, '0'));
          return h('td', { class: 'r' }, c.query && !isTotal
            ? h('a', { class: 'link link-plain', href: href('mobile', c.query), title: `${label} · ${c.label}`, onclick: () => setSite(k) }, fmt(n)) : fmt(n));
        }),
        h('td', { class: 'r', style: 'font-weight: 600' }, fmt(devices.length)));
    };
    return h('section', { class: 'card', 'aria-labelledby': 'role-h' },
      h('div', { class: 'card-head card-head-table', style: 'align-items: baseline' },
        h('div', { style: 'flex-grow: 1' }, h('h2', { class: 'h2', id: 'role-h' }, `${rt.name} roles by site `, phone ? null : h('span', { class: 'label' }, '· mobile devices')),
          phone ? h('div', { class: 'label', style: 'margin-top: 2px' }, 'Scroll sideways for more roles') : null),
        h('a', { class: 'link', href: '#/roles' }, folded > 0 ? `View all ${fmt(names.length)} roles` : 'View roles')),
      h('div', { class: 'scroll-x', tabindex: '0', role: 'region', 'aria-label': `${rt.name} roles by site` }, h('table', { class: 'tbl', style: { 'min-width': `${Math.max(360, 150 + (cols.length + 1) * 78)}px` } },
        h('thead', h('tr', h('th', { scope: 'col' }, 'Site'), cols.map(c => h('th', { scope: 'col', class: 'r' }, c.label)), h('th', { scope: 'col', class: 'r' }, 'Devices'))),
        h('tbody', keys.map(k => line(k, siteName(k), false)), keys.length > 1 ? line('all', 'All sites', true) : null))));
  }

  const banners = [
    f.errors.computers ? errorState({ message: f.errors.computers }, { what: "Couldn't load computers", retry: () => ctx.rerender() }) : null,
    f.errors.mobile ? errorState({ message: f.errors.mobile }, { what: "Couldn't load mobile devices", retry: () => ctx.rerender() }) : null,
  ];
  const attn = can('seeAlerts') ? attention() : null;
  const mac = versions('mac', 'os', 'macOS versions', C, 'operatingSystemVersion', { href: '#/computers', text: 'View computers' });
  const ios = versions('ios', 'ios', 'iOS and iPadOS versions', M, 'osVersion', { href: '#/mobile', text: 'View mobile devices' });
  return h('div', { class: 'stack overview' },
    banners,
    cards,
    desktop ? h('div', { class: 'grid-2' }, attn, bySite()) : [attn, bySite()],
    trends(),
    phone ? [mac, ios] : h('div', { class: 'grid-2' }, mac, ios),
    roles());
}
