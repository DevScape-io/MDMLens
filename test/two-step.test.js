'use strict';
const test = require('node:test');
const assert = require('node:assert');

const twoStep = require('../lib/two-step');

// RFC 6238, appendix B: the secrets are these ASCII strings.
const KEY = {
  sha1: Buffer.from('12345678901234567890'),
  sha256: Buffer.from('12345678901234567890123456789012'),
  sha512: Buffer.from('1234567890123456789012345678901234567890123456789012345678901234'),
};
const VECTORS = [
  // seconds, SHA-1, SHA-256, SHA-512 (eight digits)
  [59, '94287082', '46119246', '90693936'],
  [1111111109, '07081804', '68084774', '25091201'],
  [1111111111, '14050471', '67062674', '99943326'],
  [1234567890, '89005924', '91819424', '93441116'],
  [2000000000, '69279037', '90698825', '38618901'],
  [20000000000, '65353130', '77737706', '47863826'],
];

test('codes match the RFC 6238 test vectors', () => {
  for (const [seconds, sha1, sha256, sha512] of VECTORS) {
    const at = seconds * 1000;
    assert.strictEqual(twoStep.codeAt(KEY.sha1, at, { digits: 8 }), sha1, `SHA-1 at ${seconds}`);
    assert.strictEqual(twoStep.codeAt(KEY.sha256, at, { digits: 8, algorithm: 'sha256' }), sha256, `SHA-256 at ${seconds}`);
    assert.strictEqual(twoStep.codeAt(KEY.sha512, at, { digits: 8, algorithm: 'sha512' }), sha512, `SHA-512 at ${seconds}`);
  }
});

test('six-digit codes are the last six digits of the same number, from a base32 secret too', () => {
  const secret = twoStep.base32Encode(KEY.sha1);
  assert.strictEqual(secret, 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  for (const [seconds, sha1] of VECTORS) {
    assert.strictEqual(twoStep.codeAt(secret, seconds * 1000), sha1.slice(2));
    assert.strictEqual(twoStep.codeAt(KEY.sha1, seconds * 1000), sha1.slice(2));
  }
});

test('RFC 4226 counter values', () => {
  const expected = ['755224', '287082', '359152', '969429', '338314', '254676', '287922', '162583', '399871', '520489'];
  expected.forEach((code, counter) => assert.strictEqual(twoStep.hotp(KEY.sha1, counter), code));
});

test('base32 round-trips and reads what people type', () => {
  // RFC 4648 section 10
  const pairs = [['', ''], ['f', 'MY'], ['fo', 'MZXQ'], ['foo', 'MZXW6'], ['foob', 'MZXW6YQ'], ['fooba', 'MZXW6YTB'], ['foobar', 'MZXW6YTBOI']];
  for (const [plain, encoded] of pairs) {
    assert.strictEqual(twoStep.base32Encode(Buffer.from(plain)), encoded);
    assert.strictEqual(twoStep.base32Decode(encoded).toString(), plain);
  }
  assert.strictEqual(twoStep.base32Decode('mzxw 6ytb-oi==').toString(), 'foobar');
  assert.throws(() => twoStep.base32Decode('MZXW1'), /base32/);
  for (let i = 0; i < 50; i++) {
    const secret = twoStep.newSecret();
    assert.match(secret, /^[A-Z2-7]{32}$/);
    assert.strictEqual(twoStep.base32Decode(secret).length, 20);
    assert.strictEqual(twoStep.base32Encode(twoStep.base32Decode(secret)), secret);
  }
  assert.notStrictEqual(twoStep.newSecret(), twoStep.newSecret());
});

test('verify accepts the previous, current and next code and nothing further away', () => {
  const secret = twoStep.newSecret();
  const now = 1_800_000_000_000, step = twoStep.stepAt(now);
  assert.strictEqual(step, 60_000_000);
  const at = n => twoStep.codeAt(secret, now + n * 30_000);
  assert.strictEqual(twoStep.verify(secret, at(0), { now }), step);
  assert.strictEqual(twoStep.verify(secret, at(-1), { now }), step - 1);
  assert.strictEqual(twoStep.verify(secret, at(1), { now }), step + 1);
  assert.strictEqual(twoStep.verify(secret, at(-2), { now }), null);
  assert.strictEqual(twoStep.verify(secret, at(2), { now }), null);
  assert.strictEqual(twoStep.verify(secret, at(2), { now, window: 2 }), step + 2);
  assert.strictEqual(twoStep.verify(secret, at(0), { now, window: 0 }), step);
  assert.strictEqual(twoStep.verify(secret, at(1), { now, window: 0 }), null);
  // The edges of one 30-second step
  const start = step * 30_000;
  assert.strictEqual(twoStep.verify(secret, twoStep.codeAt(secret, start), { now: start + 29_999 }), step);
  assert.strictEqual(twoStep.verify(secret, twoStep.codeAt(secret, start), { now: start + 30_000 }), step);       // now the previous code
  assert.strictEqual(twoStep.verify(secret, twoStep.codeAt(secret, start), { now: start + 60_000 }), null);
});

test('verify refuses a time-step that was already used', () => {
  const secret = twoStep.newSecret();
  const now = 1_800_000_000_000, step = twoStep.stepAt(now);
  const code = twoStep.codeAt(secret, now), next = twoStep.codeAt(secret, now + 30_000), before = twoStep.codeAt(secret, now - 30_000);
  assert.strictEqual(twoStep.verify(secret, code, { now, after: step - 1 }), step);
  assert.strictEqual(twoStep.verify(secret, code, { now, after: step }), null);
  assert.strictEqual(twoStep.verify(secret, before, { now, after: step }), null);
  assert.strictEqual(twoStep.verify(secret, next, { now, after: step }), step + 1);
  assert.strictEqual(twoStep.verify(secret, code, { now, after: null }), step);
  assert.strictEqual(twoStep.verify(secret, code, { now, after: undefined }), step);
});

test('verify reads codes as people type them and refuses everything else', () => {
  const secret = twoStep.newSecret(), now = 1_800_000_000_000;
  const code = twoStep.codeAt(secret, now);
  assert.ok(twoStep.verify(secret, ` ${code.slice(0, 3)} ${code.slice(3)} `, { now }));
  assert.ok(twoStep.verify(secret.toLowerCase(), code, { now }));
  assert.ok(twoStep.verify(twoStep.groupKey(secret), code, { now }));
  const wrong = String((Number(code) + 1) % 1_000_000).padStart(6, '0');
  const others = [-1, 0, 1].map(n => twoStep.codeAt(secret, now + n * 30_000));
  if (!others.includes(wrong)) assert.strictEqual(twoStep.verify(secret, wrong, { now }), null);
  for (const bad of ['', '12345', '1234567', 'abcdef', `${code}0`, null, undefined, 123456, ['123456'], { code }]) {
    assert.strictEqual(twoStep.verify(secret, bad, { now }), null, String(bad));
  }
  assert.strictEqual(twoStep.verify('not base32!', code, { now }), null);
  assert.strictEqual(twoStep.verify('', code, { now }), null);
  assert.strictEqual(twoStep.looksLikeCode('123 456'), true);
  assert.strictEqual(twoStep.looksLikeCode('k7m2p-x9w4r'), false);
  assert.strictEqual(twoStep.looksLikeCode(123456), false);
});

test('the key for typing and the address for apps', () => {
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  assert.strictEqual(twoStep.groupKey(secret), 'GEZD GNBV GY3T QOJQ GEZD GNBV GY3T QOJQ');
  assert.strictEqual(twoStep.otpauthUri({ secret, account: 'first.last' }),
    `otpauth://totp/MDMLens:first.last?secret=${secret}&issuer=MDMLens`);
  const url = new URL(twoStep.otpauthUri({ secret, account: 'a b&c', issuer: 'My Org' }));
  assert.strictEqual(url.searchParams.get('secret'), secret);
  assert.strictEqual(url.searchParams.get('issuer'), 'My Org');
  assert.strictEqual(decodeURIComponent(url.pathname.split('/').pop()), 'My Org:a b&c');
});

test('recovery codes: ten different ones, easy to read, forgiving to type', () => {
  const codes = twoStep.newRecoveryCodes();
  assert.strictEqual(codes.length, 10);
  assert.strictEqual(new Set(codes).size, 10);
  for (const c of codes) {
    assert.match(c, /^[a-hjkmnp-z2-9]{5}-[a-hjkmnp-z2-9]{5}$/);
    assert.strictEqual(twoStep.cleanRecoveryCode(c), c.replace('-', ''));
    assert.strictEqual(twoStep.cleanRecoveryCode(` ${c.toUpperCase().replace('-', ' ')} `), c.replace('-', ''));
    assert.strictEqual(twoStep.looksLikeCode(c), false);
  }
  assert.strictEqual(twoStep.newRecoveryCodes(3).length, 3);
  for (const bad of ['', 'abcde-fghj', 'abcde-fghjkm', 'abcde-fghi1', '123456', null, undefined, 5, 'x'.repeat(500)]) {
    assert.strictEqual(twoStep.cleanRecoveryCode(bad), '', String(bad));
  }
});
