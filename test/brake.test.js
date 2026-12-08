'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Brake } = require('../lib/brake');

test('pauses a key at its limit, and forgets it when the window is over', () => {
  const b = new Brake(3, { windowMs: 1000 });
  for (let i = 0; i < 3; i++) { assert.equal(b.blocked('a', 0), false); b.note('a', 0); }
  assert.equal(b.blocked('a', 0), true);
  assert.equal(b.blocked('b', 0), false);
  assert.equal(b.blocked('a', 1001), false);
  b.note('a', 1001);
  assert.equal(b.blocked('a', 1001), false);
});

test('clear forgets one key', () => {
  const b = new Brake(1);
  b.note('a'); b.note('b');
  b.clear('a');
  assert.equal(b.blocked('a'), false);
  assert.equal(b.blocked('b'), true);
});

test('a full table still counts new keys: expired ones go first, then the oldest', () => {
  const b = new Brake(2, { windowMs: 1000, max: 3 });
  b.note('old', 0);
  b.note('x', 500); b.note('y', 500);
  b.note('new', 1200);                  // 'old' has expired and makes room
  assert.equal(b.size, 3);
  b.note('new', 1200);
  assert.equal(b.blocked('new', 1200), true);
  b.note('newer', 1300);                // nothing expired: the oldest ('x') goes
  assert.equal(b.size, 3);
  b.note('newer', 1300);
  assert.equal(b.blocked('newer', 1300), true);
  assert.equal(b.counts.has('x'), false);
});
