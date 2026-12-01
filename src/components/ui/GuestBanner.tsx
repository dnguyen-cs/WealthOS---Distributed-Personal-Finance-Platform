import Link from 'next/link';

function timeLeft(expiresAt: number, now: number): string {
  const minutes = Math.max(1, Math.ceil((expiresAt - now) / 60_000));
  if (minutes < 60) return `about ${minutes} minute${minutes === 1 ? '' : 's'}`;
  const hours = Math.round(minutes / 60);
  return `about ${hours} hour${hours === 1 ? '' : 's'}`;
}

// Shown on dashboard pages to "Try the live demo" guests: the account is
// temporary, and saying so up front keeps anyone from putting work into it.
export function GuestBanner({ expiresAt }: { expiresAt: number | null }) {
  // Pages using this render per request, so a render-time clock is fine.
  // eslint-disable-next-line react-hooks/purity
  const now = Date.now();

  return (
    <div
      role="note"
      className="flex flex-col gap-1 rounded-lg border border-black/10 bg-black/[0.03] px-4 py-3 text-sm sm:flex-row sm:items-center sm:justify-between sm:gap-4 dark:border-white/15 dark:bg-white/[0.04]"
    >
      <p>
        <span className="font-medium">Guest demo.</span>{' '}
        <span className="opacity-80">
          The bank is Plaid Sandbox test data
          {expiresAt !== null ? `; this account signs out in ${timeLeft(expiresAt, now)}` : ''} and
          is then deleted automatically.
        </span>
      </p>
      <Link
        href="/register"
        className="shrink-0 underline underline-offset-4 opacity-80 hover:opacity-100"
      >
        Create a free account
      </Link>
    </div>
  );
}
