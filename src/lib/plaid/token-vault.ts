import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

import { DecryptCommand, GenerateDataKeyCommand, KMSClient } from '@aws-sdk/client-kms';

import { decryptLegacyToken } from '@/lib/crypto';

// Plaid access tokens at rest (security review finding 3, Phase 10 step 3).
//
// Version 2, envelope encryption: each item gets its own 256-bit data key
// from AWS KMS (GenerateDataKey), the token is sealed with AES-256-GCM
// under it, and only the KMS-encrypted copy of the key is stored. Both
// layers are bound to the row: the KMS encryption context and the GCM
// additional data name the Plaid item and the user, so a ciphertext copied
// onto another row fails to decrypt, and CloudTrail records every decrypt
// with the item it was for. In local development, where there is no KMS,
// the data key is wrapped by PLAID_TOKEN_ENC_KEY instead, in the same
// format; any Vercel deployment refuses that path.
//
// Version 1, the original: AES-256-GCM under PLAID_TOKEN_ENC_KEY with no
// binding. Still read, so existing rows keep working; src/lib/plaid/tokens.ts
// upgrades them to version 2 on first use.

export const TOKEN_KEY_VERSION = 2;

export interface TokenBinding {
  plaidItemId: string;
  userId: string;
}

export interface SealedToken {
  encryptedAccessToken: string;
  encryptedDataKey: string;
  tokenKeyVersion: number;
}

export interface StoredToken extends TokenBinding {
  encryptedAccessToken: string;
  encryptedDataKey: string | null;
  tokenKeyVersion: number;
}

type EncryptionContext = Record<string, string>;

export interface KeyWrapper {
  readonly name: 'kms' | 'local';
  generateDataKey(context: EncryptionContext): Promise<{ plaintext: Buffer; wrapped: Buffer }>;
  unwrapDataKey(wrapped: Buffer, context: EncryptionContext): Promise<Buffer>;
}

// What the KMS client is used for; a narrow type so tests can pass a fake.
export interface KmsLike {
  send(command: GenerateDataKeyCommand | DecryptCommand): Promise<{
    Plaintext?: Uint8Array;
    CiphertextBlob?: Uint8Array;
  }>;
}

const IV_LENGTH = 12;
const TAG_LENGTH = 16;

function encryptionContext(binding: TokenBinding): EncryptionContext {
  return { purpose: 'plaid-access-token', plaidItemId: binding.plaidItemId, userId: binding.userId };
}

function tokenAad(binding: TokenBinding): Buffer {
  return Buffer.from(`wealthos/plaid-access-token/v2/${binding.plaidItemId}/${binding.userId}`);
}

function contextAad(context: EncryptionContext): Buffer {
  const ordered = Object.keys(context)
    .sort()
    .map((key) => [key, context[key]]);
  return Buffer.from(JSON.stringify(ordered));
}

function seal(key: Buffer, plaintext: Buffer, aad: Buffer): Buffer {
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]);
}

function open(key: Buffer, sealed: Buffer, aad: Buffer): Buffer {
  const decipher = createDecipheriv('aes-256-gcm', key, sealed.subarray(0, IV_LENGTH));
  decipher.setAAD(aad);
  decipher.setAuthTag(sealed.subarray(IV_LENGTH, IV_LENGTH + TAG_LENGTH));
  return Buffer.concat([decipher.update(sealed.subarray(IV_LENGTH + TAG_LENGTH)), decipher.final()]);
}

export function kmsKeyWrapper(keyId: string, client?: KmsLike): KeyWrapper {
  const kms =
    client ??
    (new KMSClient({
      region: process.env.AWS_REGION ?? 'us-east-1',
      ...(process.env.KMS_ENDPOINT ? { endpoint: process.env.KMS_ENDPOINT } : {}),
    }) as unknown as KmsLike);
  return {
    name: 'kms',
    async generateDataKey(context) {
      const out = await kms.send(
        new GenerateDataKeyCommand({ KeyId: keyId, KeySpec: 'AES_256', EncryptionContext: context }),
      );
      if (!out.Plaintext || !out.CiphertextBlob) throw new Error('KMS returned no data key');
      return { plaintext: Buffer.from(out.Plaintext), wrapped: Buffer.from(out.CiphertextBlob) };
    },
    async unwrapDataKey(wrapped, context) {
      const out = await kms.send(
        new DecryptCommand({ KeyId: keyId, CiphertextBlob: wrapped, EncryptionContext: context }),
      );
      if (!out.Plaintext) throw new Error('KMS returned no data key');
      return Buffer.from(out.Plaintext);
    },
  };
}

// Local development only: the same envelope format, with the data key
// wrapped by a 32-byte key from the environment instead of by KMS.
export function localKeyWrapper(masterKeyHex: string): KeyWrapper {
  if (!/^[0-9a-f]{64}$/i.test(masterKeyHex)) {
    throw new Error('PLAID_TOKEN_ENC_KEY must be 32 bytes of hex (openssl rand -hex 32)');
  }
  const master = Buffer.from(masterKeyHex, 'hex');
  return {
    name: 'local',
    async generateDataKey(context) {
      const plaintext = randomBytes(32);
      return { plaintext, wrapped: seal(master, plaintext, contextAad(context)) };
    },
    async unwrapDataKey(wrapped, context) {
      return open(master, wrapped, contextAad(context));
    },
  };
}

export interface TokenVault {
  seal(token: string, binding: TokenBinding): Promise<SealedToken>;
  open(stored: StoredToken): Promise<string>;
}

export function createTokenVault(options: {
  writer: KeyWrapper | Error;
  readers: KeyWrapper[];
  legacyDecrypt?: (payload: string) => string;
}): TokenVault {
  const readers = new Map(options.readers.map((reader) => [reader.name, reader]));
  const legacyDecrypt = options.legacyDecrypt ?? decryptLegacyToken;
  return {
    async seal(token, binding) {
      if (options.writer instanceof Error) throw options.writer;
      const writer = options.writer;
      const { plaintext: dataKey, wrapped } = await writer.generateDataKey(encryptionContext(binding));
      try {
        const sealed = seal(dataKey, Buffer.from(token, 'utf8'), tokenAad(binding));
        return {
          encryptedAccessToken: sealed.toString('base64'),
          encryptedDataKey: `${writer.name}:${wrapped.toString('base64')}`,
          tokenKeyVersion: TOKEN_KEY_VERSION,
        };
      } finally {
        dataKey.fill(0);
      }
    },
    async open(stored) {
      if (stored.tokenKeyVersion === 1) return legacyDecrypt(stored.encryptedAccessToken);
      if (stored.tokenKeyVersion !== TOKEN_KEY_VERSION || !stored.encryptedDataKey) {
        throw new Error(`Unsupported token key version ${stored.tokenKeyVersion}`);
      }
      const separator = stored.encryptedDataKey.indexOf(':');
      const provider = stored.encryptedDataKey.slice(0, separator);
      const reader = readers.get(provider as KeyWrapper['name']);
      if (!reader) throw new Error(`No key wrapper "${provider}" available here`);
      const wrapped = Buffer.from(stored.encryptedDataKey.slice(separator + 1), 'base64');
      const dataKey = await reader.unwrapDataKey(wrapped, encryptionContext(stored));
      try {
        return open(dataKey, Buffer.from(stored.encryptedAccessToken, 'base64'), tokenAad(stored)).toString('utf8');
      } finally {
        dataKey.fill(0);
      }
    },
  };
}

// The vault the app uses, from the environment, built on first use:
// - PLAID_TOKEN_KMS_KEY_ID set: KMS writes and reads (and, off Vercel,
//   local-wrapped development rows can still be read);
// - on Vercel without it: writing fails closed, so a deployment can never
//   fall back to the environment key; legacy rows stay readable;
// - locally without it: the local wrapper over PLAID_TOKEN_ENC_KEY.
let appVault: TokenVault | undefined;

export function tokenVault(): TokenVault {
  if (appVault) return appVault;
  const onVercel = process.env.VERCEL === '1';
  const kmsKeyId = process.env.PLAID_TOKEN_KMS_KEY_ID;
  const localKey = process.env.PLAID_TOKEN_ENC_KEY;
  const local = !onVercel && localKey ? localKeyWrapper(localKey) : undefined;
  const kms = kmsKeyId ? kmsKeyWrapper(kmsKeyId) : undefined;
  const writer =
    kms ??
    local ??
    new Error(
      onVercel
        ? 'PLAID_TOKEN_KMS_KEY_ID is required on Vercel: Plaid tokens are only ever sealed with KMS there'
        : 'Set PLAID_TOKEN_KMS_KEY_ID, or PLAID_TOKEN_ENC_KEY for local development',
    );
  appVault = createTokenVault({ writer, readers: [kms, local].filter((w): w is KeyWrapper => !!w) });
  return appVault;
}
