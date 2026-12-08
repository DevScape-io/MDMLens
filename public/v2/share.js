/* The shared view of the stats dashboard (/share/<token>): the same tiles as
   #/dashboard, drawn by dashboard-view.js, without the app around them and
   without signing in. The token in the address is the only key; the numbers
   come from /api/share/<token>/dashboard and are read again every few minutes,
   so the page can stay up on a wall screen. Nothing is kept in the browser. */
import { h, setChildren, emptyState, loadingState } from './ui.js';
import { bp, on } from './state.js';
import { agoText, fmtTime } from './format.js';
import { useDashboardCss, dashboardGrid } from './dashboard-view.js';

const REFRESH_MS = 5 * 60 * 1000;
const root = document.getElementById('root');
const token = location.pathname.split('/')[2] || '';
let site = 'all', data = null, readAt = 0;

useDashboardCss();

async function read() {
  const res = await fetch(`/api/share/${encodeURIComponent(token)}/dashboard${site !== 'all' ? `?site=${encodeURIComponent(site)}` : ''}`,
    { credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer' });
  let body = null;
  try { body = await res.json(); } catch { /* not JSON */ }
  if (!res.ok) throw Object.assign(new Error((body && body.error) || 'The numbers could not be read.'), { status: res.status });
  return body;
}

function draw(problem) {
  if (!data) {
    setChildren(root, h('main', { class: 'page' }, !problem ? loadingState('cards') : problem.status === 404
      ? emptyState({ title: 'This link no longer works', text: 'It may have been revoked or have run out. Ask whoever gave it to you for a new one.' })
      : emptyState({ title: 'The dashboard could not be shown', text: problem ? problem.message : 'Loading…' })));
    return;
  }
  const size = bp();
  document.title = `${data.title} · ${data.orgName || 'MDMLens'}`;
  const picker = data.sites.length > 1 ? h('div', { class: 'share-site' },
    h('label', { class: 'sr-only', for: 'share-site' }, 'Site'),
    h('select', { id: 'share-site', class: 'field', onchange: e => { site = e.target.value; refresh(); } },
      [{ key: 'all', name: 'All sites' }, ...data.sites].map(s => h('option', { value: s.key, selected: s.key === site }, s.name)))) : null;
  const where = site === 'all' ? (data.sites.length === 1 ? data.sites[0].name : 'All sites') : (data.sites.find(s => s.key === site) || {}).name || 'All sites';
  setChildren(root, h('main', { class: 'page dash-page share-page' },
    h('header', { class: 'page-head' },
      h('div', { class: 'page-title' }, h('h1', { class: 'h1' }, data.title), h('div', { class: 'sub', style: 'margin-top: 2px' }, where)),
      picker),
    problem ? h('div', { class: 'banner st-warn', role: 'status' }, `The numbers could not be read again (${problem.message}). Showing the last ones.`) : null,
    data.layout.length ? dashboardGrid(data, data.layout, { bp: size, site }) : emptyState({ title: 'This dashboard has no tiles' }),
    h('footer', { class: 'label share-foot' }, `Shared view · ${data.orgName || 'MDMLens'} · ${(agoText(data.asOf) || 'Updated').replace(/^Updated/, 'updated')} · read at ${fmtTime(readAt)}`)));
}

let timer = null;
async function refresh() {
  clearTimeout(timer);
  try { data = await read(); readAt = Date.now(); draw(null); } catch (err) {
    if (err.status === 404) data = null;
    draw(err);
    if (err.status === 404) return;            // a revoked or expired link stays dead
  }
  timer = setTimeout(refresh, REFRESH_MS);
}

document.head.append(h('style', `
.mdm .share-page { max-width: 1440px; margin: 0 auto; }
.mdm .share-site .field { min-height: 40px; }
.mdm .share-foot { text-align: center; padding-top: 4px; }
@media (max-width: 599.98px) { .mdm .share-site { flex: 1 1 100%; } .mdm .share-site .field { width: 100%; min-height: 44px; } }
@media print { .mdm .share-site { display: none; } }`));
on('bp', () => draw(null));
draw(null);
refresh();
