/* Search every device from any page: a dialog opened from the navigation or
   with the "/" key. It looks through the computers and mobile devices the
   account may see (all its sites, whatever site is picked) by name, serial
   number, assigned person, username and model, and opens the device's page.
   Nothing is sent to the server: the lists are the ones already loaded. */
import { h, modal, icon, chip } from './ui.js';
import { fleet } from './fleet.js';
import { loadFleet, settings, scope } from './data.js';
import { can } from './state.js';
import { fmt, count } from './format.js';
import { href } from './pages.js';

const LIMIT = 12;             // results shown; the rest are counted

/** The devices matching `text`, best first: [{ d, mac, rank, hit }]. A match on the
    name or serial number outranks one on the person, which outranks one on the model;
    a whole-field match outranks a start, which outranks the middle. Every word must match something. */
export function searchDevices(computers, mobile, text) {
  const words = String(text || '').toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const fieldsOf = (d, mac) => [
    [d.name, 0, 'name'], [d.serialNumber, 0, 'serial'],
    [mac ? d.user : d.realName, 1, 'person'], [d.username, 1, 'person'], [d.assetTag, 1, 'asset tag'],
    [mac ? d.hardwareModel : d.model, 2, 'model'],
  ].map(([v, tier, label]) => [String(v || '').toLowerCase(), tier, label]).filter(x => x[0]);
  const out = [];
  const scan = (list, mac) => {
    for (const d of list || []) {
      const fields = fieldsOf(d, mac);
      let rank = 0, hit = '';
      const all = words.every(w => {
        let best = null;
        for (const [v, tier, label] of fields) {
          const at = v.indexOf(w);
          if (at < 0) continue;
          const score = tier * 3 + (v === w ? 0 : at === 0 ? 1 : 2);
          if (best === null || score < best[0]) best = [score, label];
        }
        if (!best) return false;
        rank += best[0]; if (!hit || best[1] !== 'name') hit = best[1];
        return true;
      });
      if (all) out.push({ d, mac, rank, hit });
    }
  };
  scan(computers, true); scan(mobile, false);
  const collator = new Intl.Collator(undefined, { numeric: true });
  return out.sort((a, b) => a.rank - b.rank || collator.compare(String(a.d.name || ''), String(b.d.name || '')));
}

let open = null;

/** Open the search dialog (once: a second call focuses the one already open). */
export function openSearch() {
  if (open) { open.input.focus(); return; }
  if (!settings.configured() || !can('viewDevices')) return;
  const input = h('input', { type: 'search', class: 'field search-input', placeholder: 'Name, serial number, person or model', 'aria-label': 'Search devices',
    autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', role: 'combobox', 'aria-expanded': 'false', 'aria-controls': 'search-results', 'aria-autocomplete': 'list' });
  const results = h('div', { id: 'search-results', class: 'search-results', role: 'listbox', 'aria-label': 'Matching devices' });
  const status = h('div', { class: 'label search-status', role: 'status' }, 'Loading devices…');
  let f = null, found = [], at = -1;

  const dlg = modal({
    title: 'Search devices', width: 560,
    body: h('div', { class: 'search-box' }, h('div', { class: 'search-field' }, icon('search', 18), input), status, results),
    onClose: () => { open = null; },
  });
  open = { input };
  const go = x => { dlg.close(); location.hash = href(x.mac ? 'computers' : 'mobile', x.d.id); };
  const mark = i => {
    at = i;
    [...results.children].forEach((el, n) => { el.setAttribute('aria-selected', String(n === i)); if (n === i) el.scrollIntoView({ block: 'nearest' }); });
    input.setAttribute('aria-activedescendant', i >= 0 ? `search-r${i}` : '');
  };
  const person = x => (x.mac ? (x.d.user || x.d.username) : (x.d.realName || x.d.username)) || '';
  function draw() {
    const q = input.value.trim();
    if (!f) return;
    found = searchDevices(f.computers, f.mobile, q);
    const shown = found.slice(0, LIMIT);
    results.replaceChildren(...shown.map((x, i) => h('a', { class: 'search-item', id: `search-r${i}`, role: 'option', 'aria-selected': 'false', href: href(x.mac ? 'computers' : 'mobile', x.d.id),
      onclick: e => { e.preventDefault(); go(x); }, onpointermove: () => { if (at !== i) mark(i); } },
      h('div', { class: 'search-item-main' }, h('span', { class: 'search-item-name' }, x.d.name || '(unnamed)'), chip(x.mac ? 'Computer' : fleet.mobileType(x.d))),
      h('div', { class: 'label' }, [x.d.serialNumber, (x.mac ? x.d.hardwareModel : x.d.model), person(x), scope.name(fleet.siteKey(x.d), f.sites)].filter(Boolean).join(' · ')))));
    input.setAttribute('aria-expanded', String(shown.length > 0));
    const total = (f.computers.length + f.mobile.length);
    status.textContent = !q ? `Type to search ${count(total, 'device')}${scope.limit() ? ' at your sites' : ''}.`
      : !found.length ? `No device matches “${q}”.`
        : found.length > LIMIT ? `Showing the ${fmt(LIMIT)} best of ${fmt(found.length)} matches. Type more to narrow it down.`
          : `${count(found.length, 'match', 'matches')}. Arrow keys to choose, Enter to open.`;
    mark(shown.length ? 0 : -1);
  }
  input.addEventListener('input', draw);
  input.addEventListener('keydown', e => {
    const n = results.children.length;
    if (e.key === 'ArrowDown' && n) { e.preventDefault(); mark((at + 1) % n); }
    else if (e.key === 'ArrowUp' && n) { e.preventDefault(); mark((at - 1 + n) % n); }
    else if (e.key === 'Enter' && at >= 0 && found[at]) { e.preventDefault(); go(found[at]); }
  });
  loadFleet().then(fl => { f = fl; draw(); }, err => { status.textContent = `The device lists could not be loaded: ${err.message}`; });
}

/** "/" opens the search from anywhere, unless the person is typing or a dialog is open. */
export function searchShortcut(e) {
  if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey) return;
  const t = e.target;
  if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
  if (document.body.classList.contains('has-dialog') || !settings.configured() || !can('viewDevices')) return;
  e.preventDefault(); openSearch();
}
