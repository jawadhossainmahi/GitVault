import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { SecretCipher } from '../../ports';

const ALGO = 'aes-256-gcm';
const IV_BYTES = 12;
const TAG_BYTES = 16;

/**
 * AES-256-GCM with additional authenticated data (AAD).
 *
 * Envelope: v1.<keyId>.<iv>.<ciphertext>.<tag> (base64url parts).
 * The AAD binds a ciphertext to its database row ("credential:<public_id>"):
 * copying an encrypted token into another row makes decryption fail.
 */
export class AesGcmCipher implements SecretCipher {
  readonly keyId: string;
  private readonly keys: Map<string, Buffer>;

  constructor(key: Buffer, previousKeys: Buffer[] = []) {
    if (key.length !== 32) throw new Error('Master key must be exactly 32 bytes.');
    this.keyId = keyIdOf(key);
    this.keys = new Map([[this.keyId, key], ...previousKeys.map((k) => [keyIdOf(k), k] as [string, Buffer])]);
  }

  static fromFile(path: string): AesGcmCipher {
    let raw: string;
    try {
      raw = readFileSync(path, 'utf8').trim();
    } catch (e) {
      throw new Error(`Cannot read the master key file at ${path}. Create one with:\n  head -c 32 /dev/urandom | base64 > master.key\n(${(e as Error).message})`);
    }
    const key = Buffer.from(raw, 'base64');
    if (key.length !== 32) throw new Error(`The master key file at ${path} must contain exactly 32 random bytes, base64-encoded (found ${key.length} bytes).`);
    return new AesGcmCipher(key);
  }

  static generateKeyBase64(): string {
    return randomBytes(32).toString('base64');
  }

  encrypt(plaintext: string, aad: string): string {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv(ALGO, this.keys.get(this.keyId)!, iv, { authTagLength: TAG_BYTES });
    cipher.setAAD(Buffer.from(aad, 'utf8'));
    const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return ['v1', this.keyId, iv.toString('base64url'), ct.toString('base64url'), tag.toString('base64url')].join('.');
  }

  decrypt(envelope: string, aad: string): string {
    const parts = envelope.split('.');
    if (parts.length !== 5 || parts[0] !== 'v1') throw new Error('Unsupported secret format.');
    const [, keyId, ivB64, ctB64, tagB64] = parts as [string, string, string, string, string];
    const key = this.keys.get(keyId);
    if (!key) throw new Error('This secret was encrypted with a different master key.');
    const decipher = createDecipheriv(ALGO, key, Buffer.from(ivB64, 'base64url'), { authTagLength: TAG_BYTES });
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
    try {
      return Buffer.concat([decipher.update(Buffer.from(ctB64, 'base64url')), decipher.final()]).toString('utf8');
    } catch {
      throw new Error('Secret could not be decrypted (tampered, moved to another record, or wrong key).');
    }
  }
}

function keyIdOf(key: Buffer): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 8);
}
