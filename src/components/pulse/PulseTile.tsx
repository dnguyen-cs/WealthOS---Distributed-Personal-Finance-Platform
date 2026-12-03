'use client';

import { useEffect, useRef, useState } from 'react';

import { usePulseStream } from '@/components/pulse/usePulseStream';
import { pluralize } from '@/lib/format';
import type { PulseBar } from '@/lib/pulse/types';

// PortfolioPulse dashboard tile: live crypto quotes with 1-minute
// sparklines, session controls, and the latency readout. Data arrives
// through usePulseStream: pushed over a WebSocket while this viewer
// watches a live session (when live push is configured), polled
// otherwise. Either way the tile's traffic is the viewer keepalive, so an
// open dashboard is what keeps a session alive. Stop opts this tile out of
// the keepalive and ends the session if nobody else is watching.

function formatPrice(price: number): string {
  return price.toLocaleString('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

// Seconds into a live session before quotes older than its start count as
// leftovers from the last session rather than first trades still in flight.
const FIRST_TRADES_GRACE_SECONDS = 5;

// "3 hours ago" style label for when the last prices were recorded,
// relative to the poll that fetched them.
function recordedLabel(ts: number, now: number): string {
  const minutes = Math.round((now - ts) / 60_000);
  if (minutes < 1) return 'a moment ago';
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'} ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`;
  return `on ${new Date(ts).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}`;
}

interface SparkPoint {
  ts: number;
  value: number;
}

// collecting: a session is live, so a missing line means bars are still
// arriving. When nothing is streaming, a missing line just means there is
// no recent history, so render nothing rather than imply data is coming.
function Sparkline({ points, collecting }: { points: SparkPoint[]; collecting: boolean }) {
  const [hover, setHover] = useState<number | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);

  const width = 120;
  const height = 34;
  const pad = 3;

  if (points.length < 2) {
    if (!collecting) return null;
    return (
      <div className="flex h-[34px] items-center text-xs opacity-40">collecting data…</div>
    );
  }

  const values = points.map((point) => point.value);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  const x = (index: number) => pad + (index / (points.length - 1)) * (width - 2 * pad);
  const y = (value: number) => height - pad - ((value - min) / span) * (height - 2 * pad);
  const path = points
    .map((point, index) => `${index === 0 ? 'M' : 'L'}${x(index).toFixed(1)},${y(point.value).toFixed(1)}`)
    .join(' ');

  function onMove(event: React.MouseEvent<SVGSVGElement>) {
    const rect = svgRef.current?.getBoundingClientRect();
    if (!rect) return;
    const relative = ((event.clientX - rect.left) / rect.width) * width;
    const index = Math.round(((relative - pad) / (width - 2 * pad)) * (points.length - 1));
    setHover(Math.max(0, Math.min(points.length - 1, index)));
  }

  const hovered = hover !== null ? points[hover] : null;

  // The drawing stretches to the card's width (onMove maps the pointer over
  // the full width too); strokes keep their pixel width, and the hover dot
  // is an HTML element so the stretch cannot squash it into an ellipse.
  return (
    <div className="relative text-[#1c5cab] dark:text-[#3987e5]">
      <svg
        ref={svgRef}
        viewBox={`0 0 ${width} ${height}`}
        preserveAspectRatio="none"
        className="h-[34px] w-full cursor-crosshair"
        onMouseMove={onMove}
        onMouseLeave={() => setHover(null)}
        role="img"
        aria-label="price sparkline"
      >
        <path
          d={path}
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinejoin="round"
          vectorEffect="non-scaling-stroke"
        />
        {hover !== null && (
          <line
            x1={x(hover)}
            x2={x(hover)}
            y1={0}
            y2={height}
            stroke="currentColor"
            strokeWidth="1"
            opacity="0.35"
            vectorEffect="non-scaling-stroke"
          />
        )}
      </svg>
      {hover !== null && (
        <span
          className="pointer-events-none absolute h-1.5 w-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-current"
          style={{
            left: `${(x(hover) / width) * 100}%`,
            top: `${(y(points[hover].value) / height) * 100}%`,
          }}
        />
      )}
      {hovered && (
        <div className="pointer-events-none absolute -top-6 left-1/2 -translate-x-1/2 whitespace-nowrap rounded border border-black/10 bg-background px-1.5 py-0.5 text-[10px] tabular-nums shadow-sm dark:border-white/15">
          {formatPrice(hovered.value)} ·{' '}
          {new Date(hovered.ts).toLocaleTimeString('en-US', {
            hour: '2-digit',
            minute: '2-digit',
          })}
        </div>
      )}
    </div>
  );
}

// Bars outlive their sessions (48h TTL), so the bar query can return
// minutes from an earlier session hours or days back. A gap longer than
// this ends a session: the sparkline and its change only cover the newest
// unbroken run, so they never draw one line across hours with no data.
const SESSION_GAP_MS = 10 * 60_000;

function latestRun(chronological: PulseBar[], latestTs: number | null): PulseBar[] {
  if (chronological.length === 0) return chronological;
  // The newest bars belong to an older session than the latest quote:
  // start over from the quote alone.
  if (latestTs !== null && latestTs - chronological[chronological.length - 1].closeTs > SESSION_GAP_MS) {
    return [];
  }
  let start = chronological.length - 1;
  while (start > 0 && chronological[start].minuteTs - chronological[start - 1].minuteTs <= SESSION_GAP_MS) {
    start -= 1;
  }
  return chronological.slice(start);
}

function symbolPoints(bars: PulseBar[], latestPrice: number | null, latestTs: number | null) {
  const chronological = latestRun(
    [...bars].sort((a, b) => a.minuteTs - b.minuteTs),
    latestTs,
  );
  const points: SparkPoint[] = chronological.map((bar) => ({ ts: bar.closeTs, value: bar.close }));
  if (latestPrice !== null && latestTs !== null) {
    const last = points[points.length - 1];
    if (!last || latestTs > last.ts) points.push({ ts: latestTs, value: latestPrice });
  }
  return points;
}

// One readout line, broken only between its parts, so a narrow screen
// never splits a number from its unit.
function Readout({ parts }: { parts: string[] }) {
  return (
    <p>
      {parts.map((part, index) => (
        <span key={index}>
          {index > 0 && ' · '}
          <span className="whitespace-nowrap">{part}</span>
        </span>
      ))}
    </p>
  );
}

export function PulseTile() {
  const [starting, setStarting] = useState(false);
  // Watching = this tile's polls or pings carry the keepalive that holds
  // the shared session open. An open dashboard joins a running session by
  // default; Stop opts this tile out until the next Go live.
  const [watching, setWatching] = useState(true);
  const [stoppingSessionId, setStoppingSessionId] = useState<string | null>(null);
  const [stopInFlight, setStopInFlight] = useState(false);
  const [othersWatching, setOthersWatching] = useState(0);
  // A Go live or Stop problem shows until the next snapshot arrives.
  const [actionError, setActionError] = useState<{ message: string; at: number } | null>(null);
  const startingTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const stream = usePulseStream({ watching, starting, stoppingSessionId, stopInFlight });
  const snapshot = stream.state;
  const session = snapshot?.session ?? null;
  const live = session?.status === 'live';
  const sessionStatus = session?.status ?? 'idle';
  const winding = stream.winding;
  const error =
    actionError && (stream.snapshotAt === null || actionError.at > stream.snapshotAt)
      ? actionError.message
      : stream.error;

  function reportAction(message: string) {
    setActionError({ message, at: Date.now() });
  }

  useEffect(
    () => () => {
      if (startingTimer.current) clearTimeout(startingTimer.current);
    },
    [],
  );

  async function goLive() {
    setWatching(true);
    setStoppingSessionId(null);
    setStarting(true);
    setActionError(null);
    try {
      const response = await fetch('/api/pulse/session', { method: 'POST' });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error ?? 'Failed to start session.');
      if (!data.managed) {
        reportAction('Local mode: start the ingest with scripts/pulse-ingest-local.ts to go live.');
      }
    } catch (startError) {
      reportAction(startError instanceof Error ? startError.message : 'Failed to start session.');
    } finally {
      // stay in the "starting" cadence; the session flips us to live
      if (startingTimer.current) clearTimeout(startingTimer.current);
      startingTimer.current = setTimeout(() => setStarting(false), 15_000);
    }
  }

  async function stopLive() {
    if (!session) return;
    // Opt out first: even if the request below fails, this tile no longer
    // holds the session open, so it still ends on its own within minutes.
    // A pushed tile stops pinging at once and closes its socket once the
    // request has answered.
    setWatching(false);
    setStopInFlight(true);
    setStarting(false);
    if (startingTimer.current) clearTimeout(startingTimer.current);
    setActionError(null);
    try {
      const response = await fetch('/api/pulse/session', { method: 'DELETE' });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error ?? 'Failed to stop session.');
      if (data.stopping) setStoppingSessionId(session.sessionId);
      setOthersWatching(typeof data.otherViewers === 'number' ? data.otherViewers : 0);
    } catch {
      setOthersWatching(0);
      reportAction("Couldn't stop the stream right away; it ends on its own within about 2 minutes.");
    } finally {
      setStopInFlight(false);
    }
  }

  // Elapsed is derived from when data last arrived, not a render-time
  // clock: it advances with each tick or poll, the tile's refresh rate.
  const elapsedSeconds =
    live && session?.startedAt && stream.receivedAt !== null
      ? Math.max(0, Math.round((stream.receivedAt - session.startedAt) / 1000))
      : null;

  // Quote items outlive their sessions (bars expire after 48h, the latest
  // quote does not), so the tile can be showing the last session's prices:
  // whenever nothing is streaming, and early in a session started cold,
  // whose new fan-out mapping takes up to about 2 minutes to deliver its
  // first trades. Say so, with when they were recorded, instead of letting
  // them read as current. The grace period keeps a warm start, whose first
  // trades land within a poll or two, from flashing the note.
  const quotes = snapshot?.quotes ?? [];
  const lastRecordedAt = quotes.length > 0 ? Math.max(...quotes.map((q) => q.updatedAt)) : null;
  const awaitingFirstTrades =
    live &&
    session?.startedAt !== undefined &&
    lastRecordedAt !== null &&
    lastRecordedAt < session.startedAt &&
    elapsedSeconds !== null &&
    elapsedSeconds >= FIRST_TRADES_GRACE_SECONDS;
  const showingLastPrices = quotes.length > 0 && (!live || awaitingFirstTrades);
  const stats = stream.stats;
  const showReadout = live && watching && !winding;

  return (
    <section
      className="rounded-xl border border-black/10 p-5 dark:border-white/15"
      data-transport={stream.transport}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <h2 className="text-lg font-medium">PortfolioPulse</h2>
          {winding ? (
            <span className="text-xs opacity-60">stopping…</span>
          ) : live ? (
            <span className="flex items-center gap-1.5 rounded-full border border-emerald-600/40 bg-emerald-600/10 px-2.5 py-0.5 text-xs font-medium text-emerald-700 dark:text-emerald-400">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-current" />
              LIVE{elapsedSeconds !== null ? ` · ${Math.floor(elapsedSeconds / 60)}:${String(elapsedSeconds % 60).padStart(2, '0')}` : ''}
            </span>
          ) : sessionStatus === 'starting' || starting ? (
            <span className="text-xs opacity-60">starting session…</span>
          ) : null}
        </div>
        {winding ? null : session && watching ? (
          <button
            type="button"
            onClick={stopLive}
            className="rounded-md border border-black/15 px-3 py-1.5 text-sm font-medium transition-colors hover:bg-black/5 dark:border-white/20 dark:hover:bg-white/5"
          >
            Stop
          </button>
        ) : (
          <button
            type="button"
            onClick={goLive}
            disabled={starting}
            className="rounded-md bg-foreground px-3 py-1.5 text-sm font-medium text-background transition-opacity hover:opacity-85 disabled:opacity-50"
          >
            {starting ? 'Starting…' : 'Go live'}
          </button>
        )}
      </div>
      <p className="mt-1 text-sm opacity-60">
        Live crypto trades streamed through Kinesis into 1-minute bars; sessions scale to zero
        when nobody is watching.
      </p>

      {error && <p className="mt-3 text-sm text-red-600 dark:text-red-400">{error}</p>}

      {session && !watching && !winding && othersWatching > 0 && (
        <p className="mt-3 text-sm opacity-60">
          You stopped watching.{' '}
          {othersWatching === 1 ? 'Another viewer is' : `${othersWatching} other viewers are`}{' '}
          still watching, so the stream keeps running for them and stops on its own when they
          leave.
        </p>
      )}

      {showingLastPrices && lastRecordedAt !== null && stream.receivedAt !== null && (
        <p className="mt-4 text-sm opacity-60">
          {awaitingFirstTrades
            ? 'Waiting for the first trades, up to about 2 minutes after a cold start.'
            : 'Not streaming.'}{' '}
          Last prices recorded {recordedLabel(lastRecordedAt, stream.receivedAt)}.
        </p>
      )}

      {snapshot && quotes.length > 0 && (
        <div className={`${showingLastPrices ? 'mt-3' : 'mt-4'} grid grid-cols-1 gap-4 sm:grid-cols-3`}>
          {quotes.map((quote) => {
            const bars = snapshot.bars[quote.symbol] ?? [];
            const points = symbolPoints(bars, quote.price, quote.exchangeTs);
            // A change needs two points; a lone price would always read +0.00%.
            const first = points.length >= 2 ? points[0].value : null;
            const deltaPct = first !== null ? ((quote.price - first) / first) * 100 : null;
            const deltaUp = deltaPct !== null && deltaPct >= 0;
            return (
              <div
                key={quote.symbol}
                className="rounded-lg border border-black/10 p-3 dark:border-white/15"
              >
                <div className="flex items-baseline justify-between gap-2">
                  <p className="text-sm font-medium">{quote.symbol}</p>
                  {deltaPct !== null && (
                    <p
                      className={`text-xs tabular-nums ${
                        deltaUp
                          ? 'text-emerald-700 dark:text-emerald-400'
                          : 'text-red-700 dark:text-red-400'
                      }`}
                    >
                      {deltaUp ? '+' : ''}
                      {deltaPct.toFixed(2)}%
                    </p>
                  )}
                </div>
                <p
                  className={`mt-1 text-xl font-semibold tabular-nums ${showingLastPrices ? 'opacity-60' : ''}`}
                >
                  {formatPrice(quote.price)}
                </p>
                <div className="mt-2 empty:hidden">
                  <Sparkline points={points} collecting={live} />
                </div>
              </div>
            );
          })}
        </div>
      )}

      {snapshot && quotes.length === 0 && !live && (
        <p className="mt-4 text-sm opacity-60">
          No market data yet - go live to start streaming.
        </p>
      )}

      {showReadout && (stats || stream.screen || stream.transport === 'fallback') && (
        <div className="mt-3 space-y-1 text-xs tabular-nums opacity-60">
          {stats && (
            <Readout
              parts={[
                `pipeline p50 ${Math.round(stats.pipelineP50Ms)} ms`,
                `p99 ${Math.round(stats.pipelineP99Ms)} ms`,
                `${Math.round(stats.eventsPerSec)} ${pluralize(Math.round(stats.eventsPerSec), 'trade')}/s from Coinbase`,
                `last batch ${stats.sampleCount} ${pluralize(stats.sampleCount, 'trade')}`,
              ]}
            />
          )}
          {stream.screen && (
            <Readout
              parts={[
                `on your screen p50 ${stream.screen.p50} ms`,
                `p99 ${stream.screen.p99} ms`,
                'pushed over WebSocket',
              ]}
            />
          )}
          {stream.transport === 'fallback' && <p>live push unavailable; refreshing every 1.5 s</p>}
        </div>
      )}
    </section>
  );
}
