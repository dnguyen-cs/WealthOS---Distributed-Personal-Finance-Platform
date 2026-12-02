'use client';

import { useEffect } from 'react';
import Link from 'next/link';

import { describeError } from '@/lib/log';

// Error boundary for /dashboard and its nested routes. The likely cause on
// the hosted site is a database connect that outlasted the 30s timeout
// while Aurora resumed from 0 ACU, which a retry usually clears.
export default function DashboardError({ error, retry }: { error: unknown; retry: () => void }) {
  const digest =
    error instanceof Error && 'digest' in error && typeof error.digest === 'string'
      ? error.digest
      : null;

  useEffect(() => {
    console.error(`dashboard error${digest ? ` (digest ${digest})` : ''}: ${describeError(error)}`);
  }, [error, digest]);

  return (
    <div className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-4 p-6 sm:p-10">
      <h1 className="text-2xl font-semibold tracking-tight">Something went wrong</h1>
      <p className="max-w-xl text-sm opacity-70">
        This page could not load its data. After a quiet period the database takes a few seconds to
        wake up, and trying again usually works.
      </p>
      <div className="flex flex-wrap gap-3">
        <button
          type="button"
          onClick={() => retry()}
          className="rounded-md bg-foreground px-4 py-2 text-sm font-medium text-background transition-opacity hover:opacity-85"
        >
          Try again
        </button>
        <Link
          href="/"
          className="rounded-md border border-black/15 px-4 py-2 text-sm font-medium transition-colors hover:bg-black/5 dark:border-white/20 dark:hover:bg-white/5"
        >
          Back to home
        </Link>
      </div>
      {digest && <p className="text-xs opacity-60">Reference: {digest}</p>}
    </div>
  );
}
