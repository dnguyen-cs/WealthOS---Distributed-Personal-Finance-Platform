// PortfolioPulse WebSocket $connect authorizer (API Gateway REQUEST
// authorizer). Verifies the short-lived token the app minted
// (lib/pulse/ws-token.ts) before any connection exists, so a forged or
// stale connect never reaches the ws Lambda or the table. The user id it
// returns as context is handed by API Gateway to every later route on the
// same connection, which is how `ping` and `$disconnect` know who is
// talking without a table read.
//
// The secret comes from SSM Parameter Store (SecureString, created outside
// Terraform so it never enters state) and is cached per container. A token
// is never logged; a rejection logs only its reason.
import type { APIGatewayAuthorizerResult, APIGatewayRequestAuthorizerEvent } from 'aws-lambda';

import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';

import { describeError } from '@/lib/log';
import { verifyWsToken } from '@/lib/pulse/ws-token';

/** How long a container trusts its cached copy of the secret. */
export const SECRET_CACHE_MS = 5 * 60_000;
/**
 * A token that fails the signature check triggers one re-read if the cached
 * secret is at least this old, so a rotation takes effect within seconds
 * instead of after the full cache lifetime, while a flood of forged tokens
 * costs at most one SSM call per container per interval.
 */
export const SECRET_RECHECK_MS = 30_000;

export interface AuthorizerDeps {
  loadSecret: () => Promise<string>;
  now?: () => number;
}

export type WsAuthorizerContext = { userId: string };

export function createAuthorizer({ loadSecret, now = Date.now }: AuthorizerDeps) {
  let cached: { secret: string; fetchedAt: number } | null = null;

  async function secret(maxAgeMs: number): Promise<string> {
    if (cached && now() - cached.fetchedAt < maxAgeMs) return cached.secret;
    cached = { secret: await loadSecret(), fetchedAt: now() };
    return cached.secret;
  }

  return async function handler(
    event: APIGatewayRequestAuthorizerEvent,
  ): Promise<APIGatewayAuthorizerResult> {
    const token = event.queryStringParameters?.token;

    let verdict;
    try {
      verdict = verifyWsToken(token, await secret(SECRET_CACHE_MS), now());
      if (!verdict.ok && verdict.reason === 'bad-signature') {
        // Possibly a rotation this container has not seen yet.
        verdict = verifyWsToken(token, await secret(SECRET_RECHECK_MS), now());
      }
    } catch (error) {
      // No secret means no decision: fail closed (API Gateway answers 500,
      // the tile falls back to polling), and say why without the value.
      console.error(`[pulse-ws-authorizer] cannot verify: ${describeError(error)}`);
      throw new Error('authorizer unavailable');
    }

    if (!verdict.ok) {
      console.log(`[pulse-ws-authorizer] rejected: ${verdict.reason}`);
      // The one error message API Gateway maps to 401 Unauthorized.
      throw new Error('Unauthorized');
    }
    return {
      principalId: verdict.userId,
      policyDocument: {
        Version: '2012-10-17',
        Statement: [{ Action: 'execute-api:Invoke', Effect: 'Allow', Resource: event.methodArn }],
      },
      context: { userId: verdict.userId } satisfies WsAuthorizerContext,
    };
  };
}

const ssm = new SSMClient({ region: process.env.AWS_REGION ?? 'us-east-1' });

async function loadSecretFromSsm(): Promise<string> {
  const name = process.env.PULSE_WS_SECRET_PARAM ?? '/wealthos/pulse-ws-secret';
  const result = await ssm.send(new GetParameterCommand({ Name: name, WithDecryption: true }));
  const value = result.Parameter?.Value?.trim();
  if (!value) throw new Error(`SSM parameter ${name} is empty`);
  return value;
}

export const handler = createAuthorizer({ loadSecret: loadSecretFromSsm });
