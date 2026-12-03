import { percentile } from '@/lib/pulse/bars';
import { BARS_PER_SYMBOL, PULSE_SYMBOLS } from '@/lib/pulse/constants';
import type { PulseSnapshot } from '@/lib/pulse/read';
import type {
  PulseBar,
  PulseQuote,
  PulseSessionMessage,
  PulseStats,
  PulseTick,
  SessionState,
} from '@/lib/pulse/types';

// The dashboard tile's state, kept pure (no React, no DOM) so it can be
// tested exhaustively: how pushed ticks and fetched snapshots combine, how
// the browser's clock is related to AWS's, and the rolling percentiles
// behind the "on your screen" readout. Type-only imports from types.ts,
// so zod never reaches the client bundle.
//
// Ticks and snapshots carry absolute committed state, never deltas, so
// they combine by version, not by merging: for each bar, quote, and stats
// item the copy with the higher version wins. A bar's version is its trade
// count (the consumer is the only writer for a symbol and only ever grows
// it), a quote's its exchange timestamp (the consumer's own rule), the
// stats' their window end. Remaining fields break ties, so the order is
// total and the join is idempotent, commutative, and associative:
// duplicated, reordered, and overlapping deliveries all land on the same
// state as applying each message once, in order. mergeBars would instead
// add volume and count again on every duplicate.

/** The tile's state: a snapshot's shape, plus bookkeeping for session messages. */
export interface LiveState extends PulseSnapshot {
  /** sentAt (ingest clock) of the last session message applied; older ones are late */
  sessionSentAt: number | null;
}

export type LiveInput =
  | PulseTick
  | PulseSessionMessage
  | {
      type: 'snapshot';
      snapshot: PulseSnapshot;
      /**
       * False when a session message arrived after this snapshot was
       * requested: the message is at least as new, so the snapshot's
       * session must not replace it (an in-flight snapshot could otherwise
       * resurrect a session that just ended).
       */
      sessionCurrent: boolean;
    };

export interface ApplyResult {
  state: LiveState;
  /** False when nothing changed (for example a duplicate), so the caller can skip a render. */
  changed: boolean;
  /** Items the state already held a newer version of. */
  stale: number;
  /** Items identical to what the state already held. */
  duplicate: number;
}

interface Tally {
  stale: number;
  duplicate: number;
}

const DISPLAYED: ReadonlySet<string> = new Set(PULSE_SYMBOLS);

/** Lexicographic comparison of two version vectors of equal length. */
function compareVersions(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

export function compareBars(a: PulseBar, b: PulseBar): number {
  return compareVersions(
    [a.count, a.closeTs, a.volume, a.high, a.low, a.openTs, a.open, a.close],
    [b.count, b.closeTs, b.volume, b.high, b.low, b.openTs, b.open, b.close],
  );
}

export function compareQuotes(a: PulseQuote, b: PulseQuote): number {
  return compareVersions(
    [a.exchangeTs, a.ingestTs, a.updatedAt, a.price],
    [b.exchangeTs, b.ingestTs, b.updatedAt, b.price],
  );
}

export function compareStats(a: PulseStats, b: PulseStats): number {
  return compareVersions(
    [a.windowEndTs, a.sampleCount, a.eventsPerSec, a.pipelineP50Ms, a.pipelineP99Ms, a.sourceP50Ms],
    [b.windowEndTs, b.sampleCount, b.eventsPerSec, b.pipelineP50Ms, b.pipelineP99Ms, b.sourceP50Ms],
  );
}

function sameItems<T>(a: readonly T[], b: readonly T[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

function count(tally: Tally | undefined, order: number): void {
  if (!tally) return;
  if (order === 0) tally.duplicate += 1;
  else tally.stale += 1;
}

/**
 * Joins one symbol's incoming bars into `current` (newest first, at most
 * BARS_PER_SYMBOL). Returns `current` itself when nothing changed.
 */
export function joinBars(current: PulseBar[], incoming: PulseBar[], tally?: Tally): PulseBar[] {
  let next: PulseBar[] | null = null;
  for (const bar of incoming) {
    const list = next ?? current;
    const index = list.findIndex((held) => held.minuteTs === bar.minuteTs);
    if (index >= 0) {
      const order = compareBars(bar, list[index]);
      if (order <= 0) {
        count(tally, order);
        continue;
      }
      next ??= [...current];
      next[index] = bar;
    } else {
      next ??= [...current];
      next.push(bar);
    }
  }
  if (!next) return current;
  next.sort((a, b) => b.minuteTs - a.minuteTs);
  if (next.length > BARS_PER_SYMBOL) {
    // Older than every bar kept: as good as stale for the tile.
    for (const bar of next.slice(BARS_PER_SYMBOL)) if (!current.includes(bar)) count(tally, -1);
    next.length = BARS_PER_SYMBOL;
  }
  return sameItems(next, current) ? current : next;
}

/** Joins incoming quotes (one per symbol) into `current` (sorted by symbol). */
export function joinQuotes(current: PulseQuote[], incoming: PulseQuote[], tally?: Tally): PulseQuote[] {
  let next: PulseQuote[] | null = null;
  for (const quote of incoming) {
    if (!DISPLAYED.has(quote.symbol)) continue;
    const list = next ?? current;
    const index = list.findIndex((held) => held.symbol === quote.symbol);
    if (index >= 0) {
      const order = compareQuotes(quote, list[index]);
      if (order <= 0) {
        count(tally, order);
        continue;
      }
      next ??= [...current];
      next[index] = quote;
    } else {
      next ??= [...current];
      next.push(quote);
    }
  }
  if (!next) return current;
  // Same order as the snapshot route returns them in.
  return next.sort((a, b) => a.symbol.localeCompare(b.symbol));
}

export function joinStats(
  current: PulseStats | null,
  incoming: PulseStats | null,
  tally?: Tally,
): PulseStats | null {
  if (!incoming) return current;
  if (!current) return incoming;
  const order = compareStats(incoming, current);
  if (order <= 0) {
    count(tally, order);
    return current;
  }
  return incoming;
}

export function sameSession(a: SessionState | null, b: SessionState | null): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.status === b.status &&
    a.sessionId === b.sessionId &&
    a.leaseUntil === b.leaseUntil &&
    a.startedAt === b.startedAt &&
    (a.stopRequested ?? false) === (b.stopRequested ?? false)
  );
}

export function emptyLiveState(): LiveState {
  return {
    session: null,
    quotes: [],
    bars: Object.fromEntries(PULSE_SYMBOLS.map((symbol) => [symbol, [] as PulseBar[]])),
    stats: null,
    sessionSentAt: null,
  };
}

function joinMarketData(
  base: LiveState,
  quotes: PulseQuote[],
  barsBySymbol: Record<string, PulseBar[]>,
  stats: PulseStats | null,
  tally: Tally,
): Pick<LiveState, 'quotes' | 'bars' | 'stats'> {
  let bars = base.bars;
  for (const symbol of PULSE_SYMBOLS) {
    const incoming = barsBySymbol[symbol];
    if (!incoming || incoming.length === 0) continue;
    const held = base.bars[symbol] ?? [];
    const joined = joinBars(held, incoming, tally);
    if (joined !== held) bars = bars === base.bars ? { ...base.bars, [symbol]: joined } : { ...bars, [symbol]: joined };
  }
  return {
    quotes: joinQuotes(base.quotes, quotes, tally),
    bars,
    stats: joinStats(base.stats, stats, tally),
  };
}

function groupBySymbol(bars: PulseBar[]): Record<string, PulseBar[]> {
  const grouped: Record<string, PulseBar[]> = {};
  for (const bar of bars) {
    if (!DISPLAYED.has(bar.symbol)) continue;
    (grouped[bar.symbol] ??= []).push(bar);
  }
  return grouped;
}

/**
 * Applies a pushed message or a fetched snapshot. Market data goes through
 * the version join; the session is replaced by session messages (unless
 * one sent earlier arrives late) and by snapshots that are still current.
 */
export function applyMessage(state: LiveState | null, input: LiveInput): ApplyResult {
  const base = state ?? emptyLiveState();
  const tally: Tally = { stale: 0, duplicate: 0 };
  let next: LiveState = base;

  if (input.type === 'session') {
    if (base.sessionSentAt !== null && input.sentAt < base.sessionSentAt) {
      tally.stale += 1;
    } else if (base.sessionSentAt === input.sentAt && sameSession(base.session, input.session)) {
      tally.duplicate += 1;
    } else {
      next = { ...base, session: input.session, sessionSentAt: input.sentAt };
    }
  } else {
    const data =
      input.type === 'tick'
        ? joinMarketData(base, input.quotes, groupBySymbol(input.bars), input.stats, tally)
        : joinMarketData(
            base,
            input.snapshot.quotes ?? [],
            input.snapshot.bars ?? {},
            input.snapshot.stats ?? null,
            tally,
          );
    const session =
      input.type === 'snapshot' && input.sessionCurrent && !sameSession(base.session, input.snapshot.session)
        ? input.snapshot.session
        : base.session;
    if (
      data.quotes !== base.quotes ||
      data.bars !== base.bars ||
      data.stats !== base.stats ||
      session !== base.session
    ) {
      next = { ...base, ...data, session };
    }
  }

  return { state: next, changed: next !== state, stale: tally.stale, duplicate: tally.duplicate };
}

// --- Clock offset ----------------------------------------------------------

export interface ClockEstimate {
  /** Add to a local timestamp to get the server's (AWS) time. */
  offset: number;
  /** Half the round trip of the sample used: the true offset is within offset +- errorMs. */
  errorMs: number;
  rttMs: number;
  samples: number;
}

/**
 * Offset between this clock and the server's, from ping/pong round trips
 * (the NTP idea with one sample kept): the server stamps its time while
 * the ping is in flight, so it lies between send and receive, and the
 * midpoint is off by at most half the round trip. The sample with the
 * smallest round trip is the tightest bound, so it is the one kept. Two
 * honest samples' intervals always overlap; a new sample that does not
 * overlap the kept one means a clock stepped, so it replaces it.
 */
export class ClockSync {
  private best: { offset: number; rtt: number } | null = null;
  private count = 0;

  /** One round trip: local send time, the server's stamp, local receive time. */
  add(sentAt: number, serverTime: number, receivedAt: number): void {
    const rtt = receivedAt - sentAt;
    if (!(rtt >= 0) || !Number.isFinite(serverTime)) return;
    const offset = serverTime - (sentAt + receivedAt) / 2;
    this.count += 1;
    // +1 ms: the server stamps whole milliseconds.
    const disagrees =
      this.best !== null && Math.abs(offset - this.best.offset) > (rtt + this.best.rtt) / 2 + 1;
    if (this.best === null || disagrees || rtt < this.best.rtt) this.best = { offset, rtt };
  }

  estimate(): ClockEstimate | null {
    if (!this.best) return null;
    return {
      offset: this.best.offset,
      errorMs: this.best.rtt / 2,
      rttMs: this.best.rtt,
      samples: this.count,
    };
  }
}

// --- Rolling percentiles ---------------------------------------------------

export interface PercentileSummary {
  count: number;
  p50: number;
  p90: number;
  p99: number;
  max: number;
}

/** Percentiles over the samples of the last `windowMs`, oldest dropped first. */
export class RollingPercentiles {
  private at: number[] = [];
  private values: number[] = [];
  private head = 0;

  constructor(
    private readonly windowMs = 60_000,
    private readonly maxSamples = 10_000,
  ) {}

  add(at: number, value: number): void {
    if (!Number.isFinite(value)) return;
    this.at.push(at);
    this.values.push(value);
    if (this.at.length - this.head > this.maxSamples) this.head += 1;
  }

  summary(now: number): PercentileSummary | null {
    const cutoff = now - this.windowMs;
    while (this.head < this.at.length && this.at[this.head] <= cutoff) this.head += 1;
    // Compact once the dropped prefix dominates, so memory stays bounded.
    if (this.head > 1_000 && this.head * 2 > this.at.length) {
      this.at = this.at.slice(this.head);
      this.values = this.values.slice(this.head);
      this.head = 0;
    }
    const window = this.values.slice(this.head).sort((a, b) => a - b);
    if (window.length === 0) return null;
    return {
      count: window.length,
      p50: percentile(window, 50),
      p90: percentile(window, 90),
      p99: percentile(window, 99),
      max: window[window.length - 1],
    };
  }

  clear(): void {
    this.at = [];
    this.values = [];
    this.head = 0;
  }
}
