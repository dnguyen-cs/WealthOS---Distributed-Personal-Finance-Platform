import { NextResponse } from 'next/server';

import { auth } from '@/lib/auth';
import { describeError } from '@/lib/log';
import { mintWsToken, readWsConfig, type WsTokenResponse } from '@/lib/pulse/ws-token';
import { fixedWindowLimit } from '@/lib/rate-limit';

// Mints the short-lived token the dashboard tile needs to open the
// PortfolioPulse WebSocket (see lib/pulse/ws-token.ts). With live push not
// configured it answers 200 { enabled: false } rather than an error, so a
// local dev server without the socket simply keeps polling and the browser
// console stays clean. The response carries a credential: never cached,
// never logged.

// Each connect and reconnect mints one token; the tile backs off after
// failures and falls back to polling after three, so 20 a minute is far
// above legitimate use and still caps a scripted connection flood.
const TOKENS_PER_MINUTE = 20;

const NO_STORE = { 'Cache-Control': 'no-store' };

// A misconfiguration (http URL, short secret) is reported once per
// instance, not on every tile load.
let reportedMisconfiguration = false;

export async function GET() {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers: NO_STORE });
  }

  const config = readWsConfig();
  if (!config.ok) {
    if (config.reason !== 'unset' && !reportedMisconfiguration) {
      reportedMisconfiguration = true;
      console.error(`pulse live push disabled: PULSE_WS_* configuration is ${config.reason}`);
    }
    return NextResponse.json<WsTokenResponse>({ enabled: false }, { headers: NO_STORE });
  }

  // Fail closed, like every other limiter here; the tile treats any
  // failure as a failed connect and ends up polling, so viewers still see
  // prices.
  try {
    const limit = await fixedWindowLimit(`rl:pulse:ws:${session.user.id}`, TOKENS_PER_MINUTE, 60);
    if (!limit.allowed) {
      return NextResponse.json(
        { error: 'Too many connection attempts; wait a moment' },
        {
          status: 429,
          headers: { ...NO_STORE, 'Retry-After': String(limit.retryAfterSeconds) },
        },
      );
    }
  } catch (error) {
    console.error(`pulse ws-token rate limiter unavailable: ${describeError(error)}`);
    return NextResponse.json(
      { error: 'Service temporarily unavailable; try again shortly' },
      { status: 503, headers: NO_STORE },
    );
  }

  const { token, expiresAt } = mintWsToken(session.user.id, config.config.secret);
  return NextResponse.json<WsTokenResponse>(
    { enabled: true, url: config.config.url, token, expiresAt },
    { headers: NO_STORE },
  );
}
