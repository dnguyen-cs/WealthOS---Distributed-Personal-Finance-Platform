import { Agent } from 'node:https';

import {
  ApiGatewayManagementApiClient,
  PostToConnectionCommand,
} from '@aws-sdk/client-apigatewaymanagementapi';
import { DeleteCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { NodeHttpHandler } from '@smithy/node-http-handler';

import { describeError } from '@/lib/log';
import { CONNECTION_SK_PREFIX, dynamo, keys, pulseTable, WS_PARTITION } from '@/lib/pulse/table';
import type { PulseSessionMessage, PulseTick, SessionState, Unsent } from '@/lib/pulse/types';

// Pushing PortfolioPulse updates to open WebSockets (API Gateway management
// API). The consumer sends a tick after every committed batch and the
// ingest sends session transitions; both go through an Audience:
//
//   const audience = openAudience();   // starts listing connections now
//   ...commit...
//   await audience.send(message);      // after the commit; never throws
//
// Listing starts before the commit so its read overlaps the write. Sending
// is bounded three ways (10 posts in flight, 800 ms per post, 1 s overall),
// because a consumer invocation that runs long delays the next batch on
// its shard. A connection API Gateway reports Gone is forgotten; any other
// failure is counted and logged. Nothing here throws: the data is already
// committed, and a viewer who misses a push heals on the next tick (ticks
// carry absolute state) or on reconnect (fresh snapshot). With
// PULSE_WS_MANAGEMENT_ENDPOINT unset, push is off and nothing is read.

export const PUSH_CONCURRENCY = 10;
export const PUSH_REQUEST_TIMEOUT_MS = 800;
export const PUSH_BUDGET_MS = 1_000;

export type PushMessage = Unsent<PulseTick | PulseSessionMessage>;

export interface PushSummary {
  /** connections listed (0 when listing failed) */
  connections: number;
  ok: number;
  /** closed connections, now forgotten */
  gone: number;
  /** errors and timeouts, plus 1 when listing failed */
  failed: number;
  /** connections never tried because the budget ran out */
  skipped: number;
  ms: number;
}

export interface PushDeps {
  listConnections(): Promise<string[]>;
  /** Must reject with a GoneException (or HTTP 410) for a closed connection. */
  post(connectionId: string, payload: Uint8Array, signal: AbortSignal): Promise<void>;
  forget(connectionId: string): Promise<void>;
  report?(message: PushMessage['type'], summary: PushSummary, firstFailure: string | null): void;
  now?(): number;
  concurrency?: number;
  requestTimeoutMs?: number;
  budgetMs?: number;
}

export interface Audience {
  /** Resolves once every post has finished, failed, or run out of budget; never rejects. */
  send(message: PushMessage): Promise<PushSummary | null>;
}

export function isGone(error: unknown): boolean {
  const candidate = error as { name?: unknown; $metadata?: { httpStatusCode?: unknown } } | null;
  return candidate?.name === 'GoneException' || candidate?.$metadata?.httpStatusCode === 410;
}

/** Rejects when the signal aborts, so a transport that ignores aborts still cannot hold a slot. */
function whenAborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(new Error(`push timed out`)), { once: true });
  });
}

export function createAudience(deps: PushDeps): Audience {
  const now = deps.now ?? Date.now;
  const concurrency = deps.concurrency ?? PUSH_CONCURRENCY;
  const requestTimeoutMs = deps.requestTimeoutMs ?? PUSH_REQUEST_TIMEOUT_MS;
  const budgetMs = deps.budgetMs ?? PUSH_BUDGET_MS;
  const report = deps.report ?? reportSummary;

  let listingFailure: string | null = null;
  const listed = deps.listConnections().catch((error: unknown) => {
    listingFailure = `listing connections failed: ${describeError(error)}`;
    return [] as string[];
  });

  return {
    async send(message) {
      try {
        const connectionIds = await listed;
        if (listingFailure) {
          const summary = { connections: 0, ok: 0, gone: 0, failed: 1, skipped: 0, ms: 0 };
          report(message.type, summary, listingFailure);
          return summary;
        }
        if (connectionIds.length === 0) return null;

        // One stamp for the whole broadcast, taken right before the first post.
        const started = now();
        const payload = Buffer.from(JSON.stringify({ ...message, sentAt: started }));
        const deadline = started + budgetMs;
        const summary: PushSummary = {
          connections: connectionIds.length,
          ok: 0,
          gone: 0,
          failed: 0,
          skipped: 0,
          ms: 0,
        };
        let firstFailure: string | null = null;
        const goneIds: string[] = [];

        let next = 0;
        const worker = async () => {
          while (next < connectionIds.length) {
            const remaining = deadline - now();
            if (remaining <= 0) return;
            const connectionId = connectionIds[next++];
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), Math.min(requestTimeoutMs, remaining));
            try {
              await Promise.race([
                deps.post(connectionId, payload, controller.signal),
                whenAborted(controller.signal),
              ]);
              summary.ok += 1;
            } catch (error) {
              if (isGone(error)) {
                summary.gone += 1;
                goneIds.push(connectionId);
              } else {
                summary.failed += 1;
                firstFailure ??= describeError(error);
              }
            } finally {
              clearTimeout(timer);
            }
          }
        };
        await Promise.all(
          Array.from({ length: Math.min(concurrency, connectionIds.length) }, worker),
        );
        summary.skipped = connectionIds.length - next;

        await Promise.all(
          goneIds.map((connectionId) =>
            deps.forget(connectionId).catch((error: unknown) => {
              firstFailure ??= `forgetting a gone connection failed: ${describeError(error)}`;
            }),
          ),
        );
        summary.ms = now() - started;
        report(message.type, summary, firstFailure);
        return summary;
      } catch (error) {
        console.error(`[pulse-push] ${message.type} push failed: ${describeError(error)}`);
        return null;
      }
    },
  };
}

/**
 * One log line per broadcast that reached at least one connection. Inside
 * Lambda it is CloudWatch Embedded Metric Format, so the counts become
 * metrics (namespace WealthOS/Pulse) with no extra API calls, and
 * PushFailed can alarm: push errors never reach the DLQ by design.
 */
export function reportSummary(
  message: PushMessage['type'],
  summary: PushSummary,
  firstFailure: string | null,
): void {
  const text =
    `${message} to ${summary.ok}/${summary.connections} in ${summary.ms}ms ` +
    `(gone ${summary.gone}, failed ${summary.failed}, skipped ${summary.skipped})` +
    (firstFailure ? `; first failure: ${firstFailure}` : '');
  const fn = process.env.AWS_LAMBDA_FUNCTION_NAME;
  if (!fn) {
    console.log(`[pulse-push] ${text}`);
    return;
  }
  console.log(
    JSON.stringify({
      _aws: {
        Timestamp: Date.now(),
        CloudWatchMetrics: [
          {
            Namespace: 'WealthOS/Pulse',
            Dimensions: [['Function']],
            Metrics: [
              { Name: 'PushConnections', Unit: 'Count' },
              { Name: 'PushFailed', Unit: 'Count' },
              { Name: 'PushGone', Unit: 'Count' },
              { Name: 'PushSkipped', Unit: 'Count' },
              { Name: 'PushMs', Unit: 'Milliseconds' },
            ],
          },
        ],
      },
      Function: fn,
      PushConnections: summary.connections,
      PushFailed: summary.failed,
      PushGone: summary.gone,
      PushSkipped: summary.skipped,
      PushMs: summary.ms,
      message: `[pulse-push] ${text}`,
    }),
  );
}

// --- Default wiring ------------------------------------------------------------

export function pushEndpoint(): string | null {
  return process.env.PULSE_WS_MANAGEMENT_ENDPOINT?.trim() || null;
}

const clients = new Map<string, ApiGatewayManagementApiClient>();

function managementClient(endpoint: string): ApiGatewayManagementApiClient {
  let client = clients.get(endpoint);
  if (!client) {
    client = new ApiGatewayManagementApiClient({
      region: process.env.AWS_REGION ?? 'us-east-1',
      // e.g. https://<api-id>.execute-api.us-east-1.amazonaws.com/live, or
      // the local stand-in (scripts/pulse-ws-local.ts).
      endpoint,
      // A retry would land after the budget; the next tick carries the same state.
      maxAttempts: 1,
      requestHandler: new NodeHttpHandler({
        connectionTimeout: PUSH_REQUEST_TIMEOUT_MS,
        requestTimeout: PUSH_REQUEST_TIMEOUT_MS,
        // Warm sockets across invocations: a TLS handshake per post would
        // cost more than the post itself.
        httpsAgent: new Agent({ keepAlive: true, maxSockets: PUSH_CONCURRENCY }),
      }),
    });
    clients.set(endpoint, client);
  }
  return client;
}

export function postVia(endpoint: string): PushDeps['post'] {
  return async (connectionId, payload, signal) => {
    await managementClient(endpoint).send(
      new PostToConnectionCommand({ ConnectionId: connectionId, Data: payload }),
      { abortSignal: signal },
    );
  };
}

async function listOpenConnectionIds(): Promise<string[]> {
  const ids: string[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    // Eventually consistent on purpose: a socket opened a moment ago may
    // miss this one tick, and its client fetched a snapshot on connect.
    const page = await dynamo.send(
      new QueryCommand({
        TableName: pulseTable(),
        KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
        FilterExpression: 'expiresAt > :now',
        ProjectionExpression: 'connectionId',
        ExpressionAttributeValues: {
          ':pk': WS_PARTITION,
          ':prefix': CONNECTION_SK_PREFIX,
          ':now': Math.floor(Date.now() / 1000),
        },
        ExclusiveStartKey: startKey,
      }),
    );
    for (const item of page.Items ?? []) {
      if (typeof item.connectionId === 'string') ids.push(item.connectionId);
    }
    startKey = page.LastEvaluatedKey;
  } while (startKey);
  return ids;
}

async function forgetConnection(connectionId: string): Promise<void> {
  await dynamo.send(
    new DeleteCommand({ TableName: pulseTable(), Key: keys.connection(connectionId) }),
  );
}

const SILENT: Audience = { send: async () => null };

/** The audience for one broadcast; silent (and free) when push is off. */
export function openAudience(): Audience {
  const endpoint = pushEndpoint();
  if (!endpoint) return SILENT;
  return createAudience({
    listConnections: listOpenConnectionIds,
    post: postVia(endpoint),
    forget: forgetConnection,
  });
}

/** Ingest side: announce a session transition (null = the session ended). */
export function broadcastSession(session: SessionState | null): Promise<PushSummary | null> {
  return openAudience().send({ type: 'session', session });
}
