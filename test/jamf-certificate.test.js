'use strict';
// Jamf Pro's certificate is checked unless the connection allows a self-signed
// one. Starts the real server.js against a stand-in Jamf Pro served over HTTPS
// with a self-signed certificate (made with the openssl command; the suite is
// skipped where that is missing).
//
//   node --test test/jamf-certificate.test.js

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mdmlens-cert-test-'));
const made = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=127.0.0.1',
  '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', path.join(scratch, 'key.pem'), '-out', path.join(scratch, 'cert.pem')], { stdio: 'ignore' });
const haveCert = made.status === 0;
const OWNER_PW = 'certificate-test-password';

const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const jamf = (req, res) => {
  const body = req.url.startsWith('/api/oauth/token') ? { access_token: 'tok', expires_in: 600 } : { results: [], totalCount: 0 };
  req.resume();
  res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
};

function call(server, method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const headers = payload === null ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) };
    if (server.cookie) headers.Cookie = server.cookie;
    const req = http.request({ host: '127.0.0.1', port: server.port, method, path: urlPath, headers }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const set = (res.headers['set-cookie'] || [])[0];
        if (set) server.cookie = set.split(';')[0];
        let json = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString()); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, json });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

let n = 0;
async function startServer(jamfConfig, env = {}) {
  const dataDir = path.join(scratch, `data-${++n}`);
  fs.mkdirSync(dataDir);
  if (jamfConfig) fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ jamf: jamfConfig }));
  const probe = http.createServer(); const port = await listen(probe); await new Promise(r => probe.close(r));
  const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, TMPDIR: os.tmpdir(), PASSWORD_HASH_COST: '10', PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dataDir, APPLE_SECURITY_FEED: 'off', ...env } });
  const server = { port, dataDir, child, output: '' };
  child.stdout.on('data', d => { server.output += d; });
  child.stderr.on('data', d => { server.output += d; });
  server.saved = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8')).jamf;
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw new Error(`server exited early:\n${server.output}`);
    try { await call(server, 'GET', '/api/status'); break; } catch { await new Promise(r => setTimeout(r, 50)); }
  }
  assert.equal((await call(server, 'POST', '/api/auth/setup', { username: 'owner', name: 'Owner', password: OWNER_PW })).status, 200);
  return server;
}
const until = async (what, fn) => {
  for (let i = 0; i < 100; i++) { if (fn()) return; await new Promise(r => setTimeout(r, 50)); }
  assert.fail(`timed out waiting for ${what}`);
};

describe("Jamf Pro's certificate", { skip: haveCert ? false : 'the openssl command is not available' }, () => {
  let selfSigned, plain, tlsUrl, plainUrl;
  const servers = [];
  const start = async (...args) => { const s = await startServer(...args); servers.push(s); return s; };
  const creds = url => ({ baseUrl: url, clientId: 'client', clientSecret: 'secret' });

  before(async () => {
    selfSigned = https.createServer({ key: fs.readFileSync(path.join(scratch, 'key.pem')), cert: fs.readFileSync(path.join(scratch, 'cert.pem')) }, jamf);
    plain = http.createServer(jamf);
    tlsUrl = `https://127.0.0.1:${await listen(selfSigned)}`;
    plainUrl = `http://127.0.0.1:${await listen(plain)}`;
  });
  after(async () => {
    for (const s of servers) s.child.kill();
    selfSigned.close(); plain.close();
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  test('a new connection to a self-signed server is refused, with a message that says why', async () => {
    const s = await start();
    for (const body of [creds(tlsUrl), { ...creds(tlsUrl), allowSelfSigned: false }]) {
      const res = await call(s, 'PUT', '/api/admin/config', body);
      assert.equal(res.status, 502);
      assert.match(res.json.error, /certificate could not be verified.*self-signed certificate, allow it/);
    }
    assert.equal(fs.existsSync(path.join(s.dataDir, 'config.json')) && !!s.saved(), false);
  });

  test('allowing a self-signed certificate saves the connection and says so', async () => {
    const s = await start();
    assert.equal((await call(s, 'PUT', '/api/admin/config', { ...creds(tlsUrl), allowSelfSigned: true })).status, 200);
    assert.equal(s.saved().allowSelfSigned, true);
    const shown = (await call(s, 'GET', '/api/admin/config')).json;
    assert.deepEqual([shown.allowSelfSigned, shown.selfSignedFromEnv], [true, false]);
    // Saving again without the choice keeps it for the same server.
    assert.equal((await call(s, 'PUT', '/api/admin/config', creds(tlsUrl))).status, 200);
    assert.equal(s.saved().allowSelfSigned, true);
    // Turning it off is checked against the server before anything is saved.
    assert.equal((await call(s, 'PUT', '/api/admin/config', { ...creds(tlsUrl), allowSelfSigned: false })).status, 502);
    assert.equal(s.saved().allowSelfSigned, true);
  });

  test('a connection saved before the setting existed is checked, and never allowed on its own', async () => {
    const s = await start(creds(tlsUrl));
    await until('the certificate choice', () => typeof s.saved().allowSelfSigned === 'boolean');
    assert.equal(s.saved().allowSelfSigned, false);
    assert.match(s.output, /certificate that cannot be verified.*until an Owner allows/);
    assert.equal((await call(s, 'GET', '/api/admin/config')).json.allowSelfSigned, false);
    // The Owner allows it, knowingly.
    assert.equal((await call(s, 'PUT', '/api/admin/config', { ...creds(tlsUrl), allowSelfSigned: true })).status, 200);
    assert.equal(s.saved().allowSelfSigned, true);
  });

  test('plain http is refused, except to this machine', async () => {
    const s = await start(null);
    for (const baseUrl of ['http://jamf.example.org', 'http://10.0.0.5:8443']) {
      const r = await call(s, 'PUT', '/api/admin/config', { ...creds(baseUrl) });
      assert.equal(r.status, 400, baseUrl);
      assert.match(r.json.error, /https/);
    }
    assert.equal((await call(s, 'PUT', '/api/admin/config', creds(plainUrl))).status, 200);
  });

  test('an older connection whose server needs no allowance is recorded as checked', async () => {
    const s = await start(creds(plainUrl));
    await until('the certificate choice', () => typeof s.saved().allowSelfSigned === 'boolean');
    assert.equal(s.saved().allowSelfSigned, false);
    assert.equal((await call(s, 'GET', '/api/admin/config')).json.allowSelfSigned, false);
  });

  test('an older connection whose server cannot be reached is left undecided', async () => {
    const s = await start(creds('https://127.0.0.1:9'));
    await until('the attempt', () => /Could not check the certificate yet/.test(s.output));
    assert.equal(s.saved().allowSelfSigned, undefined);
  });

  test('JAMF_ALLOW_SELF_SIGNED turns the check off for the whole server', async () => {
    const s = await start(null, { JAMF_ALLOW_SELF_SIGNED: 'true' });
    assert.equal((await call(s, 'PUT', '/api/admin/config', { ...creds(tlsUrl), allowSelfSigned: false })).status, 200);
    assert.equal((await call(s, 'GET', '/api/admin/config')).json.selfSignedFromEnv, true);
  });
});
