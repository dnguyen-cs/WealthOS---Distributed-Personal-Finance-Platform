// PortfolioPulse values shared by the server and the dashboard tile. Kept
// free of zod (unlike types.ts), so client code can import them without
// pulling the schemas into the browser bundle.

// The demo symbol set. Coinbase product ids double as display symbols;
// a future stock source maps its tickers into the same namespace.
export const PULSE_SYMBOLS = ['BTC-USD', 'ETH-USD', 'SOL-USD'] as const;

/** Bars per symbol in a snapshot and in the tile's state (newest first). */
export const BARS_PER_SYMBOL = 30;
