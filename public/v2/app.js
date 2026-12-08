/* Start-up: reads the status and shows the right thing — first-time setup,
   sign in, the forced password step, the required two-step set-up, or the app. Also the one place that
   reacts when a session ends, whichever page noticed. */
import { setAuthHandlers, api } from './api.js';
import { state, loadPrefs, setStatus } from './state.js';
import { loadStatus, clearAll, startAutoSync } from './data.js';
import { mountShell } from './shell.js';
import { startRouter, stopRouter } from './router.js';
import { closePopover, closeDialogs } from './ui.js';
import { showSignIn, showSetPassword, showSetUpTwoStep, showSetup, showUnreachable, forgetTypedPassword, SIGN_IN_MESSAGES } from './auth.js';

const root = document.getElementById('root');
let shell = null, expiryTimer = null;

function leaveApp() {
  closePopover();
  closeDialogs();                    // each dialog cleans up after itself (listeners, promises, onClose)
  document.querySelectorAll('.backdrop').forEach(el => el.remove());
  document.body.classList.remove('has-dialog');
  stopRouter();
  if (shell) { shell.destroy(); shell = null; }
  clearTimeout(expiryTimer);
  clearAll();
}

function signIn(notice) {
  leaveApp();
  showSignIn(root, {
    notice,
    onSignedIn: () => start(),
    onNeedsSetup: () => start(),
  });
}

/** The session is over (a 401 from any call, or its time ran out). */
let ending = false;
function sessionEnded() {
  if (ending || (!shell && !state.status?.signedIn)) return;
  ending = true;
  const expires = state.status?.sessionExpires;
  const timedOut = expires && Date.now() >= expires - 5000;
  const text = !timedOut ? SIGN_IN_MESSAGES.ended
    : (state.status?.sessionEndsBy === 'idle' ? SIGN_IN_MESSAGES.idle(state.status.idleMinutes) : SIGN_IN_MESSAGES.expired);
  setStatus({ ...state.status, signedIn: false, user: null, can: {}, role: null });
  signIn({ kind: 'warn', text });
  ending = false;
}

async function signOut({ ended } = {}) {
  if (ended) return sessionEnded();
  try { await api.post('/api/auth/logout', {}, { quiet: true }); } catch { /* the cookie is cleared by the next sign-in anyway */ }
  forgetTypedPassword();
  setStatus({ ...state.status, signedIn: false, user: null, can: {}, role: null });
  if (location.hash && location.hash !== '#/') history.replaceState(null, '', location.pathname + location.search + '#/');
  signIn({ kind: 'info', text: SIGN_IN_MESSAGES.signedOut });
}

function watchExpiry(status) {
  clearTimeout(expiryTimer);
  const left = (status.sessionExpires || 0) - Date.now();
  if (!status.sessionExpires) return;
  // Ask the server at the moment the session should be over (timers cap near 24 days).
  // The question itself is not activity, so it can't keep an idle session going;
  // if the person was active meanwhile, the server answers with a later end.
  expiryTimer = setTimeout(async () => {
    try {
      const s = await api.get('/api/status', { quiet: true, background: true });
      if (s.signedIn) { Object.assign(state.status, { sessionExpires: s.sessionExpires, sessionEndsBy: s.sessionEndsBy }); return watchExpiry(s); }
    } catch { return watchExpiry({ sessionExpires: Date.now() + 60000 }); }
    sessionEnded();
  }, Math.min(Math.max(left, 0) + 1000, 2 ** 31 - 1));
}

// Reading a page that is already loaded asks the server for nothing, so while
// the person clicks, types or scrolls, the page says so (at most every 2
// minutes) and the session's idle time starts again.
const ACTIVE_PING_MS = 2 * 60 * 1000;
let lastPing = 0;
let lastActivity = Date.now();
function noteActivity() {
  lastActivity = Date.now();
  if (!shell || lastActivity - lastPing < ACTIVE_PING_MS) return;
  lastPing = lastActivity;
  api.get('/api/auth/me', { quiet: true }).then(me => {
    if (me && me.sessionExpires) { state.status.sessionExpires = me.sessionExpires; watchExpiry(state.status); }
  }).catch(() => { /* an ended session is noticed by the expiry check */ });
}
for (const type of ['pointerdown', 'keydown', 'wheel', 'touchstart']) addEventListener(type, noteActivity, { passive: true, capture: true });

function enterApp(status) {
  leaveApp();
  loadPrefs();                       // this account's own appearance choices
  shell = mountShell(root, { onSignOut: () => signOut() });
  watchExpiry(status);
  startAutoSync();
  startRouter(shell);
}

async function start() {
  let status;
  try { status = await loadStatus(); } catch {
    leaveApp();
    return showUnreachable(root, { onRetry: start });
  }
  if (status.setupRequired) { leaveApp(); return showSetup(root, { onDone: start, onAlreadySetUp: start }); }
  if (!status.signedIn) return signIn(null);
  if (status.mustChangePassword) {
    leaveApp();
    return showSetPassword(root, { onDone: start, onSignOut: signOut });
  }
  // The Owner requires two-step sign-in for this account and it is not set up yet.
  if (status.mustSetUpTwoStep) {
    leaveApp();
    return showSetUpTwoStep(root, { onDone: start, onSignOut: signOut });
  }
  return enterApp(status);
}

setAuthHandlers({
  sessionEnded,
  mustChangePassword: () => start(),
});
loadPrefs();
start();
