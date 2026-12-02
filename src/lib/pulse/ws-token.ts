import { createHmac, timingSafeEqual } from 'node:crypto';

import { z } from 'zod';

// Short-lived tokens that let a signed-in viewer open the PortfolioPulse
// WebSocket. The app (Vercel) mints one per connect after checking the
// session; API Gateway's $connect authorizer verifies it before any
// connection exists. Browsers cannot set headers on a WebSocket, so the
// token rides in the query string, which is why it lives for a minute,
// names its audience, and is never logged.
//
// Format: base64url(JSON { uid, exp, aud }) "." base64url(HMAC-SHA256)
// over the encoded payload, the same shape as a compact JWS without the
// header (one algorithm, nothing to negotiate). The same secret lives in
// Vercel env and in SSM Parameter Store for the authorizer, never in
// Terraform state. Pure node:crypto, so the app, the authorizer Lambda,
// and the local socket server share this file.

export const WS_TOKEN_AUDIENCE = 'pulse-ws';
export const WS_TOKEN_TTL_MS = 60_000;
/** Longest lifetime a valid token may claim; anything longer was not minted here. */
export const MAX_WS_TOKEN_TTL_MS = 5 * 60_000;
/** `openssl rand -hex 32` gives 64 characters; refuse anything under 32. */
export const MIN_WS_SECRET_LENGTH = 32;
const MAX_TOKEN_LENGTH = 512;
const BASE64URL = /^[A-Za-z0-9_-]+$/;

const payloadSchema = z.object({
  uid: z.string().min(1).max(128),
  exp: z.number().int().positive(),
  aud: z.string(),
});

function assertSecret(secret: string): void {
  // A short or empty secret is a deploy mistake (an unset variable, a
  // placeholder); fail loudly rather than sign with it.
  if (secret.length < MIN_WS_SECRET_LENGTH) {
    throw new Error(`the Pulse WebSocket secret must be at least ${MIN_WS_SECRET_LENGTH} characters`);
  }
}

function signature(secret: string, payloadPart: string): string {
  return createHmac('sha256', secret).update(payloadPart).digest('base64url');
}

export function mintWsToken(
  userId: string,
  secret: string,
  now = Date.now(),
  ttlMs = WS_TOKEN_TTL_MS,
): { token: string; expiresAt: number } {
  assertSecret(secret);
  if (userId.length === 0) throw new Error('a token needs a user id');
  if (!(ttlMs > 0 && ttlMs <= MAX_WS_TOKEN_TTL_MS)) {
    throw new Error(`token lifetime must be in (0, ${MAX_WS_TOKEN_TTL_MS}] ms`);
  }
  const expiresAt = now + ttlMs;
  const payloadPart = Buffer.from(
    JSON.stringify({ uid: userId, exp: expiresAt, aud: WS_TOKEN_AUDIENCE }),
  ).toString('base64url');
  return { token: `${payloadPart}.${signature(secret, payloadPart)}`, expiresAt };
}

export type WsTokenFailure =
  | 'malformed'
  | 'bad-signature'
  | 'wrong-audience'
  | 'expired'
  | 'too-long-lived';

export type WsTokenVerdict =
  | { ok: true; userId: string; expiresAt: number }
  | { ok: false; reason: WsTokenFailure };

export function verifyWsToken(token: unknown, secret: string, now = Date.now()): WsTokenVerdict {
  assertSecret(secret);
  const fail = (reason: WsTokenFailure): WsTokenVerdict => ({ ok: false, reason });

  if (typeof token !== 'string' || token.length === 0 || token.length > MAX_TOKEN_LENGTH) {
    return fail('malformed');
  }
  const parts = token.split('.');
  if (parts.length !== 2 || !BASE64URL.test(parts[0]) || !BASE64URL.test(parts[1])) {
    return fail('malformed');
  }
  const [payloadPart, signaturePart] = parts;

  // Compare the encoded signatures, so only the one canonical encoding is
  // accepted. timingSafeEqual throws on unequal lengths, and a length is
  // not secret, so that check can short-circuit.
  const expected = Buffer.from(signature(secret, payloadPart));
  const given = Buffer.from(signaturePart);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return fail('bad-signature');
  }

  // Signature first, parse second: nothing is parsed unless this secret signed it.
  let payload: z.infer<typeof payloadSchema>;
  try {
    const parsed = payloadSchema.safeParse(
      JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8')),
    );
    if (!parsed.success) return fail('malformed');
    payload = parsed.data;
  } catch {
    return fail('malformed');
  }
  if (payload.aud !== WS_TOKEN_AUDIENCE) return fail('wrong-audience');
  if (payload.exp <= now) return fail('expired');
  if (payload.exp - now > MAX_WS_TOKEN_TTL_MS) return fail('too-long-lived');
  return { ok: true, userId: payload.uid, expiresAt: payload.exp };
}

// --- App configuration ------------------------------------------------------

export interface WsConfig {
  /** Socket base URL; the client appends ?token=... */
  url: string;
  secret: string;
}

export type WsConfigFailure = 'unset' | 'invalid-url' | 'insecure-url' | 'weak-secret';

export type WsConfigResult = { ok: true; config: WsConfig } | { ok: false; reason: WsConfigFailure };

/**
 * Live push is on only when both PULSE_WS_URL and PULSE_WS_SECRET are set
 * and sane; otherwise the tile keeps polling. Production requires wss://,
 * because the token travels in the URL.
 */
export function readWsConfig(env: Record<string, string | undefined> = process.env): WsConfigResult {
  const rawUrl = env.PULSE_WS_URL?.trim();
  const secret = env.PULSE_WS_SECRET?.trim();
  if (!rawUrl || !secret) return { ok: false, reason: 'unset' };

  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { ok: false, reason: 'invalid-url' };
  }
  // The token must be the only query parameter, and a fragment is meaningless here.
  if (url.search !== '' || url.hash !== '' || url.username !== '' || url.password !== '') {
    return { ok: false, reason: 'invalid-url' };
  }
  const local = env.NODE_ENV !== 'production';
  if (!(url.protocol === 'wss:' || (local && url.protocol === 'ws:'))) {
    return { ok: false, reason: url.protocol === 'ws:' ? 'insecure-url' : 'invalid-url' };
  }
  if (secret.length < MIN_WS_SECRET_LENGTH) return { ok: false, reason: 'weak-secret' };
  return { ok: true, config: { url: rawUrl, secret } };
}

/** Body of GET /api/pulse/ws-token. */
export type WsTokenResponse =
  | { enabled: false }
  | { enabled: true; url: string; token: string; expiresAt: number };
