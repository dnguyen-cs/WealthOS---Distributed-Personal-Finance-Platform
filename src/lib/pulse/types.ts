import { z } from 'zod';

// PortfolioPulse shared contracts: the normalized market event on the
// stream, the OHLCV bar and quote the consumer materializes, the session
// state machine, the pipeline stats the dashboard reads, and the
// WebSocket protocol that pushes them to the browser. Producers (ingest),
// the consumer, the API routes, the socket Lambdas, and the UI all import
// from here so the wire format has one source of truth (same discipline as
// wealthsim/types.ts). The UI imports types only, so zod stays out of the
// client bundle; the producers' tests validate what goes on the wire.

// The demo symbol set. Coinbase product ids double as display symbols;
// a future stock source maps its tickers into the same namespace.
export const PULSE_SYMBOLS = ['BTC-USD', 'ETH-USD', 'SOL-USD'] as const;

export const pulseEventSchema = z.object({
  symbol: z.string().min(1).max(20),
  price: z.number().positive(),
  size: z.number().nonnegative(),
  /** ms epoch as reported by the source exchange (their clock). */
  exchangeTs: z.number().int().nonnegative(),
  /** ms epoch stamped when the ingest saw the event (our clock). */
  ingestTs: z.number().int().nonnegative(),
});

export type PulseEvent = z.infer<typeof pulseEventSchema>;

// One Kinesis record carries a batch of events in a single JSON envelope.
// Packing N events per record is the per-shard throughput lever: Kinesis
// caps a shard at 1,000 records/s but 1 MB/s, so small events ride ~50x
// cheaper aggregated (measured in the Phase 8 benchmarks).
export const pulseRecordSchema = z.object({
  events: z.array(pulseEventSchema).min(1),
});

export type PulseRecord = z.infer<typeof pulseRecordSchema>;

// Bars are an order-insensitive merge (a commutative monoid, like
// WealthSim's histograms): open/close are defined by exchange timestamps
// (openTs/closeTs), not arrival order, so producer retries and shard
// redeliveries can never scramble a bar - merging partials in any order
// yields the same OHLC.
export const pulseBarSchema = z.object({
  symbol: z.string().min(1),
  /** ms epoch floored to the minute. */
  minuteTs: z.number().int().nonnegative(),
  open: z.number().positive(),
  /** exchangeTs of the event whose price is `open`. */
  openTs: z.number().int().nonnegative(),
  high: z.number().positive(),
  low: z.number().positive(),
  close: z.number().positive(),
  /** exchangeTs of the event whose price is `close`. */
  closeTs: z.number().int().nonnegative(),
  volume: z.number().nonnegative(),
  /** trade count folded into this bar. */
  count: z.number().int().positive(),
});

export type PulseBar = z.infer<typeof pulseBarSchema>;

export const pulseQuoteSchema = z.object({
  symbol: z.string().min(1),
  price: z.number().positive(),
  exchangeTs: z.number().int().nonnegative(),
  ingestTs: z.number().int().nonnegative(),
  /** ms epoch when the consumer wrote this quote. */
  updatedAt: z.number().int().nonnegative(),
});

export type PulseQuote = z.infer<typeof pulseQuoteSchema>;

// Session lifecycle: idle (no stream infra or nobody watching) ->
// starting (lease taken, stream/ESM warming) -> live (events flowing).
export const sessionStatusSchema = z.enum(['idle', 'starting', 'live']);

export const sessionStateSchema = z.object({
  status: sessionStatusSchema,
  sessionId: z.string().min(1),
  /** ms epoch; the ingest lease is dead past this point. */
  leaseUntil: z.number().int().nonnegative(),
  startedAt: z.number().int().nonnegative().optional(),
  /** The last viewer asked this session to stop; the ingest exits within seconds. */
  stopRequested: z.boolean().optional(),
});

export type SessionState = z.infer<typeof sessionStateSchema>;

// Pipeline stats the consumer maintains per batch window. The two latency
// segments are reported separately on purpose: source latency (exchange
// clock -> ingest clock) includes the exchange's pipeline and clock skew,
// while pipeline latency (ingest -> DynamoDB write) is the segment this
// system controls and the p50/p99 that the benchmarks quote.
export const pulseStatsSchema = z.object({
  /** ms epoch of the window this sample summarizes. */
  windowEndTs: z.number().int().nonnegative(),
  eventsPerSec: z.number().nonnegative(),
  pipelineP50Ms: z.number().nonnegative(),
  pipelineP99Ms: z.number().nonnegative(),
  sourceP50Ms: z.number(),
  sampleCount: z.number().int().nonnegative(),
});

export type PulseStats = z.infer<typeof pulseStatsSchema>;

// --- Live push over the API Gateway WebSocket ------------------------------
//
// Server messages carry absolute committed state, never deltas: a tick's
// bars are the full bars the consumer just wrote, so the client keeps
// whichever copy is newer (higher `count` for a bar - the single writer per
// shard only ever grows it - later `exchangeTs` for a quote, later
// `windowEndTs` for stats). That join is idempotent and order-insensitive,
// which makes duplicated, reordered, or missed ticks harmless and lets the
// snapshot from GET /api/pulse merge through the same rule. Applying
// mergeBars to a tick instead would double-count volume on any duplicate.

/** Cap on per-trade stamps in one tick; past it they are sampled evenly. */
export const MAX_TICK_TRADES = 200;

// One trade's ingest stamp (AWS clock), so the client can measure
// ingest-to-screen latency per trade, the same basis as pipeline p50.
export const pulseTradeStampSchema = z.object({
  symbol: z.string().min(1).max(20),
  ingestTs: z.number().int().nonnegative(),
});

export type PulseTradeStamp = z.infer<typeof pulseTradeStampSchema>;

// Pushed by the consumer after each committed batch.
export const pulseTickSchema = z.object({
  type: z.literal('tick'),
  /** freshest quote per symbol in the batch, exactly as written */
  quotes: z.array(pulseQuoteSchema).min(1),
  /** full committed state of every bar the batch touched */
  bars: z.array(pulseBarSchema).min(1),
  /** the stats item the batch wrote */
  stats: pulseStatsSchema,
  trades: z.array(pulseTradeStampSchema).min(1).max(MAX_TICK_TRADES),
  /** consumer clock right after the commit resolved */
  committedAt: z.number().int().nonnegative(),
  /** consumer clock right before the first PostToConnection */
  sentAt: z.number().int().nonnegative(),
});

export type PulseTick = z.infer<typeof pulseTickSchema>;

// Pushed by the ingest (the only writer of SESSION/STATE) on every
// transition: starting, live, stopping, and null once the session ended.
export const pulseSessionMessageSchema = z.object({
  type: z.literal('session'),
  session: sessionStateSchema.nullable(),
  sentAt: z.number().int().nonnegative(),
});

export type PulseSessionMessage = z.infer<typeof pulseSessionMessageSchema>;

// Reply to a ping; serverTime (AWS clock, stamped before any other work)
// lets the client estimate its clock offset from the round trip.
export const pulsePongSchema = z.object({
  type: z.literal('pong'),
  id: z.number().int().nonnegative(),
  serverTime: z.number().int().nonnegative(),
});

export type PulsePong = z.infer<typeof pulsePongSchema>;

// Reply to a message the socket does not understand.
export const pulseErrorMessageSchema = z.object({
  type: z.literal('error'),
  error: z.string().min(1).max(200),
});

export type PulseErrorMessage = z.infer<typeof pulseErrorMessageSchema>;

/** A pushed message before the sender stamps `sentAt` (one stamp per broadcast). */
export type Unsent<T> = T extends unknown ? Omit<T, 'sentAt'> : never;

export const pulseServerMessageSchema = z.discriminatedUnion('type', [
  pulseTickSchema,
  pulseSessionMessageSchema,
  pulsePongSchema,
  pulseErrorMessageSchema,
]);

export type PulseServerMessage = z.infer<typeof pulseServerMessageSchema>;

// Client to server. API Gateway routes on `action` (route selection
// expression $request.body.action); a ping is also the viewer keepalive.
export const pulsePingSchema = z.object({
  action: z.literal('ping'),
  id: z.number().int().nonnegative(),
});

export type PulsePing = z.infer<typeof pulsePingSchema>;

// One open socket, stored as WS / CONN#<connectionId> with a TTL backstop
// for a $disconnect that never arrives (API Gateway documents it as best
// effort).
export const pulseConnectionSchema = z.object({
  connectionId: z.string().min(1),
  userId: z.string().min(1),
  connectedAt: z.number().int().nonnegative(),
  /** epoch seconds (DynamoDB TTL attribute) */
  expiresAt: z.number().int().nonnegative(),
});

export type PulseConnection = z.infer<typeof pulseConnectionSchema>;
