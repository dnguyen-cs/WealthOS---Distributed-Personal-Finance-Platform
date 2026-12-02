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
  let firstLine = (error.message.split('\n')[0] ?? '').trim().slice(0, 300);
  // Node's failed connections (every address refused) are AggregateErrors
  // with an empty message; the first inner error says which address.
  const [inner] = error instanceof AggregateError ? error.errors : [];
  if (!firstLine && inner instanceof Error) firstLine = `(${describeError(inner)})`;
  return `${error.name}${codePart}: ${firstLine}`;
}
