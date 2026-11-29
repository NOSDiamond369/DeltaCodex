import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createPairingCode, createPkcePair, safeEqualString, sha256Hex } from '../lib/security.js';

test('safeEqualString handles equal, unequal, empty and length-mismatched inputs', () => {
  assert.equal(safeEqualString('secret', 'secret'), true);
  assert.equal(safeEqualString('secret', 'secreT'), false);
  assert.equal(safeEqualString('', ''), false);
  assert.equal(safeEqualString('short', 'longer'), false);
  assert.equal(safeEqualString(null, 'null'), false);
});

test('sha256Hex returns a stable SHA-256 digest', () => {
  assert.equal(sha256Hex('hello'), createHash('sha256').update('hello').digest('hex'));
  assert.equal(sha256Hex('hello').length, 64);
});

test('pairing codes are URL-safe, high entropy, and distinct', () => {
  const first = createPairingCode();
  const second = createPairingCode();
  assert.match(first, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(first, second);
});

test('PKCE challenge is the base64url SHA-256 of its verifier', () => {
  const { verifier, challenge } = createPkcePair();
  assert.match(verifier, /^[A-Za-z0-9_-]{64}$/);
  assert.equal(challenge, createHash('sha256').update(verifier).digest('base64url'));
  assert.match(challenge, /^[A-Za-z0-9_-]{43}$/);
});
