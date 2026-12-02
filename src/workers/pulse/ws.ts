// PortfolioPulse WebSocket routes (API Gateway WebSocket API, one Lambda
// switching on the route key). The $connect authorizer has already
// verified the viewer's token and put their user id in the request
// context, so nothing here parses credentials.
//
//   $connect     cap check, then record the connection and the viewer
//   $disconnect  forget the connection (best effort; push cleans up Gone
//                connections and a TTL catches the rest)
//   ping         keepalive + clock sample: stamp the time, touch the
//                viewer, reply with a pong
//   $default     anything else gets an error reply
//
// Viewer presence is the same SESSION/VIEWERS + VIEWER#<userId> heartbeat
// the polling tile touches, so the ingest's "anyone watching?" check and
// the Stop decision work the same for both transports.
import type {
  APIGatewayEventWebsocketRequestContextV2,
  APIGatewayProxyStructuredResultV2,
  APIGatewayProxyWebsocketEventV2WithRequestContext,
} from 'aws-lambda';

import { DeleteCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';

import { touchViewer } from '@/lib/pulse/lease';
import { CONNECTION_SK_PREFIX, dynamo, keys, pulseTable, WS_PARTITION } from '@/lib/pulse/table';
import {
  pulsePingSchema,
  type PulseConnection,
  type PulseErrorMessage,
  type PulsePong,
} from '@/lib/pulse/types';
import type { WsAuthorizerContext } from '@/workers/pulse/ws-authorizer';

/** Bounds the consumer's fan-out time per batch; past it, viewers poll. */
export const MAX_CONNECTIONS = 50;
/** A few tabs per viewer; a fourth falls back to polling. */
export const MAX_CONNECTIONS_PER_USER = 3;
/** API Gateway closes every connection at 2 hours; 5 minutes of slack. */
export const CONNECTION_TTL_SECONDS = 2 * 60 * 60 + 5 * 60;

type WsRequestContext = APIGatewayEventWebsocketRequestContextV2 & {
  authorizer?: Partial<WsAuthorizerContext> & { principalId?: string };
};

export type WsEvent = APIGatewayProxyWebsocketEventV2WithRequestContext<WsRequestContext>;
export type WsResult = APIGatewayProxyStructuredResultV2;

function reply(statusCode: number, message?: PulsePong | PulseErrorMessage): WsResult {
  return message ? { statusCode, body: JSON.stringify(message) } : { statusCode };
}

function errorReply(statusCode: number, error: string): WsResult {
  return reply(statusCode, { type: 'error', error });
}

/** Open connections that have not outlived their TTL, read strongly consistent. */
async function openConnections(nowSeconds: number): Promise<PulseConnection[]> {
  const connections: PulseConnection[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await dynamo.send(
      new QueryCommand({
        TableName: pulseTable(),
        KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
        // DynamoDB deletes expired items lazily (up to days later), so an
        // item past its TTL is treated as gone rather than counted.
        FilterExpression: 'expiresAt > :now',
        ExpressionAttributeValues: {
          ':pk': WS_PARTITION,
          ':prefix': CONNECTION_SK_PREFIX,
          ':now': nowSeconds,
        },
        ConsistentRead: true,
        ExclusiveStartKey: startKey,
      }),
    );
    connections.push(...((page.Items ?? []) as PulseConnection[]));
    startKey = page.LastEvaluatedKey;
  } while (startKey);
  return connections;
}

async function onConnect(connectionId: string, userId: string): Promise<WsResult> {
  const now = Date.now();
  const nowSeconds = Math.floor(now / 1000);
  // Count, then write: two simultaneous connects can both pass, so the
  // caps can overshoot by the number of concurrent connects. They bound
  // cost, not access, so a soft cap is the right trade for one Query.
  const open = await openConnections(nowSeconds);
  if (open.length >= MAX_CONNECTIONS) {
    console.log(`[pulse-ws] connect refused: ${open.length} connections open`);
    return reply(429);
  }
  if (open.filter((connection) => connection.userId === userId).length >= MAX_CONNECTIONS_PER_USER) {
    console.log('[pulse-ws] connect refused: per-user cap');
    return reply(429);
  }

  // Presence first: if it fails, nothing is recorded for a connection
  // API Gateway is about to refuse.
  await touchViewer(userId);
  const item: PulseConnection = {
    connectionId,
    userId,
    connectedAt: now,
    expiresAt: nowSeconds + CONNECTION_TTL_SECONDS,
  };
  await dynamo.send(
    new PutCommand({ TableName: pulseTable(), Item: { ...keys.connection(connectionId), ...item } }),
  );
  return reply(200);
}

async function onDisconnect(connectionId: string): Promise<WsResult> {
  await dynamo.send(new DeleteCommand({ TableName: pulseTable(), Key: keys.connection(connectionId) }));
  return reply(200);
}

async function onPing(body: string | undefined, userId: string): Promise<WsResult> {
  // Stamped before any other work, so the round trip the client measures
  // brackets this instant as tightly as possible.
  const serverTime = Date.now();
  let parsed;
  try {
    parsed = pulsePingSchema.safeParse(JSON.parse(body ?? ''));
  } catch {
    return errorReply(400, 'invalid ping');
  }
  if (!parsed.success) return errorReply(400, 'invalid ping');

  await touchViewer(userId);
  return reply(200, { type: 'pong', id: parsed.data.id, serverTime });
}

export async function handler(event: WsEvent): Promise<WsResult> {
  const { routeKey, connectionId } = event.requestContext;
  if (routeKey === '$disconnect') return onDisconnect(connectionId);

  // Defense in depth: every other route requires the authorizer's verdict.
  const userId = event.requestContext.authorizer?.userId;
  if (typeof userId !== 'string' || userId.length === 0) {
    console.error(`[pulse-ws] ${routeKey} without an authorized user`);
    return reply(401);
  }

  switch (routeKey) {
    case '$connect':
      return onConnect(connectionId, userId);
    case 'ping':
      return onPing(event.body, userId);
    default:
      return errorReply(400, 'unknown action');
  }
}
