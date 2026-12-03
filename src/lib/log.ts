// What a log line may say about an error: its name, a code if it has one,
// and the first line of its message, capped. Never the error object
// itself: SDK errors carry their request (headers, bodies, credentials;
// see src/lib/plaid/errors.ts), and Prisma validation errors print the
// query's arguments after the first line. Enforced by a lint rule in
// eslint.config.mjs.
export function describeError(error: unknown): string {
  if (!(error instanceof Error)) {
    return `non-Error thrown (${error === null ? 'null' : typeof error})`;
  }
  const code = (error as { code?: unknown }).code;
  const codePart = typeof code === 'string' || typeof code === 'number' ? ` [${code}]` : '';
  // The first non-empty line: some messages open with a newline (Prisma's
  // P1000 does), and an empty "first line" logged nothing at all.
  const lines = error.message.split('\n').map((line) => line.trim());
  let firstLine = (lines.find((line) => line.length > 0) ?? '').slice(0, 300);
  // Prisma's request errors open with "Invalid `prisma.x()` invocation:";
  // the lines after it can print the query's arguments (a password hash,
  // say), so they are never used. With a driver adapter the database's own
  // error is in meta as structured fields, and Postgres messages carry no
  // argument values or passwords, so that replaces the generic header.
  const cause = (error as { meta?: { driverAdapterError?: { cause?: Record<string, unknown> } } }).meta
    ?.driverAdapterError?.cause;
  if (cause && typeof cause.originalMessage === 'string') {
    firstLine = `${String(cause.kind ?? 'database error')} (${String(cause.originalCode ?? '?')}): ${cause.originalMessage}`.slice(0, 300);
  }
  // Node's failed connections (every address refused) are AggregateErrors
  // with an empty message; the first inner error says which address.
  const [inner] = error instanceof AggregateError ? error.errors : [];
  if (!firstLine && inner instanceof Error) firstLine = `(${describeError(inner)})`;
  return `${error.name}${codePart}: ${firstLine}`;
}
