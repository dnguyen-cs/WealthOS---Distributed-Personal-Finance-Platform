// Local stand-in for the PortfolioPulse WebSocket API, wrapping the real
// $connect authorizer and the real route handler (see
// scripts/lib/pulse-ws-local-server.ts for the contract it serves):
//
//   DYNAMODB_ENDPOINT=http://localhost:8000 AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test \
//   PULSE_WS_SECRET=<same value as the app's> pnpm exec tsx scripts/pulse-ws-local.ts
//
// Then point the app at it (PULSE_WS_URL=ws://localhost:3001) and the local
// consumer and ingest at its management API
// (PULSE_WS_MANAGEMENT_ENDPOINT=http://localhost:3001/live).
//
// Optional: PULSE_WS_LOCAL_PORT (3001), PULSE_WS_LOCAL_DUPLICATE=1,
// PULSE_WS_LOCAL_JITTER_MS=300, PULSE_WS_LOCAL_DROP_DISCONNECT=1,
// PULSE_WS_LOCAL_IDLE_MS and PULSE_WS_LOCAL_MAX_MS (API Gateway's 10 min
// and 2 h by default; lower them to exercise the client's reconnects).
import { ensureLocalPulseTable } from '@/lib/pulse/table';
import { MIN_WS_SECRET_LENGTH } from '@/lib/pulse/ws-token';
import { handler as route } from '@/workers/pulse/ws';
import { createAuthorizer } from '@/workers/pulse/ws-authorizer';

import { startLocalWsServer } from './lib/pulse-ws-local-server';

function envMs(name: string): number | undefined {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

async function main() {
  // The route handler writes connection and viewer items; never let a
  // local tool aim those writes at the real table.
  if (!process.env.DYNAMODB_ENDPOINT) {
    throw new Error('DYNAMODB_ENDPOINT is not set; this stand-in only runs against dynamodb-local');
  }
  const secret = process.env.PULSE_WS_SECRET?.trim() ?? '';
  if (secret.length < MIN_WS_SECRET_LENGTH) {
    throw new Error(`PULSE_WS_SECRET must be set (at least ${MIN_WS_SECRET_LENGTH} characters), the same value the app uses`);
  }
  await ensureLocalPulseTable();

  const server = await startLocalWsServer({
    authorize: createAuthorizer({ loadSecret: async () => secret }),
    route,
    port: envMs('PULSE_WS_LOCAL_PORT') ?? 3001,
    duplicate: process.env.PULSE_WS_LOCAL_DUPLICATE === '1',
    jitterMs: envMs('PULSE_WS_LOCAL_JITTER_MS'),
    dropDisconnect: process.env.PULSE_WS_LOCAL_DROP_DISCONNECT === '1',
    idleTimeoutMs: envMs('PULSE_WS_LOCAL_IDLE_MS'),
    maxConnectionMs: envMs('PULSE_WS_LOCAL_MAX_MS'),
  });
  console.log(
    `[pulse-ws-local] sockets on ${server.url}, management API on ${server.managementEndpoint}`,
  );

  const shutdown = () => {
    server
      .close()
      .then(() => process.exit(0))
      .catch(() => process.exit(1));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
