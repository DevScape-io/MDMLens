'use strict';
// Tests for notifications: the settings and the messages (lib/notifications.js)
// and, end to end, the real server.js sending to stand-ins that live in this
// file — a small SMTP server that keeps what it is handed, and an HTTPS
// webhook receiver with a certificate made for the run. No real email is sent
// and no real webhook is called.
//
//   node --test test/notifications.test.js
//
// Needs the openssl command for the receiver's certificate. Scratch files go
// under os.tmpdir(); set TMPDIR to put them somewhere else.

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const N = require(path.join(ROOT, 'lib', 'notifications.js'));

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mdmlens-notify-test-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, what, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end;) {
    const v = await fn();
    if (v) return v;
    await sleep(25);
  }
  throw new Error(`timed out waiting for ${what}`);
}

// ── Stand-in mail server ─────────────────────────────────────────────────────
// Speaks enough SMTP for one message per connection or several: EHLO, AUTH
// PLAIN / LOGIN, MAIL, RCPT, DATA, RSET, NOOP, QUIT. Keeps every message in
// `messages` ({ from, to: [], data, auth: { user, pass } | null }).
function startSmtpSink({ port = 0 } = {}) {
  const sink = { messages: [], rejectAuth: false, rejectRcpt: false };
  const server = net.createServer(socket => {
    let buf = '', inData = false, msg = null, auth = null, wait = null;
    const say = line => socket.write(`${line}\r\n`);
    const fresh = () => { msg = { from: '', to: [], data: '', auth }; };
    const login = (user, pass) => {
      if (sink.rejectAuth) return say('535 5.7.8 Authentication credentials invalid');
      auth = { user, pass };
      return say('235 2.7.0 Authentication successful');
    };
    fresh();
    say('220 sink.test ESMTP');
    socket.setEncoding('utf8');
    socket.on('error', () => {});
    socket.on('data', chunk => {
      buf += chunk;
      for (;;) {
        if (inData) {
          const end = buf.indexOf('\r\n.\r\n');
          if (end < 0) return;
          msg.data = buf.slice(0, end);
          msg.auth = auth;
          buf = buf.slice(end + 5);
          inData = false;
          sink.messages.push(msg);
          fresh();
          say('250 2.0.0 Kept');
          continue;
        }
        const nl = buf.indexOf('\r\n');
        if (nl < 0) return;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 2);
        if (wait) { const next = wait; wait = null; next(line); continue; }
        const verb = line.split(' ')[0].toUpperCase();
        if (verb === 'EHLO' || verb === 'HELO') { socket.write('250-sink.test\r\n250-AUTH PLAIN LOGIN\r\n250 SIZE 30000000\r\n'); }
        else if (verb === 'AUTH') {
          const [, kind, first] = line.split(' ');
          const plain = b64 => { const [, user, pass] = Buffer.from(b64, 'base64').toString().split('\0'); login(user, pass); };
          if (kind.toUpperCase() === 'PLAIN') { if (first) plain(first); else { say('334 '); wait = plain; } }
          else {
            say('334 VXNlcm5hbWU6');
            wait = u => { say('334 UGFzc3dvcmQ6'); wait = p => login(Buffer.from(u, 'base64').toString(), Buffer.from(p, 'base64').toString()); };
          }
        } else if (verb === 'MAIL') { msg.from = (/<([^>]*)>/.exec(line) || [])[1] || ''; say('250 2.1.0 Ok'); }
        else if (verb === 'RCPT') {
          if (sink.rejectRcpt) say('550 5.1.1 No such user here');
          else { msg.to.push((/<([^>]*)>/.exec(line) || [])[1] || ''); say('250 2.1.5 Ok'); }
        } else if (verb === 'DATA') { inData = true; say('354 End data with <CR><LF>.<CR><LF>'); }
        else if (verb === 'RSET' || verb === 'NOOP') { if (verb === 'RSET') fresh(); say('250 Ok'); }
        else if (verb === 'QUIT') { say('221 Bye'); socket.end(); }
        else say('502 5.5.2 Command not recognized');
      }
    });
  });
  sink.stop = () => new Promise(resolve => { server.close(resolve); });
  return new Promise(resolve => server.listen(port, '127.0.0.1', () => { sink.port = server.address().port; resolve(sink); }));
}
// The readable part of a kept message: headers unfolded, quoted-printable and base64 text decoded.
function readMail(m) {
  const [head, ...rest] = m.data.split('\r\n\r\n');
  const headers = {};
  for (const line of head.replace(/\r\n[ \t]+/g, ' ').split('\r\n')) {
    const i = line.indexOf(':');
    if (i > 0) headers[line.slice(0, i).toLowerCase()] = line.slice(i + 1).trim();
  }
  const qp = s => Buffer.from(s.replace(/=\r\n/g, '').replace(/=([0-9A-F]{2})/g, (_, x) => String.fromCharCode(parseInt(x, 16))), 'latin1').toString('utf8');
  const decodeWord = s => s.replace(/=\?UTF-8\?([QB])\?([^?]*)\?=/gi, (_, kind, body) => (kind.toUpperCase() === 'B' ? Buffer.from(body, 'base64').toString('utf8') : qp(body.replace(/_/g, ' '))));
  const raw = rest.join('\r\n\r\n');
  return { headers, subject: decodeWord(headers.subject || '').replace(/\?= =\?/g, ''), raw, text: qp(raw).replace(/\r\n/g, '\n') };
}

// ── Stand-in webhook receiver (HTTPS, its own certificate) ───────────────────
const certDir = path.join(scratch, 'cert');
fs.mkdirSync(certDir);
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=localhost',
  '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1', '-keyout', path.join(certDir, 'key.pem'), '-out', path.join(certDir, 'cert.pem')], { stdio: 'ignore' });
const CERT_FILE = path.join(certDir, 'cert.pem');
function startWebhook({ port = 0 } = {}) {
  const hook = { posts: [], status: 200, answer: 'ok' };
  const server = https.createServer({ key: fs.readFileSync(path.join(certDir, 'key.pem')), cert: fs.readFileSync(CERT_FILE) }, (req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString();
      let json = null;
      try { json = JSON.parse(text); } catch { /* kept as text */ }
      hook.posts.push({ method: req.method, url: req.url, type: req.headers['content-type'], json, text });
      res.writeHead(hook.status, { 'Content-Type': 'text/plain' });
      res.end(hook.answer);
    });
  });
  hook.stop = () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); });
  return new Promise(resolve => server.listen(port, '127.0.0.1', () => { hook.port = server.address().port; hook.url = `https://127.0.0.1:${hook.port}/services/T000/B000/secret-token`; resolve(hook); }));
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

// ── The server under test ────────────────────────────────────────────────────
const OWNER_PW = 'owner-plum-kettle-41';
let dirCount = 0;
function newDataDir(config = {}) {
  const dir = path.join(scratch, `data-${++dirCount}`);
  fs.mkdirSync(path.join(dir, 'cache'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ display: { orgName: 'Example Org' }, ...config }));
  return dir;
}
async function startServer(dataDir, env = {}) {
  const port = await freePort();
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    // The stand-in webhook receiver is on this machine, which is otherwise refused.
    env: { PATH: process.env.PATH, TMPDIR: os.tmpdir(), PASSWORD_HASH_COST: '10', TZ: 'UTC', PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dataDir, NODE_EXTRA_CA_CERTS: CERT_FILE, WEBHOOK_ALLOW_PRIVATE: 'true', APPLE_SECURITY_FEED: 'off', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const server = { port, dataDir, output: '', child };
  child.stdout.on('data', d => { server.output += d; });
  child.stderr.on('data', d => { server.output += d; });
  server.stop = () => new Promise(resolve => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once('exit', resolve);
    child.kill();
  });
  server.config = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8'));
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw new Error(`server exited early:\n${server.output}`);
    try { await request(server, {}, 'GET', '/api/status'); return server; } catch { await sleep(50); }
  }
  await server.stop();
  throw new Error(`server did not start:\n${server.output}`);
}
function request(server, who, method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const headers = {};
    if (payload !== null) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(payload); }
    if (who.cookies?.size) headers.Cookie = [...who.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    const req = http.request({ host: '127.0.0.1', port: server.port, method, path: urlPath, headers }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        for (const line of res.headers['set-cookie'] || []) {
          const [pair] = line.split(';');
          const i = pair.indexOf('=');
          who.cookies ||= new Map();
          if (!pair.slice(i + 1) || /Max-Age=0\b/.test(line)) who.cookies.delete(pair.slice(0, i)); else who.cookies.set(pair.slice(0, i), pair.slice(i + 1));
        }
        let json = null;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}
const logLines = server => {
  try { return fs.readFileSync(path.join(server.dataDir, 'access-log.jsonl'), 'utf8').split('\n').filter(Boolean).map(x => JSON.parse(x)); } catch { return []; }
};
// The owner of the data folder, signed in: the first owner is made on first use.
async function adminOf(server) {
  const who = { cookies: new Map() };
  const made = await request(server, who, 'POST', '/api/auth/setup', { username: 'owner', name: 'Olive Owner', password: OWNER_PW });
  if (made.status === 409) assert.equal((await request(server, who, 'POST', '/api/auth/login', { username: 'owner', password: OWNER_PW })).status, 200);
  else assert.equal(made.status, 200, made.text);
  return who;
}
// A fresh data folder: the first owner, plus an account per extra role.
async function accountsOf(server, roles = []) {
  const owner = { cookies: new Map() }, out = { owner };
  const setup = await request(server, owner, 'POST', '/api/auth/setup', { username: 'owner', name: 'Olive Owner', password: OWNER_PW });
  assert.equal(setup.status, 200, setup.text);
  for (const role of roles) {
    const made = await request(server, owner, 'POST', '/api/admin/users', { username: role, name: `${role} person`, role });
    assert.equal(made.status, 200, made.text);
    const who = { cookies: new Map() };
    assert.equal((await request(server, who, 'POST', '/api/auth/login', { username: role, password: made.json.temporaryPassword })).status, 200);
    assert.equal((await request(server, who, 'POST', '/api/auth/password', { current: made.json.temporaryPassword, password: `${role}-plum-kettle-41` })).status, 200);
    out[role] = who;
  }
  return out;
}

// ── The settings ─────────────────────────────────────────────────────────────
describe('notification settings', () => {
  const blank = N.readSettings(undefined);
  const smtp = { host: 'smtp.example.org', port: '', security: 'starttls', username: 'mdmlens', password: 'hunter2-secret', from: 'MDMLens <mdmlens@example.org>' };

  test('nothing saved: every field is present, nothing can send, the time zone is the server\'s', () => {
    assert.equal(blank.smtp.host, '');
    assert.equal(blank.webhook.url, '');
    assert.deepEqual(blank.schedules, []);
    assert.equal(blank.timeZone, N.serverTimeZone());
    assert.equal(N.emailReady(blank), false);
    assert.equal(N.webhookReady(blank), false);
    assert.equal(N.noticesOn(blank), false);
  });

  test('the mail server: usual port per kind of security, password kept only for the same server and user', () => {
    const saved = N.readSettings(N.applyPatch(blank, { smtp }));
    assert.deepEqual(saved.smtp, { host: 'smtp.example.org', port: 587, security: 'starttls', username: 'mdmlens', password: 'hunter2-secret', from: 'MDMLens <mdmlens@example.org>' });
    assert.equal(N.readSettings(N.applyPatch(saved, { smtp: { ...smtp, security: 'tls', password: '' } })).smtp.port, 465);
    assert.equal(N.readSettings(N.applyPatch(saved, { smtp: { ...smtp, port: 2525, password: '' } })).smtp.password, 'hunter2-secret');
    assert.equal(N.readSettings(N.applyPatch(saved, { smtp: { ...smtp, host: 'other.example.org', password: '' } })).smtp.password, '');
    assert.equal(N.readSettings(N.applyPatch(saved, { smtp: { ...smtp, username: 'someone-else', password: '' } })).smtp.password, '');
    assert.equal(N.readSettings(N.applyPatch(saved, { smtp: { ...smtp, username: '', password: 'ignored' } })).smtp.password, '');
    assert.equal(N.readSettings(N.applyPatch(saved, { smtp: { host: '' } })).smtp.host, '');
    assert.deepEqual(N.readSettings(N.applyPatch(saved, { dashboardUrl: 'https://mdmlens.example.org/' })).smtp, saved.smtp);
  });

  test('mistakes are refused in words', () => {
    const refuses = (patch, re) => assert.throws(() => N.applyPatch(blank, patch), err => err.userError === true && re.test(err.message));
    refuses({ smtp: { ...smtp, host: 'https://smtp.example.org' } }, /host name/);
    refuses({ smtp: { ...smtp, port: 70000 } }, /port/);
    refuses({ smtp: { ...smtp, security: 'ssl3' } }, /secured/);
    refuses({ smtp: { ...smtp, from: 'not an address' } }, /From address/);
    refuses({ smtp: { ...smtp, from: 'a@example.org\r\nBcc: x@example.org' } }, /From address/);
    refuses({ webhook: { url: 'http://hooks.example.org/x' } }, /https:\/\//);
    refuses({ webhook: { url: 'javascript:alert(1)' } }, /https:\/\//);
    refuses({ webhook: { format: 'carrier-pigeon' } }, /format/);
    refuses({ timeZone: 'Mars/Olympus' }, /time zone/);
    refuses({ dashboardUrl: 'mdmlens' }, /web address/);
    refuses({ dashboardUrl: 'https://user:pw@mdmlens.example.org' }, /web address/);
  });

  test('time zone and dashboard address: tidied, and blank goes back to the default', () => {
    const a = N.readSettings(N.applyPatch(blank, { timeZone: 'America/Chicago', dashboardUrl: 'https://mdmlens.example.org/' }));
    assert.equal(a.timeZone, 'America/Chicago');
    assert.equal(a.dashboardUrl, 'https://mdmlens.example.org');
    const b = N.readSettings(N.applyPatch(a, { timeZone: '', dashboardUrl: '' }));
    assert.equal(b.timeZone, N.serverTimeZone());
    assert.equal(b.dashboardUrl, '');
  });

  test('what a page is given holds no password and only the host of the webhook', () => {
    const saved = N.readSettings(N.applyPatch(blank, { smtp, webhook: { url: 'https://hooks.example.org/services/T0/B0/very-secret', format: 'teams' } }));
    const shown = N.publicSettings(saved), text = JSON.stringify(shown);
    assert.deepEqual(shown.smtp, { host: 'smtp.example.org', port: 587, security: 'starttls', username: 'mdmlens', hasPassword: true, from: 'MDMLens <mdmlens@example.org>' });
    assert.deepEqual(shown.webhook, { saved: true, host: 'hooks.example.org', format: 'teams' });
    assert.ok(!text.includes('hunter2') && !text.includes('very-secret'));
    // Changing only the format keeps the address; a blank address removes it.
    assert.equal(N.readSettings(N.applyPatch(saved, { webhook: { format: 'slack' } })).webhook.url, 'https://hooks.example.org/services/T0/B0/very-secret');
    assert.equal(N.readSettings(N.applyPatch(saved, { webhook: { url: '' } })).webhook.url, '');
  });

  test('the test message in both webhook formats', () => {
    const m = N.testMessage('Example Org', 'https://mdmlens.example.org');
    assert.deepEqual(Object.keys(m.slack), ['text']);
    assert.match(m.slack.text, /Example Org · MDMLens/);
    assert.match(m.slack.text, /<https:\/\/mdmlens\.example\.org\|Open the dashboard>/);
    const card = m.teams.attachments[0];
    assert.equal(m.teams.type, 'message');
    assert.equal(card.contentType, 'application/vnd.microsoft.card.adaptive');
    assert.equal(card.content.type, 'AdaptiveCard');
    assert.equal(card.content.body[0].text, 'Example Org · MDMLens');
    assert.deepEqual(card.content.actions, [{ type: 'Action.OpenUrl', title: 'Open the dashboard', url: 'https://mdmlens.example.org' }]);
    assert.equal(N.testMessage('Example Org', '').teams.attachments[0].content.actions, undefined);
    assert.ok(!N.testMessage('Example Org', '').slack.text.includes('http'));
  });
});

// ── End to end: saving and testing delivery ──────────────────────────────────
describe('delivery settings and test messages', () => {
  let server, sink, hook, admin;
  before(async () => {
    [sink, hook] = await Promise.all([startSmtpSink(), startWebhook()]);
    server = await startServer(newDataDir());
    admin = await adminOf(server);
  });
  after(async () => { await server.stop(); await sink.stop(); await hook.stop(); });
  const call = (who, ...args) => request(server, who, ...args);
  const smtp = () => ({ host: '127.0.0.1', port: sink.port, security: 'none', username: 'mdmlens', password: 'sink-password-1', from: 'MDMLens <mdmlens@example.org>' });

  test('signed out nothing can be read, changed or sent', async () => {
    for (const [method, url, body] of [['GET', '/api/admin/notifications'], ['PUT', '/api/admin/notifications', { timeZone: 'UTC' }],
      ['POST', '/api/admin/notifications/test-email', { to: 'a@example.org' }], ['POST', '/api/admin/notifications/test-webhook', {}]]) {
      assert.equal((await call({}, method, url, body)).status, 401, `${method} ${url}`);
    }
  });

  test('nothing is set up at first, and a test says so in words without sending', async () => {
    const view = (await call(admin, 'GET', '/api/admin/notifications')).json;
    assert.equal(view.smtp.host, '');
    assert.equal(view.webhook.saved, false);
    const mail = await call(admin, 'POST', '/api/admin/notifications/test-email', { to: 'a@example.org' });
    assert.equal(mail.status, 400);
    assert.match(mail.json.error, /Email is not set up yet/);
    const post = await call(admin, 'POST', '/api/admin/notifications/test-webhook', {});
    assert.equal(post.status, 400);
    assert.match(post.json.error, /No webhook address is saved/);
    assert.equal(sink.messages.length + hook.posts.length, 0);
  });

  test('saving: the password and the webhook address are stored like the Jamf secret and never sent back', async () => {
    const saved = await call(admin, 'PUT', '/api/admin/notifications', { smtp: smtp(), webhook: { url: hook.url, format: 'slack' }, dashboardUrl: 'https://mdmlens.example.org/', timeZone: 'Europe/London' });
    assert.equal(saved.status, 200, saved.text);
    for (const answer of [saved, await call(admin, 'GET', '/api/admin/notifications')]) {
      assert.ok(!answer.text.includes('sink-password-1') && !answer.text.includes('secret-token'), 'no secret in the answer');
      assert.deepEqual(answer.json.smtp, { host: '127.0.0.1', port: sink.port, security: 'none', username: 'mdmlens', hasPassword: true, from: 'MDMLens <mdmlens@example.org>' });
      assert.deepEqual(answer.json.webhook, { saved: true, host: `127.0.0.1:${hook.port}`, format: 'slack' });
      assert.equal(answer.json.dashboardUrl, 'https://mdmlens.example.org');
      assert.equal(answer.json.timeZone, 'Europe/London');
      assert.equal(answer.json.serverTimeZone, 'UTC');
    }
    assert.equal(server.config().notify.smtp.password, 'sink-password-1');
    assert.equal(server.config().notify.webhook.url, hook.url);
    assert.equal(fs.statSync(path.join(server.dataDir, 'config.json')).mode & 0o777, 0o600);
    // Saving again with the password left blank keeps it.
    assert.equal((await call(admin, 'PUT', '/api/admin/notifications', { smtp: { ...smtp(), password: '' } })).status, 200);
    assert.equal(server.config().notify.smtp.password, 'sink-password-1');
    const bad = await call(admin, 'PUT', '/api/admin/notifications', { webhook: { url: 'http://insecure.example.org/hook' } });
    assert.equal(bad.status, 400);
    assert.match(bad.json.error, /must start with https:\/\//);
    assert.equal(server.config().notify.webhook.url, hook.url);
  });

  test('a test email arrives at the mail server, signed in with the saved username and password', async () => {
    const sent = await call(admin, 'POST', '/api/admin/notifications/test-email', { to: 'pat@example.org' });
    assert.deepEqual(sent.json, { success: true, to: 'pat@example.org' });
    assert.equal(sink.messages.length, 1);
    const m = sink.messages[0], mail = readMail(m);
    assert.deepEqual(m.auth, { user: 'mdmlens', pass: 'sink-password-1' });
    assert.equal(m.from, 'mdmlens@example.org');
    assert.deepEqual(m.to, ['pat@example.org']);
    assert.equal(mail.subject, 'Example Org: MDMLens test email');
    assert.equal(mail.headers.from, 'MDMLens <mdmlens@example.org>');
    assert.match(mail.text, /This is a test email from MDMLens/);
    assert.match(mail.text, /https:\/\/mdmlens\.example\.org/);
    assert.match(server.output, /\[notify\] Test email sent to pat@example\.org/);
  });

  test('a test email that cannot be sent answers with the reason in plain words', async () => {
    const bad = await call(admin, 'POST', '/api/admin/notifications/test-email', { to: 'not-an-address' });
    assert.equal(bad.status, 400);
    assert.match(bad.json.error, /is not an email address/);
    sink.rejectAuth = true;
    const auth = await call(admin, 'POST', '/api/admin/notifications/test-email', { to: 'pat@example.org' });
    sink.rejectAuth = false;
    assert.equal(auth.status, 502);
    assert.match(auth.json.error, /^The mail server did not accept the username and password/);
    sink.rejectRcpt = true;
    const rcpt = await call(admin, 'POST', '/api/admin/notifications/test-email', { to: 'pat@example.org' });
    sink.rejectRcpt = false;
    assert.equal(rcpt.status, 502);
    assert.match(rcpt.json.error, /refused the From address or a recipient/);
    const closed = await freePort();
    assert.equal((await call(admin, 'PUT', '/api/admin/notifications', { smtp: { ...smtp(), port: closed } })).status, 200);
    const down = await call(admin, 'POST', '/api/admin/notifications/test-email', { to: 'pat@example.org' });
    assert.equal(down.status, 502);
    assert.match(down.json.error, new RegExp(`^Nothing answered at 127\\.0\\.0\\.1 on port ${closed}\\. Check the server name and port`));
    assert.equal(sink.messages.length, 1, 'nothing more was delivered');
    assert.equal((await call(admin, 'PUT', '/api/admin/notifications', { smtp: { ...smtp(), password: '' } })).status, 200);
  });

  test('a test message reaches the webhook in the chosen format, and an error answer is reported', async () => {
    assert.deepEqual((await call(admin, 'POST', '/api/admin/notifications/test-webhook', {})).json, { success: true });
    assert.equal(hook.posts.length, 1);
    assert.equal(hook.posts[0].method, 'POST');
    assert.equal(hook.posts[0].url, '/services/T000/B000/secret-token');
    assert.equal(hook.posts[0].type, 'application/json');
    assert.deepEqual(Object.keys(hook.posts[0].json), ['text']);
    assert.match(hook.posts[0].json.text, /This is a test message from MDMLens/);

    assert.equal((await call(admin, 'PUT', '/api/admin/notifications', { webhook: { format: 'teams' } })).status, 200);
    hook.status = 202;                                  // what a Teams workflow answers
    assert.equal((await call(admin, 'POST', '/api/admin/notifications/test-webhook', {})).status, 200);
    assert.equal(hook.posts[1].json.attachments[0].content.type, 'AdaptiveCard');

    hook.status = 404; hook.answer = 'no_service';
    const gone = await call(admin, 'POST', '/api/admin/notifications/test-webhook', {});
    hook.status = 200; hook.answer = 'ok';
    assert.equal(gone.status, 502);
    assert.equal(gone.json.error, 'The webhook answered with an error (HTTP 404: no_service). Check the address and the format.');
    assert.ok(!gone.text.includes('secret-token'));

    assert.equal((await call(admin, 'PUT', '/api/admin/notifications', { webhook: { url: '' } })).status, 200);
    assert.equal((await call(admin, 'GET', '/api/admin/notifications')).json.webhook.saved, false);
    assert.equal((await call(admin, 'POST', '/api/admin/notifications/test-webhook', {})).status, 400);
    assert.equal(hook.posts.length, 3);
  });

  test('a certificate the server does not trust is reported, not ignored', async () => {
    const other = await startServer(newDataDir(), { NODE_EXTRA_CA_CERTS: '' });
    try {
      const who = await adminOf(other), before = hook.posts.length;
      assert.equal((await request(other, who, 'PUT', '/api/admin/notifications', { webhook: { url: hook.url } })).status, 200);
      const answer = await request(other, who, 'POST', '/api/admin/notifications/test-webhook', {});
      assert.equal(answer.status, 502);
      assert.match(answer.json.error, /^The webhook could not be reached \(.*(certificate|self.signed)/i);
      assert.equal(hook.posts.length, before);
    } finally { await other.stop(); }
  });
});

describe('delivery settings, by role', () => {
  let server, sink, who;
  before(async () => {
    sink = await startSmtpSink();
    server = await startServer(newDataDir());
    who = await accountsOf(server, ['admin', 'auditor', 'viewer']);
  });
  after(async () => { await server.stop(); await sink.stop(); });
  const call = (w, ...args) => request(server, w, ...args);

  test('only an owner changes or tests; administrators and auditors read; viewers get nothing', async () => {
    const smtp = { host: '127.0.0.1', port: sink.port, security: 'none', username: '', password: '', from: 'mdmlens@example.org' };
    assert.equal((await call(who.owner, 'PUT', '/api/admin/notifications', { smtp })).status, 200);
    for (const role of ['admin', 'auditor']) {
      const read = await call(who[role], 'GET', '/api/admin/notifications');
      assert.equal(read.status, 200, role);
      assert.equal(read.json.smtp.host, '127.0.0.1');
      for (const [method, url, body] of [['PUT', '/api/admin/notifications', { timeZone: 'UTC' }], ['POST', '/api/admin/notifications/test-email', { to: 'a@example.org' }], ['POST', '/api/admin/notifications/test-webhook', {}]]) {
        const refused = await call(who[role], method, url, body);
        assert.equal(refused.status, 403, `${role} ${method} ${url}`);
        assert.equal(refused.json.forbidden, true);
      }
    }
    assert.equal((await call(who.viewer, 'GET', '/api/admin/notifications')).status, 403);
    assert.equal((await call({}, 'GET', '/api/admin/notifications')).status, 401);
    assert.equal(sink.messages.length, 0);
  });

  test('a site-limited administrator reads only the scheduled reports for their sites', async () => {
    const add = async site => {
      const r = await call(who.owner, 'POST', '/api/admin/notifications/schedules', { type: 'computers', variant: 'overview', site, every: 'weekly', weekday: 1, time: '07:00', recipients: [`site-${site}@example.org`], enabled: true });
      assert.equal(r.status, 200, r.text);
    };
    for (const site of ['all', '1', '2']) await add(site);
    const made = await call(who.owner, 'POST', '/api/admin/users', { username: 'northadm', name: 'North Admin', role: 'admin', sites: ['1'] });
    const north = { cookies: new Map() };
    await call(north, 'POST', '/api/auth/login', { username: 'northadm', password: made.json.temporaryPassword });
    assert.equal((await call(north, 'POST', '/api/auth/password', { current: made.json.temporaryPassword, password: 'northadm-plum-kettle-41' })).status, 200);
    const sitesOf = async w => (await call(w, 'GET', '/api/admin/notifications')).json.schedules.map(x => x.site).sort();
    assert.deepEqual(await sitesOf(north), ['1']);
    assert.deepEqual(await sitesOf(who.admin), ['1', '2', 'all']);
    assert.deepEqual(await sitesOf(who.owner), ['1', '2', 'all']);
    for (const x of (await call(who.owner, 'GET', '/api/admin/notifications')).json.schedules) {
      assert.equal((await call(who.owner, 'DELETE', `/api/admin/notifications/schedules/${x.id}`)).status, 200);
    }
  });

  test('saves, test sends and failures are written to the access history; no password in it', async () => {
    assert.equal((await call(who.owner, 'PUT', '/api/admin/notifications', { smtp: { host: '127.0.0.1', port: sink.port, security: 'none', username: 'mdmlens', password: 'history-secret-9', from: 'mdmlens@example.org' }, timeZone: 'America/Chicago' })).status, 200);
    assert.equal((await call(who.owner, 'POST', '/api/admin/notifications/test-email', { to: 'pat@example.org' })).status, 200);
    sink.rejectAuth = true;
    assert.equal((await call(who.owner, 'POST', '/api/admin/notifications/test-email', { to: 'pat@example.org' })).status, 502);
    sink.rejectAuth = false;
    const mine = logLines(server).filter(e => e.user === 'owner').map(e => `${e.type}: ${e.what}`);
    assert.ok(mine.includes(`changed: Changed notification settings: mail server to 127.0.0.1:${sink.port} (not encrypted, user mdmlens, from mdmlens@example.org); time zone to America/Chicago`), mine.join('\n'));
    assert.ok(mine.includes('changed: Sent a test email to pat@example.org'));
    assert.ok(mine.some(x => x.startsWith('changed: A test email could not be sent: The mail server did not accept the username and password')));
    assert.ok(logLines(server).some(e => e.user === 'auditor' && e.type === 'denied'));
    assert.ok(!fs.readFileSync(path.join(server.dataDir, 'access-log.jsonl'), 'utf8').includes('history-secret-9'));
    assert.ok(!server.output.includes('history-secret-9'));
  });
});

// ── Scheduled reports: when one is due ───────────────────────────────────────
const at = iso => Date.parse(iso);
const iso = ms => new Date(ms).toISOString().replace(':00.000Z', 'Z');
const weekly = (weekday, time, more = {}) => ({ id: 'w', every: 'weekly', weekday, monthDay: 1, time, enabled: true, ...more });
const monthly = (monthDay, time, more = {}) => ({ id: 'm', every: 'monthly', weekday: 1, monthDay, time, enabled: true, ...more });
const HOUR = 3600000, DAY = 24 * HOUR;

describe('schedule times', () => {
  test('weekly: the last and the next due moment around now', () => {
    const now = at('2026-11-25T12:00:00Z');                       // a Wednesday
    assert.equal(iso(N.lastDue(weekly(1, '07:00'), now, 'UTC')), '2026-11-23T07:00Z');
    assert.equal(iso(N.nextDue(weekly(1, '07:00'), now, 'UTC')), '2026-11-30T07:00Z');
    assert.equal(iso(N.lastDue(weekly(3, '07:00'), now, 'UTC')), '2026-11-25T07:00Z');
    assert.equal(iso(N.lastDue(weekly(3, '18:30'), now, 'UTC')), '2026-11-18T18:30Z');
    assert.equal(iso(N.nextDue(weekly(3, '18:30'), now, 'UTC')), '2026-11-25T18:30Z');
  });

  test('at the due moment itself the schedule is due, and the next one is a week on', () => {
    const due = at('2026-11-23T07:00:00Z');
    assert.equal(N.lastDue(weekly(1, '07:00'), due, 'UTC'), due);
    assert.equal(N.lastDue(weekly(1, '07:00'), due - 1, 'UTC'), due - 7 * DAY);
    assert.equal(N.nextDue(weekly(1, '07:00'), due, 'UTC'), due + 7 * DAY);
  });

  test('the time of day is in the chosen time zone, winter and summer', () => {
    assert.equal(iso(N.nextDue(weekly(1, '07:00'), at('2026-11-25T12:00:00Z'), 'America/Chicago')), '2026-11-30T13:00Z');
    assert.equal(iso(N.nextDue(weekly(1, '07:00'), at('2026-07-01T12:00:00Z'), 'America/Chicago')), '2026-07-06T12:00Z');
    assert.equal(iso(N.nextDue(weekly(1, '07:00'), at('2026-11-25T12:00:00Z'), 'Asia/Kolkata')), '2026-11-30T01:30Z');
    assert.equal(iso(N.nextDue(weekly(1, '07:00'), at('2026-11-25T12:00:00Z'), 'Europe/London')), '2026-11-30T07:00Z');
  });

  test('the day is the day in the time zone, not the day in UTC', () => {
    // Monday 07:00 in Auckland is still Sunday evening in UTC.
    assert.equal(iso(N.nextDue(weekly(1, '07:00'), at('2026-11-25T12:00:00Z'), 'Pacific/Auckland')), '2026-11-29T18:00Z');
    // Friday 22:00 in Los Angeles is already Saturday in UTC.
    assert.equal(iso(N.lastDue(weekly(5, '22:00'), at('2026-11-25T12:00:00Z'), 'America/Los_Angeles')), '2026-11-21T06:00Z');
    // Day 1 of the month has already begun in Auckland while UTC is on the 31st.
    assert.equal(iso(N.lastDue(monthly(1, '07:00'), at('2027-01-31T23:30:00Z'), 'Pacific/Auckland')), '2027-01-31T18:00Z');
    assert.equal(iso(N.lastDue(monthly(1, '07:00'), at('2027-01-31T23:30:00Z'), 'UTC')), '2027-01-01T07:00Z');
  });

  test('monthly: short months, month ends and the turn of the year', () => {
    assert.equal(iso(N.lastDue(monthly(28, '07:00'), at('2027-03-01T00:00:00Z'), 'UTC')), '2027-02-28T07:00Z');
    assert.equal(iso(N.lastDue(monthly(28, '07:00'), at('2027-02-28T06:59:00Z'), 'UTC')), '2027-01-28T07:00Z');
    assert.equal(iso(N.nextDue(monthly(28, '07:00'), at('2027-02-28T06:59:00Z'), 'UTC')), '2027-02-28T07:00Z');
    assert.equal(iso(N.nextDue(monthly(28, '07:00'), at('2027-02-28T07:00:00Z'), 'UTC')), '2027-03-28T07:00Z');
    assert.equal(iso(N.nextDue(monthly(1, '00:00'), at('2026-12-31T23:59:00Z'), 'UTC')), '2027-01-01T00:00Z');
    assert.equal(iso(N.lastDue(monthly(1, '07:00'), at('2027-01-01T00:10:00Z'), 'UTC')), '2026-12-01T07:00Z');
    assert.equal(iso(N.nextDue(monthly(15, '09:00'), at('2028-02-29T12:00:00Z'), 'UTC')), '2028-03-15T09:00Z');   // a leap day in between
    // Twelve months in a row, one due moment each.
    let t = at('2026-12-31T00:00:00Z');
    const seen = [];
    for (let i = 0; i < 12; i++) { t = N.nextDue(monthly(28, '07:00'), t, 'America/Chicago'); seen.push(new Date(t).toISOString().slice(0, 7)); }
    assert.deepEqual(seen, ['2027-01', '2027-02', '2027-03', '2027-04', '2027-05', '2027-06', '2027-07', '2027-08', '2027-09', '2027-10', '2027-11', '2027-12']);
  });

  test('when the clocks change: an hour that is skipped or happens twice is still one due moment', () => {
    // 02:30 does not exist in New York on 8 March 2026; the report goes within the hour around it.
    const skipped = N.nextDue(weekly(0, '02:30'), at('2026-03-07T12:00:00Z'), 'America/New_York');
    assert.ok(skipped >= at('2026-03-08T06:30:00Z') && skipped <= at('2026-03-08T07:30:00Z'), iso(skipped));
    assert.equal(iso(N.nextDue(weekly(0, '02:30'), skipped, 'America/New_York')), '2026-03-15T06:30Z');
    // 01:30 happens twice on 1 November 2026; one of the two is used and the next is a week later.
    const twice = N.nextDue(weekly(0, '01:30'), at('2026-10-31T12:00:00Z'), 'America/New_York');
    assert.ok([at('2026-11-01T05:30:00Z'), at('2026-11-01T06:30:00Z')].includes(twice), iso(twice));
    assert.equal(iso(N.nextDue(weekly(0, '01:30'), twice + 2 * HOUR, 'America/New_York')), '2026-11-08T06:30Z');
    assert.equal(N.lastDue(weekly(0, '01:30'), twice + 2 * HOUR, 'America/New_York'), twice);
  });

  test('what to do at a tick: send once, never for a time already handled', () => {
    const s = weekly(1, '07:00'), due = at('2026-11-23T07:00:00Z'), made = due - 3 * DAY;
    const d = (now, st) => N.decide(s, st, now, 'UTC');
    assert.deepEqual(d(due - 60000, { handled: made }), { action: 'none' });
    assert.deepEqual(d(due, { handled: made }), { action: 'send', due });
    assert.deepEqual(d(due + 5 * 60000, { handled: made }), { action: 'send', due });
    assert.deepEqual(d(due + 5 * 60000, { handled: due }), { action: 'none' });          // sent, or a restart after it was sent
    assert.deepEqual(d(due + 6 * DAY, { handled: due }), { action: 'none' });
    assert.deepEqual(d(due + 7 * DAY, { handled: due }), { action: 'send', due: due + 7 * DAY });
    assert.deepEqual(N.decide({ ...s, enabled: false }, { handled: made }, due, 'UTC'), { action: 'none' });
  });

  test('a time missed while the server was down: caught up once within 24 hours, skipped after that', () => {
    const s = weekly(1, '07:00'), due = at('2026-11-23T07:00:00Z');
    const longAgo = { handled: due - 21 * DAY };                                        // three due moments were missed
    assert.deepEqual(N.decide(s, longAgo, due + 2 * HOUR, 'UTC'), { action: 'send', due });   // only the latest one
    assert.deepEqual(N.decide(s, longAgo, due + 24 * HOUR, 'UTC'), { action: 'send', due });
    assert.deepEqual(N.decide(s, longAgo, due + 24 * HOUR + 1, 'UTC'), { action: 'skip', due });
    assert.deepEqual(N.decide(s, { handled: due }, due + 25 * HOUR, 'UTC'), { action: 'none' });
  });

  test('a send that failed is tried again after 15 minutes, three attempts in all', () => {
    const s = weekly(1, '07:00'), due = at('2026-11-23T07:00:00Z'), min = 60000;
    const st = (attempts, lastTryAt) => ({ handled: due, pending: { due, attempts, lastTryAt } });
    assert.deepEqual(N.decide(s, st(1, due), due + 14 * min, 'UTC'), { action: 'none' });
    assert.deepEqual(N.decide(s, st(1, due), due + 15 * min, 'UTC'), { action: 'send', due, retry: true });
    assert.deepEqual(N.decide(s, st(2, due + 15 * min), due + 30 * min, 'UTC'), { action: 'send', due, retry: true });
    assert.deepEqual(N.decide(s, st(3, due + 30 * min), due + 2 * HOUR, 'UTC'), { action: 'none' });
    assert.deepEqual(N.decide(s, st(1, due), due + 25 * HOUR, 'UTC'), { action: 'none' });      // too late to be worth sending
  });
});

describe('a schedule as entered', () => {
  const reportTypes = ['computers', 'trends', 'filevault'];
  const good = { type: 'computers', variant: 'detailed', site: '12', days: 30, every: 'weekly', weekday: 5, time: '16:45', recipients: 'a@example.org, b@example.org\nA@example.org', enabled: true };
  test('is tidied: an id, recipients as a list without repeats', () => {
    const s = N.cleanSchedule(good, { reportTypes });
    assert.match(s.id, /^[0-9a-f]{12}$/);
    assert.deepEqual({ ...s, id: '' }, { id: '', type: 'computers', variant: 'detailed', site: '12', days: 30, every: 'weekly', weekday: 5, monthDay: 1, time: '16:45', recipients: ['a@example.org', 'b@example.org'], enabled: true });
    assert.equal(N.cleanSchedule({ ...good, enabled: false }, { reportTypes, existing: { id: 'keepme' } }).id, 'keepme');
    assert.equal(N.whenWords(s), 'every Friday at 16:45');
    assert.equal(N.whenWords(N.cleanSchedule({ ...good, every: 'monthly', monthDay: 28 }, { reportTypes })), 'on day 28 of each month at 16:45');
  });
  test('mistakes are refused in words', () => {
    const refuses = (change, re) => assert.throws(() => N.cleanSchedule({ ...good, ...change }, { reportTypes }), err => err.userError === true && re.test(err.message), JSON.stringify(change));
    refuses({ type: 'weather' }, /which report/);
    refuses({ site: 'north; drop' }, /site/);
    refuses({ every: 'daily' }, /weekly or monthly/);
    refuses({ weekday: 7 }, /day of the week/);
    refuses({ every: 'monthly', monthDay: 29 }, /1 to 28/);
    refuses({ every: 'monthly', monthDay: 0 }, /1 to 28/);
    refuses({ time: '7am' }, /time of day/);
    refuses({ time: '24:00' }, /time of day/);
    refuses({ days: 45 }, /period/);
    refuses({ recipients: [] }, /at least one email address/);
    refuses({ recipients: ['pat@example.org', 'not-an-address'] }, /"not-an-address" is not an email address/);
    refuses({ recipients: ['pat@example.org\r\nBcc: x@example.org'] }, /is not an email address/);
    refuses({ recipients: Array.from({ length: 21 }, (_, i) => `p${i}@example.org`) }, /At most 20/);
  });
});

// ── The notifier with everything outside it stood in ─────────────────────────
// A clock that is moved by hand, a mail function that keeps what it is given,
// and a report maker in place of the builder and the PDF printer.
function rig({ schedules, start, tz = 'UTC', dataDir = fs.mkdtempSync(path.join(scratch, 'rig-')) }) {
  const r = { now: at(start), mails: [], made: [], failMail: null, failReport: null, dataDir, logs: [] };
  const settings = () => N.readSettings({ timeZone: tz, dashboardUrl: 'https://mdmlens.example.org', smtp: { host: 'smtp.example.org', from: 'mdmlens@example.org' }, schedules });
  r.restart = () => {
    r.notifier = N.create({
      dataDir, getSettings: settings, orgName: () => 'Example Org', now: () => r.now,
      log: { log: (...a) => r.logs.push(a.join(' ')), warn: (...a) => r.logs.push(a.join(' ')) },
      makeReport: async s => {
        r.made.push({ id: s.id, state: JSON.parse(fs.readFileSync(path.join(dataDir, 'notifications.json'), 'utf8')) });
        if (r.failReport) throw new Error(r.failReport);
        return { pdf: Buffer.from('%PDF-1.4 stand-in'), filename: 'MDMLens-Computer-Report-Overview-2026-11-23.pdf', name: 'Computer Report', where: 'All sites', asOf: r.now - HOUR };
      },
      sendMail: async (smtp, message) => { if (r.failMail) throw Object.assign(new Error(r.failMail), { code: 'EAUTH' }); r.mails.push({ smtp, ...message }); },
    });
    return r.notifier;
  };
  r.state = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'notifications.json'), 'utf8'));
  r.restart();
  return r;
}
const sched = (more = {}) => ({ id: 'mon7', type: 'computers', variant: 'overview', site: 'all', days: 90, every: 'weekly', weekday: 1, monthDay: 1, time: '07:00', recipients: ['pat@example.org', 'sam@example.org'], enabled: true, ...more });

describe('scheduled reports are sent when due', () => {
  const DUE = '2026-11-23T07:00:00Z';

  test('a new schedule waits for its next time; then one email with the PDF attached', async () => {
    const r = rig({ schedules: [sched()], start: '2026-11-20T10:00:00Z' });
    r.notifier.scheduleSaved('mon7');
    await r.notifier.tick();
    r.now = at(DUE) - 60000;
    await r.notifier.tick();
    assert.equal(r.mails.length, 0);
    r.now = at(DUE) + 20000;
    await r.notifier.tick();
    assert.equal(r.mails.length, 1);
    const m = r.mails[0];
    assert.equal(m.to, 'pat@example.org, sam@example.org');
    assert.equal(m.from, 'mdmlens@example.org');
    assert.equal(m.subject, 'Example Org: Computer Report, Nov 23, 2026');
    assert.deepEqual(m.text.split('\n').slice(0, 4), ['Example Org', 'Computer Report (overview)', 'Site: All sites', 'Date: Monday, November 23, 2026']);
    assert.match(m.text, /MDMLens sends it every Monday at 07:00 \(UTC\)\./);
    assert.match(m.text, /https:\/\/mdmlens\.example\.org$/);
    assert.deepEqual(m.attachments.map(a => [a.filename, a.contentType, a.content.toString()]), [['MDMLens-Computer-Report-Overview-2026-11-23.pdf', 'application/pdf', '%PDF-1.4 stand-in']]);
    const seen = r.notifier.view().schedules.mon7;
    assert.equal(seen.lastSentAt, r.now);
    assert.equal(seen.lastError, null);
    assert.equal(iso(seen.nextAt), '2026-11-30T07:00Z');
    assert.ok(r.logs.some(l => /Scheduled report sent: Computer Report \(overview\), All sites, to 2 recipients/.test(l)));
  });

  test('it is sent once: not again the next minute, and not again after a restart', async () => {
    const r = rig({ schedules: [sched()], start: '2026-11-20T10:00:00Z' });
    r.notifier.scheduleSaved('mon7');
    r.now = at(DUE) + 1000;
    await r.notifier.tick();
    for (let i = 1; i <= 5; i++) { r.now += 60000; await r.notifier.tick(); }
    assert.equal(r.mails.length, 1);
    r.restart();
    r.now += 60000;
    await r.notifier.tick();
    await r.restart().tick();
    assert.equal(r.mails.length, 1);
    r.now = at(DUE) + 7 * DAY;
    await r.notifier.tick();
    assert.equal(r.mails.length, 2);
  });

  test('the time is marked as handled on disk before the send starts, so a crash in the middle cannot send twice', async () => {
    const r = rig({ schedules: [sched()], start: '2026-11-20T10:00:00Z' });
    r.notifier.scheduleSaved('mon7');
    r.now = at(DUE) + 1000;
    await r.notifier.tick();
    assert.equal(r.made[0].state.schedules.mon7.handled, at(DUE));      // what was on disk while the report was being made
    // The server dies during a send: nothing is recorded as sent, and after the restart nothing is sent again.
    const crash = rig({ schedules: [sched()], start: '2026-11-20T10:00:00Z' });
    crash.notifier.scheduleSaved('mon7');
    crash.now = at(DUE) + 1000;
    fs.writeFileSync(path.join(crash.dataDir, 'notifications.json'), JSON.stringify({ v: 1, schedules: { mon7: { handled: at(DUE) } }, alerts: {} }));
    crash.now += 5 * 60000;
    await crash.restart().tick();
    assert.equal(crash.mails.length, 0);
  });

  test('two overlapping ticks send one email', async () => {
    const r = rig({ schedules: [sched()], start: '2026-11-20T10:00:00Z' });
    r.notifier.scheduleSaved('mon7');
    r.now = at(DUE) + 1000;
    await Promise.all([r.notifier.tick(), r.notifier.tick(), r.notifier.tick()]);
    assert.equal(r.mails.length, 1);
  });

  test('the server was down over three due times: one email if back within 24 hours of the last, none after', async () => {
    const dataDir = fs.mkdtempSync(path.join(scratch, 'rig-'));
    const r = rig({ schedules: [sched()], start: '2026-11-01T10:00:00Z', dataDir });
    r.notifier.scheduleSaved('mon7');                                    // then down from 1 Nov; due on the 2nd, 9th, 16th and 23rd
    r.now = at(DUE) + 3 * HOUR;
    await r.restart().tick();
    await r.notifier.tick();
    assert.equal(r.mails.length, 1);
    assert.equal(r.notifier.view().schedules.mon7.lastMissed, null);

    const late = rig({ schedules: [sched()], start: '2026-11-01T10:00:00Z' });
    late.notifier.scheduleSaved('mon7');
    late.now = at(DUE) + 30 * HOUR;
    await late.restart().tick();
    await late.notifier.tick();
    assert.equal(late.mails.length, 0);
    assert.equal(late.notifier.view().schedules.mon7.lastMissed, at(DUE));
    assert.ok(late.logs.some(l => /was due 2026-11-23T07:00:00\.000Z while the server was not running; skipped/.test(l)));
    late.now = at(DUE) + 7 * DAY + 1000;
    await late.notifier.tick();
    assert.equal(late.mails.length, 1);                                  // the next one goes as usual
  });

  test('a schedule the server has no memory of (lost file) starts from now and sends nothing from the past', async () => {
    const r = rig({ schedules: [sched()], start: '2026-11-23T07:30:00Z' });
    await r.notifier.tick();
    await r.notifier.tick();
    assert.equal(r.mails.length, 0);
    assert.equal(r.state().schedules.mon7.handled, r.now);
    fs.writeFileSync(path.join(r.dataDir, 'notifications.json'), '{ not json');
    await r.restart().tick();
    assert.equal(r.mails.length, 0);
  });

  test('a failure is recorded in words and tried again after 15 minutes, three times at most', async () => {
    const r = rig({ schedules: [sched()], start: '2026-11-20T10:00:00Z' });
    r.notifier.scheduleSaved('mon7');
    r.failMail = 'Invalid login: 535 Authentication credentials invalid';
    r.now = at(DUE) + 1000;
    await r.notifier.tick();
    let seen = r.notifier.view().schedules.mon7;
    assert.match(seen.lastError, /^The mail server did not accept the username and password/);
    assert.equal(seen.lastSentAt, null);
    assert.equal(seen.retrying, true);
    r.now += 5 * 60000;
    await r.restart().tick();                                            // not yet, restart or not
    assert.equal(r.made.length, 1);
    r.now += 10 * 60000;
    await r.notifier.tick();
    assert.equal(r.made.length, 2);
    r.now += 15 * 60000;
    await r.notifier.tick();
    assert.equal(r.made.length, 3);
    assert.equal(r.notifier.view().schedules.mon7.retrying, false);
    r.now += 60 * 60000;
    await r.notifier.tick();
    assert.equal(r.made.length, 3);
    assert.equal(r.mails.length, 0);
    // The second attempt of another week succeeds.
    r.now = at(DUE) + 7 * DAY;
    await r.notifier.tick();
    r.failMail = null;
    r.now += 15 * 60000;
    await r.notifier.tick();
    seen = r.notifier.view().schedules.mon7;
    assert.equal(r.mails.length, 1);
    assert.equal(seen.lastError, null);
    assert.equal(seen.lastSentAt, r.now);
  });

  test('a report that cannot be made is not emailed, and the reason is kept', async () => {
    const r = rig({ schedules: [sched()], start: '2026-11-20T10:00:00Z' });
    r.notifier.scheduleSaved('mon7');
    r.failReport = 'The PDF could not be made. Failed to launch Python: spawn python3 ENOENT';
    r.now = at(DUE) + 1000;
    await r.notifier.tick();
    assert.equal(r.mails.length, 0);
    assert.equal(r.notifier.view().schedules.mon7.lastError, 'The PDF could not be made. Failed to launch Python: spawn python3 ENOENT');
  });

  test('a schedule that is off is not sent; switched back on, or given a new time, it waits for the next time', async () => {
    const off = sched({ enabled: false });
    const r = rig({ schedules: [off], start: '2026-11-20T10:00:00Z' });
    r.notifier.scheduleSaved('mon7');
    r.now = at(DUE) + 2 * HOUR;
    await r.notifier.tick();
    assert.equal(r.mails.length, 0);
    assert.equal(r.notifier.view().schedules.mon7.nextAt, null);
    off.enabled = true;                                                  // switched on two hours after its time
    r.notifier.scheduleSaved('mon7', { timingChanged: true });
    await r.notifier.tick();
    assert.equal(r.mails.length, 0);
    off.recipients = ['new@example.org'];                                // a change that is not about timing keeps its place
    r.notifier.scheduleSaved('mon7', { timingChanged: false });
    r.now = at(DUE) + 7 * DAY;
    await r.notifier.tick();
    assert.equal(r.mails.length, 1);
    assert.equal(r.mails[0].to, 'new@example.org');
  });

  test('times follow the notification time zone; several schedules each keep their own', async () => {
    const list = [sched({ id: 'chi', time: '07:00' }), sched({ id: 'month', every: 'monthly', monthDay: 28, time: '06:00', recipients: ['m@example.org'] })];
    const r = rig({ schedules: list, start: '2026-11-20T10:00:00Z', tz: 'America/Chicago' });
    r.notifier.scheduleSaved('chi');
    r.notifier.scheduleSaved('month');
    r.now = at('2026-11-23T12:59:00Z');                                  // 06:59 in Chicago
    await r.notifier.tick();
    assert.equal(r.mails.length, 0);
    r.now = at('2026-11-23T13:00:30Z');
    await r.notifier.tick();
    assert.deepEqual(r.mails.map(m => m.to), ['pat@example.org, sam@example.org']);
    assert.match(r.mails[0].text, /every Monday at 07:00 \(America\/Chicago\)/);
    r.now = at('2026-11-28T12:00:10Z');                                  // 06:00 on the 28th in Chicago
    await r.notifier.tick();
    assert.deepEqual(r.mails.map(m => m.to), ['pat@example.org, sam@example.org', 'm@example.org']);
    list.pop();                                                          // deleted: its memory goes too
    await r.notifier.tick();
    assert.deepEqual(Object.keys(r.state().schedules), ['chi']);
  });

  test('"Send now" sends at once, records it, and leaves the schedule\'s own timing alone', async () => {
    const r = rig({ schedules: [sched()], start: '2026-11-20T10:00:00Z' });
    r.notifier.scheduleSaved('mon7');
    assert.deepEqual(await r.notifier.sendNow('mon7'), { name: 'Computer Report', where: 'All sites', recipients: 2 });
    assert.equal(r.mails.length, 1);
    assert.equal(r.notifier.view().schedules.mon7.lastSentAt, r.now);
    r.failMail = 'Invalid login';
    await assert.rejects(r.notifier.sendNow('mon7'), /did not accept the username and password/);
    assert.match(r.notifier.view().schedules.mon7.lastError, /did not accept/);
    await assert.rejects(r.notifier.sendNow('nope'), err => err.userError && /no longer exists/.test(err.message));
    r.failMail = null;
    r.now = at(DUE) + 1000;
    await r.notifier.tick();
    assert.equal(r.mails.length, 2);
  });
});

// ── End to end: scheduled reports through the real server ────────────────────
// The fleet comes from cache files, Jamf Pro is a stand-in that knows the sites,
// and the PDF printer (PYTHON_BIN) is a script that writes a token PDF.
const CACHE_VERSION = Number(/const CACHE_VERSION = (\d+);/.exec(fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8'))[1]);
const fleetComputer = (id, name, siteId, more = {}) => ({
  id: String(id), udid: `u${id}`, name, serialNumber: `C0${id}`, mdmManaged: true, operatingSystemVersion: '15.6', hardwareModel: 'MacBook Air (M2, 2022)', siteId,
  bootstrapTokenAllowed: true, bootstrapTokenEscrowedStatus: 'ESCROWED', lastContactTime: new Date(Date.now() - DAY).toISOString(), enrolledDate: '2025-01-10T10:00:00Z',
  purchaseDate: '2024-06-01', warrantyDate: '2027-06-01', fileVault2Status: 'ALL_ENCRYPTED', fvPartitionState: 'ENCRYPTED', fvEnabled: true, recoveryKeyStatus: 'VALID',
  user: `Person ${name}`, username: `user${id}`, email: `user${id}@example.org`, storageMb: 256000, ...more,
});
const fleetMobile = (id, name, siteId, more = {}) => ({
  id, name, serialNumber: `DMP${id}`, managed: true, osVersion: '18.6', model: 'iPad (9th generation)', deviceType: 'iOS', applications: [], siteId, supervised: true,
  realName: `Person ${name}`, username: `m${id}`, lastInventory: new Date(Date.now() - DAY).toISOString(), enrolledDate: '2025-02-01T10:00:00Z',
  purchaseDate: '2024-06-01', warrantyDate: '2027-06-01', capacityMb: 64000, ...more,
});
const FLEET = {
  computers: [fleetComputer(11, 'MAC-NORTH', '1'), fleetComputer(12, 'MAC-SOUTH', '2')],
  mobile: [fleetMobile(21, 'IPAD-NORTH', '1'), fleetMobile(22, 'IPAD-SOUTH', '2')],
};
const JAMF_SITES = [{ id: '1', name: 'North' }, { id: '2', name: 'South' }];
function startJamf() {
  const server = http.createServer((req, res) => {
    const url = req.url.split('?')[0];
    const body = url === '/api/oauth/token' ? { access_token: 'token', expires_in: 600 } : (url === '/api/v1/sites' ? { totalCount: JAMF_SITES.length, results: JAMF_SITES } : null);
    req.resume();
    res.writeHead(body ? 200 : 404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body || {}));
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, stop: () => new Promise(r => { server.closeAllConnections(); server.close(r); }) })));
}
const fakePrinter = path.join(scratch, 'print.sh');
fs.writeFileSync(fakePrinter, `#!/bin/sh
# Stands in for the PDF printer: keeps the HTML it was handed, writes a token PDF.
while [ $# -gt 0 ]; do
  case "$1" in
    --html) cp "$2" "$REPORT_COPY" ;;
    --output) printf '%%PDF-1.4 stand-in for a report' > "$2" ;;
  esac
  shift
done
`, { mode: 0o755 });
// A data folder with a connected Jamf, a cached fleet and a few days of history.
function fleetDataDir(jamfUrl, config = {}, fleet = FLEET) {
  const dir = newDataDir({ jamf: { baseUrl: jamfUrl, clientId: 'client', clientSecret: 'secret', allowSelfSigned: false }, ...config });
  const ts = Date.now();
  fs.writeFileSync(path.join(dir, 'cache', 'computers.json'), JSON.stringify({ v: CACHE_VERSION, data: fleet.computers, ts }));
  fs.writeFileSync(path.join(dir, 'cache', 'mobile.json'), JSON.stringify({ v: CACHE_VERSION, data: fleet.mobile, ts }));
  const counts = n => ({ c: n, cM: n, cT: n, cC: n, mC: n, cS: 0, fvOn: n, fvK: n, tok: n, m: n, mM: n, mT: n, mS: 0, aI: 0, aT: 0, cv: { 15: n }, mv: { 18: n } });
  const history = {};
  for (let i = 2; i >= 0; i--) history[new Date(ts - i * DAY).toISOString().slice(0, 10)] = { ts: ts - i * DAY, sites: { 1: counts(1), 2: counts(1) } };
  fs.writeFileSync(path.join(dir, 'history.json'), JSON.stringify(history));
  return dir;
}
const printerEnv = dir => ({ PYTHON_BIN: fakePrinter, REPORT_COPY: path.join(dir, 'last-report.html') });
const attachment = m => {
  const part = m.data.split(/\r\n--[^\r\n]+/).find(p => /Content-Disposition: attachment/i.test(p)) || '';
  const [head, ...body] = part.split('\r\n\r\n');
  return { name: (/filename="?([^";\r\n]+)"?/i.exec(head) || [])[1], type: (/Content-Type: ([^;\r\n]+)/i.exec(head) || [])[1], bytes: Buffer.from(body.join('').replace(/\s+/g, ''), 'base64').toString() };
};
const bodyText = m => readMail({ data: m.data.split(/\r\n--[^\r\n]+/).find(p => /Content-Type: text\/plain/i.test(p)).replace(/^\r\n/, '') }).text;

describe('scheduled reports, end to end', () => {
  let server, sink, jamf, who, dir;
  const base = '/api/admin/notifications/schedules';
  const entry = { type: 'computers', variant: 'overview', site: '1', every: 'weekly', weekday: 1, time: '07:00', recipients: ['pat@example.org', 'sam@example.org'], enabled: true };
  before(async () => {
    [sink, jamf] = await Promise.all([startSmtpSink(), startJamf()]);
    dir = fleetDataDir(jamf.url);
    server = await startServer(dir, { ...printerEnv(dir) });
    who = await accountsOf(server, ['admin', 'auditor']);
    const saved = await request(server, who.owner, 'PUT', '/api/admin/notifications', { timeZone: 'America/Chicago', dashboardUrl: 'https://mdmlens.example.org',
      smtp: { host: '127.0.0.1', port: sink.port, security: 'none', username: '', password: '', from: 'MDMLens <mdmlens@example.org>' } });
    assert.equal(saved.status, 200, saved.text);
  });
  after(async () => { await server.stop(); await sink.stop(); await jamf.stop(); });
  const call = (w, ...args) => request(server, w, ...args);
  let id;

  test('adding one: it is listed with its next time, in the notification time zone', async () => {
    const made = await call(who.owner, 'POST', base, entry);
    assert.equal(made.status, 200, made.text);
    id = made.json.id;
    const listed = (await call(who.owner, 'GET', '/api/admin/notifications')).json;
    assert.equal(listed.schedules.length, 1);
    const s = listed.schedules[0];
    assert.deepEqual({ ...s, nextAt: 0 }, { id, type: 'computers', variant: 'overview', site: '1', days: 90, every: 'weekly', weekday: 1, monthDay: 1, time: '07:00',
      recipients: ['pat@example.org', 'sam@example.org'], enabled: true, lastSentAt: null, lastError: null, lastErrorAt: null, lastMissed: null, retrying: false, nextAt: 0 });
    const next = new Date(s.nextAt);
    assert.ok(s.nextAt > Date.now() && s.nextAt <= Date.now() + 7 * DAY);
    assert.equal(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', weekday: 'long', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(next), 'Monday 07:00');
    assert.ok(listed.reportTypes.includes('executive'));
    assert.deepEqual(listed.limits, { schedules: 30, recipients: 20, rules: 200 });
    assert.deepEqual(server.config().notify.schedules.map(x => x.id), [id]);
  });

  test('mistakes are refused in words and nothing is stored', async () => {
    for (const [change, re] of [[{ type: 'weather' }, /which report/], [{ time: '25:00' }, /time of day/], [{ recipients: ['nobody'] }, /not an email address/], [{ every: 'monthly', monthDay: 31 }, /1 to 28/], [{ type: 'roles' }, /roles are turned off/]]) {
      const answer = await call(who.owner, 'POST', base, { ...entry, ...change });
      assert.equal(answer.status, 400, JSON.stringify(change));
      assert.match(answer.json.error, re);
    }
    assert.equal((await call(who.owner, 'PUT', `${base}/nope`, entry)).status, 404);
    assert.equal((await call(who.owner, 'DELETE', `${base}/nope`)).status, 404);
    assert.equal((await call(who.owner, 'POST', `${base}/nope/send`)).status, 404);
    assert.equal(server.config().notify.schedules.length, 1);
  });

  test('"Send now": the report is built for the chosen site, printed and emailed as an attachment', async () => {
    const sent = await call(who.owner, 'POST', `${base}/${id}/send`);
    assert.equal(sent.status, 200, sent.text);
    assert.deepEqual(sent.json.sent, { name: 'Computer Report', where: 'North', recipients: 2 });
    assert.equal(sink.messages.length, 1);
    const m = sink.messages[0], mail = readMail(m), text = bodyText(m), file = attachment(m);
    assert.deepEqual(m.to, ['pat@example.org', 'sam@example.org']);
    assert.equal(m.from, 'mdmlens@example.org');
    assert.match(mail.subject, /^Example Org: Computer Report, [A-Z][a-z]{2} \d{1,2}, \d{4}$/);
    assert.deepEqual(text.split('\n').slice(0, 3), ['Example Org', 'Computer Report (overview)', 'Site: North']);
    assert.match(text.split('\n')[3], /^Date: [A-Z][a-z]+day, [A-Z][a-z]+ \d{1,2}, \d{4}$/);
    assert.match(text, /The report is attached as a PDF, made from Jamf Pro inventory as of /);
    assert.match(text, /MDMLens sends it every Monday at 07:00 \(America\/Chicago\)\./);
    assert.match(text, /https:\/\/mdmlens\.example\.org/);
    assert.match(file.name, /^MDMLens-Computer-Report-Overview-\d{4}-\d{2}-\d{2}\.pdf$/);
    assert.equal(file.type, 'application/pdf');
    assert.equal(file.bytes, '%PDF-1.4 stand-in for a report');
    // What went to the printer is the same report a download would get: one site only.
    const html = fs.readFileSync(path.join(dir, 'last-report.html'), 'utf8');
    assert.ok(html.includes('North') && !html.includes('MAC-SOUTH'));
    const s = sent.json.schedules[0];
    assert.ok(s.lastSentAt > Date.now() - 10000 && s.lastError === null);
    assert.match(server.output, /\[notify\] Scheduled report sent on request: Computer Report \(overview\), North, to 2 recipients/);
  });

  test('editing and deleting; a change of time waits for the next time', async () => {
    const changed = await call(who.owner, 'PUT', `${base}/${id}`, { ...entry, type: 'trends', variant: 'detailed', site: 'all', days: 30, every: 'monthly', monthDay: 28, time: '18:15', recipients: 'lee@example.org' });
    assert.equal(changed.status, 200, changed.text);
    const s = changed.json.schedules[0];
    assert.deepEqual([s.id, s.type, s.variant, s.site, s.days, s.every, s.monthDay, s.time, s.recipients], [id, 'trends', 'detailed', 'all', 30, 'monthly', 28, '18:15', ['lee@example.org']]);
    assert.equal(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(s.nextAt)), '28, 18:15');
    const second = await call(who.owner, 'POST', base, { ...entry, type: 'filevault', variant: 'detailed', site: 'all' });
    assert.equal(second.status, 200, 'the owner may schedule the detailed FileVault report');
    const gone = await call(who.owner, 'DELETE', `${base}/${second.json.id}`);
    assert.deepEqual(gone.json.schedules.map(x => x.id), [id]);
    assert.ok(!Object.keys(JSON.parse(fs.readFileSync(path.join(dir, 'notifications.json'), 'utf8')).schedules).includes(second.json.id));
  });

  test('administrators and auditors see the schedules but cannot add, change, delete or send', async () => {
    const before = sink.messages.length;
    for (const role of ['admin', 'auditor']) {
      assert.equal((await call(who[role], 'GET', '/api/admin/notifications')).json.schedules.length, 1);
      for (const [method, url, body] of [['POST', base, entry], ['PUT', `${base}/${id}`, entry], ['DELETE', `${base}/${id}`], ['POST', `${base}/${id}/send`]]) {
        assert.equal((await call(who[role], method, url, body)).status, 403, `${role} ${method} ${url}`);
      }
    }
    assert.equal(sink.messages.length, before);
    assert.equal(server.config().notify.schedules.length, 1);
  });

  test('what the owner did is in the access history', async () => {
    const mine = logLines(server).filter(e => e.user === 'owner').map(e => `${e.type}: ${e.what}${e.site ? ` [${e.site}]` : ''}`);
    assert.ok(mine.includes('changed: Added a scheduled report: computers report (overview), North, every Monday at 07:00, to 2 recipients'), mine.join('\n'));
    assert.ok(mine.includes('downloaded: Computer Report (PDF, overview) emailed to pat@example.org, sam@example.org [North]'));
    assert.ok(mine.includes('changed: Changed a scheduled report: trends report (detailed), All sites, on day 28 of each month at 18:15, to 1 recipient'));
    assert.ok(mine.includes('changed: Deleted a scheduled report: filevault report (detailed), All sites, every Monday at 07:00, to 2 recipients'));
  });

  test('when the report cannot be made or sent, the reason comes back in words and is kept with the schedule', async () => {
    sink.rejectRcpt = true;
    const refused = await call(who.owner, 'POST', `${base}/${id}/send`);
    sink.rejectRcpt = false;
    assert.equal(refused.status, 502);
    assert.match(refused.json.error, /^The mail server refused the From address or a recipient/);
    assert.equal(refused.json.schedules[0].lastError, refused.json.error);
    assert.ok(logLines(server).some(e => e.user === 'owner' && /^A scheduled report \(trends\) could not be emailed: The mail server refused/.test(e.what)));
  });
});

describe('scheduled reports, end to end: due times, restarts and a missing printer', () => {
  let sink, jamf;
  before(async () => { [sink, jamf] = await Promise.all([startSmtpSink(), startJamf()]); });
  after(async () => { await sink.stop(); await jamf.stop(); });
  // A weekly schedule whose time (UTC) was `ago` milliseconds ago.
  const dueAgo = (id, ago, more = {}) => {
    const t = new Date(Date.now() - ago);
    return { id, type: 'executive', variant: 'overview', site: 'all', days: 90, every: 'weekly', weekday: t.getUTCDay(), monthDay: 1,
      time: `${String(t.getUTCHours()).padStart(2, '0')}:${String(t.getUTCMinutes()).padStart(2, '0')}`, recipients: [`${id}@example.org`], enabled: true, ...more };
  };
  const notify = schedules => ({ timeZone: 'UTC', smtp: { host: '127.0.0.1', port: sink.port, security: 'none', from: 'mdmlens@example.org' }, schedules });
  const stateOf = dir => JSON.parse(fs.readFileSync(path.join(dir, 'notifications.json'), 'utf8'));

  test('a report that came due is sent once: not again each minute, and not again after a restart', async () => {
    const schedules = [dueAgo('due', 3 * 60000), dueAgo('missed', 30 * HOUR), dueAgo('off', 5 * 60000, { enabled: false }), dueAgo('later', -2 * HOUR)];
    const dir = fleetDataDir(jamf.url, { notify: notify(schedules) });
    const handled = Date.now() - 21 * DAY;                               // the server last ran three weeks ago
    fs.writeFileSync(path.join(dir, 'notifications.json'), JSON.stringify({ v: 1, schedules: Object.fromEntries(schedules.map(s => [s.id, { handled }])), alerts: {} }));
    const env = { NOTIFY_TICK_MS: '80', ...printerEnv(dir) };
    let server = await startServer(dir, env);
    try {
      await until(() => sink.messages.length >= 1, 'the due report');
      await until(() => stateOf(dir).schedules.due.lastSentAt, 'the send to be recorded');
      await sleep(600);                                                  // several more ticks
      assert.deepEqual(sink.messages.map(m => m.to), [['due@example.org']]);
      assert.equal(attachment(sink.messages[0]).bytes, '%PDF-1.4 stand-in for a report');
      assert.match(bodyText(sink.messages[0]), /^Example Org\nExecutive Summary \(overview\)\nSite: All sites\nDate: /);
      assert.match(server.output, /\[notify\] Scheduled report sent: Executive Summary \(overview\), All sites, to 1 recipient/);
      assert.match(server.output, /\[notify\] Scheduled report missed \(executive\) was due .* while the server was not running; skipped/);
      const st = stateOf(dir).schedules;
      assert.ok(st.missed.lastMissed && !st.missed.lastSentAt);
      assert.equal(st.off.handled, handled);
      await server.stop();
      server = await startServer(dir, env);                              // restart: the same minute, the same schedules
      await sleep(700);
      assert.equal(sink.messages.length, 1);
      const admin = await adminOf(server);
      const view = (await request(server, admin, 'GET', '/api/admin/notifications')).json.schedules;
      assert.ok(view.find(s => s.id === 'due').lastSentAt);
      assert.ok(view.find(s => s.id === 'missed').lastMissed);
      assert.equal(view.find(s => s.id === 'off').nextAt, null);
    } finally { await server.stop(); }
  });

  test('without the PDF printer the report is not emailed and the schedule says why', async () => {
    const before = sink.messages.length;
    const dir = fleetDataDir(jamf.url, { notify: notify([dueAgo('noprint', 2 * 60000)]) });
    fs.writeFileSync(path.join(dir, 'notifications.json'), JSON.stringify({ v: 1, schedules: { noprint: { handled: Date.now() - DAY } }, alerts: {} }));
    const server = await startServer(dir, { NOTIFY_TICK_MS: '80', PYTHON_BIN: path.join(scratch, 'no-such-python') });
    try {
      const st = await until(() => { try { return stateOf(dir).schedules.noprint.lastError && stateOf(dir).schedules.noprint; } catch { return null; } }, 'the failure to be recorded');
      assert.match(st.lastError, /^The PDF could not be made\. Failed to launch Python: /);
      assert.deepEqual([st.pending.attempts, st.lastSentAt], [1, undefined]);
      await sleep(400);
      assert.equal(stateOf(dir).schedules.noprint.pending.attempts, 1, 'no second attempt within 15 minutes');
      const admin = await adminOf(server);
      const now = await request(server, admin, 'POST', '/api/admin/notifications/schedules/noprint/send');
      assert.equal(now.status, 502);
      assert.match(now.json.error, /^The PDF could not be made\./);
      assert.equal(sink.messages.length, before);
    } finally { await server.stop(); }
  });

  test('no schedules and no mail server: the server sends nothing and never loads the mail library', async () => {
    const before = sink.messages.length;
    const dir = fleetDataDir(jamf.url);
    const server = await startServer(dir, { NOTIFY_TICK_MS: '50', ...printerEnv(dir) });
    try {
      await sleep(400);
      assert.equal(fs.existsSync(path.join(dir, 'notifications.json')), false);
      assert.ok(!/\[notify\]/.test(server.output));
      assert.equal((await request(server, {}, 'GET', '/api/status')).status, 200);
      const admin = await adminOf(server);
      assert.equal((await request(server, admin, 'POST', '/api/reports', { type: 'computers' })).text, '%PDF-1.4 stand-in for a report');   // a download still prints the same way
      assert.equal(sink.messages.length, before);
    } finally { await server.stop(); }
  });
});

// ── Alert notices: what counts as news ───────────────────────────────────────
const alertOf = (id, n, title = `${n} of ${id}`, list = { page: 'computers', query: { filter: id } }) => ({ id, n, title, list });
describe('alert notices: appeared, risen, fallen', () => {
  const told = levels => ({ baseline: true, levels });
  const brief = d => d.changes.map(c => [c.id, c.kind, c.n, c.was]);

  test('the first check lists everything open as the current state and remembers the counts', () => {
    const d = N.diffAlerts([alertOf('a', 3), alertOf('b', 0), alertOf('c', 12)], { baseline: false, levels: {} });
    assert.deepEqual(brief(d), [['a', 'current', 3, 0], ['c', 'current', 12, 0]]);
    assert.deepEqual(d.levels, { a: 3, c: 12 });
    // Levels left over from an earlier time notices were on do not count.
    assert.deepEqual(brief(N.diffAlerts([alertOf('a', 3)], { baseline: false, levels: { a: 9 } })), [['a', 'current', 3, 0]]);
  });

  test('nothing new: the same counts, or lower ones, tell nothing; a lower count keeps the level, a cleared one is forgotten', () => {
    assert.deepEqual(N.diffAlerts([alertOf('a', 3), alertOf('c', 12)], told({ a: 3, c: 12 })).changes, []);
    const fell = N.diffAlerts([alertOf('a', 1), alertOf('c', 0)], told({ a: 3, c: 12 }));
    assert.deepEqual(fell.changes, []);
    assert.deepEqual(fell.levels, { a: 3 });
  });

  test('an alert that appears is new; a count above the level already told has risen', () => {
    const d = N.diffAlerts([alertOf('a', 5), alertOf('b', 2), alertOf('c', 12)], told({ a: 3, c: 12 }));
    assert.deepEqual(brief(d), [['a', 'up', 5, 3], ['b', 'new', 2, 0]]);
    assert.deepEqual(d.levels, { a: 5, b: 2, c: 12 });
  });

  test('a count that wobbles (12, 11, 12) is not news again; only a new high is', () => {
    const t0 = at('2026-11-23T09:00:00Z'), step = (st, n, when) => { const d = N.diffAlerts([alertOf('a', n)], st, [], when); return { d, st: { baseline: true, levels: d.levels, toldAt: d.toldAt } }; };
    let { d, st } = step({ baseline: true, levels: {}, toldAt: {} }, 12, t0);
    assert.deepEqual(brief(d), [['a', 'new', 12, 0]]);
    for (const n of [11, 12, 10, 12, 11, 12]) { ({ d, st } = step(st, n, t0 + 3600000)); assert.deepEqual(brief(d), [], `count ${n}`); }
    assert.deepEqual([st.levels, st.toldAt], [{ a: 12 }, { a: t0 }]);
    ({ d } = step(st, 13, t0 + 7200000));
    assert.deepEqual(brief(d), [['a', 'up', 13, 12]]);
  });

  test('a held level comes down to the count of the day once it is 7 days old, and is forgotten when the alert clears', () => {
    const t0 = at('2026-11-23T09:00:00Z');
    const st = { baseline: true, levels: { a: 10 }, toldAt: { a: t0 } };
    const early = N.diffAlerts([alertOf('a', 4)], st, [], t0 + N.HOLD_MS - 1000);
    assert.deepEqual([early.levels, early.toldAt], [{ a: 10 }, { a: t0 }]);
    const aged = N.diffAlerts([alertOf('a', 4)], st, [], t0 + N.HOLD_MS);
    assert.deepEqual([aged.changes, aged.levels, aged.toldAt], [[], { a: 4 }, { a: t0 + N.HOLD_MS }]);
    const later = { baseline: true, levels: aged.levels, toldAt: aged.toldAt };
    assert.deepEqual(brief(N.diffAlerts([alertOf('a', 6)], later, [], t0 + N.HOLD_MS + 1000)), [['a', 'up', 6, 4]]);    // below the old 10, and told
    const cleared = N.diffAlerts([alertOf('a', 0)], st, [], t0 + 1000);
    assert.deepEqual(cleared.levels, {});
    assert.deepEqual(brief(N.diffAlerts([alertOf('a', 1)], { baseline: true, levels: cleared.levels, toldAt: cleared.toldAt })), [['a', 'new', 1, 0]]);   // cleared, then back
    // Levels saved before the hold existed have no time: the hold starts now.
    assert.deepEqual(N.diffAlerts([alertOf('a', 4)], told({ a: 10 }), [], t0).toldAt, { a: t0 });
  });

  test('an alert that is turned off is never told, also not as part of the current state', () => {
    assert.deepEqual(brief(N.diffAlerts([alertOf('a', 3), alertOf('b', 7)], { baseline: false, levels: {} }, ['b'])), [['a', 'current', 3, 0]]);
    const d = N.diffAlerts([alertOf('a', 3), alertOf('b', 9)], told({ a: 3, b: 7 }), ['b']);
    assert.deepEqual(d.changes, []);
    assert.equal(d.levels.b, 9);                       // followed quietly: turning it back on does not announce an old rise
    assert.deepEqual(brief(N.diffAlerts([alertOf('a', 3), alertOf('b', 9)], told(d.levels), [])), []);
    assert.deepEqual(brief(N.diffAlerts([alertOf('a', 3), alertOf('b', 10)], told(d.levels), [])), [['b', 'up', 10, 9]]);
  });

  test('an alert that no longer exists (a tracked app was removed) is forgotten', () => {
    assert.deepEqual(N.diffAlerts([alertOf('a', 3)], told({ a: 3, 'app:com.example.gone': 5 })).levels, { a: 3 });
  });
});

describe('alert notices: which alerts go where, and how big a rise is news', () => {
  const told = levels => ({ baseline: true, levels, toldAt: {} });
  const brief = d => d.changes.map(c => [c.id, c.kind, c.n, c.was]);
  const notices = (defaultRule, rules = {}) => ({ defaultRule: { route: 'both', minRise: 1, minPct: 0, ...defaultRule }, rules });

  test('an alert routed away from a channel is followed there quietly, never told', () => {
    const n = notices({}, { a: { route: 'email', minRise: 1, minPct: 0 }, b: { route: 'none', minRise: 1, minPct: 0 } });
    const chat = N.diffAlerts([alertOf('a', 5), alertOf('b', 5), alertOf('c', 5)], told({}), [], Date.now(), { channel: 'chat', notices: n });
    assert.deepEqual(brief(chat), [['c', 'new', 5, 0]]);
    assert.deepEqual(chat.levels, { a: 5, b: 5, c: 5 });
    const mail = N.diffAlerts([alertOf('a', 5), alertOf('b', 5), alertOf('c', 5)], told({}), [], Date.now(), { channel: 'email', notices: n });
    assert.deepEqual(brief(mail), [['a', 'new', 5, 0], ['c', 'new', 5, 0]]);
    // The current state lists only what goes on the route, too.
    assert.deepEqual(brief(N.diffAlerts([alertOf('a', 5), alertOf('b', 5)], { baseline: false }, [], Date.now(), { channel: 'chat', notices: n })), []);
  });

  test('a rise is news when it reaches both the devices and the percent; small rises add up', () => {
    const n = notices({ minRise: 5, minPct: 10 });
    const run = (count, levels) => N.diffAlerts([alertOf('a', count)], told(levels), [], Date.now(), { channel: 'chat', notices: n });
    assert.deepEqual(brief(run(44, { a: 40 })), []);
    assert.equal(run(44, { a: 40 }).levels.a, 40, 'the level told stays, so the next rise counts from it');
    assert.deepEqual(brief(run(45, { a: 40 })), [['a', 'up', 45, 40]]);
    assert.deepEqual(brief(run(219, { a: 200 })), [], '10% of 200 is 20');
    assert.deepEqual(brief(run(220, { a: 200 })), [['a', 'up', 220, 200]]);
    assert.deepEqual(brief(run(4, {})), [], 'a new alert must reach the smallest rise');
    assert.deepEqual(brief(run(5, {})), [['a', 'new', 5, 0]]);
  });

  test('an alert with its own rule uses it; the rest use the default', () => {
    const n = notices({ minRise: 10 }, { a: { route: 'both', minRise: 1, minPct: 0 } });
    const d = N.diffAlerts([alertOf('a', 2), alertOf('b', 2)], told({}), [], Date.now(), { channel: 'email', notices: n });
    assert.deepEqual(brief(d), [['a', 'new', 2, 0]]);
    assert.equal(N.riseBar({ minRise: 5, minPct: 10 }, 40), 45);
    assert.equal(N.riseBar({ minRise: 1, minPct: 0 }, 0), 1);
  });

  test('the rules are checked when saved, and a rule like the default is not kept', () => {
    const blank = N.readSettings(undefined);
    assert.deepEqual(blank.notices.defaultRule, { route: 'both', minRise: 1, minPct: 0 });
    assert.deepEqual(blank.notices.rules, {});
    const saved = N.readSettings(N.applyPatch(blank, { notices: { defaultRule: { route: 'chat', minRise: 5, minPct: 10 },
      rules: { 'exploited-computers': { route: 'both', minRise: 1, minPct: 0 }, 'firewall-off': { route: 'chat', minRise: 5, minPct: 10 } } } }));
    assert.deepEqual(saved.notices.defaultRule, { route: 'chat', minRise: 5, minPct: 10 });
    assert.deepEqual(saved.notices.rules, { 'exploited-computers': { route: 'both', minRise: 1, minPct: 0 } });
    assert.deepEqual(N.readSettings(N.applyPatch(saved, { notices: { rules: { 'exploited-computers': null } } })).notices.rules, {});
    assert.throws(() => N.applyPatch(blank, { notices: { defaultRule: { route: 'fax' } } }), /Choose where the other alerts goes|Choose where/);
    assert.throws(() => N.applyPatch(blank, { notices: { defaultRule: { route: 'both', minRise: 0 } } }), /whole number of devices/);
    assert.throws(() => N.applyPatch(blank, { notices: { rules: { 'a b<': { route: 'both' } } } }), /not known/);
    assert.throws(() => N.applyPatch(blank, { notices: { rules: { a: { route: 'both', minPct: 2.5 } } } }), /percent/);
    // Rules for alerts that carry a tracked app's bundle ID are fine.
    assert.ok(N.readSettings(N.applyPatch(blank, { notices: { rules: { 'app:com.example.forms': { route: 'none' } } } })).notices.rules['app:com.example.forms']);
  });
});

describe('alert notices: the message', () => {
  const up = { id: 'unmanaged-computers', title: '12 computers are unmanaged', n: 12, was: 9, kind: 'up', alert: alertOf('unmanaged-computers', 12, '', { page: 'computers', query: { filter: 'unmanaged' } }) };
  const fresh = { id: 'app:com.example.forms', title: 'Forms & Notes is out of date on 1,204 mobile devices', n: 1204, was: 0, kind: 'new', alert: alertOf('x', 1204, '', { page: 'apps', id: 'com.example.forms' }) };

  test('email: what changed, by how much, with links when a dashboard address is set', () => {
    const m = N.noticeMessage({ org: 'Example Org', changes: [up, fresh], dashboardUrl: 'https://mdmlens.example.org' });
    assert.equal(m.subject, 'Example Org: 2 alerts need attention');
    assert.deepEqual(m.text.split('\n'), [
      'Example Org · MDMLens · Needs attention', '',
      'New or risen since the last notice:', '',
      '- 12 computers are unmanaged (up 3 since the last notice, was 9)',
      '  https://mdmlens.example.org/#/computers?filter=unmanaged',
      '- Forms & Notes is out of date on 1,204 mobile devices (new)',
      '  https://mdmlens.example.org/#/apps/com.example.forms',
      '', 'Open the dashboard: https://mdmlens.example.org',
      '', 'Sent by MDMLens because alert notices are turned on in Settings → Alert delivery.',
    ]);
    assert.equal(N.noticeMessage({ org: 'Example Org', changes: [up] }).subject, 'Example Org: 1 alert needs attention');
  });

  test('the daily email: a summary, worded as one, with the change counted from the last summary', () => {
    const m = N.noticeMessage({ org: 'Example Org', changes: [up, fresh], dashboardUrl: '', daily: true });
    assert.equal(m.subject, 'Example Org: daily summary, 2 alerts need attention');
    assert.deepEqual(m.text.split('\n'), [
      'Example Org · MDMLens · Daily summary', '',
      'New or risen since the last summary:', '',
      '- 12 computers are unmanaged (up 3 since the last summary, was 9)',
      '- Forms & Notes is out of date on 1,204 mobile devices (new)',
      '', 'Sent by MDMLens, at most once a day, because alert emails are turned on in Settings → Alert delivery.',
    ]);
    const first = N.noticeMessage({ org: 'Example Org', changes: [{ ...up, kind: 'current', was: 0 }], daily: true });
    assert.equal(first.subject, 'Example Org: current state, 1 open alert');
    assert.match(first.text, /Alert emails have just been turned on\. These alerts are open now\. From here on you get at most one email a day, listing only alerts that are new or have risen\./);
  });

  test('no dashboard address: no links anywhere', () => {
    const none = N.noticeMessage({ org: 'Example Org', changes: [up, fresh], dashboardUrl: '' });
    assert.ok(!/https?:/.test(none.text + JSON.stringify(none.slack)));
    assert.ok(!JSON.stringify(none.teams).includes('mdmlens.example.org') && none.teams.attachments[0].content.actions === undefined);
  });

  test('the first message is headed as the current state and says later ones only list changes', () => {
    const m = N.noticeMessage({ org: 'Example Org', changes: [{ ...up, kind: 'current', was: 0 }, { ...fresh, kind: 'current' }], dashboardUrl: 'https://mdmlens.example.org' });
    assert.equal(m.subject, 'Example Org: current state, 2 open alerts');
    assert.equal(m.text.split('\n')[0], 'Example Org · MDMLens · Current state');
    assert.match(m.text, /Alert notices have just been turned on\. These alerts are open now\. From here on a notice only lists alerts that are new or have risen\./);
    assert.ok(m.text.includes('- 12 computers are unmanaged\n'));
    assert.ok(!/\(new\)|since the last notice,/.test(m.text));
  });

  test('Slack-compatible: one text field, special characters escaped', () => {
    const m = N.noticeMessage({ org: 'Example <Org>', changes: [up, fresh], dashboardUrl: 'https://mdmlens.example.org' });
    assert.deepEqual(Object.keys(m.slack), ['text']);
    assert.deepEqual(m.slack.text.split('\n'), [
      '*Example &lt;Org&gt; · MDMLens · Needs attention*',
      'New or risen since the last notice:',
      '• 12 computers are unmanaged (up 3 since the last notice, was 9) <https://mdmlens.example.org/#/computers?filter=unmanaged|Open the list>',
      '• Forms &amp; Notes is out of date on 1,204 mobile devices (new) <https://mdmlens.example.org/#/apps/com.example.forms|Open the list>',
      '<https://mdmlens.example.org|Open the dashboard>',
    ]);
  });

  test('Microsoft Teams: an Adaptive Card in the envelope a Workflows webhook expects', () => {
    const m = N.noticeMessage({ org: 'Example Org', changes: [up, fresh], dashboardUrl: 'https://mdmlens.example.org' });
    assert.equal(m.teams.type, 'message');
    assert.equal(m.teams.attachments.length, 1);
    const a = m.teams.attachments[0];
    assert.deepEqual([a.contentType, a.contentUrl, a.content.type, a.content.version, a.content.$schema], ['application/vnd.microsoft.card.adaptive', null, 'AdaptiveCard', '1.4', 'http://adaptivecards.io/schemas/adaptive-card.json']);
    assert.deepEqual(a.content.body.map(b => b.text), [
      'Example Org · MDMLens · Needs attention',
      'New or risen since the last notice:',
      '- 12 computers are unmanaged (up 3 since the last notice, was 9) ([open the list](https://mdmlens.example.org/#/computers?filter=unmanaged))',
      '- Forms & Notes is out of date on 1,204 mobile devices (new) ([open the list](https://mdmlens.example.org/#/apps/com.example.forms))',
    ]);
    assert.ok(a.content.body.every(b => b.type === 'TextBlock' && b.wrap === true));
    assert.deepEqual(a.content.actions, [{ type: 'Action.OpenUrl', title: 'Open the dashboard', url: 'https://mdmlens.example.org' }]);
  });
});

// The notifier with the mail function, the webhook and the alert list stood in.
function noticeRig({ notices = { email: true, webhook: true, recipients: ['ops@example.org'] }, format = 'slack' } = {}) {
  const dataDir = fs.mkdtempSync(path.join(scratch, 'notice-rig-'));
  const r = { now: at('2026-11-23T09:00:00Z'), mails: [], posts: [], alerts: [], disabled: [], failMail: null, hookStatus: 200, hookThrows: null, notices, dataDir, logs: [] };
  const settings = () => N.readSettings({ timeZone: 'UTC', dashboardUrl: 'https://mdmlens.example.org', smtp: { host: 'smtp.example.org', from: 'mdmlens@example.org' },
    webhook: { url: 'https://hooks.example.org/services/T0/B0/secret', format }, notices: r.notices });
  r.restart = () => {
    r.notifier = N.create({
      dataDir, getSettings: settings, orgName: () => 'Example Org', now: () => r.now,
      log: { log: (...a) => r.logs.push(a.join(' ')), warn: (...a) => r.logs.push(a.join(' ')) },
      getAlerts: async () => (r.alerts === null ? null : { alerts: r.alerts, disabled: r.disabled }),
      sendMail: async (smtp, message) => { if (r.failMail) throw new Error(r.failMail); r.mails.push(message); },
      postWebhook: async (url, payload) => { if (r.hookThrows) throw new Error(r.hookThrows); r.posts.push({ url, payload }); return { status: r.hookStatus, body: r.hookStatus === 200 ? 'ok' : 'invalid_payload' }; },
    });
    return r.notifier;
  };
  r.state = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'notifications.json'), 'utf8')).alerts;
  r.check = alerts => { if (alerts !== undefined) r.alerts = alerts; return r.notifier.checkAlerts(); };
  r.restart();
  r.notifier.resetAlerts();                         // what the server does when notices are turned on
  return r;
}

const lines = text => text.split('\n').filter(l => l.startsWith('- ') || l.startsWith('• ')).map(l => l.replace(/ <https:[^>]+>$/, ''));
describe('alert notices are sent when something is new or has risen', () => {
  test('turned on: one message headed "Current state" on each route, then silence until something changes', async () => {
    const r = noticeRig();
    assert.deepEqual(await r.check([alertOf('unmanaged-computers', 3, '3 computers are unmanaged'), alertOf('stale-mobile', 0, '0 mobile devices not seen in 30+ days'), alertOf('bootstrap-token', 7, '7 computers have no Bootstrap token escrowed')]),
      { sent: true, changes: 2, errors: [] });
    assert.equal(r.mails.length, 1);
    assert.equal(r.posts.length, 1);
    assert.equal(r.mails[0].to, 'ops@example.org');
    assert.equal(r.mails[0].subject, 'Example Org: current state, 2 open alerts');
    assert.match(r.mails[0].text, /Current state/);
    assert.match(r.mails[0].text, /at most one email a day/);
    assert.ok(!r.mails[0].text.includes('0 mobile devices'));
    assert.equal(r.posts[0].url, 'https://hooks.example.org/services/T0/B0/secret');
    assert.match(r.posts[0].payload.text, /Current state/);
    for (let i = 0; i < 4; i++) assert.deepEqual(await r.check(), { sent: false, changes: 0, errors: [] });
    await r.restart().checkAlerts();                 // a restart does not tell it again
    assert.equal(r.mails.length + r.posts.length, 2);
    assert.equal(r.notifier.view().alerts.lastNoticeAt, r.now);
    assert.equal(r.notifier.view().alerts.digest.lastSentAt, r.now);
  });

  test('the chat channel hears at once: every change from one refresh in one message; a fall is silent; a wobble back is not news; a new high is', async () => {
    const r = noticeRig();
    const fleetNow = (unmanaged, token, app) => [alertOf('unmanaged-computers', unmanaged, `${unmanaged} computers are unmanaged`), alertOf('bootstrap-token', token, `${token} computers have no Bootstrap token escrowed`),
      alertOf('app:com.example.forms', app, `Forms is out of date on ${app} mobile devices`, { page: 'apps', id: 'com.example.forms' })];
    await r.check(fleetNow(3, 7, 0));
    await r.check(fleetNow(5, 9, 4));                // two rose and one appeared, in one refresh
    assert.equal(r.posts.length, 2);
    assert.deepEqual(lines(r.posts[1].payload.text), [
      '• 5 computers are unmanaged (up 2 since the last notice, was 3)',
      '• 9 computers have no Bootstrap token escrowed (up 2 since the last notice, was 7)',
      '• Forms is out of date on 4 mobile devices (new)',
    ]);
    assert.equal(r.mails.length, 1, 'email waits for the daily summary');
    await r.check(fleetNow(2, 9, 0));                // fell, and one cleared: nothing is sent
    await r.check(fleetNow(5, 9, 0));                // back up to the 5 already told: not news
    assert.equal(r.posts.length, 2);
    assert.deepEqual(r.state().levels, { 'unmanaged-computers': 5, 'bootstrap-token': 9 });
    await r.check(fleetNow(6, 9, 1));                // a new high, and the cleared one is back
    assert.deepEqual(lines(r.posts[2].payload.text), ['• 6 computers are unmanaged (up 1 since the last notice, was 5)', '• Forms is out of date on 1 mobile devices (new)']);
    assert.equal(r.posts.length, 3);
    assert.equal(r.mails.length, 1);
  });

  test('nothing open when notices are turned on: no message; the first alert afterwards is "new", not "current state"', async () => {
    const r = noticeRig();
    assert.deepEqual(await r.check([alertOf('unmanaged-computers', 0)]), { sent: false, changes: 0, errors: [] });
    assert.equal(r.mails.length + r.posts.length, 0);
    await r.check([alertOf('unmanaged-computers', 2, '2 computers are unmanaged')]);
    assert.deepEqual(lines(r.posts[0].payload.text), ['• 2 computers are unmanaged (new)']);
    assert.equal(r.mails.length, 0, 'email waits for the daily summary');
  });

  test('an alert that is turned off is left out, and no fleet data yet means no message', async () => {
    const r = noticeRig();
    r.disabled = ['bootstrap-token'];
    await r.check([alertOf('unmanaged-computers', 3, '3 computers are unmanaged'), alertOf('bootstrap-token', 7, '7 without a token')]);
    assert.ok(!r.mails[0].text.includes('token'));
    await r.check([alertOf('unmanaged-computers', 3, '3 computers are unmanaged'), alertOf('bootstrap-token', 70, '70 without a token')]);
    assert.deepEqual([r.mails.length, r.posts.length], [1, 1]);
    const empty = noticeRig();
    assert.deepEqual(await empty.check(null), { sent: false, changes: 0, errors: [] });
    assert.equal(empty.mails.length, 0);
  });

  test('each route can be switched off on its own; with both off nothing is checked or sent', async () => {
    const mailOnly = noticeRig({ notices: { email: true, webhook: false, recipients: ['ops@example.org', 'lead@example.org'] } });
    await mailOnly.check([alertOf('a', 1)]);
    assert.deepEqual([mailOnly.mails.length, mailOnly.posts.length, mailOnly.mails[0].to], [1, 0, 'ops@example.org, lead@example.org']);
    const hookOnly = noticeRig({ notices: { email: false, webhook: true, recipients: ['ops@example.org'] }, format: 'teams' });
    await hookOnly.check([alertOf('a', 1)]);
    assert.deepEqual([hookOnly.mails.length, hookOnly.posts.length], [0, 1]);
    assert.equal(hookOnly.posts[0].payload.attachments[0].content.type, 'AdaptiveCard');
    const off = noticeRig({ notices: { email: false, webhook: false, recipients: ['ops@example.org'] } });
    assert.deepEqual(await off.check([alertOf('a', 1)]), { sent: false, changes: 0, errors: [] });
    assert.deepEqual([off.mails.length, off.posts.length, off.state().baseline], [0, 0, false]);
    const noOne = noticeRig({ notices: { email: true, webhook: false, recipients: [] } });
    await noOne.check([alertOf('a', 1)]);
    assert.equal(noOne.mails.length, 0);
  });

  test('each route keeps its own memory: one that fails is tried again at the next check, the other is not repeated', async () => {
    const r = noticeRig();
    r.failMail = 'connect ECONNREFUSED 10.0.0.5:587';
    r.hookStatus = 400;
    const failed = await r.check([alertOf('a', 1, '1 of a')]);
    assert.deepEqual([failed.sent, failed.errors.length], [false, 2]);
    assert.match(failed.errors[0], /^The webhook answered with an error \(HTTP 400: invalid_payload\)/);
    assert.match(failed.errors[1], /^Nothing answered at smtp\.example\.org on port 587/);
    assert.deepEqual([r.state().baseline, r.state().digest.baseline], [false, false]);
    assert.match(r.notifier.view().alerts.lastError, /HTTP 400/);
    assert.match(r.notifier.view().alerts.digest.lastError, /Nothing answered at/);
    r.failMail = null;                               // email works again, the webhook not yet
    const half = await r.check();
    assert.deepEqual([half.sent, half.errors.length, r.mails.length], [true, 1, 1]);
    assert.match(r.mails[0].subject, /current state/);
    r.hookStatus = 200;
    await r.check();
    assert.match(r.posts.at(-1).payload.text, /Current state/);
    assert.equal(r.notifier.view().alerts.lastError, null);
    assert.equal(r.notifier.view().alerts.digest.lastError, null);
    const posts = r.posts.length;
    await r.check();
    assert.deepEqual([r.mails.length, r.posts.length], [1, posts]);
    assert.ok(!JSON.stringify(r.logs).includes('secret'));
  });

  test('two checks at once make one message', async () => {
    const r = noticeRig();
    r.alerts = [alertOf('a', 2)];
    await Promise.all([r.notifier.checkAlerts(), r.notifier.checkAlerts(), r.notifier.checkAlerts()]);
    assert.deepEqual([r.mails.length, r.posts.length], [1, 1]);
  });

  test('turning one route on later starts only that route from "Current state"', async () => {
    const r = noticeRig({ notices: { email: false, webhook: true, recipients: ['ops@example.org'] } });
    await r.check([alertOf('a', 2, '2 of a')]);
    r.notices = { email: true, webhook: true, recipients: ['ops@example.org'] };
    r.notifier.resetAlerts({ email: true });
    await r.check();
    assert.deepEqual([r.mails.length, r.posts.length], [1, 1]);
    assert.match(r.mails[0].subject, /current state/);
  });
});

describe('alert notices by email: one summary a day', () => {
  const DAY_MS = 24 * 3600000;
  // A rig past its "Current state" email, at 09:00 UTC on Monday 23 November; the email time is 08:00 UTC unless given.
  async function daily(alerts, digestTime) {
    const r = noticeRig({ notices: { email: true, webhook: true, recipients: ['ops@example.org'], ...(digestTime ? { digestTime } : {}) } });
    await r.check(alerts);
    await r.notifier.tick();                         // the first tick starts the clock: nothing from the past is sent
    r.mails.length = 0;
    r.posts.length = 0;
    return r;
  }
  const subjects = r => r.mails.map(m => m.subject);

  test('changes through the day are told once, at the email time, against the last summary', async () => {
    const r = await daily([alertOf('a', 3, '3 of a')]);
    for (const [n, h] of [[5, 10], [4, 12], [6, 15], [5, 20]]) { r.now = at('2026-11-23T09:00:00Z') + (h - 9) * 3600000; await r.check([alertOf('a', n, `${n} of a`)]); await r.notifier.tick(); }
    assert.equal(r.mails.length, 0, 'no email during the day');
    assert.equal(r.posts.length, 2, 'the chat channel heard each new high (5 and 6)');
    r.alerts = [alertOf('a', 5, '5 of a'), alertOf('b', 1, '1 of b')];
    r.now = at('2026-11-24T07:59:00Z');
    await r.notifier.tick();
    assert.equal(r.mails.length, 0);
    r.now = at('2026-11-24T08:00:30Z');
    await r.notifier.tick();
    await r.notifier.tick();
    assert.deepEqual(subjects(r), ['Example Org: daily summary, 2 alerts need attention']);
    assert.deepEqual(lines(r.mails[0].text), ['- 5 of a (up 2 since the last summary, was 3)', '- 1 of b (new)']);
    assert.equal(r.notifier.view().alerts.digest.lastSentAt, r.now);
    assert.equal(r.notifier.view().alerts.digest.nextAt, at('2026-11-25T08:00:00Z'));
    await r.restart().tick();                        // a restart does not send it again
    assert.equal(r.mails.length, 1);
  });

  test('a day with nothing new or risen sends nothing, and a wobble is not news', async () => {
    const r = await daily([alertOf('a', 12, '12 of a')]);
    r.alerts = [alertOf('a', 11, '11 of a')];
    r.now = at('2026-11-24T08:01:00Z');
    await r.notifier.tick();
    r.alerts = [alertOf('a', 12, '12 of a')];
    r.now = at('2026-11-25T08:01:00Z');
    await r.notifier.tick();
    assert.equal(r.mails.length, 0);
    assert.ok(r.logs.some(l => /Daily alert email: nothing new or risen/.test(l)));
    r.alerts = [alertOf('a', 14, '14 of a')];
    r.now = at('2026-11-26T08:01:00Z');
    await r.notifier.tick();
    assert.deepEqual(lines(r.mails[0].text), ['- 14 of a (up 2 since the last summary, was 12)']);
  });

  test('the time follows the setting; a time missed while the server was down is caught up with one email, however long it was down', async () => {
    const r = await daily([alertOf('a', 1, '1 of a')], '17:30');
    r.alerts = [alertOf('a', 2, '2 of a')];
    r.now = at('2026-11-23T17:29:00Z');
    await r.notifier.tick();
    assert.equal(r.mails.length, 0);
    r.now = at('2026-11-24T09:00:00Z');              // the server was down at 17:30 yesterday, back within a day
    await r.notifier.tick();
    assert.equal(r.mails.length, 1);
    r.alerts = [alertOf('a', 3, '3 of a')];
    r.now = at('2026-11-27T09:00:00Z');              // down for days: only the latest due time counts
    await r.notifier.tick();
    await r.notifier.tick();
    assert.equal(r.mails.length, 2);
    r.now = at('2026-11-27T17:31:00Z');              // the same day's time: nothing new since
    await r.notifier.tick();
    assert.equal(r.mails.length, 2);
  });

  test('a failed summary is kept in words and tried again after 15 minutes, three times at most', async () => {
    const r = await daily([alertOf('a', 1, '1 of a')]);
    r.alerts = [alertOf('a', 2, '2 of a')];
    r.failMail = 'connect ECONNREFUSED 10.0.0.5:587';
    r.now = at('2026-11-24T08:00:30Z');
    await r.notifier.tick();
    assert.match(r.notifier.view().alerts.digest.lastError, /^Nothing answered at smtp\.example\.org/);
    r.now += 5 * 60000;
    await r.notifier.tick();
    for (let i = 0; i < 4; i++) { r.now += N.RETRY_MS; await r.notifier.tick(); }
    assert.equal(r.logs.filter(l => /Daily alert email not sent/.test(l)).length, N.MAX_ATTEMPTS);
    r.failMail = null;
    r.now = at('2026-11-25T08:00:30Z');
    await r.notifier.tick();
    assert.deepEqual(lines(r.mails[0].text), ['- 2 of a (up 1 since the last summary, was 1)']);
  });

  test('a notifications.json from before the daily email: email carries on from the shared levels, with no new "Current state"', async () => {
    const r = noticeRig();
    fs.writeFileSync(path.join(r.dataDir, 'notifications.json'), JSON.stringify({ v: 1, schedules: {}, alerts: { baseline: true, levels: { a: 4 }, lastNoticeAt: at('2026-11-22T09:00:00Z') } }));
    r.restart();
    r.alerts = [alertOf('a', 4, '4 of a')];
    await r.check();
    await r.notifier.tick();
    assert.deepEqual([r.mails.length, r.posts.length], [0, 0]);
    r.alerts = [alertOf('a', 5, '5 of a')];
    r.now = at('2026-11-24T08:00:30Z');
    await r.notifier.tick();
    assert.deepEqual(lines(r.mails[0].text), ['- 5 of a (up 1 since the last summary, was 4)']);
  });

  test('the email time is checked when saved', () => {
    const cur = N.readSettings({ smtp: { host: 'smtp.example.org', from: 'm@example.org' } });
    assert.equal(cur.notices.digestTime, N.DIGEST_TIME);
    assert.equal(N.applyPatch(cur, { notices: { digestTime: '06:45' } }).notices.digestTime, '06:45');
    assert.throws(() => N.applyPatch(cur, { notices: { digestTime: '25:00' } }), /time for the daily alert email/);
    assert.equal(N.readSettings({ notices: { digestTime: 'soon' } }).notices.digestTime, '08:00');
  });
});


// ── End to end: a refresh from Jamf leads to a notice ────────────────────────
// A stand-in Jamf Pro whose inventory the test changes between refreshes.
function startInventoryJamf(inv) {
  const server = http.createServer((req, res) => {
    const url = req.url.split('?')[0];
    let body = null, m;
    if (url === '/api/oauth/token') body = { access_token: 'token', expires_in: 600 };
    else if (url === '/api/v1/sites') body = { totalCount: 1, results: [{ id: '1', name: 'North' }] };
    else if (url === '/api/v1/computers-inventory') {
      const results = inv.computers.map((c, i) => ({ id: String(100 + i), udid: `u${i}`, managed: c.managed, general: { name: `MAC-${i}`, lastContactTime: new Date(Date.now() - (c.staleDays || 1) * DAY).toISOString(), site: { id: '1', name: 'North' } },
        hardware: { model: 'MacBook Air (M2, 2022)', serialNumber: `C${i}` }, operatingSystem: { version: '26.1' }, security: { bootstrapTokenEscrowedStatus: c.token === false ? 'NOT_ESCROWED' : 'ESCROWED' } }));
      body = { totalCount: results.length, results };
    } else if (url === '/JSSResource/mobiledevices') body = { mobile_devices: inv.mobile.map((d, i) => ({ id: 200 + i, name: `IPAD-${i}`, managed: d.managed, model: 'iPad (9th generation)', serial_number: `D${i}` })) };
    else if ((m = /^\/JSSResource\/mobiledevices\/id\/(\d+)\/subset\//.exec(url))) {
      const d = inv.mobile[Number(m[1]) - 200];
      if (d) body = { mobile_device: { general: { os_version: d.os || '26.1', os_type: 'iOS', site: { id: 1, name: 'North' }, last_inventory_update_utc: new Date(Date.now() - DAY).toISOString() },
        applications: d.app ? [{ application_name: 'Forms', application_short_version: d.app, identifier: 'com.example.forms', application_status: 'Managed' }] : [] } };
    }
    req.resume();
    res.writeHead(body ? 200 : 404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body || {}));
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, stop: () => new Promise(r => { server.closeAllConnections(); server.close(r); }) })));
}

describe('alert notices, end to end: refresh from Jamf, email and webhook', () => {
  const inv = {
    computers: [{ managed: true }, { managed: true }, { managed: false }, { managed: true, token: false }],
    mobile: [{ managed: true, app: '2.0' }, { managed: true, app: '1.0' }, { managed: true }],
  };
  let server, sink, hook, jamf, admin, dir;
  const call = (w, ...args) => request(server, w, ...args);
  const refresh = async () => {
    const [c, m] = await Promise.all([call(admin, 'GET', '/api/computers?refresh=1'), call(admin, 'GET', '/api/mobile-devices?refresh=1')]);
    assert.deepEqual([c.status, m.status], [200, 200], c.text + m.text);
  };
  const bullets = text => text.split('\n').filter(l => l.startsWith('- ') || l.startsWith('• '));
  const noticeLog = () => (server.output.match(/\[notify\] (Alert notice by webhook|Alert email \(current state\)|Daily alert email) sent/g) || []).length;
  // A refresh that changes nothing sends nothing: wait long enough for the check to have run.
  const quietly = async () => { const mails = sink.messages.length, posts = hook.posts.length; await sleep(700); assert.deepEqual([sink.messages.length, hook.posts.length], [mails, posts]); };
  before(async () => {
    [sink, hook, jamf] = await Promise.all([startSmtpSink(), startWebhook(), startInventoryJamf(inv)]);
    dir = newDataDir({ jamf: { baseUrl: jamf.url, clientId: 'client', clientSecret: 'secret', allowSelfSigned: false }, display: { orgName: 'Example Org', trackedApps: [{ name: 'Forms', bundleId: 'com.example.forms' }] } });
    server = await startServer(dir, { NOTIFY_SETTLE_MS: '120' });
    admin = await adminOf(server);
    await refresh();
  });
  after(async () => { await server.stop(); await sink.stop(); await hook.stop(); await jamf.stop(); });

  test('nothing is sent while notices are off, whatever the fleet does', async () => {
    assert.equal((await call(admin, 'PUT', '/api/admin/notifications', { dashboardUrl: 'https://mdmlens.example.org', webhook: { url: hook.url, format: 'slack' },
      smtp: { host: '127.0.0.1', port: sink.port, security: 'none', from: 'mdmlens@example.org' } })).status, 200);
    inv.computers.push({ managed: false });
    await refresh();
    await quietly();
    assert.equal(sink.messages.length + hook.posts.length, 0);
    assert.equal(fs.existsSync(path.join(dir, 'notifications.json')), false);
  });

  test('turning notices on needs somewhere to send them', async () => {
    const noOne = await call(admin, 'PUT', '/api/admin/notifications', { notices: { email: true, webhook: false, recipients: [] } });
    assert.equal(noOne.status, 400);
    assert.match(noOne.json.error, /Add at least one email address for alert notices/);
    const bad = await call(admin, 'PUT', '/api/admin/notifications', { notices: { email: true, recipients: ['ops@example.org', 'nobody'] } });
    assert.equal(bad.status, 400);
    assert.match(bad.json.error, /"nobody" is not an email address/);
    assert.equal((await call(admin, 'GET', '/api/admin/notifications')).json.notices.email, false);
  });

  test('turned on: one "current state" message by email and webhook, built from the same alerts as the Overview', async () => {
    const on = await call(admin, 'PUT', '/api/admin/notifications', { notices: { email: true, webhook: true, recipients: 'ops@example.org, lead@example.org' } });
    assert.equal(on.status, 200, on.text);
    const { digest, ...notices } = on.json.notices;
    assert.deepEqual(notices, { email: true, webhook: true, recipients: ['ops@example.org', 'lead@example.org'], digestTime: '08:00', lastNoticeAt: null, lastError: null, lastErrorAt: null,
      defaultRule: { route: 'both', minRise: 1, minPct: 0 }, rules: {} });
    assert.deepEqual([digest.lastSentAt, digest.lastError], [null, null]);
    assert.ok(digest.nextAt > Date.now() && digest.nextAt <= Date.now() + 25 * 3600000, 'the next daily email is within a day');
    await until(() => sink.messages.length >= 1 && hook.posts.length >= 1, 'the current-state notice');
    const m = sink.messages[0], mail = readMail(m);
    assert.deepEqual(m.to, ['ops@example.org', 'lead@example.org']);
    assert.equal(mail.subject, 'Example Org: current state, 3 open alerts');
    assert.equal(mail.text.split('\n')[0], 'Example Org · MDMLens · Current state');
    assert.deepEqual(bullets(mail.text), ['- 2 computers are unmanaged', '- 1 computer has no Bootstrap token escrowed', '- Forms is out of date on 1 mobile device']);
    assert.ok(mail.text.includes('Open the dashboard: https://mdmlens.example.org'));
    assert.ok(mail.text.includes('\n  https://mdmlens.example.org/#/computers?filter=unmanaged\n'), 'each alert links to its list');
    assert.deepEqual(bullets(hook.posts[0].json.text), ['• 2 computers are unmanaged <https://mdmlens.example.org/#/computers?filter=unmanaged|Open the list>',
      '• 1 computer has no Bootstrap token escrowed <https://mdmlens.example.org/#/computers?filter=token|Open the list>',
      '• Forms is out of date on 1 mobile device <https://mdmlens.example.org/#/apps/com.example.forms|Open the list>']);
    await quietly();
    assert.equal(noticeLog(), 2);
    const after = (await call(admin, 'GET', '/api/admin/notifications')).json.notices;
    assert.ok(after.lastNoticeAt > Date.now() - 20000 && after.digest.lastSentAt > Date.now() - 20000);
  });

  test('a refresh with nothing new sends nothing; one where counts rise and an alert appears posts one message with all of it, and email waits', async () => {
    await refresh();
    await quietly();
    inv.computers.push({ managed: false }, { managed: false });           // unmanaged 2 → 4
    inv.mobile.push({ managed: false }, { managed: true, app: '1.5' });   // unmanaged mobile appears; Forms out of date 1 → 2
    await refresh();
    await until(() => hook.posts.length >= 2, 'the notice about the rise');
    await quietly();
    assert.equal(hook.posts.length, 2, 'computers and mobile devices were refreshed separately, and told together');
    assert.deepEqual(bullets(hook.posts[1].json.text).map(l => l.replace(/ <https:[^>]+>$/, '')),
      ['• 4 computers are unmanaged (up 2 since the last notice, was 2)', '• 1 mobile device is unmanaged (new)', '• Forms is out of date on 2 mobile devices (up 1 since the last notice, was 1)']);
    assert.equal(sink.messages.length, 1);
  });

  test('counts that fall send nothing, and coming back up to the count already told is not news; a new high is', async () => {
    inv.computers.push(...inv.computers.splice(-2).map(() => ({ managed: true })));   // unmanaged 4 → 2
    await refresh();
    await quietly();
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'notifications.json'), 'utf8')).alerts.levels['unmanaged-computers'], 4);
    inv.computers.splice(-2, 2, { managed: false }, { managed: false });             // 2 → 4 again
    await refresh();
    await quietly();
    inv.computers.push({ managed: false });                                          // 4 → 5
    await refresh();
    await until(() => hook.posts.length >= 3, 'the notice about the new high');
    assert.deepEqual(bullets(hook.posts[2].json.text).map(l => l.replace(/ <https:[^>]+>$/, '')), ['• 5 computers are unmanaged (up 1 since the last notice, was 4)']);
    assert.equal(sink.messages.length, 1);
  });

  test('an alert turned off on the Overview is left out of notices', async () => {
    assert.equal((await call(admin, 'POST', '/api/admin/alerts', { id: 'unmanaged-computers', action: 'disable' })).status, 200);
    inv.computers.push({ managed: false }, { managed: false, token: false });
    inv.computers[0].token = false;                                        // Bootstrap token 1 → 2 (the unmanaged one does not count)
    await refresh();
    await until(() => hook.posts.length >= 4, 'the notice without the alert that is off');
    assert.deepEqual(bullets(hook.posts[3].json.text).map(l => l.replace(/ <https:[^>]+>$/, '')), ['• 2 computers have no Bootstrap token escrowed (up 1 since the last notice, was 1)']);
    await quietly();
  });

  test('the daily email goes at its time with everything new or risen since the current state; a restart does not repeat it', async () => {
    const hhmm = new Date(Date.now() - 3600000).toISOString().slice(11, 16);  // an hour ago, in UTC
    const set = await call(admin, 'PUT', '/api/admin/notifications', { timeZone: 'UTC', notices: { digestTime: hhmm } });
    assert.equal(set.status, 200, set.text);
    assert.equal(set.json.notices.digestTime, hhmm);
    const bad = await call(admin, 'PUT', '/api/admin/notifications', { notices: { digestTime: '7am' } });
    assert.equal(bad.status, 400);
    assert.match(bad.json.error, /time for the daily alert email/);
    await server.stop();
    const file = path.join(dir, 'notifications.json'), st = JSON.parse(fs.readFileSync(file, 'utf8'));
    st.alerts.digest.handled = Date.now() - 2 * 3600000;                       // last handled before today's time
    fs.writeFileSync(file, JSON.stringify(st));
    server = await startServer(dir, { NOTIFY_SETTLE_MS: '120', NOTIFY_TICK_MS: '150' });
    admin = await adminOf(server);
    await until(() => sink.messages.length >= 2, 'the daily email');
    const mail = readMail(sink.messages[1]);
    assert.equal(mail.subject, 'Example Org: daily summary, 3 alerts need attention');
    assert.deepEqual(bullets(mail.text).sort(), [
      '- 1 mobile device is unmanaged (new)',
      '- 2 computers have no Bootstrap token escrowed (up 1 since the last summary, was 1)',
      '- Forms is out of date on 2 mobile devices (up 1 since the last summary, was 1)',
    ]);
    await sleep(700);
    await server.stop();
    server = await startServer(dir, { NOTIFY_SETTLE_MS: '120', NOTIFY_TICK_MS: '150' });
    admin = await adminOf(server);
    await refresh();
    await quietly();
    assert.equal(sink.messages.length, 2);
  });

  test('switching a route off stops it, and removing the mail server switches the email off', async () => {
    const posts = hook.posts.length;
    assert.equal((await call(admin, 'PUT', '/api/admin/notifications', { notices: { webhook: false } })).status, 200);
    inv.mobile.push({ managed: false }, { managed: false });
    await refresh();
    await quietly();
    assert.equal(hook.posts.length, posts);
    const cleared = await call(admin, 'PUT', '/api/admin/notifications', { smtp: { host: '' } });
    assert.deepEqual([cleared.status, cleared.json.notices.email, cleared.json.notices.webhook], [200, false, false]);
    inv.mobile.push({ managed: false });
    await refresh();
    await quietly();
  });
});

// ── Webhook addresses inside the network ─────────────────────────────────────
describe('webhook addresses on this machine or the local network', () => {
  test('internal addresses are recognised, public ones are not', () => {
    for (const ip of ['127.0.0.1', '10.20.30.40', '172.20.0.2', '192.168.1.1', '169.254.169.254', '100.64.1.1', '0.0.0.0', '::1', '::', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', 'not-an-ip']) {
      assert.equal(N.internalAddress(ip), true, ip);
    }
    for (const ip of ['52.89.214.238', '13.107.42.14', '2606:4700::1111', '::ffff:8.8.8.8']) assert.equal(N.internalAddress(ip), false, ip);
  });

  test('a post to one is refused before anything is sent, unless WEBHOOK_ALLOW_PRIVATE is set', async () => {
    const before = process.env.WEBHOOK_ALLOW_PRIVATE;
    try {
      delete process.env.WEBHOOK_ALLOW_PRIVATE;
      for (const url of ['https://127.0.0.1:9/hook', 'https://[::1]:9/hook', 'https://localhost:9/hook']) {
        await assert.rejects(N.httpsPost(url, { text: 'x' }), /local network/, url);
      }
      process.env.WEBHOOK_ALLOW_PRIVATE = 'true';
      await assert.rejects(N.httpsPost('https://127.0.0.1:9/hook', { text: 'x' }), err => !/local network/.test(err.message));
    } finally {
      if (before === undefined) delete process.env.WEBHOOK_ALLOW_PRIVATE; else process.env.WEBHOOK_ALLOW_PRIVATE = before;
    }
  });
});

// ── The Apple security feed, end to end ──────────────────────────────────────
// The stored feed (written as the server would after a fetch; fetching is off in
// tests) is used by a refresh: the daily snapshot records exposure and patch
// counts, the dashboard counts it, and alerts reach the chat channel by their rules.
describe('the Apple security feed, end to end: snapshot, dashboard and alert rules', () => {
  const inv = { computers: [{ managed: true }, { managed: true }, { managed: true }, { managed: false }], mobile: [{ managed: true }, { managed: true, os: '26.2' }] };
  const release = (v, date, exploited = []) => ({ v, date, exploited, cves: 2, url: null });
  const FEED = {
    fetchedAt: new Date().toISOString(), source: 'test',
    mac: { lines: [{ major: '26', name: 'Tahoe 26', releases: [release('26.2', new Date(Date.now() - 10 * DAY).toISOString().slice(0, 10), ['CVE-2026-1111'])] }] },
    ios: { lines: [{ major: '26', name: '26', releases: [release('26.2', new Date(Date.now() - 10 * DAY).toISOString().slice(0, 10), ['CVE-2026-2222'])] }] },
    xprotect: null,
  };
  let server, hook, jamf, admin, dir;
  const call = (...args) => request(server, admin, ...args);
  before(async () => {
    [hook, jamf] = await Promise.all([startWebhook(), startInventoryJamf(inv)]);
    dir = newDataDir({ jamf: { baseUrl: jamf.url, clientId: 'client', clientSecret: 'secret', allowSelfSigned: false } });
    fs.writeFileSync(path.join(dir, 'apple-security.json'), JSON.stringify(FEED));
    server = await startServer(dir, { NOTIFY_SETTLE_MS: '120' });
    admin = await adminOf(server);
  });
  after(async () => { await server.stop(); await hook.stop(); await jamf.stop(); });

  test('the stored feed is handed to the page, even with fetching turned off', async () => {
    const r = await call('GET', '/api/apple-security');
    assert.equal(r.status, 200);
    assert.equal(r.json.enabled, false);
    assert.equal(r.json.feed.mac.lines[0].releases[0].v, '26.2');
  });

  test('a refresh records exposure and per-release patch counts in the day\'s snapshot, and the dashboard counts them', async () => {
    const [c, m] = await Promise.all([call('GET', '/api/computers?refresh=1'), call('GET', '/api/mobile-devices?refresh=1')]);
    assert.deepEqual([c.status, m.status], [200, 200]);
    const history = JSON.parse(fs.readFileSync(path.join(dir, 'history.json'), 'utf8'));
    const today = history[new Date().toISOString().slice(0, 10)].sites['1'];
    const day = FEED.mac.lines[0].releases[0].date;
    assert.deepEqual([today.xK, today.cX, today.mX], [1, 3, 1], 'three managed Macs on 26.1; one iPad on 26.1, one on 26.2');
    assert.deepEqual(today.rd, { mac: { [day]: [0, 3] }, ios: { [day]: [1, 2] } });
    const dash = (await call('GET', '/api/dashboard')).json;
    assert.deepEqual([dash.now.exploited, dash.now.exploitedComputers, dash.now.exploitedMobile], [4, 3, 1]);
    assert.equal(dash.patchSpeed.ios.latest.now, 50);
  });

  test('an alert routed to email only stays out of the chat channel; the rest arrive', async () => {
    const set = await call('PUT', '/api/admin/notifications', { webhook: { url: hook.url, format: 'slack' },
      notices: { webhook: true, rules: { 'exploited-computers': { route: 'email', minRise: 1, minPct: 0 } } } });
    assert.equal(set.status, 200, set.text);
    assert.deepEqual(set.json.notices.rules, { 'exploited-computers': { route: 'email', minRise: 1, minPct: 0 } });
    assert.ok(set.json.alertList.some(a => a.id === 'exploited-computers' && a.n === 3), 'the page gets the alerts to set rules for');
    await until(() => hook.posts.length >= 1, 'the current-state notice');
    const text = hook.posts[0].json.text;
    assert.match(text, /1 mobile device is missing a fix for an actively exploited flaw/);
    assert.doesNotMatch(text, /computers? (is|are) missing a fix/);
    const logged = () => { try { return fs.readFileSync(path.join(dir, 'access-log.jsonl'), 'utf8'); } catch { return ''; } };
    await until(() => /the rule for the alert exploited-computers to email only/.test(logged()), 'the change in the access history');
  });
});

describe('alerts as events for the relay routes', () => {
  test('the first look only takes note; new and risen alerts go to the routes; nothing while no route wants them', async () => {
    const dataDir = fs.mkdtempSync(path.join(scratch, 'alert-events-'));
    let alerts = [], wanted = true;
    const got = [];
    const n = N.create({
      dataDir, now: () => at('2026-11-23T09:00:00Z'), log: { log() {}, warn() {} },
      getSettings: () => N.readSettings({ timeZone: 'UTC', dashboardUrl: 'https://mdmlens.example.org' }),
      getAlerts: async () => ({ alerts, disabled: ['sip-off'] }),
      alertEvents: { wanted: () => wanted, send: async changes => { got.push(...changes); } },
    });
    alerts = [alertOf('unmanaged-computers', 3, '3 computers are unmanaged')];
    await n.checkAlerts();
    assert.equal(got.length, 0, 'what is open when routes start asking is not news');
    alerts = [alertOf('unmanaged-computers', 30, '30 computers are unmanaged'), alertOf('bootstrap-token', 2, '2 computers have no Bootstrap token escrowed'), alertOf('sip-off', 4)];
    await n.checkAlerts();
    assert.deepEqual(got.map(c => [c.id, c.kind, c.n, c.was]), [['unmanaged-computers', 'up', 30, 3], ['bootstrap-token', 'new', 2, 0]]);
    assert.equal(got[0].link, 'https://mdmlens.example.org/#/computers?filter=unmanaged-computers');
    assert.equal(got[0].words, 'up 27 since the last notice, was 3');
    // No route wants alerts: nothing is looked at, and a route made later starts afresh.
    wanted = false; got.length = 0;
    alerts = [alertOf('unmanaged-computers', 300)];
    await n.checkAlerts();
    wanted = true;
    await n.checkAlerts();
    assert.equal(got.length, 0);
  });
});
