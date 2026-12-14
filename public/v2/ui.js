/* DOM helpers and the shared pieces of interface.

   RULE: never build HTML from data. Text handed to h() becomes a text node, so
   it is always escaped; there is no innerHTML helper on purpose. */
import { api } from './api.js';
import { bp, state } from './state.js';

/* ── h(): elements ───────────────────────────────────────────────
     h('a', { class: 'link', href: '#/computers' }, 'View computers')
     h('button', { class: 'btn', onclick: save, disabled: busy }, icon('download'), 'CSV')
     h('div', { style: { width: '40%' }, dataset: { id: 7 }, 'aria-label': 'Share' }, child, [more, children])
   Attributes: `class` (string or array, falsy entries skipped), `style` (string
   or object), `dataset`, `on…` listeners, anything else as an attribute
   (true → present, false/null/undefined → left out).
   Children: strings and numbers (as text), nodes, arrays of those; null, undefined and false are skipped. */
const SVG_NS = 'http://www.w3.org/2000/svg';
const SVG_TAGS = new Set(['svg', 'path', 'circle', 'rect', 'polyline', 'line', 'g', 'title']);
export function h(tag, attrs, ...children) {
  const el = SVG_TAGS.has(tag) ? document.createElementNS(SVG_NS, tag) : document.createElement(tag);
  if (attrs instanceof Node || typeof attrs === 'string' || typeof attrs === 'number' || Array.isArray(attrs)) {
    children.unshift(attrs); attrs = null;
  }
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.setAttribute('class', Array.isArray(v) ? v.filter(Boolean).join(' ') : v);
    else if (k === 'style') { if (typeof v === 'string') el.setAttribute('style', v); else for (const [p, x] of Object.entries(v)) { if (x !== null && x !== undefined && x !== false) el.style.setProperty(p, String(x)); } }
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  append(el, children);
  return el;
}
function append(el, kids) {
  for (const c of kids) {
    if (c === null || c === undefined || c === false || c === true) continue;
    if (Array.isArray(c)) append(el, c);
    else el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}
/** Replace everything inside `el` with the given children (same rules as h). */
export function setChildren(el, ...children) { el.replaceChildren(); append(el, children); return el; }
/** A fragment of several children. */
export function frag(...children) { const f = document.createDocumentFragment(); append(f, children); return f; }

/* ── Icons (stroke icons, 24-unit grid; always decorative) ─────── */
const ICONS = {
  overview: 'M3 3h7v9H3z M14 3h7v5h-7z M14 12h7v9h-7z M3 16h7v5H3z',
  dashboard: 'M4 16a8 8 0 1 1 16 0 M12 16l4.5-5 M3 20h18',
  computers: 'M4 5h16v11H4z M2 19h20',
  mobile: 'M7 2.5h10v19H7z M11 18.5h2',
  apps: 'M12 3l8 4.5v9L12 21l-8-4.5v-9L12 3z M4 7.5l8 4.5 8-4.5 M12 12v9',
  roles: 'M4 6h16v12H4z M8 10h8 M8 14h5',
  reports: 'M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5-5z M14 3v5h5 M9 13h6 M9 17h4',
  settings: 'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3M5.3 5.3l2.1 2.1M16.6 16.6l2.1 2.1M5.3 18.7l2.1-2.1M16.6 7.4l2.1-2.1',
  history: 'M12 7v5l3 2 M3.5 12a8.5 8.5 0 1 0 2.6-6.1 M3 4v4h4',
  download: 'M12 4v11 M7.5 11L12 15.5 16.5 11 M5 20h14',
  chevronDown: 'M6 9l6 6 6-6',
  chevronRight: 'M9 6l6 6-6 6',
  chevronLeft: 'M15 6l-6 6 6 6',
  search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14z M20 20l-3.5-3.5',
  close: 'M6 6l12 12 M18 6L6 18',
  refresh: 'M20 11a8 8 0 1 0-2.3 5.7 M20 4v7h-7',
  replace: 'M4 8h13 M13 4l4 4-4 4 M20 16H7 M11 12l-4 4 4 4',
  health: 'M3 12h4l3-7 4 14 3-7h4',
  insights: 'M3 20h18 M6 16v-5 M11 16V5 M16 16v-8 M21 16v-3',
  attention: 'M12 3.5l9 16H3l9-16z M12 10v4.5 M12 17.4v.1',
  compliance: 'M12 3l7 3v5c0 4.6-3 8.4-7 10-4-1.6-7-5.4-7-10V6l7-3z M8.8 12.2l2.3 2.3 4.3-4.6',
};
/** icon('download', 16) → an <svg aria-hidden>. Names: the keys of ICONS above. */
export function icon(name, size = 18, strokeWidth = 1.8) {
  return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': strokeWidth,
    'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', focusable: 'false' }, h('path', { d: ICONS[name] || '' }));
}
/** The three dots on a "more actions" button. */
export function dotsIcon(size = 18) {
  return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'currentColor', 'aria-hidden': 'true', focusable: 'false' },
    h('circle', { cx: 5, cy: 12, r: 1.7 }), h('circle', { cx: 12, cy: 12, r: 1.7 }), h('circle', { cx: 19, cy: 12, r: 1.7 }));
}
/** The brand logo: both files, the theme shows the right one. */
export function logo(height) {
  const style = height ? { height: `${height}px` } : null;
  return [
    h('img', { class: 'logo logo-light', src: '/brand/mdmlens-logo-color-on-light.svg', alt: 'MDMLens', style }),
    h('img', { class: 'logo logo-dark', src: '/brand/mdmlens-logo-color-on-dark.svg', alt: '', 'aria-hidden': 'true', style }),
  ];
}

/* ── Small pieces ──────────────────────────────────────────────── */
/** A status word with its colour: chip('Critical', 'bad'). Tones: 'ok' | 'warn' | 'bad' | '' (neutral).
    Status is always a word; colour is extra. */
export const chip = (text, tone = '') => h('span', { class: ['chip', tone && `st-${tone}`] }, text);
/** The foot of a paged list: "1–25 of 812 devices" on the left, Previous ·
    Page 2 of 33 · Next on the right. page counts from 0; move(-1 | 1) turns it.
    noun: [one, many], e.g. ['device', 'devices']. touch: 44px buttons, icons only
    (a phone). Use it for every paged list, so they all look the same. */
export function pagerBar({ page, per, total, move, noun, touch = false, empty = 'Nothing to show' }) {
  const pages = Math.max(1, Math.ceil(total / per));
  const start = Math.min(page, pages - 1) * per, end = Math.min(total, start + per);
  const num = n => Number(n || 0).toLocaleString();
  const words = noun ? ` ${total === 1 ? noun[0] : noun[1]}` : '';
  const range = total
    ? (pages > 1 ? [h('b', `${num(start + 1)}–${num(end)}`), ' of ', h('b', num(total)), words] : [h('b', num(total)), words])
    : empty;
  const btn = (by, label, name) => h('button', {
    type: 'button', class: ['btn', 'pager-btn', touch && 'btn-touch'], dataset: { page: by < 0 ? 'prev' : 'next' },
    disabled: by < 0 ? page <= 0 : page >= pages - 1, 'aria-label': touch ? `${label} page` : null, onclick: () => move(by),
  }, by < 0 ? icon(name, 16, 2) : null, touch ? null : label, by > 0 ? icon(name, 16, 2) : null);
  return h('div', { class: ['pager', touch && 'pager-touch'] },
    h('span', { class: 'pager-range', role: 'status' }, range),
    pages > 1 ? h('nav', { class: 'pager-nav', 'aria-label': 'Pages' },
      btn(-1, 'Previous', 'chevronLeft'),
      h('span', { class: 'pager-page' }, touch ? `${page + 1} / ${pages}` : `Page ${num(page + 1)} of ${num(pages)}`),
      btn(1, 'Next', 'chevronRight')) : null);
}
/** A share bar. bar(71, { label: '71% on latest OS', tone: 'ok' }) — tones as chip, default accent. */
export function bar(percent, { label, tone } = {}) {
  const w = Math.max(0, Math.min(100, Number(percent) || 0));
  return h('div', { class: 'bar', role: label ? 'img' : null, 'aria-label': label || null },
    h('span', { class: tone ? `f-${tone}` : null, style: { width: `${w.toFixed(1)}%` } }));
}
/** A card section with a heading: card({ title, id, link: { href, text }, pad: true }, ...children) */
export function card({ title, id, link, pad = false, class: cls, style } = {}, ...children) {
  const head = title ? h('div', { class: pad ? 'card-head' : 'card-head card-head-flush' },
    h('h2', { class: 'h2', id: id || null, style: 'flex-grow: 1' }, title),
    link ? h('a', { class: 'link', href: link.href }, link.text) : null) : null;
  return h('section', { class: ['card', pad && 'card-pad', cls], style, 'aria-labelledby': title && id ? id : null }, head, children);
}

/* ── Loading, empty and error states ───────────────────────────── */
/** Skeleton shown while a page's data loads. kind: 'cards' (headline cards + rows) | 'rows' | 'detail'. */
export function loadingState(kind = 'cards') {
  const sk = (w, hgt) => h('span', { class: 'skel', style: { width: w, height: hgt || null } });
  const cards = () => h('div', { class: 'grid-cards' }, [['50%', '70%'], ['60%', '64%'], ['72%', '58%'], ['56%', '76%']].map(([a, b]) =>
    h('div', { class: 'card stat-card', style: 'gap: 12px' }, sk(a), sk('36%', '30px'), sk(b))));
  const rows = n => h('div', { class: 'card', 'aria-hidden': 'true' }, Array.from({ length: n }, (_, i) =>
    h('div', { class: 'row', style: i ? null : 'border-top: 0' }, sk('22%'), sk('14%'), sk('18%'), h('span', { class: 'skel', style: 'width: 12%; margin-left: auto' }))));
  return h('div', { class: 'stack', 'aria-busy': 'true', 'aria-label': 'Loading' },
    h('span', { class: 'sr-only', role: 'status' }, 'Loading…'),
    kind === 'cards' ? cards() : null, rows(kind === 'detail' ? 6 : 4));
}
/** "Nothing here" card. action: { label, href } or { label, onClick }, primary: true for the main button. */
export function emptyState({ title, text, action } = {}) {
  return h('div', { class: 'card empty' },
    h('div', { class: 'empty-title' }, title),
    text ? h('div', { class: 'sub', style: 'max-width: 360px' }, text) : null,
    action ? (action.href
      ? h('a', { class: ['btn', action.primary && 'btn-primary'], href: action.href, style: 'margin-top: 8px' }, action.label)
      : h('button', { type: 'button', class: ['btn', action.primary && 'btn-primary'], onclick: action.onClick, style: 'margin-top: 8px' }, action.label)) : null);
}
/** A problem, as a banner. errorState(err, { retry: fn, what: "Couldn't load computers" })
    Shows the server's own message. */
export function errorState(err, { retry, what } = {}) {
  const msg = (err && err.message) || String(err || 'Something went wrong.');
  return h('div', { class: 'banner st-bad', role: 'alert' },
    h('span', { style: 'flex: 1 1 320px' }, what ? `${what}: ${msg}` : msg),
    retry ? h('button', { type: 'button', class: 'btn', onclick: retry }, 'Try again') : null);
}
/** An inline message. kind: 'error' (red box, announced at once) | 'warn' | 'info' (bordered note). */
export function message(kind, text) {
  if (kind === 'error') return h('div', { class: 'alert', role: 'alert' }, text);
  if (kind === 'warn') return h('div', { class: 'banner st-warn', role: 'status' }, text);
  return h('div', { class: 'banner banner-info', role: 'status' }, text);
}

/* ── Toasts: confirmations at the bottom of the screen ─────────── */
/** toast('Settings saved')  ·  toast('Alert dismissed', { action: { label: 'Undo', onClick } })
    Stays 5 seconds (8 with an action). */
export function toast(text, { action, ms } = {}) {
  const host = document.getElementById('toasts');
  if (!host) return;
  const el = h('div', { class: 'toast' }, h('span', text));
  const close = () => { clearTimeout(timer); el.remove(); };
  if (action) {
    el.append(h('button', { type: 'button', class: 'btn toast-btn', onclick: () => { close(); action.onClick(); } }, action.label));
  }
  host.append(el);
  const timer = setTimeout(close, ms || (action ? 8000 : 5000));
  return close;
}

/* ── Popovers and menus ──────────────────────────────────────────
   A popover opens next to the button that owns it. Escape, a click outside or
   Tab closes it and focus goes back to the button. Up/Down/Home/End move
   between its items (anything with class "menu-item"). */
let openPopover = null;
/** popover(button, content, { align: 'right' | 'left', width: 280, host })
    `content` is a node, or a function (close) → node. The panel is added to
    `host` (default: the button's parent, which should be position: relative —
    wrap the button with anchor()). Returns { close }. Calling it for a button
    whose popover is open closes it instead (so a button can toggle). */
export function popover(button, content, { align = 'right', width = 280, host, label } = {}) {
  if (openPopover) {
    const same = openPopover.button === button;
    openPopover.close();
    if (same) return null;
  }
  const panel = h('div', { class: `menu popover popover-${align}`, style: { width: `${width}px` }, role: 'group', 'aria-label': label || null });
  const close = (refocus = true) => {
    if (openPopover !== me) return;
    openPopover = null;
    panel.remove();
    button.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', onOutside, true);
    document.removeEventListener('keydown', onKey, true);
    if (refocus && document.contains(button)) button.focus();
  };
  const me = { button, close };
  const items = () => [...panel.querySelectorAll('.menu-item:not([disabled])')];
  const onOutside = e => { if (!panel.contains(e.target) && !button.contains(e.target)) close(false); };
  const onKey = e => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); return close(); }
    if (e.key === 'Tab') return close(false);
    const list = items(), at = list.indexOf(document.activeElement);
    const go = i => { e.preventDefault(); list[(i + list.length) % list.length]?.focus(); };
    if (e.key === 'ArrowDown') go(at + 1);
    else if (e.key === 'ArrowUp') go(at < 0 ? list.length - 1 : at - 1);
    else if (e.key === 'Home') go(0);
    else if (e.key === 'End') go(list.length - 1);
  };
  append(panel, [typeof content === 'function' ? content(close) : content]);
  (host || button.parentNode).append(panel);
  button.setAttribute('aria-expanded', 'true');
  openPopover = me;
  document.addEventListener('pointerdown', onOutside, true);
  document.addEventListener('keydown', onKey, true);
  (items()[0] || panel).focus?.();
  return me;
}
/** Close whatever popover is open (the router calls this on navigation). */
export function closePopover() { if (openPopover) openPopover.close(false); }
/** Wrap a button so its popover can sit under it: anchor(button) → <div class="anchor">. */
export const anchor = (...children) => h('div', { class: 'anchor' }, children);

/** A menu of actions for one thing.
      actionMenu(button, { title, sub, items: [
        { label: 'Open the list', href: '#/computers' },
        'divider',
        { label: 'Dismiss', hint: 'Hide it until the count rises', onSelect: fn },
      ] })
    Desktop and tablet: a popover under the button. Phone: a bottom sheet with
    the title, the items and Cancel. */
export function actionMenu(button, { title, sub, items, width = 300, host }) {
  const build = (close, touch) => items.filter(Boolean).map(it => {
    if (it === 'divider') return h('hr', { class: 'divider', style: 'margin: 4px 0' });
    const inner = it.hint ? [h('span', it.label), h('span', { class: 'label' }, it.hint)] : it.label;
    const cls = ['menu-item', it.hint && 'menu-item-2', touch && 'menu-item-touch'];
    if (it.href) return h('a', { class: cls, href: it.href, onclick: () => { close(false); it.onSelect?.(); } }, inner);
    return h('button', { type: 'button', class: cls, onclick: () => { close(); it.onSelect?.(); } }, inner);
  });
  if (bp() === 'phone') {
    const m = modal({ title, sub, sheetMenu: true, body: close => build(close, true), actions: close => [h('button', { type: 'button', class: 'btn btn-touch', style: 'flex: 1', onclick: () => close() }, 'Cancel')] });
    return m;
  }
  return popover(button, close => h('div', { class: 'menu-list' }, build(close, false)), { width, host, label: title });
}

/* ── Dialogs: centred panel on desktop and tablet, bottom sheet on a phone ── */
const openDialogs = new Set();      // the close() of every dialog on screen
/** Close every open dialog the way its own Close button would: the key listener goes,
    whoever awaits it gets an answer (undefined) and its onClose runs. For leaving the app. */
export function closeDialogs() { [...openDialogs].reverse().forEach(close => { try { close(); } catch (err) { console.warn('[dialog]', err && err.message); } }); }
/** modal({ title, sub, body, actions, onClose, width })
      body / actions: a node, an array, or a function (close) → node(s).
      close(result) closes it; the returned object has { close, el, closed }
      where `closed` is a promise of the result (undefined for Escape, the
      backdrop or the ✕ button).
    Focus is kept inside while it is open and returns to where it was. */
export function modal({ title, sub, body, actions, onClose, width = 480, sheetMenu = false } = {}) {
  const before = document.activeElement;
  const titleId = `dlg-${Math.random().toString(36).slice(2, 8)}`;
  let done;
  const closed = new Promise(r => { done = r; });
  const close = result => {
    if (!backdrop.isConnected) return;
    openDialogs.delete(close);
    backdrop.remove();
    document.removeEventListener('keydown', onKey, true);
    document.body.classList.remove('has-dialog');
    if (before && document.contains(before)) before.focus();
    onClose?.(result);
    done(result);
  };
  const part = x => (typeof x === 'function' ? x(close) : x);
  const panel = h('div', { class: ['dialog', sheetMenu && 'dialog-menu'], role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': titleId, style: { '--dialog-w': `${width}px` }, tabindex: '-1' },
    h('div', { class: 'dialog-head' },
      h('div', { style: 'flex: 1 1 auto; min-width: 0' }, h('h2', { class: 'h1 dialog-title', id: titleId }, title), sub ? h('div', { class: 'label', style: 'margin-top: 2px' }, sub) : null),
      sheetMenu ? null : h('button', { type: 'button', class: 'btn btn-icon', 'aria-label': 'Close', onclick: () => close() }, icon('close'))),
    h('div', { class: 'dialog-body' }, part(body)),
    actions ? h('div', { class: 'dialog-actions' }, part(actions)) : null);
  const backdrop = h('div', { class: 'backdrop', onpointerdown: e => { if (e.target === backdrop) close(); } }, panel);
  const focusable = () => [...panel.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex="0"]')];
  const onKey = e => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); return close(); }
    if (e.key !== 'Tab') return;
    const list = focusable();
    if (!list.length) { e.preventDefault(); return; }
    const first = list[0], last = list[list.length - 1];
    if (e.shiftKey && (document.activeElement === first || !panel.contains(document.activeElement))) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && (document.activeElement === last || !panel.contains(document.activeElement))) { e.preventDefault(); first.focus(); }
  };
  document.body.append(backdrop);
  openDialogs.add(close);
  document.body.classList.add('has-dialog');
  document.addEventListener('keydown', onKey, true);
  const auto = panel.querySelector('[autofocus]') || panel.querySelector('.dialog-body input, .dialog-body select, .dialog-body textarea') || (sheetMenu ? focusable()[0] : null) || panel;
  auto.focus();
  return { close, el: panel, closed };
}
/** Ask before doing something: await confirmDialog({ title, text, confirm: 'Delete', danger: true }) → true | false */
export function confirmDialog({ title, text, confirm = 'OK', cancel = 'Cancel', danger = false } = {}) {
  return modal({
    title, body: text ? h('div', { class: 'sub' }, text) : null,
    actions: close => [
      h('button', { type: 'button', class: 'btn', onclick: () => close(false) }, cancel),
      h('button', { type: 'button', class: ['btn', danger ? 'btn-danger-solid' : 'btn-primary'], onclick: () => close(true) }, confirm),
    ],
  }).closed.then(v => v === true);
}

/* ── Buttons that wait ─────────────────────────────────────────── */
/** Run an async action from a button: disables it and shows `label` meanwhile.
      h('button', { class: 'btn', onclick: e => busy(e.currentTarget, 'Saving…', save) }, 'Save') */
export async function busy(button, label, fn) {
  if (button.disabled) return undefined;
  const kids = [...button.childNodes];
  button.disabled = true;
  button.setAttribute('aria-busy', 'true');
  if (label) button.replaceChildren(label);
  try { return await fn(); } finally {
    button.disabled = false;
    button.removeAttribute('aria-busy');
    if (label) button.replaceChildren(...kids);
  }
}

/* ── CSV files ─────────────────────────────────────────────────── */
/** Make a CSV file in the browser and note it in the access history.
      downloadCsv({ name: 'computers', kind: 'computers-csv', header: ['Name', 'Serial'], rows: [[…], …] })
    name → the file is mdmlens-<name>-<yyyy-mm-dd>.csv
    kind → what the server writes in the access history: 'computers-csv',
           'mobile-csv', 'apps-csv', 'roles-csv', 'trends-csv' or 'replacement-csv'
    site → defaults to the site picked in the shell
    Every field is quoted, and one starting with = + - @ is defused so a
    spreadsheet can't run it as a formula. */
export function downloadCsv({ name, kind, header, rows, site = state.site }) {
  const field = v => { let t = String(v ?? ''); if (/^[=+\-@\t\r]/.test(t)) t = "'" + t; return `"${t.replace(/"/g, '""')}"`; };
  const lines = [header, ...rows].map(r => r.map(field).join(','));
  const blob = new Blob(['﻿' + lines.join('\r\n') + '\r\n'], { type: 'text/csv;charset=utf-8' });
  const a = h('a', { href: URL.createObjectURL(blob), download: `mdmlens-${name}-${new Date().toISOString().slice(0, 10)}.csv` });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  if (kind) api.post('/api/log/download', { kind, rows: rows.length, site }).catch(err => console.warn('[csv] not noted:', err.message));
}
