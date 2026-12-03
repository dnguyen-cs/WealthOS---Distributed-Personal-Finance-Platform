import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { PULSE_SYMBOLS } from '@/lib/pulse/constants';
import {
  applyMessage,
  ClockSync,
  RollingPercentiles,
  type LiveInput,
  type LiveState,
} from '@/lib/pulse/live';
import type { PulseSnapshot } from '@/lib/pulse/read';
import type { PulseSessionMessage, PulseStats, PulseTick } from '@/lib/pulse/types';
import type { WsTokenResponse } from '@/lib/pulse/ws-token';

// The PortfolioPulse tile's data feed. Two transports behind one state:
//
//   poll        GET /api/pulse every 1.5 s while starting, live, or winding
//               down, every 8 s otherwise; each poll is also the viewer
//               keepalive. This is the whole story when live push is off
//               (PULSE_WS_URL unset: the token route says enabled: false).
//   push        while this viewer watches a starting or live session: the
//               consumer pushes every committed batch over the API Gateway
//               WebSocket, pings every 20 s are the keepalive (and the
//               clock samples), and the snapshot is fetched only on connect
//               and when the socket has been silent for 10 s.
//
// Every snapshot and message goes through the version join in
// lib/pulse/live.ts, so duplicates, reordering, and the overlap between a
// snapshot and the ticks around it are harmless. A socket that fails to
// connect three times in a row hands over to polling for the rest of the
// page's life ("fallback").

export const LIVE_POLL_MS = 1_500;
export const IDLE_POLL_MS = 8_000;

/** Keepalive and clock-sample cadence while pushed (presence expires at 45 s). */
export const PING_INTERVAL_MS = 20_000;
/** How often the backup timer checks whether a ping is due (messages check too). */
export const PING_CHECK_MS = 5_000;
/** Sequential pings on connect; the one with the smallest round trip sets the clock. */
export const BURST_PINGS = 5;
export const BURST_PONG_TIMEOUT_MS = 2_000;
/** A regular ping unanswered this long means the socket is dead. */
export const PONG_TIMEOUT_MS = 10_000;
/** No tick or session message for this long: refetch the snapshot. */
export const WATCHDOG_MS = 10_000;
export const OPEN_TIMEOUT_MS = 10_000;
/** Delay before each reconnect in one outage; the last repeats. */
export const RECONNECT_BACKOFF_MS = [1_000, 2_000, 4_000] as const;
/** Consecutive failed connects before polling takes over for the page's life. */
export const MAX_FAILED_CONNECTS = 3;

const SCREEN_MIN_SAMPLES = 20;
const READOUT_INTERVAL_MS = 1_000;
const DEBUG_INTERVAL_MS = 5_000;

const DISPLAYED: ReadonlySet<string> = new Set(PULSE_SYMBOLS);

// --- Transport state machine (no React, so it can be tested in Node) -------

export type LinkState = 'idle' | 'connecting' | 'push' | 'fallback' | 'disabled';

export interface SocketHandlers {
  open(): void;
  message(data: string): void;
  /** Called once per socket, for an error or a close. */
  close(): void;
}

export interface SocketLike {
  send(data: string): void;
  close(code?: number): void;
}

export interface PushLinkDeps {
  /** GET /api/pulse/ws-token; rejects on any non-2xx. */
  fetchToken(): Promise<WsTokenResponse>;
  openSocket(url: string, handlers: SocketHandlers): SocketLike;
  /** Monotonic milliseconds on the epoch scale (performance.timeOrigin + performance.now()). */
  now(): number;
}

export interface PushLinkEvents {
  state(state: LinkState): void;
  data(message: PulseTick | PulseSessionMessage, receivedAt: number): void;
  /** The socket answered its ping burst: fetch the snapshot. */
  connected(): void;
  /** No data for WATCHDOG_MS while pushed: refetch the snapshot. */
  watchdog(): void;
}

type Timer = ReturnType<typeof setTimeout>;

function isTick(message: Record<string, unknown>): message is PulseTick & Record<string, unknown> {
  return (
    Array.isArray(message.quotes) &&
    Array.isArray(message.bars) &&
    Array.isArray(message.trades) &&
    typeof message.stats === 'object' &&
    message.stats !== null
  );
}

function isSessionMessage(
  message: Record<string, unknown>,
): message is PulseSessionMessage & Record<string, unknown> {
  return typeof message.sentAt === 'number' && typeof message.session === 'object';
}

/**
 * One viewer's socket: token, connect, ping burst, keepalive pings, the
 * silence watchdog, reconnects with backoff, and the fallback latch.
 * Never opens a socket while not pinging: $connect and every ping count as
 * presence, and a viewer who pressed Stop must not count as watching.
 */
export class PushLink {
  readonly clock = new ClockSync();

  private linkState: LinkState = 'idle';
  private wanted = false;
  private pinging = false;
  /** Wanted, but waiting for pinging before connecting. */
  private parked = false;
  /** Consecutive failed connects; reset by a connect that answers a ping. */
  private failures = 0;
  /** Reconnect delays used in the current outage. */
  private retries = 0;
  /** Bumped per connect and per teardown, so a stale socket's callbacks are ignored. */
  private attempt = 0;
  private socket: SocketLike | null = null;
  private healthy = false;
  private burstLeft = 0;
  private nextPingId = 0;
  private lastPingAt = Number.NEGATIVE_INFINITY;
  private readonly sentAt = new Map<number, number>();
  private outstanding: { id: number; burst: boolean; timer: Timer } | null = null;
  private retryTimer: Timer | null = null;
  private openTimer: Timer | null = null;
  private watchdogTimer: Timer | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly deps: PushLinkDeps,
    private readonly events: PushLinkEvents,
  ) {}

  get state(): LinkState {
    return this.linkState;
  }

  start(): void {
    if (this.wanted) return;
    this.wanted = true;
    if (this.linkState === 'fallback' || this.linkState === 'disabled') return;
    void this.connect();
  }

  stop(): void {
    if (!this.wanted) return;
    this.wanted = false;
    this.teardown(1000);
    if (this.linkState !== 'fallback' && this.linkState !== 'disabled') this.setState('idle');
  }

  /** Pings carry presence, so they follow whether the viewer is watching. */
  setPinging(on: boolean): void {
    this.pinging = on;
    if (!on) return;
    if (this.parked && this.wanted) {
      this.parked = false;
      void this.connect();
      return;
    }
    this.maybePing();
  }

  private setState(state: LinkState): void {
    if (state === this.linkState) return;
    this.linkState = state;
    this.events.state(state);
  }

  private async connect(): Promise<void> {
    this.clearTimer('retry');
    if (!this.pinging) {
      this.parked = true;
      this.setState('connecting');
      return;
    }
    const attempt = ++this.attempt;
    this.setState('connecting');

    let token: WsTokenResponse;
    try {
      token = await this.deps.fetchToken();
    } catch {
      if (attempt === this.attempt) this.fail();
      return;
    }
    if (attempt !== this.attempt || !this.wanted) return;
    if (!token.enabled) {
      // Live push is not configured: poll for the page's life.
      this.setState('disabled');
      return;
    }
    if (!this.pinging) {
      // Stop was pressed while the token was on its way.
      this.parked = true;
      return;
    }

    this.healthy = false;
    this.openTimer = setTimeout(() => {
      if (attempt === this.attempt) this.fail();
    }, OPEN_TIMEOUT_MS);
    try {
      const url = new URL(token.url);
      url.searchParams.set('token', token.token);
      this.socket = this.deps.openSocket(url.toString(), {
        open: () => {
          if (attempt === this.attempt) this.onOpen();
        },
        message: (data) => {
          if (attempt === this.attempt) this.onMessage(data);
        },
        close: () => {
          if (attempt === this.attempt) this.onClose();
        },
      });
    } catch {
      // A malformed URL, or a page that may not open it (mixed content).
      this.fail();
    }
  }

  private onOpen(): void {
    this.clearTimer('open');
    if (!this.pinging) {
      // Stop was pressed while connecting: no pings for this viewer now.
      this.teardown(1000);
      this.parked = true;
      return;
    }
    this.burstLeft = BURST_PINGS;
    this.sendPing(true);
  }

  private onMessage(data: string): void {
    const receivedAt = this.deps.now();
    let message: unknown;
    try {
      message = JSON.parse(data);
    } catch {
      return;
    }
    if (typeof message !== 'object' || message === null) return;
    const record = message as Record<string, unknown>;
    if (record.type === 'pong') {
      this.onPong(record, receivedAt);
    } else if ((record.type === 'tick' && isTick(record)) || (record.type === 'session' && isSessionMessage(record))) {
      if (this.healthy) this.armWatchdog();
      this.events.data(record as unknown as PulseTick | PulseSessionMessage, receivedAt);
      this.maybePing();
    }
    // `error` replies and API Gateway's own error frames carry nothing to act on.
  }

  private onPong(message: Record<string, unknown>, receivedAt: number): void {
    const id = message.id;
    const serverTime = message.serverTime;
    if (typeof id !== 'number' || typeof serverTime !== 'number') return;
    const sentAt = this.sentAt.get(id);
    if (sentAt === undefined) return;
    this.sentAt.delete(id);
    // Late pongs still give valid clock samples.
    this.clock.add(sentAt, serverTime, receivedAt);
    if (this.outstanding?.id !== id) return;
    const { burst } = this.outstanding;
    clearTimeout(this.outstanding.timer);
    this.outstanding = null;

    if (!this.healthy) {
      // The socket answers: this connect succeeded.
      this.healthy = true;
      this.failures = 0;
      this.retries = 0;
      this.setState('push');
      this.armWatchdog();
      this.pingTimer = setInterval(() => this.maybePing(), PING_CHECK_MS);
    }
    if (burst) this.continueBurst();
  }

  private continueBurst(): void {
    this.burstLeft -= 1;
    if (this.burstLeft > 0 && this.pinging) {
      this.sendPing(true);
      return;
    }
    this.burstLeft = 0;
    this.events.connected();
  }

  private sendPing(burst: boolean): void {
    if (!this.socket) return;
    const id = this.nextPingId++;
    const sentAt = this.deps.now();
    this.sentAt.set(id, sentAt);
    // Keep the map small even if pongs never come back.
    if (this.sentAt.size > 32) this.sentAt.delete(this.sentAt.keys().next().value as number);
    this.lastPingAt = sentAt;
    const attempt = this.attempt;
    const timer = setTimeout(
      () => {
        if (attempt !== this.attempt || this.outstanding?.id !== id) return;
        this.outstanding = null;
        if (!this.healthy) this.fail();
        else if (burst) {
          this.burstLeft = 0;
          this.events.connected();
        } else this.drop();
      },
      burst ? BURST_PONG_TIMEOUT_MS : PONG_TIMEOUT_MS,
    );
    this.outstanding = { id, burst, timer };
    try {
      this.socket.send(JSON.stringify({ action: 'ping', id }));
    } catch {
      // A socket that cannot send will report its close; the timer covers the rest.
    }
  }

  private maybePing(): void {
    if (!this.pinging || !this.healthy || this.outstanding) return;
    if (this.deps.now() - this.lastPingAt < PING_INTERVAL_MS) return;
    this.sendPing(false);
  }

  private armWatchdog(): void {
    this.clearTimer('watchdog');
    const attempt = this.attempt;
    this.watchdogTimer = setTimeout(() => {
      if (attempt !== this.attempt) return;
      this.events.watchdog();
      this.armWatchdog();
    }, WATCHDOG_MS);
  }

  private onClose(): void {
    const wasHealthy = this.healthy;
    this.teardown();
    if (!this.wanted) return;
    // A connection that worked and then closed (API Gateway's 10-minute
    // idle and 2-hour limits, a deploy, a network blip) is not a failure.
    if (wasHealthy) this.scheduleReconnect();
    else this.fail();
  }

  /** A socket that stopped answering: close it and reconnect. */
  private drop(): void {
    this.teardown(4000);
    if (this.wanted) this.scheduleReconnect();
  }

  private fail(): void {
    this.teardown(4000);
    this.failures += 1;
    if (this.failures >= MAX_FAILED_CONNECTS) {
      this.setState('fallback');
      return;
    }
    if (this.wanted) this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    const delay = RECONNECT_BACKOFF_MS[Math.min(this.retries, RECONNECT_BACKOFF_MS.length - 1)];
    this.retries += 1;
    this.setState('connecting');
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.wanted) void this.connect();
    }, delay);
  }

  private clearTimer(which: 'retry' | 'open' | 'watchdog'): void {
    const timer = which === 'retry' ? this.retryTimer : which === 'open' ? this.openTimer : this.watchdogTimer;
    if (timer) clearTimeout(timer);
    if (which === 'retry') this.retryTimer = null;
    else if (which === 'open') this.openTimer = null;
    else this.watchdogTimer = null;
  }

  /** Closes the socket (if any) and cancels everything tied to it. */
  private teardown(code?: number): void {
    this.attempt += 1;
    this.parked = false;
    this.healthy = false;
    this.burstLeft = 0;
    this.clearTimer('retry');
    this.clearTimer('open');
    this.clearTimer('watchdog');
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
    if (this.outstanding) clearTimeout(this.outstanding.timer);
    this.outstanding = null;
    this.sentAt.clear();
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      try {
        socket.close(code);
      } catch {
        // Already closed.
      }
    }
  }
}

// --- Browser wiring ---------------------------------------------------------

function localNow(): number {
  // Monotonic, unlike Date.now(): a system clock step cannot corrupt a
  // latency sample. Same epoch scale, so the clock offset stays small.
  return performance.timeOrigin + performance.now();
}

async function fetchToken(): Promise<WsTokenResponse> {
  const response = await fetch('/api/pulse/ws-token', { cache: 'no-store' });
  if (!response.ok) throw new Error(`ws-token status ${response.status}`);
  return (await response.json()) as WsTokenResponse;
}

function openBrowserSocket(url: string, handlers: SocketHandlers): SocketLike {
  const socket = new WebSocket(url);
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    handlers.close();
  };
  socket.onopen = () => handlers.open();
  socket.onmessage = (event: MessageEvent) => {
    if (typeof event.data === 'string') handlers.message(event.data);
  };
  socket.onerror = close;
  socket.onclose = close;
  return {
    send: (data) => socket.send(data),
    close: (code) => {
      closed = true;
      socket.close(code);
    },
  };
}

// --- React hook ---------------------------------------------------------------

export type PulseTransport = 'poll' | 'connecting' | 'push' | 'fallback';

export interface PulseStreamOptions {
  /** This tile holds the session open (polls with keepalive, pings). */
  watching: boolean;
  /** "Go live" was just pressed. */
  starting: boolean;
  /** The session this tile asked to stop, if any. */
  stoppingSessionId: string | null;
  /** A Stop request is in flight: keep the socket, without pings, until it answers. */
  stopInFlight: boolean;
}

export interface ScreenReadout {
  /** Ingest (AWS clock) to painted on this screen, last 60 s of trades. */
  p50: number;
  p99: number;
  samples: number;
  /** Clock offset uncertainty, half the best ping round trip. */
  clockErrorMs: number;
}

export interface PulseStream {
  state: LiveState | null;
  /** Date.now() when the last snapshot or message was applied. */
  receivedAt: number | null;
  /** Date.now() when the last snapshot was applied. */
  snapshotAt: number | null;
  error: string | null;
  transport: PulseTransport;
  winding: boolean;
  /** Pipeline stats to show: refreshed at most once a second while pushed. */
  stats: PulseStats | null;
  screen: ScreenReadout | null;
}

interface Readout {
  stats: PulseStats | null;
  screen: ScreenReadout | null;
}

interface PendingTrades {
  /** State version these trades were applied in. */
  version: number;
  ingestTs: number[];
}

export function usePulseStream({
  watching,
  starting,
  stoppingSessionId,
  stopInFlight,
}: PulseStreamOptions): PulseStream {
  const [state, setState] = useState<LiveState | null>(null);
  const [receivedAt, setReceivedAt] = useState<number | null>(null);
  const [snapshotAt, setSnapshotAt] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [linkState, setLinkState] = useState<LinkState>('idle');
  const [readout, setReadout] = useState<Readout | null>(null);

  // The join runs on every message, faster than React commits, so the
  // latest state lives in a ref and React gets each new version.
  const stateRef = useRef<LiveState | null>(null);
  const [versions] = useState(() => new WeakMap<LiveState, number>());
  const version = useRef(0);
  /** Bumped by every session message, so an older snapshot cannot override one. */
  const sessionEpoch = useRef(0);
  const watchingRef = useRef(watching);
  const linkRef = useRef<PushLink | null>(null);

  // Screen latency: trades wait here until the frame that paints them.
  const uncommitted = useRef<PendingTrades[]>([]);
  const committed = useRef<number[]>([]);
  const frame = useRef<number | null>(null);
  const visibility = useRef(0);
  const [percentiles] = useState(() => new RollingPercentiles());
  const lastReadoutAt = useRef(Number.NEGATIVE_INFINITY);
  const ignored = useRef({ stale: 0, duplicate: 0, reportedAt: 0 });

  useEffect(() => {
    watchingRef.current = watching;
  }, [watching]);

  const apply = useCallback((input: LiveInput) => {
    const result = applyMessage(stateRef.current, input);
    if (result.changed) {
      stateRef.current = result.state;
      version.current += 1;
      versions.set(result.state, version.current);
      setState(result.state);
    }
    if (process.env.NODE_ENV !== 'production' && (result.stale > 0 || result.duplicate > 0)) {
      const counts = ignored.current;
      counts.stale += result.stale;
      counts.duplicate += result.duplicate;
      const now = Date.now();
      if (now - counts.reportedAt >= DEBUG_INTERVAL_MS) {
        counts.reportedAt = now;
        console.debug(
          `[pulse] the join ignored ${counts.stale} stale and ${counts.duplicate} duplicate updates so far`,
        );
      }
    }
    return result;
  }, [versions]);

  const loadSnapshot = useCallback(
    async (keepalive: boolean) => {
      const epoch = sessionEpoch.current;
      try {
        const response = await fetch(keepalive ? '/api/pulse' : '/api/pulse?keepalive=0');
        if (!response.ok) throw new Error(`status ${response.status}`);
        const snapshot = (await response.json()) as PulseSnapshot;
        apply({ type: 'snapshot', snapshot, sessionCurrent: sessionEpoch.current === epoch });
        const at = Date.now();
        setSnapshotAt(at);
        setReceivedAt(at);
        setError(null);
      } catch {
        setError('Pulse data unavailable.');
      }
    },
    [apply],
  );

  /** At most once a second, so the numbers do not flicker. */
  const updateReadout = useCallback(() => {
    const now = localNow();
    if (now - lastReadoutAt.current < READOUT_INTERVAL_MS) return;
    lastReadoutAt.current = now;
    const estimate = linkRef.current?.clock.estimate() ?? null;
    const summary = percentiles.summary(now);
    setReadout({
      stats: stateRef.current?.stats ?? null,
      screen:
        estimate && summary && summary.count >= SCREEN_MIN_SAMPLES
          ? {
              // Samples are stored on the local clock; one offset moves them all.
              p50: Math.max(0, Math.round(summary.p50 + estimate.offset)),
              p99: Math.max(0, Math.round(summary.p99 + estimate.offset)),
              samples: summary.count,
              clockErrorMs: estimate.errorMs,
            }
          : null,
    });
  }, [percentiles]);

  const onData = useCallback(
    (message: PulseTick | PulseSessionMessage) => {
      if (message.type === 'session') sessionEpoch.current += 1;
      const result = apply(message);
      if (!result.changed) return;
      if (message.type === 'tick' && !document.hidden) {
        const ingestTs = message.trades
          .filter((trade) => DISPLAYED.has(trade.symbol))
          .map((trade) => trade.ingestTs);
        if (ingestTs.length > 0) uncommitted.current.push({ version: version.current, ingestTs });
      }
      setReceivedAt(Date.now());
      setError(null);
      updateReadout();
    },
    [apply, updateReadout],
  );

  // One link per mounted tile; a fallback lasts as long as the tile does.
  useEffect(() => {
    const link = new PushLink(
      { fetchToken, openSocket: openBrowserSocket, now: localNow },
      {
        state: (next) => {
          setLinkState(next);
          if (process.env.NODE_ENV !== 'production') console.debug(`[pulse] link ${next}`);
          // A new connection starts a new readout; stats from an earlier one are stale.
          if (next === 'push') {
            lastReadoutAt.current = Number.NEGATIVE_INFINITY;
            setReadout(null);
          }
        },
        data: onData,
        connected: () => void loadSnapshot(watchingRef.current),
        watchdog: () => void loadSnapshot(watchingRef.current),
      },
    );
    linkRef.current = link;
    link.setPinging(watchingRef.current);
    return () => {
      link.stop();
      linkRef.current = null;
    };
  }, [onData, loadSnapshot]);

  const session = state?.session ?? null;
  const live = session?.status === 'live';
  const sessionStatus = session?.status ?? 'idle';
  // Derived from the session itself, so it clears the moment the ingest
  // exits and the lease disappears.
  const winding =
    session !== null &&
    (session.stopRequested === true || stoppingSessionId === session.sessionId);
  const pushWanted =
    (watching || stopInFlight) && (live || sessionStatus === 'starting' || starting) && !winding;
  const transport: PulseTransport =
    !pushWanted || linkState === 'disabled'
      ? 'poll'
      : linkState === 'fallback'
        ? 'fallback'
        : linkState === 'push'
          ? 'push'
          : 'connecting';
  const polling = transport === 'poll' || transport === 'fallback';
  const fastPoll = starting || winding || (watching && (live || sessionStatus === 'starting'));

  useEffect(() => {
    linkRef.current?.setPinging(watching);
  }, [watching]);

  useEffect(() => {
    const link = linkRef.current;
    if (!link || !pushWanted) return;
    link.start();
    return () => link.stop();
  }, [pushWanted]);

  const poll = useCallback(() => loadSnapshot(watching), [loadSnapshot, watching]);

  useEffect(() => {
    if (!polling) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    async function tick() {
      await poll();
      if (!cancelled) {
        timer = setTimeout(tick, fastPoll ? LIVE_POLL_MS : IDLE_POLL_MS);
      }
    }
    tick();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [polling, poll, fastPoll]);

  // Screen latency means painted: trades applied in this commit are stamped
  // in the next animation frame, which is the frame that draws them.
  useLayoutEffect(() => {
    const committedVersion = state ? versions.get(state) : undefined;
    if (committedVersion === undefined || uncommitted.current.length === 0) return;
    while (uncommitted.current.length > 0 && uncommitted.current[0].version <= committedVersion) {
      committed.current.push(...uncommitted.current.shift()!.ingestTs);
    }
    if (committed.current.length === 0 || frame.current !== null) return;
    const epoch = visibility.current;
    frame.current = requestAnimationFrame(() => {
      frame.current = null;
      const trades = committed.current;
      committed.current = [];
      // A hidden tab paints nothing; its frames resume only when shown.
      if (document.hidden || epoch !== visibility.current) return;
      const paintedAt = localNow();
      for (const ingestTs of trades) percentiles.add(paintedAt, paintedAt - ingestTs);
    });
  }, [state, versions, percentiles]);

  useEffect(() => {
    const onVisibility = () => {
      visibility.current += 1;
      if (document.hidden) {
        uncommitted.current = [];
        committed.current = [];
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      if (frame.current !== null) cancelAnimationFrame(frame.current);
      frame.current = null;
    };
  }, []);

  return {
    state,
    receivedAt,
    snapshotAt,
    error,
    transport,
    winding,
    stats: transport === 'push' ? (readout?.stats ?? state?.stats ?? null) : (state?.stats ?? null),
    screen: transport === 'push' ? (readout?.screen ?? null) : null,
  };
}
