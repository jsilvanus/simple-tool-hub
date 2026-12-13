// Encryption at rest for provider tokens and pending-connection code verifiers.
// AES-256-GCM with a key ring from GATEWAY_TOKEN_KEYS=kid1:base64,kid2:base64 (the first entry is the
// active key; every key must decode to 32 bytes). A blob is self-describing:
//   [1 byte kid length][kid][12-byte IV][16-byte tag][ciphertext]
// The AAD binds the blob to its row, so it cannot be copied to another user, provider or account.
// Key material and plaintext never appear in an error message.
import crypto from 'node:crypto';

const KID_RE = /^[A-Za-z0-9_-]{1,32}$/;
const B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

export class CryptoError extends Error {
  /** @param {'unknown_kid' | 'decrypt_failed' | 'malformed'} code */
  constructor(code) {
    super(code);
    this.name = 'CryptoError';
    this.code = code;
  }
}

/**
 * @typedef {{ activeKid: string, keys: Map<string, Buffer> }} KeyRing
 */

/**
 * Parses GATEWAY_TOKEN_KEYS. Throws a message that names the problem, never a key value.
 * @param {string | undefined} value
 * @returns {KeyRing}
 */
export function parseKeyRing(value) {
  const entries = String(value ?? '').split(',').map((e) => e.trim()).filter(Boolean);
  if (entries.length === 0) throw new Error('GATEWAY_TOKEN_KEYS must hold at least one kid:base64 key');
  /** @type {Map<string, Buffer>} */
  const keys = new Map();
  for (const entry of entries) {
    const at = entry.indexOf(':');
    if (at <= 0) throw new Error('GATEWAY_TOKEN_KEYS entries must be kid:base64');
    const kid = entry.slice(0, at);
    const encoded = entry.slice(at + 1);
    if (!KID_RE.test(kid)) throw new Error('GATEWAY_TOKEN_KEYS key ids must be 1-32 letters, digits, "-" or "_"');
    if (keys.has(kid)) throw new Error(`GATEWAY_TOKEN_KEYS repeats key id ${kid}`);
    if (!B64_RE.test(encoded)) throw new Error(`GATEWAY_TOKEN_KEYS key ${kid} is not base64`);
    const key = Buffer.from(encoded, 'base64');
    if (key.length !== KEY_BYTES) throw new Error(`GATEWAY_TOKEN_KEYS key ${kid} must decode to ${KEY_BYTES} bytes`);
    keys.set(kid, key);
  }
  return { activeKid: /** @type {string} */ (entries[0].slice(0, entries[0].indexOf(':'))), keys };
}

/**
 * The kid stored in a blob, without decrypting it.
 * @param {Buffer} blob
 * @returns {string}
 */
export function kidOf(blob) {
  if (!Buffer.isBuffer(blob) || blob.length < 1 + IV_BYTES + TAG_BYTES) throw new CryptoError('malformed');
  const kidLength = blob[0];
  if (kidLength === 0 || blob.length < 1 + kidLength + IV_BYTES + TAG_BYTES) throw new CryptoError('malformed');
  return blob.subarray(1, 1 + kidLength).toString('utf8');
}

/**
 * @param {KeyRing} ring
 */
export function createCipher(ring) {
  if (!ring.keys.has(ring.activeKid)) throw new Error('the active key id is not in the key ring');
  return {
    activeKid: ring.activeKid,
    /**
     * Encrypts UTF-8 text under the active key.
     * @param {string} plaintext @param {string} aad
     * @returns {Buffer}
     */
    encrypt(plaintext, aad) {
      const iv = crypto.randomBytes(IV_BYTES);
      const cipher = crypto.createCipheriv('aes-256-gcm', /** @type {Buffer} */ (ring.keys.get(ring.activeKid)), iv, { authTagLength: TAG_BYTES });
      cipher.setAAD(Buffer.from(aad, 'utf8'));
      const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
      const kid = Buffer.from(ring.activeKid, 'utf8');
      return Buffer.concat([Buffer.from([kid.length]), kid, iv, cipher.getAuthTag(), body]);
    },
    /**
     * Decrypts a blob with the key it names. Throws CryptoError: unknown_kid when the key is not in the
     * ring, decrypt_failed when the tag, the AAD or the key does not match.
     * @param {Buffer} blob @param {string} aad
     * @returns {string}
     */
    decrypt(blob, aad) {
      const kid = kidOf(blob);
      const key = ring.keys.get(kid);
      if (!key) throw new CryptoError('unknown_kid');
      const offset = 1 + Buffer.byteLength(kid, 'utf8');
      const iv = blob.subarray(offset, offset + IV_BYTES);
      const tag = blob.subarray(offset + IV_BYTES, offset + IV_BYTES + TAG_BYTES);
      const body = blob.subarray(offset + IV_BYTES + TAG_BYTES);
      try {
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
        decipher.setAAD(Buffer.from(aad, 'utf8'));
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
      } catch {
        throw new CryptoError('decrypt_failed');
      }
    },
  };
}

/** @typedef {ReturnType<typeof createCipher>} TokenCipher */
