/* JSON calls to the MDMLens server.

     const data = await api.get('/api/computers');
     await api.post('/api/admin/alerts', { id, action });
     await api.put(url, body);  await api.del(url, body);

   A call that fails throws an ApiError:
     err.status            HTTP status (0 = the server could not be reached)
     err.message           the server's own message, written for people: show it as it is
     err.data              the whole JSON answer
     err.offline           true when the server could not be reached
     err.signInRequired    401: the session is over (the app is already on its way to sign-in)
     err.mustChangePassword / err.mustSetUpTwoStep / err.forbidden / err.notConfigured   as sent by the server

   Session endings are handled here for every call: pages never need to. */

export class ApiError extends Error {
  constructor(message, status, data) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.data = data || {};
    this.offline = status === 0;
    this.signInRequired = this.data.signInRequired === true;
    this.mustChangePassword = this.data.mustChangePassword === true;
    this.mustSetUpTwoStep = this.data.mustSetUpTwoStep === true;
    this.forbidden = this.data.forbidden === true;
    this.notConfigured = this.data.notConfigured === true;
  }
}

export const OFFLINE_MESSAGE = 'MDMLens cannot reach its server. Check your connection and try again in a few minutes.';

let onSessionEnded = () => {};
let onMustChangePassword = () => {};
/** app.js hooks the two moments every page shares. */
export function setAuthHandlers({ sessionEnded, mustChangePassword }) {
  onSessionEnded = sessionEnded || onSessionEnded;
  onMustChangePassword = mustChangePassword || onMustChangePassword;
}

/** opts.quiet: don't run the shared handlers (the sign-in screens use this).
    opts.signal: an AbortSignal. opts.raw: answer with the Response (downloads).
    opts.background: the page's own check, not something the person did, so it
    doesn't keep the session from ending after a time without activity. */
async function request(method, url, body, opts = {}) {
  const init = { method, headers: { Accept: 'application/json' }, credentials: 'same-origin', signal: opts.signal };
  if (opts.background) init.headers['X-MDMLens-Background'] = '1';
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  let res;
  try { res = await fetch(url, init); } catch (err) {
    if (err && err.name === 'AbortError') throw err;
    throw new ApiError(OFFLINE_MESSAGE, 0, {});
  }
  if (opts.raw && res.ok) return res;
  let data = null;
  try { data = await res.json(); } catch { /* not JSON */ }
  if (res.ok) return data;
  const err = new ApiError((data && data.error) || `The server answered with an error (${res.status}).`, res.status, data);
  if (!opts.quiet) {
    if (err.status === 401 && err.signInRequired) onSessionEnded(err);
    else if (err.status === 403 && (err.mustChangePassword || err.mustSetUpTwoStep)) onMustChangePassword(err);     // either way app.js reads the status and shows the right step
  }
  throw err;
}

export const api = {
  get: (url, opts) => request('GET', url, undefined, opts),
  post: (url, body = {}, opts) => request('POST', url, body, opts),
  put: (url, body = {}, opts) => request('PUT', url, body, opts),
  del: (url, body, opts) => request('DELETE', url, body, opts),
};
export default api;
