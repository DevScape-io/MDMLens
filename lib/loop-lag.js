'use strict';

// Measures how long the server's one thread is kept busy (event-loop delay),
// so we know whether webhooks arriving during a refresh from Jamf Pro would wait.
// Every period it logs one line when the worst stall passed `quietBelowMs`:
//   [loop] last 15 min: p50 11 ms, p99 180 ms, max 1240 ms
// and keeps the figures for the status endpoint.
//
//   start({ periodMs = 15 min, quietBelowMs = 250, log = console }) → { last(), stop() }

const { monitorEventLoopDelay } = require('perf_hooks');

const ms = ns => Math.round(ns / 1e6);

function start({ periodMs = 15 * 60 * 1000, quietBelowMs = 250, log = console } = {}) {
  const h = monitorEventLoopDelay({ resolution: 20 });
  h.enable();
  let last = null;
  const minutes = Math.round(periodMs / 60000);
  const timer = setInterval(() => {
    last = { at: Date.now(), p50: ms(h.percentile(50)), p99: ms(h.percentile(99)), max: ms(h.max), periodMs };
    h.reset();
    if (last.max >= quietBelowMs) log.log(`[loop] last ${minutes} min: p50 ${last.p50} ms, p99 ${last.p99} ms, max ${last.max} ms`);
  }, periodMs);
  timer.unref();
  return { last: () => last, stop: () => { clearInterval(timer); h.disable(); } };
}

module.exports = { start };
