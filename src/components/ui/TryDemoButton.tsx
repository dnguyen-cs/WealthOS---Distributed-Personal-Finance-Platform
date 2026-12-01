'use client';

import { useActionState, type ReactNode } from 'react';

import { startGuestDemo, type DemoState } from '@/app/actions/demo';

const initialState: DemoState = { error: null };

// Primary call to action on the landing page. Setting up a demo links a
// Plaid Sandbox bank and waits for its first transactions, which takes a
// few seconds, so the button says what it is doing while it works. The
// other hero buttons are passed as children so they share one row, with
// the status line underneath.
export function TryDemoButton({ children }: { children?: ReactNode }) {
  const [state, formAction, pending] = useActionState(startGuestDemo, initialState);

  return (
    <form action={formAction} className="flex flex-col gap-2">
      <div className="flex flex-wrap gap-3">
        <button
          type="submit"
          disabled={pending}
          className="rounded-md bg-foreground px-4 py-2 text-sm font-medium text-background transition-opacity hover:opacity-85 disabled:opacity-60"
        >
          {pending ? 'Setting up your demo…' : 'Try the live demo'}
        </button>
        {children}
      </div>
      <p aria-live="polite" className="text-sm empty:hidden">
        {pending ? (
          <span className="opacity-70">
            Linking a sandbox bank and loading its transactions, about 10 seconds.
          </span>
        ) : state.error ? (
          <span className="text-red-600 dark:text-red-400">{state.error}</span>
        ) : null}
      </p>
    </form>
  );
}
