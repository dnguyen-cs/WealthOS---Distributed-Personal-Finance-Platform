import { createDecipheriv } from 'node:crypto';

// Version 1 of Plaid token encryption (until 2026-12-02): AES-256-GCM under
// one 32-byte key from PLAID_TOKEN_ENC_KEY, payload iv (12) | tag (16) |
// ciphertext in base64, not bound to its row. New tokens use envelope
// encryption (src/lib/plaid/token-vault.ts); this only reads rows written
// before that, which src/lib/plaid/tokens.ts upgrades on first use.
const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12;
const TAG_LENGTH = 16;

function encryptionKey(): Buffer {
  const hex = process.env.PLAID_TOKEN_ENC_KEY;
  if (!hex || hex.length !== 64) {
    throw new Error('PLAID_TOKEN_ENC_KEY must be 32 bytes of hex (generate: openssl rand -hex 32)');
  }
  return Buffer.from(hex, 'hex');
}

export function decryptLegacyToken(payload: string): string {
  const raw = Buffer.from(payload, 'base64');
  const iv = raw.subarray(0, IV_LENGTH);
  const tag = raw.subarray(IV_LENGTH, IV_LENGTH + TAG_LENGTH);
  const ciphertext = raw.subarray(IV_LENGTH + TAG_LENGTH);
  const decipher = createDecipheriv(ALGORITHM, encryptionKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}
