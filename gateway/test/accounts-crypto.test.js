// Token encryption: round trip, AAD binding, key ring parsing and unknown key ids. No database needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createCipher, CryptoError, kidOf, parseKeyRing } from '../src/accounts/crypto.js';

const key = (byte) => Buffer.alloc(32, byte).toString('base64');
const AAD = 'user-a|tunnus|11111111-1111-1111-1111-111111111111';

function cipherFor(spec) {
  return createCipher(parseKeyRing(spec));
}

test('a payload round-trips under the active key, and the stored blob names that key', () => {
  const cipher = cipherFor(`k1:${key(1)}`);
  const plaintext = JSON.stringify({ access_token: 'at-secret-value', refresh_token: 'rt-secret-value' });
  const blob = cipher.encrypt(plaintext, AAD);
  assert.equal(kidOf(blob), 'k1');
  assert.ok(!blob.toString('utf8').includes('at-secret-value'), 'the plaintext is not visible in the blob');
  assert.equal(cipher.decrypt(blob, AAD), plaintext);
});

test('each encryption uses a fresh IV, so equal plaintexts give different blobs', () => {
  const cipher = cipherFor(`k1:${key(1)}`);
  assert.notDeepEqual(cipher.encrypt('same', AAD), cipher.encrypt('same', AAD));
});

test('a blob does not decrypt under another row\'s AAD (another user, provider or account)', () => {
  const cipher = cipherFor(`k1:${key(1)}`);
  const blob = cipher.encrypt('secret', AAD);
  for (const other of [
    'user-b|tunnus|11111111-1111-1111-1111-111111111111',
    'user-a|other|11111111-1111-1111-1111-111111111111',
    'user-a|tunnus|22222222-2222-2222-2222-222222222222',
  ]) {
    assert.throws(() => cipher.decrypt(blob, other), (err) => err instanceof CryptoError && err.code === 'decrypt_failed');
  }
});

test('a tampered blob fails to decrypt', () => {
  const cipher = cipherFor(`k1:${key(1)}`);
  const blob = cipher.encrypt('secret', AAD);
  const flipped = Buffer.from(blob);
  flipped[flipped.length - 1] ^= 0x01;
  assert.throws(() => cipher.decrypt(flipped, AAD), CryptoError);
  assert.throws(() => cipher.decrypt(blob.subarray(0, 10), AAD), (err) => /** @type {any} */ (err).code === 'malformed');
});

test('a blob under a key that is not in the ring fails with unknown_kid', () => {
  const old = cipherFor(`old:${key(1)}`);
  const current = cipherFor(`new:${key(2)}`);
  const blob = old.encrypt('secret', AAD);
  assert.throws(() => current.decrypt(blob, AAD), (err) => err instanceof CryptoError && err.code === 'unknown_kid');
});

test('the first key in the ring is the active one; older keys still decrypt', () => {
  const ring = parseKeyRing(`new:${key(2)},old:${key(1)}`);
  assert.equal(ring.activeKid, 'new');
  const oldOnly = cipherFor(`old:${key(1)}`);
  const newer = createCipher(ring);
  const blob = oldOnly.encrypt('from-old', AAD);
  assert.equal(newer.decrypt(blob, AAD), 'from-old');
  assert.equal(kidOf(newer.encrypt('x', AAD)), 'new');
});

test('the key ring rejects malformed entries, and no message contains key material', () => {
  const secret = key(7);
  const cases = [
    [undefined, /must hold at least one/],
    ['', /must hold at least one/],
    [`nokid`, /must be kid:base64/],
    [`bad.kid:${secret}`, /key ids must be/],
    [`a:${secret},a:${key(3)}`, /repeats key id a/],
    [`a:not*base64!`, /is not base64/],
    [`a:${Buffer.alloc(16).toString('base64')}`, /must decode to 32 bytes/],
  ];
  for (const [value, pattern] of cases) {
    assert.throws(() => parseKeyRing(/** @type {string} */ (value)), (err) => {
      const message = /** @type {Error} */ (err).message;
      assert.match(message, /** @type {RegExp} */ (pattern));
      assert.ok(!message.includes(secret), 'no key value in the message');
      return true;
    });
  }
});

test('the active key must be in the ring; the random key bytes are used directly', () => {
  const ring = parseKeyRing(`k1:${key(1)}`);
  ring.activeKid = 'missing';
  assert.throws(() => createCipher(ring), /active key id is not in the key ring/);
  const raw = Buffer.alloc(32, 9);
  const blob = createCipher(parseKeyRing(`k9:${raw.toString('base64')}`)).encrypt('v', AAD);
  const decipher = crypto.createDecipheriv('aes-256-gcm', raw, blob.subarray(1 + 2, 1 + 2 + 12), { authTagLength: 16 });
  decipher.setAAD(Buffer.from(AAD));
  decipher.setAuthTag(blob.subarray(1 + 2 + 12, 1 + 2 + 12 + 16));
  assert.equal(Buffer.concat([decipher.update(blob.subarray(1 + 2 + 12 + 16)), decipher.final()]).toString(), 'v');
});
