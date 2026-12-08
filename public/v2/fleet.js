/* The shared fleet logic (public/shared/fleet.js) as an ES module.
   Every number on a page comes from here, so the screen and the PDF reports
   agree. Do not re-implement any of it in a page: add to shared/fleet.js.

     import { fleet } from '../fleet.js';
     fleet.bySite(list, key); fleet.versionStats(...); fleet.TREND_METRICS; … */
const shared = window.module && window.module.exports;
if (!shared || typeof shared.siteKey !== 'function') {
  throw new Error('shared/fleet.js did not load before the page modules');
}
export const fleet = shared;
export default fleet;
