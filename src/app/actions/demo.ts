'use server';

import { headers } from 'next/headers';
import { redirect } from 'next/navigation';

import { signIn } from '@/lib/auth';
import {
  checkGuestDemoGuards,
  createGuestUser,
  refundGuestDemo,
  seedSandboxBank,
} from '@/lib/demo/guest';
import { clientIpFromHeaders } from '@/lib/request-ip';
import { describeError } from '@/lib/log';

// A Server Action rather than an API route on purpose: Next.js rejects
// Server Action calls whose Origin does not match the host, so another site
// cannot silently sign a visitor into a guest account (login CSRF).

export interface DemoState {
  error: string | null;
}

// Used with useActionState, which passes the previous state; the demo
// needs nothing from it, so the action takes no arguments.
export async function startGuestDemo(): Promise<DemoState> {
  const ip = clientIpFromHeaders(await headers());
  const guard = await checkGuestDemoGuards(ip);
  if (!guard.allowed) return { error: guard.message };

  let credentials;
  try {
    credentials = await createGuestUser();
  } catch (error) {
    console.error(`guest demo: user creation failed: ${describeError(error)}`);
    await refundGuestDemo();
    return { error: 'The demo could not be started. Please try again.' };
  }

  // A demo without bank data is still useful (simulations and Pulse work,
  // and Connect a bank uses Plaid Sandbox), so a Plaid failure is logged
  // and the guest still gets in.
  try {
    const seeded = await seedSandboxBank(credentials.userId);
    console.log(
      `guest demo: ${seeded.accounts} accounts, ${seeded.transactions} transactions seeded`,
    );
  } catch (error) {
    console.error(`guest demo: sandbox seeding failed: ${describeError(error)}`);
  }

  try {
    await signIn('credentials', {
      email: credentials.email,
      password: credentials.password,
      redirect: false,
    });
  } catch (error) {
    console.error(`guest demo: sign-in failed: ${describeError(error)}`);
    return { error: 'The demo account was created but sign-in failed. Please try again.' };
  }

  redirect('/dashboard');
}
