'use strict';
// A sign-in brake: counts failures per key and says "paused" once a key has
// `limit` of them within `windowMs`. The count for a key runs from its first
// failure; it is forgotten when the window is over or `clear` is called.
//
// The table is capped at `max` keys. When it is full, expired keys go first and
// then the oldest: a full table must never mean "stop counting", or anyone able
// to fill it switches the brake off for every key that is not already in it.
class Brake {
  constructor(limit, { windowMs = 15 * 60 * 1000, max = 50000 } = {}) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.max = max;
    this.counts = new Map();          // key → { count, resetAt }, oldest first
  }

  blocked(key, now = Date.now()) {
    const f = this.counts.get(key);
    if (!f) return false;
    if (f.resetAt < now) { this.counts.delete(key); return false; }
    return f.count >= this.limit;
  }

  note(key, now = Date.now()) {
    if (!key) return;
    const f = this.counts.get(key);
    if (f && f.resetAt >= now) { f.count++; return; }
    this.counts.delete(key);
    if (this.counts.size >= this.max) {
      for (const [k, v] of this.counts) if (v.resetAt < now) this.counts.delete(k);
      for (const k of this.counts.keys()) {
        if (this.counts.size < this.max) break;
        this.counts.delete(k);
      }
    }
    this.counts.set(key, { count: 1, resetAt: now + this.windowMs });
  }

  clear(key) { this.counts.delete(key); }

  get size() { return this.counts.size; }
}

module.exports = { Brake };
