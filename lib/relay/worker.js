'use strict';

// Sends the messages waiting in the deliveries table. Every few seconds it
// takes what is due, sends to each destination in turn (destinations side by
// side, so a slow one does not hold up the others), and writes down what
// happened. A failure that may pass (no answer, 429, 5xx) is tried again after
// 1, 5, 15, 60 and 240 minutes; any other failure, or the sixth attempt,
// stops there and the message shows as failed in the event log.
//
//   create({ store, secretsOf(dest) → object|null, env() → { smtp, privateHosts }, send?, now?, log? })
//   → { tick() → Promise<n sent or tried>, start(ms), stop() }

const markup = require('../../public/shared/markup.js');
const rich = require('./rich');
const destinations = require('./destinations');

const BACKOFF_MIN = [1, 5, 15, 60, 240];
const MAX_ATTEMPTS = BACKOFF_MIN.length + 1;
const BATCH = 50;
const LIST_MAX = 25;

/** The messages collected in one batch as one message. A route's own Slack or
 *  Teams code sees them as `events` (one entry each), with collected = true. */
function combine(msgs) {
  if (msgs.length === 1) { const { collect, ...one } = msgs[0]; return one; }
  const c = msgs[0].collect || {};
  const lines = msgs.slice(0, LIST_MAX).map(m => `• ${markup.escape(m.title)}`);
  if (msgs.length > LIST_MAX) lines.push(`…and ${msgs.length - LIST_MAX} more`);
  const out = {
    title: `${c.route || 'MDMLens'}: ${msgs.length} events`,
    body: lines.join('\n'),
    importance: msgs.some(m => m.importance === 'high') ? 'high' : 'normal',
    links: c.link ? [{ title: 'Open the event log', url: c.link }] : [],
    data: { collected: msgs.map(m => m.data).filter(Boolean) },
  };
  out.rich = { text: out.body, facts: [], footer: `${msgs.length} events collected`, buttons: msgs[0].rich?.buttons !== false };
  const first = msgs[0];
  if (first.code && first.vars) {
    const events = msgs.map(m => (m.vars?.events?.[0]) || { title: m.title, ...rich.codeText(m.rich?.text || m.body, m.body), facts: m.rich?.facts || [], links: m.links || [], importance: m.importance, event: {}, device: {} });
    Object.assign(out, { code: first.code, tz: first.tz, vars: {
      org: first.vars.org, mdmlens: first.vars.mdmlens, title: out.title, ...rich.codeText(out.body, out.body), facts: [], footer: out.rich.footer,
      links: out.links, importance: out.importance, buttons: out.rich.buttons, collected: true, count: msgs.length, events, event: {}, device: {},
    } });
  }
  return out;
}

function create({ store, secretsOf, env, send = destinations.send, now = () => Date.now(), log = console }) {
  let running = false, timer = null;

  async function deliver(d, dest) {
    const attempts = d.attempts + 1;
    store.updateDelivery(d.id, { attempts, lastAttemptAt: now() });
    let msg;
    const parse = b => { try { return JSON.parse(b); } catch { return null; } };
    if (d.batchId === d.id) {
      const msgs = store.batchRows(d.id).map(r => parse(r.body)).filter(Boolean);
      msg = msgs.length ? combine(msgs) : null;
    } else msg = parse(d.body);
    if (!msg) { store.updateDelivery(d.id, { status: 'failed', lastError: 'The message was lost.', doneAt: now() }); return; }
    try {
      let secrets = null;
      if (destinations.TYPES[dest.type]?.secret) {
        secrets = secretsOf(dest);
        if (!secrets) throw Object.assign(new Error('Its secrets could not be decrypted: the encryption key is missing or different. Enter them again.'), { retry: false });
      }
      const r = await send(dest, secrets, msg, env());
      store.updateDelivery(d.id, { status: 'delivered', lastStatus: r.status ?? null, lastError: r.ms !== undefined ? `${r.ms} ms` : null, doneAt: now() });
    } catch (err) {
      const again = err.retry && attempts < MAX_ATTEMPTS;
      const wait = Math.max(BACKOFF_MIN[Math.min(attempts, BACKOFF_MIN.length) - 1] * 60000, err.retryAfterMs || 0);
      store.updateDelivery(d.id, {
        status: again ? 'retrying' : 'failed', lastStatus: err.status ?? null, lastError: String(err.message).slice(0, 300),
        nextAttemptAt: again ? now() + wait : null, doneAt: again ? null : now(),
      });
      log.warn(`[relay] ${dest.name}: message for event ${d.eventId} ${again ? `will be tried again in ${Math.round(wait / 60000)} min` : 'failed'}: ${String(err.message).slice(0, 200)}`);
    }
  }

  async function tick() {
    if (running) return 0;
    running = true;
    try {
      const due = store.dueDeliveries(now(), BATCH);
      if (!due.length) return 0;
      const byDest = new Map();
      const touched = new Set();
      for (const d of due) {
        touched.add(d.eventId);
        const dest = d.destinationId ? store.getDestination(d.destinationId) : null;
        if (!dest) { store.updateDelivery(d.id, { status: 'cancelled', doneAt: now(), lastError: 'The destination was removed.' }); continue; }
        if (!dest.enabled) { store.updateDelivery(d.id, { status: 'held' }); continue; }
        if (!byDest.has(dest.id)) byDest.set(dest.id, { dest, list: [] });
        byDest.get(dest.id).list.push(d);
      }
      await Promise.all([...byDest.values()].map(async ({ dest, list }) => {
        for (const d of list) await deliver(d, dest);
      }));
      for (const d of due) if (d.batchId === d.id) for (const id of store.finishBatch(d.id)) touched.add(id);
      for (const id of touched) store.settleEvent(id);
      return due.length;
    } catch (err) {
      log.error(`[relay] Sending failed: ${err.message}`);
      return 0;
    } finally { running = false; }
  }

  return {
    tick,
    start(ms = 5000) { if (!timer) { timer = setInterval(() => { tick(); }, ms); timer.unref?.(); } },
    stop() { if (timer) clearInterval(timer); timer = null; },
  };
}

module.exports = { create, combine, BACKOFF_MIN, MAX_ATTEMPTS };
