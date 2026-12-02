// Errors from the Plaid SDK carry the whole HTTP request: the
// PLAID-CLIENT-ID and PLAID-SECRET headers and, for most calls, the access
// token in the body. Logging one, or letting a route throw one (Next.js
// logs unhandled errors in full), writes those credentials to the logs.
// Reproduced 2026-12-02 (security review finding 1): one failed sync put
// the secret into the server log three times. So every Plaid call goes
// through a client whose errors are rebuilt from Plaid's error body alone.

// The fields of Plaid's error body that are safe to keep and useful to log.
export interface PlaidErrorBody {
  error_type?: string;
  error_code?: string;
  error_message?: string;
  display_message?: string;
  request_id?: string;
  documentation_url?: string;
  suggested_action?: string;
}

const SAFE_FIELDS = [
  'error_type',
  'error_code',
  'error_message',
  'display_message',
  'request_id',
  'documentation_url',
  'suggested_action',
] as const satisfies readonly (keyof PlaidErrorBody)[];

// Plaid tokens look like access-sandbox-<uuid>; Plaid's messages are not
// expected to echo them, but a log line is the wrong place to find out.
const TOKEN_PATTERN = /\b(access|public|processor|link)-(sandbox|production|development)-[0-9a-f-]{8,}/gi;

export function scrubPlaidTokens(text: string): string {
  return text.replace(TOKEN_PATTERN, '$1-$2-[redacted]');
}

export class PlaidRequestError extends Error {
  // Same shape as an Axios error's `response`, so callers that read
  // `error.response.data.error_code` keep working.
  readonly response?: { status: number; data: PlaidErrorBody };

  constructor(message: string, response?: { status: number; data: PlaidErrorBody }) {
    super(message);
    this.name = 'PlaidRequestError';
    this.response = response;
  }
}

// `operation` names the call in the message ("Plaid itemRemove failed ...").
export function sanitizePlaidError(error: unknown, operation = 'request'): PlaidRequestError {
  if (error instanceof PlaidRequestError) return error;

  const source = error as { response?: { status?: unknown; data?: unknown }; code?: unknown } | null;
  const status = source?.response?.status;
  if (typeof status === 'number') {
    const raw =
      typeof source?.response?.data === 'object' && source.response.data !== null
        ? (source.response.data as Record<string, unknown>)
        : {};
    const data: PlaidErrorBody = {};
    for (const field of SAFE_FIELDS) {
      const value = raw[field];
      if (typeof value === 'string') data[field] = scrubPlaidTokens(value).slice(0, 500);
    }
    const kind = [data.error_type, data.error_code].filter(Boolean).join('/') || 'error';
    const request = data.request_id ? ` (request ${data.request_id})` : '';
    return new PlaidRequestError(`Plaid ${operation} failed with ${status} ${kind}${request}`, {
      status,
      data,
    });
  }

  // No response: a network failure or a timeout. Only the code is kept;
  // the rest of the object is the request.
  const code = typeof source?.code === 'string' ? source.code : 'no response';
  return new PlaidRequestError(`Plaid ${operation} failed before a response (${code})`);
}

// Wraps every method of a Plaid client so that what it throws or rejects
// with is a PlaidRequestError naming the method, with the caller's stack
// (captured before the call; the SDK's own stack ends in Axios internals).
// Non-function properties pass through.
export function withSanitizedErrors<T extends object>(client: T): T {
  return new Proxy(client, {
    get(target, property, receiver) {
      const value: unknown = Reflect.get(target, property, receiver);
      if (typeof value !== 'function') return value;
      const operation = String(property);
      return (...args: unknown[]) => {
        const callSite = new Error();
        const rethrow = (error: unknown): never => {
          const sanitized = sanitizePlaidError(error, operation);
          const frames = callSite.stack?.split('\n').slice(1).join('\n');
          if (frames) sanitized.stack = `${sanitized.name}: ${sanitized.message}\n${frames}`;
          throw sanitized;
        };
        try {
          const result: unknown = value.apply(target, args);
          return result instanceof Promise ? result.catch(rethrow) : result;
        } catch (error) {
          return rethrow(error);
        }
      };
    },
  });
}
