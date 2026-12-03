// Ingest-to-screen ("glass") latency for PortfolioPulse, push versus
// polling, measured over the SAME trades at the same time:
//
//   BASE=https://wealthos.danieln.cloud pnpm exec tsx scripts/bench-pulse-glass.ts
//
// 1. Creates one guest through the landing page's "Try the live demo"
//    button (playwright-core and the installed Chrome; it counts against
//    the site's 5-an-hour per-IP limit), then works over plain HTTP and a
//    WebSocket with that guest's session cookie.
// 2. Goes live, waits for the session to be live, opens the socket, and
//    estimates the clock offset to AWS from ping/pong round trips (a burst
//    of 5, then 3 more every 30 s, logging the drift).
// 3. Runs both arms for SECONDS (default 300):
//    push  every trade stamp in every tick: receivedAt + offset - ingestTs,
//          plus the breakdown ingest -> commit -> send -> receipt;
//    poll  the tile's exact loop (await GET /api/pulse, then wait 1.5 s);
//          a trade becomes visible to it at the first poll whose quote for
//          that symbol has an ingestTs at or past the trade's.
//    A poll only returns the latest quote per symbol, so it cannot see
//    superseded trades by itself; the push arm's per-trade stamps are the
//    ground truth for which trades existed. Pairing also cancels any
//    difference in market activity between separate runs.
// 4. Meanwhile the guest's dashboard stays open in the browser (TILE=0 to
//    skip), and at the end its own "on your screen" p50 is read off the
//    tile for comparison with this script's push p50 over the last 60 s
//    (the tile measures paint, this script measures receipt, so they
//    should agree within a frame or two).
// 5. Appends one line to bench-results/pulse-glass.jsonl (RESULTS to
//    override), then presses Stop.
//
// Optional: W32TM=1 (Windows) cross-checks the estimated offset against
// `w32tm /stripchart /computer:time.aws.com`, whose offsets are remote
// minus local, the same sign as ours. BROWSER_CHANNEL defaults to chrome.
// The socket URL carries a short-lived token, so it is never printed.
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

import { chromium, type Browser, type BrowserContext } from 'playwright-core';
import { WebSocket } from 'ws';

import { percentile } from '@/lib/pulse/bars';
import { PULSE_SYMBOLS } from '@/lib/pulse/constants';
import { ClockSync } from '@/lib/pulse/live';
import type { PulseSnapshot } from '@/lib/pulse/read';
import type { PulseServerMessage, PulseTick } from '@/lib/pulse/types';
import type { WsTokenResponse } from '@/lib/pulse/ws-token';
import { describeError } from '@/lib/log';

import { cookieHeader, createGuest, type StorageState } from './lib/guest';

const BASE = (process.env.BASE ?? 'https://wealthos.danieln.cloud').replace(/\/$/, '');
const SECONDS = Number(process.env.SECONDS ?? 300);
const RESULTS = process.env.RESULTS ?? 'bench-results/pulse-glass.jsonl';
const CHANNEL = process.env.BROWSER_CHANNEL ?? 'chrome';
const POLL_MS = 1_500; // the tile's LIVE_POLL_MS
const RESYNC_MS = 30_000;
const DISPLAYED: ReadonlySet<string> = new Set(PULSE_SYMBOLS);

function now(): number {
  return performance.timeOrigin + performance.now();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function summary(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const round = (value: number) => Math.round(value);
  return {
    n: sorted.length,
    p50: round(percentile(sorted, 50)),
    p90: round(percentile(sorted, 90)),
    p99: round(percentile(sorted, 99)),
    max: round(sorted[sorted.length - 1] ?? 0),
  };
}

class Api {
  constructor(private readonly cookie: string) {}

  async request<T>(method: string, route: string): Promise<T> {
    const response = await fetch(`${BASE}${route}`, {
      method,
      headers: { cookie: this.cookie, accept: 'application/json' },
      cache: 'no-store',
    });
    if (!response.ok) throw new Error(`${method} ${route}: ${response.status}`);
    return (await response.json()) as T;
  }
}

interface TradeSeen {
  symbol: string;
  ingestTs: number;
  receivedAt: number; // local clock
  committedAt: number;
  sentAt: number;
}

interface Poll {
  receivedAt: number; // local clock
  quoteIngestTs: Map<string, number>;
}

/** One ping at a time over the socket; resolves with the round trip's three stamps. */
class Pinger {
  private nextId = 0;
  private waiting = new Map<number, { sentAt: number; resolve: (stamps: [number, number, number]) => void }>();

  constructor(private readonly socket: WebSocket) {}

  onPong(id: number, serverTime: number, receivedAt: number): void {
    const entry = this.waiting.get(id);
    if (!entry) return;
    this.waiting.delete(id);
    entry.resolve([entry.sentAt, serverTime, receivedAt]);
  }

  async ping(timeoutMs = 5_000): Promise<[number, number, number] | null> {
    const id = this.nextId++;
    const result = new Promise<[number, number, number]>((resolve) => {
      this.waiting.set(id, { sentAt: now(), resolve });
    });
    this.socket.send(JSON.stringify({ action: 'ping', id }));
    const timeout = sleep(timeoutMs).then(() => null);
    const stamps = await Promise.race([result, timeout]);
    this.waiting.delete(id);
    return stamps;
  }
}

async function burst(pinger: Pinger, clock: ClockSync, count: number): Promise<{ offset: number; rtt: number } | null> {
  const local = new ClockSync();
  for (let i = 0; i < count; i++) {
    const stamps = await pinger.ping();
    if (!stamps) continue;
    clock.add(...stamps);
    local.add(...stamps);
  }
  const estimate = local.estimate();
  return estimate ? { offset: estimate.offset, rtt: estimate.rttMs } : null;
}

function w32tmOffsetMs(): number | null {
  try {
    const output = execFileSync(
      'w32tm',
      ['/stripchart', '/computer:time.aws.com', '/samples:5', '/dataonly'],
      { encoding: 'utf8', timeout: 30_000 },
    );
    const offsets = [...output.matchAll(/,\s*([+-]\d+\.\d+)s/g)].map((match) => Number(match[1]) * 1000);
    return offsets.length > 0 ? Math.round(percentile([...offsets].sort((a, b) => a - b), 50)) : null;
  } catch (error) {
    console.log(`w32tm cross-check unavailable: ${describeError(error)}`);
    return null;
  }
}

async function readTile(context: BrowserContext): Promise<{ p50: number; p99: number } | null> {
  const page = context.pages()[0];
  if (!page) return null;
  // The whole line: each of its parts is its own span.
  const line = page.locator('p', { hasText: 'on your screen p50' }).first();
  try {
    await line.waitFor({ timeout: 10_000 });
  } catch {
    return null;
  }
  const text = (await line.textContent()) ?? '';
  const match = /p50 (\d+) ms · p99 (\d+) ms/.exec(text);
  return match ? { p50: Number(match[1]), p99: Number(match[2]) } : null;
}

async function main(): Promise<void> {
  if (!/^https:\/\//.test(BASE) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(BASE)) {
    throw new Error('BASE must be https, or http on localhost (the socket token travels in its URL)');
  }
  const browser: Browser = await chromium.launch({ channel: CHANNEL, headless: true });
  let tile: BrowserContext | null = null;
  let api: Api | null = null;
  let socket: WebSocket | null = null;

  try {
    console.log(`creating a guest on ${BASE}...`);
    const guest: StorageState = await createGuest(browser, BASE);
    api = new Api(cookieHeader(guest, BASE));

    const token = await api.request<WsTokenResponse>('GET', '/api/pulse/ws-token');
    if (!token.enabled) throw new Error(`live push is not enabled on ${BASE}`);

    console.log('going live...');
    await api.request('POST', '/api/pulse/session');
    const liveBy = Date.now() + 240_000;
    for (;;) {
      const snapshot = await api.request<PulseSnapshot>('GET', '/api/pulse');
      if (snapshot.session?.status === 'live') break;
      if (Date.now() > liveBy) throw new Error('the session did not go live within 4 minutes');
      await sleep(POLL_MS);
    }

    if (process.env.TILE !== '0') {
      tile = await browser.newContext({ storageState: guest, viewport: { width: 1280, height: 900 } });
      await (await tile.newPage()).goto(`${BASE}/dashboard`);
    }

    // A fresh token: the first one may have expired during a cold start.
    const fresh = await api.request<WsTokenResponse>('GET', '/api/pulse/ws-token');
    if (!fresh.enabled) throw new Error('live push was switched off mid-run');
    const url = new URL(fresh.url);
    url.searchParams.set('token', fresh.token);
    socket = new WebSocket(url);
    const ws = socket;
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', (error) => reject(new Error(`socket did not open: ${describeError(error)}`)));
    });

    const clock = new ClockSync();
    const pinger = new Pinger(ws);
    const trades: TradeSeen[] = [];
    const pipelineP50s: number[] = [];
    let measuring = false;
    ws.on('message', (data) => {
      const receivedAt = now();
      let message: PulseServerMessage;
      try {
        message = JSON.parse(data.toString()) as PulseServerMessage;
      } catch {
        return;
      }
      if (message.type === 'pong') pinger.onPong(message.id, message.serverTime, receivedAt);
      else if (message.type === 'tick' && measuring) {
        const tick: PulseTick = message;
        pipelineP50s.push(tick.stats.pipelineP50Ms);
        for (const trade of tick.trades) {
          if (!DISPLAYED.has(trade.symbol)) continue;
          trades.push({ ...trade, receivedAt, committedAt: tick.committedAt, sentAt: tick.sentAt });
        }
      }
    });

    const first = await burst(pinger, clock, 5);
    if (!first) throw new Error('no pong from the socket');
    console.log(`clock: server - local = ${first.offset.toFixed(1)} ms (rtt ${first.rtt.toFixed(1)} ms)`);
    const drift: { atSeconds: number; offset: number; rtt: number }[] = [];

    measuring = true;
    const started = now();
    const endAt = started + SECONDS * 1000;
    const polls: Poll[] = [];
    const pollArm = (async () => {
      while (now() < endAt) {
        try {
          const snapshot = await api!.request<PulseSnapshot>('GET', '/api/pulse');
          polls.push({
            receivedAt: now(),
            quoteIngestTs: new Map(snapshot.quotes.map((quote) => [quote.symbol, quote.ingestTs])),
          });
        } catch (error) {
          console.log(`poll failed: ${describeError(error)}`);
        }
        await sleep(POLL_MS);
      }
    })();
    const clockArm = (async () => {
      while (now() + RESYNC_MS < endAt) {
        await sleep(RESYNC_MS);
        const sample = await burst(pinger, clock, 3);
        if (sample) {
          const atSeconds = Math.round((now() - started) / 1000);
          drift.push({ atSeconds, offset: Math.round(sample.offset * 10) / 10, rtt: Math.round(sample.rtt * 10) / 10 });
          console.log(
            `t+${atSeconds}s: offset ${sample.offset.toFixed(1)} ms (drift ${(sample.offset - first.offset).toFixed(1)} ms, rtt ${sample.rtt.toFixed(1)} ms), ${trades.length} trades, ${polls.length} polls`,
          );
        }
      }
    })();
    await Promise.all([pollArm, clockArm]);
    measuring = false;

    const estimate = clock.estimate()!;
    const offset = estimate.offset;
    const tileReadout = tile ? await readTile(tile) : null;
    const lastMinute = trades.filter((trade) => trade.receivedAt >= endAt - 60_000);

    // Pair each pushed trade with the first poll that could show it.
    const pushMs: number[] = [];
    const pollMs: number[] = [];
    let unmatched = 0;
    let pollIndexStart = 0;
    const ordered = [...trades].sort((a, b) => a.ingestTs - b.ingestTs);
    for (const trade of ordered) {
      const ingestLocal = trade.ingestTs - offset;
      // Trades that predate the first poll cannot be paired fairly.
      if (polls.length === 0 || ingestLocal < polls[0].receivedAt - POLL_MS) continue;
      // Skip polls that certainly came back before the trade existed; the
      // 2 s margin dwarfs the clock error, and the quote check decides.
      while (pollIndexStart < polls.length && polls[pollIndexStart].receivedAt < ingestLocal - 2_000) {
        pollIndexStart += 1;
      }
      const seen = polls
        .slice(pollIndexStart)
        .find((poll) => (poll.quoteIngestTs.get(trade.symbol) ?? -1) >= trade.ingestTs);
      if (!seen) {
        unmatched += 1;
        continue;
      }
      pushMs.push(trade.receivedAt + offset - trade.ingestTs);
      pollMs.push(seen.receivedAt + offset - trade.ingestTs);
    }

    const entry = {
      ts: new Date().toISOString(),
      mode: 'glass',
      host: new URL(BASE).host,
      seconds: SECONDS,
      trades: pushMs.length,
      pushedTrades: trades.length,
      unpairedTrades: unmatched,
      polls: polls.length,
      push: summary(pushMs),
      poll: summary(pollMs),
      breakdown: {
        ingestToCommit: summary(trades.map((trade) => trade.committedAt - trade.ingestTs)),
        commitToSend: summary(trades.map((trade) => trade.sentAt - trade.committedAt)),
        sendToReceipt: summary(trades.map((trade) => trade.receivedAt + offset - trade.sentAt)),
      },
      pipelineP50: pipelineP50s.length ? Math.round(percentile([...pipelineP50s].sort((a, b) => a - b), 50)) : null,
      clock: {
        offset: Math.round(offset * 10) / 10,
        rttMin: Math.round(estimate.rttMs * 10) / 10,
        errorMs: Math.round(estimate.errorMs * 10) / 10,
        samples: estimate.samples,
        drift,
        w32tmMs: process.env.W32TM === '1' ? w32tmOffsetMs() : undefined,
      },
      tile: tileReadout
        ? { ...tileReadout, scriptPushLastMinute: summary(lastMinute.map((trade) => trade.receivedAt + offset - trade.ingestTs)) }
        : null,
      method:
        'push = tick receipt + clock offset - per-trade ingestTs; poll = first 1.5 s poll whose quote ingestTs >= the trade\'s; same trades, same run',
    };
    mkdirSync(path.dirname(RESULTS), { recursive: true });
    appendFileSync(RESULTS, `${JSON.stringify(entry)}\n`);
    console.log(JSON.stringify(entry, null, 2));
  } finally {
    if (tile) await tile.close().catch(() => undefined);
    if (api) {
      await api
        .request<{ stopping: boolean }>('DELETE', '/api/pulse/session')
        .then((result) => console.log(`stopped (stopping: ${result.stopping})`))
        .catch((error: unknown) => console.log(`stop failed: ${describeError(error)}`));
    }
    socket?.close(1000);
    await browser.close();
  }
}

main().catch((error: unknown) => {
  console.error(describeError(error));
  process.exit(1);
});
