/* The screens outside the shell: first-time setup, sign in (with its second
   step for accounts that use two-step sign-in), and the forced "choose your
   password" step. Each draws itself into `root` and calls back when the
   account is ready to go in. */
import { h, logo, setChildren, message, busy, toast } from './ui.js';
import { api } from './api.js';
import { state, user, setPrefs, SCHEMES } from './state.js';
import { loadStatus } from './data.js';

export const MIN_PASSWORD = 12;

// The messages on the sign-in page (the design's "sign-in messages" sheet).
export const SIGN_IN_MESSAGES = {
  wrong: 'That username or password is not right. Check both and try again.',
  expired: 'Your session ended after 8 hours. Sign in again to continue.',
  idle: minutes => `You were signed out after ${minutes || 15} minutes without activity. Sign in again to continue.`,
  ended: 'Your session has ended. Sign in again to continue.',
  offline: 'MDMLens cannot reach its server, so nobody can sign in right now. Try again in a few minutes.',
  signedOut: 'You have signed out.',
  insecure: 'Signing in needs a secure connection. Open MDMLens at its https:// address (or, on the server itself, at http://localhost).',
};

// The password typed at sign-in, kept in memory only until the forced change
// that needs it as "current" is done.
let typedPassword = null;

function page(...children) {
  return h('div', { class: 'auth' }, h('div', { class: 'auth-logo' }, logo(34)), children);
}
function field({ id, label, type = 'text', autocomplete, help, mono, value, touch = true, inputmode }) {
  const input = h('input', { id, class: ['field', mono && 'mono', touch && 'field-touch'], type, autocomplete, autocapitalize: type === 'text' ? 'none' : null,
    spellcheck: 'false', value: value || null, inputmode: inputmode || null, 'aria-describedby': help ? `${id}-help` : null });
  return { input, el: h('div', h('label', { class: 'field-label', for: id }, label), input, help ? h('div', { class: 'field-help', id: `${id}-help` }, help) : null) };
}
function appearancePicker() {
  return h('div', { class: 'auth-appearance' },
    h('label', { class: 'label', for: 'scheme' }, 'Appearance'),
    h('select', { id: 'scheme', class: 'field', style: 'width: 200px', onchange: e => setPrefs({ scheme: e.target.value }) },
      SCHEMES.map(s => h('option', { value: s.id, selected: s.id === state.prefs.scheme }, s.name))));
}
function markBad(inputs, bad) {
  inputs.forEach(i => { i.classList.toggle('is-bad', bad); if (bad) i.setAttribute('aria-invalid', 'true'); else i.removeAttribute('aria-invalid'); });
}

/* ── Sign in ───────────────────────────────────────────────────── */
/** notice: { kind: 'error' | 'warn' | 'info', text } shown above the form.
    onSignedIn(): the session cookie is set; app.js reads the status next.
    onNeedsSetup(): the server says no owner exists yet. */
export function showSignIn(root, { notice, onSignedIn, onNeedsSetup }) {
  const org = state.status?.orgName;
  const slot = h('div', { class: 'auth-notice' });
  const say = n => setChildren(slot, n ? message(n.kind, n.text) : null);
  const u = field({ id: 'user', label: 'Username', autocomplete: 'username' });
  const p = field({ id: 'pass', label: 'Password', type: 'password', autocomplete: 'current-password' });
  const submit = h('button', { type: 'submit', class: 'btn btn-primary btn-touch' }, 'Sign in');
  const form = h('form', { class: 'auth-form', novalidate: true, onsubmit: e => {
    e.preventDefault();
    const username = u.input.value.trim(), password = p.input.value;
    if (!username || !password) {
      markBad([u.input, p.input].filter(i => !i.value.trim()), true);
      say({ kind: 'error', text: 'Enter your username and password.' });
      (username ? p.input : u.input).focus();
      return;
    }
    busy(submit, 'Signing in…', async () => {
      try {
        const answer = await api.post('/api/auth/login', { username, password }, { quiet: true });
        typedPassword = password;
        // The password was right, and this account also needs a code.
        if (answer && answer.twoStepRequired) {
          return showTwoStep(root, { username, pendingToken: answer.pendingToken, onSignedIn,
            onStartAgain: n => showSignIn(root, { notice: n, onSignedIn, onNeedsSetup }) });
        }
        await onSignedIn();
      } catch (err) {
        if (err.data && err.data.setupRequired) return onNeedsSetup();
        // Wrong name or password: the design's wording. Paused, disabled and anything
        // else: the server's own sentence, which says exactly what happened.
        const text = err.offline ? SIGN_IN_MESSAGES.offline : (err.status === 401 ? SIGN_IN_MESSAGES.wrong : err.message);
        markBad([u.input, p.input], err.status === 401);
        say({ kind: 'error', text });
        p.input.value = '';
        (err.status === 401 ? u.input : p.input).focus();
        if (err.status === 401) u.input.select();
      }
      return null;
    });
  } }, u.el, p.el, submit);

  setChildren(root, page(
    h('main', { class: 'card auth-card', style: '--auth-w: 400px' },
      h('div', h('h1', { class: 'h1' }, 'Sign in'), h('div', { class: 'sub', style: 'margin-top: 4px' }, org ? `${org} fleet inventory` : 'Fleet inventory')),
      slot, form,
      h('hr', { class: 'divider' }),
      h('div', { class: 'sub' }, 'No account or forgot your password? Ask an MDMLens administrator. Accounts are created by administrators and cannot be requested here.')),
    appearancePicker()));
  // The sign-in cookie is only kept over https (or on localhost): on plain
  // http a right password would just lead back here, so say why up front.
  say(window.isSecureContext ? notice : { kind: 'warn', text: SIGN_IN_MESSAGES.insecure });
  document.title = 'Sign in · MDMLens';
  u.input.focus();
}

/* ── Two-step sign-in: the code after the password ─────────────── */
/** pendingToken: what POST /api/auth/login answered with; it is good for five
    minutes and only for POST /api/auth/two-step.
    onStartAgain(notice): back to username and password. */
function showTwoStep(root, { username, pendingToken, onSignedIn, onStartAgain }) {
  const slot = h('div', { class: 'auth-notice' });
  const say = text => setChildren(slot, text ? message('error', text) : null);
  let recovery = false;
  const code = field({ id: 'code', label: 'Code', mono: true, autocomplete: 'one-time-code', inputmode: 'numeric',
    help: 'The 6 digits your authenticator app shows for MDMLens. A new code appears every 30 seconds.' });
  const label = code.el.querySelector('label'), help = code.el.querySelector('.field-help');
  const title = h('h1', { class: 'h1', style: 'margin-top: 6px' }, 'Enter your code');
  const submit = h('button', { type: 'submit', class: 'btn btn-primary btn-touch' }, 'Sign in');
  const swap = h('button', { type: 'button', class: 'link link-btn', id: 'code-swap', onclick: () => {
    recovery = !recovery;
    title.textContent = recovery ? 'Enter a recovery code' : 'Enter your code';
    label.textContent = recovery ? 'Recovery code' : 'Code';
    help.textContent = recovery
      ? 'One of the ten codes you saved when you set up two-step sign-in. Each one works once.'
      : 'The 6 digits your authenticator app shows for MDMLens. A new code appears every 30 seconds.';
    code.input.setAttribute('inputmode', recovery ? 'text' : 'numeric');
    code.input.setAttribute('autocomplete', recovery ? 'off' : 'one-time-code');
    swap.textContent = recovery ? 'Use a code from your authenticator app instead' : 'Use a recovery code instead';
    code.input.value = ''; markBad([code.input], false); say('');
    document.title = `${title.textContent} · MDMLens`;
    code.input.focus();
  } }, 'Use a recovery code instead');
  const form = h('form', { class: 'auth-form', novalidate: true, onsubmit: e => {
    e.preventDefault();
    const typed = code.input.value.trim();
    if (!typed) {
      markBad([code.input], true);
      say(recovery ? 'Enter one of your recovery codes.' : 'Enter the 6-digit code from your authenticator app.');
      code.input.focus();
      return;
    }
    busy(submit, 'Signing in…', async () => {
      try {
        const answer = await api.post('/api/auth/two-step', { pendingToken, code: typed }, { quiet: true });
        await onSignedIn();
        if (answer && Number.isFinite(answer.recoveryLeft)) {
          toast(answer.recoveryLeft
            ? `You signed in with a recovery code. ${answer.recoveryLeft} left${answer.recoveryLeft <= 3 ? ': make new ones on your Profile page.' : '.'}`
            : 'You signed in with your last recovery code. Make new ones on your Profile page.', { ms: 10000 });
        }
      } catch (err) {
        // Too slow (or the account changed meanwhile): the password step again, with the server's sentence.
        if (err.data && err.data.startAgain) return onStartAgain({ kind: 'warn', text: err.message });
        say(err.offline ? SIGN_IN_MESSAGES.offline : err.message);
        markBad([code.input], err.status === 401);
        code.input.focus(); code.input.select();
      }
      return null;
    });
  } }, code.el, submit);

  setChildren(root, page(
    h('main', { class: 'card auth-card', style: '--auth-w: 400px' },
      h('div', h('div', { class: 'label' }, 'Step 2 of 2 · Two-step sign-in'), title),
      slot, form,
      h('div', swap),
      h('hr', { class: 'divider' }),
      h('div', { class: 'sub' }, 'Signing in as ', h('span', { class: 'mono' }, username), '. ',
        h('button', { type: 'button', class: 'link link-btn', onclick: () => { forgetTypedPassword(); onStartAgain(null); } }, 'Start again'),
        h('div', { style: 'margin-top: 8px' }, 'No phone and no recovery codes? Ask an MDMLens administrator to reset two-step sign-in for your account.'))),
    appearancePicker()));
  document.title = 'Enter your code · MDMLens';
  code.input.focus();
}

/* ── Two-step sign-in is required and not set up yet ───────────── */
/** Shown straight after sign-in to an Owner or Administrator when the Owner
    requires two-step sign-in and this account has not set it up. Nothing else
    works until it is done. The form and the recovery-code list are the ones
    the Profile page uses. */
export async function showSetUpTwoStep(root, { onDone, onSignOut, notice }) {
  const who = user() || {};
  const slot = h('div', { class: 'auth-notice' }, notice ? message('warn', notice) : null);
  const title = h('h1', { class: 'h1', style: 'margin-top: 6px' }, 'Set up two-step sign-in');
  const lead = h('div', { class: 'sub', style: 'margin-top: 4px' }, `${who.name || who.username}, your organization requires two-step sign-in for Owners and Administrators. Set it up now to continue.`);
  const body = h('div', { class: 'auth-form' }, h('div', { class: 'sub' }, 'Getting your setup key…'));
  setChildren(root, page(
    h('main', { class: 'card auth-card', style: '--auth-w: 480px' },
      h('div', h('div', { class: 'label' }, 'Required for your role'), title, lead),
      slot, body,
      h('hr', { class: 'divider' }),
      h('div', { class: 'sub' }, 'Signed in as ', h('span', { class: 'mono' }, who.username), '. ',
        h('button', { type: 'button', class: 'link link-btn', onclick: () => onSignOut({}) }, 'Sign out')))));
  document.title = 'Set up two-step sign-in · MDMLens';

  let parts, begun;
  try {
    [parts, begun] = await Promise.all([import('./pages/profile.js'), api.post('/api/auth/two-step/setup', {}, { quiet: true })]);
  } catch (err) {
    if (err.signInRequired) return onSignOut({ ended: true });
    if (err.data && err.data.code === 'two-step-on') return onDone();          // set up meanwhile, in another window
    setChildren(slot, message('error', err.offline ? SIGN_IN_MESSAGES.offline : err.message));
    setChildren(body, h('button', { type: 'button', class: 'btn btn-primary btn-touch', onclick: () => showSetUpTwoStep(root, { onDone, onSignOut }) }, 'Try again'));
    return null;
  }
  const form = parts.twoStepSetupForm(begun, { phone: true,
    onExpired: text => showSetUpTwoStep(root, { onDone, onSignOut, notice: `${text} Here is a new key.` }) });
  const submit = h('button', { type: 'submit', class: 'btn btn-primary btn-touch' }, 'Turn on and continue');
  setChildren(body, h('form', { class: 'auth-form', novalidate: true, onsubmit: e => {
    e.preventDefault();
    busy(submit, 'Checking…', async () => {
      const answer = await form.confirm();
      if (!answer) return;
      // On now. The recovery codes are shown this once, then the app opens.
      title.textContent = 'Save your recovery codes';
      lead.textContent = 'Two-step sign-in is on.';
      setChildren(slot, null);
      const go = h('button', { type: 'button', class: 'btn btn-primary btn-touch', id: 'two-saved', onclick: e2 => busy(e2.currentTarget, 'Opening…', onDone) }, 'I have saved them. Continue');
      setChildren(body, parts.recoveryCodesBody(answer.recoveryCodes), go);
      document.title = 'Save your recovery codes · MDMLens';
      go.focus();
    });
  } }, form.body, submit));
  form.onEnter(() => submit.click());
  form.focus();
  return null;
}

/* ── Choose your password (first sign-in, or after a reset) ────── */
export function showSetPassword(root, { onDone, onSignOut }) {
  const who = user() || {};
  const slot = h('div', { class: 'auth-notice' });
  const say = text => setChildren(slot, text ? message('error', text) : null);
  // After a reload the temporary password is no longer in memory: ask for it again.
  const cur = typedPassword ? null : field({ id: 'p0', label: 'Temporary password', type: 'password', autocomplete: 'current-password', help: 'The one you just signed in with.' });
  const p1 = field({ id: 'p1', label: 'New password', type: 'password', autocomplete: 'new-password' });
  const p2 = field({ id: 'p2', label: 'Type it again', type: 'password', autocomplete: 'new-password' });
  const submit = h('button', { type: 'submit', class: 'btn btn-primary btn-touch' }, 'Save and continue');
  const form = h('form', { class: 'auth-form', novalidate: true, onsubmit: e => {
    e.preventDefault();
    const current = cur ? cur.input.value : typedPassword, password = p1.input.value;
    markBad([p1.input, p2.input, cur?.input].filter(Boolean), false);
    const fail = (text, input) => { say(text); markBad([input], true); input.focus(); };
    if (cur && !current) return fail('Enter the temporary password you were given.', cur.input);
    if (password.length < MIN_PASSWORD) return fail(`Use at least ${MIN_PASSWORD} characters for the new password.`, p1.input);
    if (password !== p2.input.value) return fail('The two passwords are not the same. Type the new password again.', p2.input);
    return busy(submit, 'Saving…', async () => {
      try {
        await api.post('/api/auth/password', { current, password }, { quiet: true });
        typedPassword = null;
        await onDone();
      } catch (err) {
        if (err.signInRequired) return onSignOut({ ended: true });
        say(err.message);                               // the server's sentence, as written
        const input = err.status === 401 && cur ? cur.input : p1.input;
        markBad([input], true); input.focus();
      }
      return null;
    });
  } },
  cur ? cur.el : null, p1.el,
  h('ul', { class: 'sub auth-rules' }, h('li', `At least ${MIN_PASSWORD} characters`), h('li', 'Different from the temporary password'), h('li', 'Not a common password, a keyboard run, or your own name'), h('li', 'A few unrelated words work well and are easy to remember')),
  p2.el, submit);

  setChildren(root, page(
    h('main', { class: 'card auth-card', style: '--auth-w: 440px' },
      h('div', h('div', { class: 'label' }, 'Step 2 of 2 · First sign-in'),
        h('h1', { class: 'h1', style: 'margin-top: 6px' }, 'Choose your password'),
        h('div', { class: 'sub', style: 'margin-top: 4px' }, `Welcome, ${who.name || who.username}. The temporary password you were given only works once, so set your own before you continue.`)),
      slot, form,
      h('hr', { class: 'divider' }),
      h('div', { class: 'sub' }, 'Signed in as ', h('span', { class: 'mono' }, who.username), '. ',
        h('button', { type: 'button', class: 'link link-btn', onclick: () => onSignOut({}) }, 'Sign out')))));
  document.title = 'Choose your password · MDMLens';
  (cur ? cur.input : p1.input).focus();
}

/* ── First-time setup ──────────────────────────────────────────── */
/** Step 1 creates the first owner (POST /api/auth/setup); step 2 saves the
    Jamf Pro connection (PUT /api/admin/config), which also tests it. */
export function showSetup(root, { onDone, onAlreadySetUp }) {
  const st = state.status || {};
  const slot1 = h('div'), slot2 = h('div');
  const say = (slot, text) => setChildren(slot, text ? message('error', text) : null);
  const name = field({ id: 'n', label: 'Full name', autocomplete: 'name', touch: false });
  const uname = field({ id: 'u', label: 'Username', autocomplete: 'username', mono: true, touch: false, help: '2 to 32 lowercase letters and digits, starting with a letter. Periods, hyphens and underscores are allowed in the middle (first.last).' });
  const p1 = field({ id: 'p1', label: 'Password', type: 'password', autocomplete: 'new-password', touch: false, help: `At least ${MIN_PASSWORD} characters.` });
  const p2 = field({ id: 'p2', label: 'Type it again', type: 'password', autocomplete: 'new-password', touch: false });
  const fromLog = st.setupCodeFrom === 'log';
  const proof = st.setupNeedsAdminPassword ? field({ id: 'ap', label: fromLog ? 'Setup code' : 'Current admin password', type: fromLog ? 'text' : 'password',
    autocomplete: fromLog ? 'off' : 'current-password', mono: fromLog, touch: false,
    help: fromLog ? 'Printed in the server log at start-up (docker compose logs mdmlens), as proof that you run this installation.'
      : 'The ADMIN_PASSWORD setting of this installation, as proof that you run it.' }) : null;
  const url = field({ id: 'url', label: 'Jamf Pro URL', type: 'url', autocomplete: 'off', touch: false });
  url.input.placeholder = 'https://yourorg.jamfcloud.com';
  const cid = field({ id: 'cid', label: 'Client ID', autocomplete: 'off', mono: true, touch: false });
  const sec = field({ id: 'sec', label: 'Client secret', type: 'password', autocomplete: 'off', touch: false });
  const jamfNote = h('span', { class: 'label' }, 'The connection is tested when you finish setup.');
  let created = false;

  const step1 = h('section', { class: 'card setup-card', 'aria-labelledby': 's1' },
    h('div', h('div', { class: 'label' }, 'Step 1 of 2'), h('h2', { class: 'h2 setup-h', id: 's1' }, 'Create the first administrator'),
      h('div', { class: 'sub', style: 'margin-top: 2px' }, 'This account is the owner: it can add everyone else later.')),
    // The new owner is signed in with a Secure cookie, which plain http (other
    // than localhost) drops: say so before the account is made, not after.
    window.isSecureContext ? null : message('warn', SIGN_IN_MESSAGES.insecure),
    slot1,
    h('div', { class: 'form-grid' }, name.el, uname.el, p1.el, p2.el, proof ? proof.el : null));
  const step2 = h('section', { class: 'card setup-card', 'aria-labelledby': 's2' },
    h('div', h('div', { class: 'label' }, 'Step 2 of 2'), h('h2', { class: 'h2 setup-h', id: 's2' }, 'Connect to Jamf Pro'),
      h('div', { class: 'sub', style: 'margin-top: 2px' }, 'Use a Jamf Pro API client with read-only access. You can skip this and add it later in Admin settings.')),
    slot2, url.el, h('div', { class: 'form-grid' }, cid.el, sec.el), jamfNote);

  const jamfGiven = () => [url, cid, sec].some(f => f.input.value.trim());
  async function createOwner() {
    if (created) return true;
    const all = [name.input, uname.input, p1.input, p2.input, proof?.input].filter(Boolean);
    markBad(all, false); say(slot1, '');
    const fail = (text, input) => { say(slot1, text); markBad([input], true); input.focus(); return false; };
    if (!name.input.value.trim()) return fail('Enter your full name.', name.input);
    if (!uname.input.value.trim()) return fail('Choose a username.', uname.input);
    if (p1.input.value.length < MIN_PASSWORD) return fail(`Use at least ${MIN_PASSWORD} characters for the password.`, p1.input);
    if (p1.input.value !== p2.input.value) return fail('The two passwords are not the same. Type the password again.', p2.input);
    try {
      await api.post('/api/auth/setup', { name: name.input.value.trim(), username: uname.input.value.trim(), password: p1.input.value,
        adminPassword: proof ? proof.input.value : undefined }, { quiet: true });
    } catch (err) {
      if (err.data && err.data.code === 'already-set-up') { onAlreadySetUp(); return false; }
      return fail(err.offline ? SIGN_IN_MESSAGES.offline : err.message, err.data?.adminPasswordRequired && proof ? proof.input : (err.data?.code === 'invalid-username' ? uname.input : name.input));
    }
    created = true;
    all.forEach(i => { i.disabled = true; });
    setChildren(slot1, message('info', `Account created for ${name.input.value.trim()}. You are signed in.`));
    return true;
  }
  async function finish(withJamf) {
    if (!(await createOwner())) return;
    const status = await loadStatus().catch(() => null);
    if (!withJamf || !jamfGiven() || (status && status.configured)) return onDone();
    say(slot2, '');
    try {
      await api.put('/api/admin/config', { baseUrl: url.input.value.trim(), clientId: cid.input.value.trim(), clientSecret: sec.input.value }, { quiet: true });
    } catch (err) {
      say(slot2, err.message);
      jamfNote.textContent = 'Not connected yet. Correct the details and finish, or skip and add them later.';
      url.input.focus();
      return;
    }
    await loadStatus().catch(() => null);
    onDone();
  }
  const skipBtn = h('button', { type: 'button', class: 'btn', onclick: e => busy(e.currentTarget, 'Working…', () => finish(false)) }, 'Skip Jamf for now');
  const finishBtn = h('button', { type: 'submit', class: 'btn btn-primary' }, 'Finish setup');

  const blocked = st.setupBlocked
    ? message('error', 'The account file could not be read and was set aside, so setup is switched off. Restore users.json in the data folder, or remove the users.json.corrupt-* copy to start again.')
    : null;
  setChildren(root, h('div', { class: 'auth auth-top' }, h('div', { class: 'auth-logo' }, logo(34)),
    h('main', { class: 'setup' },
      h('div', { style: 'text-align: center' }, h('h1', { class: 'h1' }, 'Set up MDMLens'),
        h('div', { class: 'sub', style: 'margin-top: 4px' }, 'Two steps. This page is only available until the first administrator exists.')),
      blocked || h('form', { class: 'setup-form', novalidate: true, onsubmit: e => { e.preventDefault(); busy(finishBtn, 'Working…', () => finish(true)); } },
        step1, step2, h('div', { class: 'setup-actions' }, skipBtn, finishBtn)))));
  document.title = 'Set up MDMLens';
  if (!blocked) name.input.focus();
}

/** The server did not answer at start-up. */
export function showUnreachable(root, { onRetry }) {
  setChildren(root, page(h('main', { class: 'card auth-card', style: '--auth-w: 400px' },
    h('h1', { class: 'h1' }, 'Sign in'),
    message('error', SIGN_IN_MESSAGES.offline),
    h('button', { type: 'button', class: 'btn btn-primary btn-touch', onclick: e => busy(e.currentTarget, 'Trying…', onRetry) }, 'Try again'))));
}
/** Forget the remembered temporary password (sign-out). */
export function forgetTypedPassword() { typedPassword = null; }
