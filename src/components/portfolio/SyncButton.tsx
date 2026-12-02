'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';

interface SyncResult {
  status: 'ok' | 'locked' | 'error';
}

// What the sync route reported, in two words (they sit under the button in
// the bank card's header, which is narrow on a phone). The button used to
// ignore the response, so a broken bank connection looked exactly like a
// successful sync.
function syncProblem(status: number | null, results: SyncResult[] | undefined): string | null {
  if (status === null) return 'Network error';
  if (status === 404) return 'No bank found';
  if (status >= 400 || results?.some((result) => result.status === 'error')) return 'Sync failed';
  if (results?.some((result) => result.status === 'locked')) return 'Already syncing';
  return null;
}

export function SyncButton({ itemId }: { itemId?: string }) {
  const router = useRouter();
  const [syncing, setSyncing] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  async function handleClick() {
    setSyncing(true);
    setProblem(null);
    const response = await fetch('/api/plaid/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(itemId ? { itemId } : {}),
    }).catch(() => null);
    const body = (await response?.json().catch(() => null)) as { results?: SyncResult[] } | null;
    setProblem(syncProblem(response?.status ?? null, body?.results));
    setSyncing(false);
    router.refresh();
  }

  return (
    <div className="flex flex-col items-end">
      <button
        type="button"
        onClick={handleClick}
        disabled={syncing}
        className="rounded-md border border-black/15 px-3 py-1.5 text-xs font-medium transition-opacity hover:opacity-70 disabled:opacity-50 dark:border-white/20"
      >
        {syncing ? 'Syncing…' : 'Sync'}
      </button>
      {/* Always rendered (empty when there is nothing to say), so screen
          readers already know the live region when a message arrives. */}
      <p
        role="status"
        className="mt-1 whitespace-nowrap text-right text-xs text-red-700 empty:mt-0 dark:text-red-400"
      >
        {problem}
      </p>
    </div>
  );
}
