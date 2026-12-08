/* Dashboard (#/dashboard): fleet statistics on one page, for everyone, and the
   only page of the Executive role. The numbers are GET /api/dashboard (counts
   and shares for the account's sites, never a device), drawn by
   dashboard-view.js. One layout, set here by accounts that can('editDashboard'),
   is what every viewer and every share link sees: Edit layout adds, removes,
   moves and sizes tiles and sets their options, then Save sends it with
   PUT /api/dashboard/layout. */
import { h, emptyState, errorState, modal, toast, busy, message, setChildren } from '../ui.js';
import { fleet } from '../fleet.js';
import { can } from '../state.js';
import { loadDashboard, invalidate, refreshAll, isRefreshing, scope } from '../data.js';
import { api } from '../api.js';
import { agoText, plural } from '../format.js';
import { useDashboardCss, dashboardGrid, tileInfo } from '../dashboard-view.js';
import { useAdminCss } from './admin-common.js';

export default { render };

const clone = layout => JSON.parse(JSON.stringify(layout));

async function render(ctx) {
  useDashboardCss(); useAdminCss();
  const ui = ctx.keep;
  let d;
  try { d = await loadDashboard(); } catch (err) {
    if (err.signInRequired || err.mustChangePassword || err.forbidden) throw err;
    ctx.setHeader({ sub: '', refresh: false, actions: null });
    if (err.notConfigured) {
      return emptyState({ title: 'No fleet data yet',
        text: 'MDMLens is not connected to Jamf Pro. An Owner can add the connection in Admin settings.',
        action: can('readSettings') ? { label: 'Open Admin settings', href: '#/settings', primary: true } : null });
    }
    return errorState(err, { what: 'The dashboard could not be shown', retry: () => { invalidate('dashboard'); ctx.rerender(); } });
  }
  const phone = ctx.bp === 'phone';
  const where = scope.name(ctx.site === 'all' || !d.sites.some(s => s.key === ctx.site) ? 'all' : ctx.site, Object.fromEntries(d.sites.map(s => [s.key, s.name])));
  const editing = !!ui.draft && can('editDashboard');
  const layout = editing ? ui.draft : { title: d.title, tiles: d.layout };

  const actions = [];
  if (!editing) {
    if (can('viewDevices')) {
      actions.push(h('button', { type: 'button', class: ['btn', !phone && 'dash-no-print'], disabled: isRefreshing(), onclick: e => busy(e.currentTarget, 'Refreshing…', () => refreshAll()) }, 'Refresh'));
    }
    actions.push(h('button', { type: 'button', class: 'btn', onclick: () => window.print() }, 'Print'));
    if (can('editDashboard')) {
      actions.push(h('button', { type: 'button', class: 'btn btn-primary', id: 'dash-edit', onclick: () => { ui.draft = clone({ title: d.title, tiles: d.layout }); ui.saved = JSON.stringify(ui.draft); ctx.rerender(); } }, 'Edit layout'));
    }
  }
  ctx.setHeader({ title: layout.title, sub: `${where} · ${agoText(d.asOf) || 'Not loaded yet'}`, refresh: false, actions });

  if (!editing) {
    if (!layout.tiles.length) {
      return h('div', { class: 'stack dash-page' }, emptyState({ title: 'This dashboard has no tiles',
        text: can('editDashboard') ? 'Choose Edit layout to add some.' : 'An Owner or Administrator can choose what it shows.' }));
    }
    return h('div', { class: 'stack dash-page' }, dashboardGrid(d, layout.tiles, { bp: ctx.bp, site: d.site }));
  }
  return editor(ctx, ui, d);
}

/* ── Edit layout ───────────────────────────────────────────────── */
function editor(ctx, ui, d) {
  const draft = ui.draft, phone = ctx.bp === 'phone';
  const root = h('div', { class: 'stack dash-page' });
  const slot = h('div', { class: 'admin-slot' });
  let focusAfter = null;       // [index, action] of the button to keep the keyboard on after a redraw

  const changed = () => JSON.stringify(draft) !== ui.saved;
  function stop() { ui.draft = null; ui.saved = null; ctx.rerender(); }
  async function save() {
    setChildren(slot, null);
    try {
      await api.put('/api/dashboard/layout', { title: draft.title, tiles: draft.tiles });
    } catch (err) {
      if (err.signInRequired || err.mustChangePassword) return;
      setChildren(slot, message('error', `Not saved: ${err.message}`));
      return;
    }
    invalidate('dashboard');
    toast('Layout saved. Everyone who views the dashboard now sees it.');
    stop();
  }
  function move(i, by) {
    const j = i + by;
    if (j < 0 || j >= draft.tiles.length) return;
    [draft.tiles[i], draft.tiles[j]] = [draft.tiles[j], draft.tiles[i]];
    draw([j, by < 0 ? 'up' : 'down']);
  }
  function remove(i) {
    const [gone] = draft.tiles.splice(i, 1);
    draw(draft.tiles.length ? [Math.min(i, draft.tiles.length - 1), 'remove'] : ['add', 'add']);
    toast(`Removed ${tileInfo(gone).name}`, { action: { label: 'Undo', onClick: () => { draft.tiles.splice(i, 0, gone); draw([i, 'remove']); } } });
  }
  function resize(i) {
    const t = draft.tiles[i];
    t.size = t.size === 'wide' ? 'normal' : 'wide';
    draw([i, 'size']);
  }

  // The options of one tile (a trend's measure and period, a By site measure, …).
  function optionFields(spec, values) {
    return Object.entries(spec.options || {}).map(([key, o]) => {
      const id = `dash-opt-${key}`;
      const select = h('select', { id, class: ['field', phone && 'btn-touch'], dataset: { option: key } },
        o.choices.map(([v, text]) => h('option', { value: String(v), selected: String(values[key]) === String(v) }, text)));
      select.value = String(values[key] ?? o.default);
      return { key, read: () => { const hit = o.choices.find(([v]) => String(v) === select.value); return hit ? hit[0] : o.default; },
        el: h('div', h('label', { class: 'field-label', for: id }, o.label), select) };
    });
  }
  function options(i) {
    const t = draft.tiles[i], spec = tileInfo(t);
    const fields = optionFields(spec, t.options || {});
    modal({ title: `${spec.name}: options`, sub: spec.about, width: 440,
      body: fields.map(f => f.el),
      actions: close => [
        h('button', { type: 'button', class: 'btn', onclick: () => close() }, 'Cancel'),
        h('button', { type: 'button', class: 'btn btn-primary', onclick: () => {
          t.options = Object.fromEntries(fields.map(f => [f.key, f.read()]));
          close(); draw([i, 'options']);
        } }, 'Done'),
      ] });
  }
  function add() {
    const full = draft.tiles.length >= fleet.DASHBOARD_MAX_TILES;
    let picked = fleet.DASHBOARD_TILES[0];
    const optionsSlot = h('div', { style: 'display: contents' });
    let fields = [];
    const drawOptions = () => {
      fields = optionFields(picked, Object.fromEntries(Object.entries(picked.options || {}).map(([k, o]) => [k, o.default])));
      setChildren(optionsSlot, fields.map(f => f.el));
    };
    const group = 'dash-add-tile';
    const choices = fleet.DASHBOARD_TILES.map((spec, n) => {
      const input = h('input', { type: 'radio', name: group, value: spec.id, checked: n === 0, onchange: () => { picked = spec; drawOptions(); } });
      return h('label', { class: 'choice' }, input, h('span', h('span', { style: 'font-weight: 600; display: block' }, spec.name), h('span', { class: 'sub' }, spec.about)));
    });
    drawOptions();
    modal({ title: 'Add a tile', sub: full ? `A dashboard can have at most ${fleet.DASHBOARD_MAX_TILES} tiles.` : 'It goes at the end. Move it where you want it afterwards.', width: 520,
      body: [h('fieldset', { class: 'admin-roles' }, h('legend', { class: 'field-label' }, 'Tile'), choices), optionsSlot],
      actions: close => [
        h('button', { type: 'button', class: 'btn', onclick: () => close() }, 'Cancel'),
        h('button', { type: 'button', class: 'btn btn-primary', disabled: full, id: 'dash-add-confirm', onclick: () => {
          const size = ['versions', 'sites'].includes(picked.id) ? 'wide' : 'normal';
          draft.tiles.push({ tile: picked.id, size, options: Object.fromEntries(fields.map(f => [f.key, f.read()])) });
          close(); draw([draft.tiles.length - 1, 'up']);
        } }, 'Add tile'),
      ] });
  }

  // The buttons under each tile while editing.
  // A tile's name in the editor, with its main option: "Trend · FileVault on (managed Macs)".
  function nameOf(t) {
    const spec = tileInfo(t), first = Object.entries(spec.options || {})[0];
    if (!first) return spec.name;
    const hit = first[1].choices.find(([v]) => String(v) === String(t.options?.[first[0]]));
    return hit ? `${spec.name} · ${hit[1]}` : spec.name;
  }
  function tools(t, i) {
    const name = nameOf(t), n = draft.tiles.length;
    const btn = (act, text, label, onclick, disabled) => h('button', { type: 'button', class: ['btn', phone && 'btn-touch'], dataset: { act }, 'aria-label': `${label}: ${name}, tile ${i + 1} of ${n}`, disabled: !!disabled, onclick }, text);
    return h('div', { class: 'dash-tools', role: 'group', 'aria-label': `${name}, tile ${i + 1} of ${n}` },
      h('span', { class: 'label dash-tools-name' }, `${i + 1}. ${name}`),
      btn('up', 'Up', 'Move up', () => move(i, -1), i === 0),
      btn('down', 'Down', 'Move down', () => move(i, 1), i === n - 1),
      btn('size', t.size === 'wide' ? 'Narrow' : 'Wide', t.size === 'wide' ? 'Make normal width' : 'Make wide', () => resize(i)),
      tileInfo(t).options ? btn('options', 'Options', 'Options', () => options(i)) : null,
      btn('remove', 'Remove', 'Remove', () => remove(i)));
  }

  const title = h('input', { id: 'dash-title', class: ['field', phone && 'btn-touch'], type: 'text', maxlength: 80, value: draft.title, autocomplete: 'off',
    oninput: e => { draft.title = e.target.value; ctx.setHeader({ title: draft.title.trim() || fleet.DEFAULT_DASHBOARD.title }); } });
  function draw(focus) {
    focusAfter = focus || null;
    const bar = h('section', { class: 'card card-pad dash-edit-bar', 'aria-labelledby': 'dash-edit-h' },
      h('div', { class: 'admin-inline' },
        h('div', { style: 'flex: 1 1 260px; min-width: 0' }, h('h2', { class: 'h2', id: 'dash-edit-h' }, 'Edit layout'),
          h('div', { class: 'sub', style: 'margin-top: 2px' }, `Everyone who views the dashboard, and every share link, sees this layout once it is saved. ${draft.tiles.length} ${plural(draft.tiles.length, 'tile')}.`)),
        h('button', { type: 'button', class: ['btn', phone && 'btn-touch'], id: 'dash-cancel', onclick: async () => { if (!changed() || await confirmLeave()) stop(); } }, 'Cancel'),
        h('button', { type: 'button', class: ['btn btn-primary', phone && 'btn-touch'], id: 'dash-save', onclick: e => busy(e.currentTarget, 'Saving…', save) }, 'Save')),
      slot,
      h('div', { class: 'admin-inline', style: 'margin-top: 12px; align-items: flex-end' },
        h('div', { style: 'flex: 1 1 260px; min-width: 0' }, h('label', { class: 'field-label', for: 'dash-title' }, 'Title'), title),
        h('button', { type: 'button', class: ['btn', phone && 'btn-touch'], id: 'dash-add', dataset: { act: 'add' }, onclick: add }, 'Add a tile')));
    const grid = draft.tiles.length
      ? dashboardGrid(d, draft.tiles, { bp: ctx.bp, site: d.site, wrap: (node, t, i) => h('div', { class: 'dash-slot', dataset: { slot: i } }, node, tools(t, i)) })
      : h('div', { class: 'card empty' }, h('div', { class: 'empty-title' }, 'No tiles yet'), h('div', { class: 'sub' }, 'Add a tile to start.'));
    setChildren(root, bar, grid);
    if (focusAfter) {
      const [i, act] = focusAfter;
      queueMicrotask(() => {
        const el = i === 'add' ? root.querySelector('#dash-add') : root.querySelector(`[data-slot="${i}"] [data-act="${act}"]:not([disabled])`) || root.querySelector(`[data-slot="${i}"] [data-act]:not([disabled])`);
        el?.focus();
      });
    }
  }
  draw();
  return root;
}

function confirmLeave() {
  return new Promise(resolve => {
    modal({ title: 'Leave without saving?', body: h('div', { class: 'sub' }, 'The changes to the layout are not saved, and nobody else sees them.'),
      actions: close => [
        h('button', { type: 'button', class: 'btn', onclick: () => { close(); resolve(false); } }, 'Keep editing'),
        h('button', { type: 'button', class: 'btn btn-danger-solid', onclick: () => { close(); resolve(true); } }, 'Discard changes'),
      ], onClose: () => resolve(false) });
  });
}
