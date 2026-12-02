// A local stand-in for the PortfolioPulse API Gateway WebSocket API. There
// is no free emulator for API Gateway WebSockets, so this serves the same
// contract the real API does, around the real Lambda handlers:
//
//   upgrade  token in ?token= -> the $connect authorizer -> the $connect
//            route -> handshake completes only on a 2xx, else the status
//   frames   routed on body.action ($request.body.action): `ping`, else
//            $default; a route's body is sent back (two-way routes), a
//            thrown handler sends API Gateway's "Internal server error"
//   close    connection forgotten at once (posts then answer 410), then
//            $disconnect runs with the connection's authorizer context
//   HTTP     the management API: POST/GET/DELETE /<stage>/@connections/<id>
//            with the id URL-encoded, 410 + x-amzn-ErrorType GoneException
//            for unknown ids, exactly what the AWS SDK client sends/expects
//   limits   idle timeout (10 min) and maximum connection age (2 h)
//
// Fault injection for the end-to-end proofs: deliver every push twice,
// delay each push randomly (reordering), or never run $disconnect (stale
// connection items, so the Gone cleanup path gets exercised).
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';

import type { APIGatewayAuthorizerResult, APIGatewayRequestAuthorizerEvent } from 'aws-lambda';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';

import { describeError } from '@/lib/log';
import type { WsEvent, WsResult } from '@/workers/pulse/ws';

/** The routes the real API defines besides $connect/$disconnect; anything else is $default. */
const MESSAGE_ROUTES = new Set(['ping']);

export interface LocalWsOptions {
  authorize(event: APIGatewayRequestAuthorizerEvent): Promise<APIGatewayAuthorizerResult>;
  route(event: WsEvent): Promise<WsResult>;
  port?: number;
  host?: string;
  stage?: string;
  /** Deliver every push twice. */
  duplicate?: boolean;
  /** Delay each push by a random 0..jitterMs, so pushes can arrive out of order. */
  jitterMs?: number;
  /** Never run $disconnect, as if API Gateway's best-effort event were lost. */
  dropDisconnect?: boolean;
  idleTimeoutMs?: number;
  maxConnectionMs?: number;
  newConnectionId?(): string;
  random?(): number;
  log?(line: string): void;
}

export interface LocalWsServer {
  port: number;
  /** What PULSE_WS_URL points at. */
  url: string;
  /** What PULSE_WS_MANAGEMENT_ENDPOINT points at. */
  managementEndpoint: string;
  connectionIds(): string[];
  close(): Promise<void>;
}

interface Connection {
  ws: WebSocket;
  context: Record<string, unknown>;
  connectedAt: number;
  lastActiveAt: number;
  idleTimer?: ReturnType<typeof setTimeout>;
  maxTimer?: ReturnType<typeof setTimeout>;
}

/** API Gateway connection ids look like base64 of a few bytes, e.g. "GmHnhfQ5oAMCJ2Q=". */
function defaultConnectionId(): string {
  return randomBytes(11).toString('base64');
}

function reject(socket: Duplex, status: number): void {
  const reason = { 401: 'Unauthorized', 403: 'Forbidden', 429: 'Too Many Requests' }[status] ?? 'Error';
  socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

export async function startLocalWsServer(options: LocalWsOptions): Promise<LocalWsServer> {
  const stage = options.stage ?? 'live';
  const idleTimeoutMs = options.idleTimeoutMs ?? 10 * 60_000;
  const maxConnectionMs = options.maxConnectionMs ?? 2 * 60 * 60_000;
  const newConnectionId = options.newConnectionId ?? defaultConnectionId;
  const random = options.random ?? Math.random;
  const log = options.log ?? ((line: string) => console.log(`[pulse-ws-local] ${line}`));

  const connections = new Map<string, Connection>();
  const pendingDisconnects = new Set<Promise<unknown>>();
  const wss = new WebSocketServer({ noServer: true });

  function event(
    routeKey: string,
    eventType: 'CONNECT' | 'MESSAGE' | 'DISCONNECT',
    connectionId: string,
    context: Record<string, unknown>,
    connectedAt: number,
    body?: string,
  ): WsEvent {
    const now = Date.now();
    return {
      requestContext: {
        routeKey,
        eventType,
        connectionId,
        connectedAt,
        requestTimeEpoch: now,
        requestTime: new Date(now).toUTCString(),
        requestId: randomUUID(),
        extendedRequestId: randomUUID(),
        messageId: randomUUID(),
        messageDirection: 'IN',
        stage,
        domainName: 'localhost',
        apiId: 'local',
        authorizer: context,
      },
      body,
      isBase64Encoded: false,
    } as WsEvent;
  }

  function touch(connectionId: string): void {
    const connection = connections.get(connectionId);
    if (!connection) return;
    connection.lastActiveAt = Date.now();
    if (connection.idleTimer) clearTimeout(connection.idleTimer);
    connection.idleTimer = setTimeout(() => {
      log(`idle timeout ${connectionId}`);
      connection.ws.close(1001, 'Going away');
    }, idleTimeoutMs);
  }

  function onClose(connectionId: string): void {
    const connection = connections.get(connectionId);
    if (!connection) return;
    connections.delete(connectionId);
    clearTimeout(connection.idleTimer);
    clearTimeout(connection.maxTimer);
    if (options.dropDisconnect) {
      log(`closed ${connectionId} ($disconnect dropped)`);
      return;
    }
    log(`closed ${connectionId}`);
    const done = options
      .route(event('$disconnect', 'DISCONNECT', connectionId, connection.context, connection.connectedAt))
      .catch((error: unknown) => log(`$disconnect failed: ${describeError(error)}`))
      .finally(() => pendingDisconnects.delete(done));
    pendingDisconnects.add(done);
  }

  async function onMessage(connectionId: string, data: RawData): Promise<void> {
    const connection = connections.get(connectionId);
    if (!connection) return;
    touch(connectionId);
    const body = data.toString();
    let routeKey = '$default';
    try {
      const action = (JSON.parse(body) as { action?: unknown } | null)?.action;
      if (typeof action === 'string' && MESSAGE_ROUTES.has(action)) routeKey = action;
    } catch {
      // Not JSON: API Gateway routes it to $default too.
    }
    let reply: string | undefined;
    try {
      const result = await options.route(
        event(routeKey, 'MESSAGE', connectionId, connection.context, connection.connectedAt, body),
      );
      reply = result.body;
    } catch (error) {
      log(`${routeKey} failed: ${describeError(error)}`);
      reply = JSON.stringify({
        message: 'Internal server error',
        connectionId,
        requestId: randomUUID(),
      });
    }
    if (reply !== undefined && connection.ws.readyState === connection.ws.OPEN) connection.ws.send(reply);
  }

  async function onUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    socket.on('error', () => {});
    const url = new URL(request.url ?? '/', 'http://localhost');
    const token = url.searchParams.get('token');
    // API Gateway refuses a missing identity source without calling the authorizer.
    if (!token) return reject(socket, 401);

    const connectionId = newConnectionId();
    let context: Record<string, unknown>;
    try {
      const verdict = await options.authorize({
        type: 'REQUEST',
        methodArn: `arn:aws:execute-api:local:000000000000:local/${stage}/$connect`,
        queryStringParameters: Object.fromEntries(url.searchParams),
        headers: request.headers,
        requestContext: { connectionId, routeKey: '$connect', eventType: 'CONNECT', stage },
      } as unknown as APIGatewayRequestAuthorizerEvent);
      const allowed = verdict.policyDocument.Statement.some((statement) => statement.Effect === 'Allow');
      if (!allowed) return reject(socket, 403);
      context = { ...(verdict.context ?? {}), principalId: verdict.principalId };
    } catch (error) {
      const unauthorized = error instanceof Error && error.message === 'Unauthorized';
      log(`connect refused by the authorizer (${unauthorized ? 401 : 500})`);
      return reject(socket, unauthorized ? 401 : 500);
    }

    const connectedAt = Date.now();
    let result: WsResult;
    try {
      result = await options.route(event('$connect', 'CONNECT', connectionId, context, connectedAt));
    } catch (error) {
      log(`$connect failed: ${describeError(error)}`);
      return reject(socket, 500);
    }
    const status = result.statusCode ?? 200;
    if (status < 200 || status >= 300) {
      log(`connect refused by $connect (${status})`);
      return reject(socket, status);
    }

    wss.handleUpgrade(request, socket, head, (ws) => {
      const connection: Connection = { ws, context, connectedAt, lastActiveAt: connectedAt };
      connections.set(connectionId, connection);
      connection.maxTimer = setTimeout(() => {
        log(`maximum connection age reached ${connectionId}`);
        ws.close(1001, 'Going away');
      }, maxConnectionMs);
      touch(connectionId);
      ws.on('message', (data) => void onMessage(connectionId, data));
      ws.on('close', () => onClose(connectionId));
      ws.on('error', () => onClose(connectionId));
      log(`connected ${connectionId} user=${String(context.userId ?? '?')}`);
    });
  }

  function deliver(connectionId: string, data: string): void {
    const connection = connections.get(connectionId);
    if (!connection) return;
    touch(connectionId);
    for (let copy = 0; copy < (options.duplicate ? 2 : 1); copy++) {
      const send = () => {
        if (connection.ws.readyState === connection.ws.OPEN) connection.ws.send(data);
      };
      if (options.jitterMs) setTimeout(send, Math.floor(random() * options.jitterMs));
      else send();
    }
  }

  function onManagement(request: IncomingMessage, response: ServerResponse): void {
    const path = new URL(request.url ?? '/', 'http://localhost').pathname;
    const match = /^(?:\/[^/]+)?\/@connections\/([^/]+)$/.exec(path);
    if (!match) {
      response.writeHead(404).end();
      return;
    }
    const connectionId = decodeURIComponent(match[1]);
    const connection = connections.get(connectionId);
    if (!connection) {
      response
        .writeHead(410, { 'content-type': 'application/json', 'x-amzn-ErrorType': 'GoneException' })
        .end(JSON.stringify({ message: `Connection ${connectionId} is gone` }));
      return;
    }
    if (request.method === 'POST') {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        deliver(connectionId, Buffer.concat(chunks).toString('utf8'));
        response.writeHead(200).end();
      });
      return;
    }
    if (request.method === 'DELETE') {
      connection.ws.close(1000);
      response.writeHead(204).end();
      return;
    }
    if (request.method === 'GET') {
      response.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          ConnectedAt: new Date(connection.connectedAt).toISOString(),
          LastActiveAt: new Date(connection.lastActiveAt).toISOString(),
          Identity: { SourceIp: '127.0.0.1' },
        }),
      );
      return;
    }
    response.writeHead(405).end();
  }

  const server = createServer(onManagement);
  server.on('upgrade', (request, socket, head) => void onUpgrade(request, socket, head));
  await new Promise<void>((resolve) => server.listen(options.port ?? 3001, options.host ?? '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;

  return {
    port,
    url: `ws://localhost:${port}`,
    managementEndpoint: `http://localhost:${port}/${stage}`,
    connectionIds: () => [...connections.keys()],
    async close() {
      for (const { ws } of connections.values()) ws.close(1001, 'Going away');
      // Let the closes land so $disconnect runs for each, as on a real shutdown.
      await new Promise((resolve) => setTimeout(resolve, 50));
      for (const connectionId of [...connections.keys()]) onClose(connectionId);
      await Promise.all(pendingDisconnects);
      wss.close();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
