import {
  MAX_TICK_TRADES,
  type PulseBar,
  type PulseEvent,
  type PulseQuote,
  type PulseStats,
  type PulseTick,
  type PulseTradeStamp,
  type Unsent,
} from '@/lib/pulse/types';

// Building the server messages the consumer pushes after a commit. Pure
// functions only; sending lives in lib/pulse/push.ts.

/**
 * Per-trade ingest stamps for a tick, in batch order. Every trade is kept
 * up to `max`; past that, a systematic sample: `max` indices spread evenly
 * from the first trade to the last. A live batch holds a handful of trades,
 * so sampling only engages under synthetic load (bench-pulse), where it
 * keeps a tick far below API Gateway's 32 KB frame without favoring the
 * start or the end of the batch.
 */
export function tradeSamples(events: PulseEvent[], max = MAX_TICK_TRADES): PulseTradeStamp[] {
  const stamp = (event: PulseEvent): PulseTradeStamp => ({
    symbol: event.symbol,
    ingestTs: event.ingestTs,
  });
  if (events.length <= max) return events.map(stamp);
  if (max <= 0) return [];
  if (max === 1) return [stamp(events[0])];
  // Step > 1 because events.length > max, so rounded indices are strictly
  // increasing: no trade is picked twice and both ends are always kept.
  const step = (events.length - 1) / (max - 1);
  return Array.from({ length: max }, (_, i) => stamp(events[Math.round(i * step)]));
}

/**
 * The tick for one committed batch: exactly what the consumer just wrote
 * (full merged bars, the batch's freshest quotes, the stats item), plus
 * per-trade ingest stamps. The broadcaster stamps `sentAt`.
 */
export function buildTick(batch: {
  quotes: PulseQuote[];
  bars: PulseBar[];
  stats: PulseStats;
  events: PulseEvent[];
  committedAt: number;
}): Unsent<PulseTick> {
  return {
    type: 'tick',
    quotes: batch.quotes,
    bars: batch.bars,
    stats: batch.stats,
    trades: tradeSamples(batch.events),
    committedAt: batch.committedAt,
  };
}
