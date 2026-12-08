/* How numbers, dates and times are written. Same rules as the PDF reports,
   so a figure reads the same everywhere. */
import { fleet } from './fleet.js';

/** 1284 → "1,284" */
export const fmt = n => Number(n || 0).toLocaleString();
/** pct(798, 812) → "98%"; pct(1, 3, 1) → "33.3%"; nothing to divide by → "—" */
export const pct = (a, b, digits = 0) => (b ? (a / b * 100).toFixed(digits) + '%' : '—');
/** plural(1, 'device') → "device"; plural(2, 'device') → "devices"; plural(2, 'is', 'are') → "are" */
export const plural = (n, one, many) => (n === 1 ? one : (many || one + 's'));
/** count(3, 'computer') → "3 computers" */
export const count = (n, one, many) => `${fmt(n)} ${plural(n, one, many)}`;

/** Date and time, e.g. "Nov 25, 2026, 9:10 AM". Understands Jamf's "+0000" offsets. '' for nothing. */
export function fmtDate(v) {
  if (v === null || v === undefined || v === '') return '';
  const t = fleet.parseFleetDate(v);
  if (!t) return String(v);
  return t.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
}
/** Date only, e.g. "Nov 25, 2026"; "—" for nothing. */
export function fmtDay(v) {
  const t = fleet.parseFleetDate(v);
  return t ? t.toLocaleDateString([], { dateStyle: 'medium' }) : '—';
}
/** Time of day, e.g. "9:10 AM". */
export const fmtTime = v => new Date(v).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
/** A history day ("2026-11-25" or a timestamp) as "Nov 25". */
export const shortDay = t => new Date(t).toLocaleDateString([], { month: 'short', day: 'numeric', timeZone: 'UTC' });

/** "Updated 4 min ago" for a cache timestamp; '' for none. */
export function agoText(ts) {
  if (!ts) return '';
  const min = Math.max(0, Math.round((Date.now() - ts) / 60000));
  if (min < 1) return 'Updated just now';
  if (min < 60) return `Updated ${min} min ago`;
  const h = Math.round(min / 60);
  if (h < 48) return `Updated ${h} ${plural(h, 'hour')} ago`;
  return `Updated ${Math.round(h / 24)} days ago`;
}
/** "just now", "12 min ago", "3 hours ago", "yesterday", "5 days ago", then the date. */
export function relTime(v) {
  const t = v instanceof Date ? v : fleet.parseFleetDate(v) || (typeof v === 'number' ? new Date(v) : null);
  if (!t || isNaN(t)) return '';
  const min = Math.round((Date.now() - t.getTime()) / 60000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  if (h < 24) return `${h} ${plural(h, 'hour')} ago`;
  const d = Math.round(h / 24);
  if (d === 1) return 'yesterday';
  if (d < 31) return `${d} days ago`;
  return t.toLocaleDateString([], { dateStyle: 'medium' });
}

/** Megabytes as "256 GB" / "7.5 GB"; '' for nothing. */
export function fmtStorage(mb) {
  if (mb === null || mb === undefined) return '';
  const gb = mb / 1024;
  return gb >= 100 ? `${Math.round(gb)} GB` : `${gb.toFixed(gb >= 10 ? 0 : 1)} GB`;
}
/** "ALL_ENCRYPTED" → "All encrypted" */
export function humanize(v) {
  if (v === null || v === undefined || v === '') return '';
  const s = String(v).replace(/_/g, ' ').toLowerCase();
  return s.charAt(0).toUpperCase() + s.slice(1);
}
/** "Jordan Reyes" → "JR" (for the avatar). */
export function initials(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '?';
  return (parts[0][0] + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase();
}
