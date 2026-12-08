/* Runs before anything else, as a plain script.
   1. Applies the colour scheme and text size this browser last used, so the
      page never flashes the wrong one. state.js owns these keys afterwards.
   2. shared/fleet.js is written for both the browser and Node: when it finds a
      `module.exports` it fills it. Giving it one here lets fleet.js (the ES
      module) export exactly what the report builder gets, without changing
      the shared file. */
(function () {
  var SCHEMES = ['light', 'dark', 'red-green-safe', 'blue-yellow-safe', 'high-contrast', 'monochrome'];
  var prefs = {};
  try { prefs = JSON.parse(localStorage.getItem('mdmlens-prefs') || '{}') || {}; } catch (e) { prefs = {}; }
  var scheme = SCHEMES.indexOf(prefs.scheme) >= 0 ? prefs.scheme : 'light';
  document.body.className = 'mdm s-' + scheme + (prefs.textSize === 'large' ? ' t-large' : '');
  window.module = { exports: {} };
})();
