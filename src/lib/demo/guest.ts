import { randomBytes, randomUUID } from 'node:crypto';

import bcrypt from 'bcryptjs';
import { Products } from 'plaid';

import { prisma } from '@/lib/db/prisma';
import { plaidClient } from '@/lib/plaid/client';
import { linkPlaidItem } from '@/lib/plaid/link';
import { SyncLockedError, syncPlaidItem } from '@/lib/plaid/sync';
import { tokenVault } from '@/lib/plaid/token-vault';
import { consumeDailyBudget, fixedWindowLimit, refundDailyBudget } from '@/lib/rate-limit';
import { describeError } from '@/lib/log';

// "Try the live demo": a reviewer gets a populated dashboard without
// registering or clicking through Plaid Link. Each demo is a throwaway
// guest user with a random, never-shown password and a Plaid Sandbox bank
// linked at creation. Guests have the same simulation and Pulse limits as
// everyone else; the session ends at expiresAt and the daily purge
// deletes the user and everything it owns.

// Reserved TLD (RFC 2606): can never be a deliverable address or collide
// with a real registration.
const GUEST_EMAIL_DOMAIN = 'demo.wealthos.invalid';

// The Sandbox institution and default user (user_good) the smoke tests
// and the live verification used: 12 accounts and ~48 transactions.
const SANDBOX_INSTITUTION_ID = 'ins_109508';
const SANDBOX_INSTITUTION_NAME = 'First Platypus Bank';

const DAILY_BUDGET_PREFIX = 'demo:guests';

function envInt(name: string, fallback: number): number {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : fallback;
}

/** How long a guest account and its session live (default 24 hours). */
export function guestTtlMs(): number {
  return envInt('DEMO_GUEST_TTL_MINUTES', 24 * 60) * 60 * 1000;
}

export type GuardResult = { allowed: true } | { allowed: false; message: string };

/**
 * Per-IP window plus a global daily cap. Each demo costs Plaid Sandbox
 * calls and a bcrypt hash, and every guest can run simulations, so both
 * are metered. Fails closed like every other guard: if DynamoDB is
 * unavailable, no demo is created.
 */
export async function checkGuestDemoGuards(ip: string): Promise<GuardResult> {
  try {
    const window = await fixedWindowLimit(
      `rl:demo:${ip}`,
      envInt('DEMO_GUESTS_PER_IP_HOUR', 5),
      60 * 60,
    );
    if (!window.allowed) {
      const minutes = Math.ceil(window.retryAfterSeconds / 60);
      return {
        allowed: false,
        message: `Too many demos from this address. Try again in about ${minutes} minute${minutes === 1 ? '' : 's'}, or create a free account.`,
      };
    }
    const budget = await consumeDailyBudget(
      DAILY_BUDGET_PREFIX,
      1,
      envInt('DEMO_GUESTS_PER_DAY', 100),
    );
    if (!budget.allowed) {
      return {
        allowed: false,
        message: "Today's demo accounts are used up. Create a free account instead, or try again tomorrow.",
      };
    }
    return { allowed: true };
  } catch (error) {
    console.error(`guest demo guards unavailable: ${describeError(error)}`);
    return { allowed: false, message: 'The demo is temporarily unavailable; try again shortly.' };
  }
}

/** Gives back today's budget unit when a demo could not be created after all. */
export async function refundGuestDemo(): Promise<void> {
  await refundDailyBudget(DAILY_BUDGET_PREFIX, 1).catch((error) =>
    console.error(`guest demo budget refund failed: ${describeError(error)}`),
  );
}

export interface GuestCredentials {
  userId: string;
  email: string;
  password: string;
}

export async function createGuestUser(): Promise<GuestCredentials> {
  const email = `guest-${randomUUID()}@${GUEST_EMAIL_DOMAIN}`;
  const password = randomBytes(24).toString('base64url');
  const user = await prisma.user.create({
    data: {
      email,
      passwordHash: await bcrypt.hash(password, 12),
      name: 'Guest',
      isGuest: true,
      expiresAt: new Date(Date.now() + guestTtlMs()),
    },
  });
  return { userId: user.id, email, password };
}

export interface SeedResult {
  accounts: number;
  transactions: number;
}

/**
 * Links a Plaid Sandbox bank without the Link widget and pulls its
 * transactions. Sandbox fills an item's transactions asynchronously, so
 * the first sync can come back empty; retry briefly so the guest lands on
 * a dashboard with data, and accept an empty list after the deadline (the
 * dashboard's Sync button fetches the rest).
 */
export async function seedSandboxBank(userId: string, deadlineMs = 12_000): Promise<SeedResult> {
  const started = Date.now();
  const publicToken = await plaidClient.sandboxPublicTokenCreate({
    institution_id: SANDBOX_INSTITUTION_ID,
    initial_products: [Products.Transactions],
  });
  const linked = await linkPlaidItem(
    userId,
    publicToken.data.public_token,
    SANDBOX_INSTITUTION_NAME,
  );

  let transactions = 0;
  for (let attempt = 0; transactions === 0 && Date.now() - started < deadlineMs; attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 1_500 + attempt * 500));
    try {
      const totals = await syncPlaidItem(linked.itemId);
      transactions += totals.added;
    } catch (error) {
      if (!(error instanceof SyncLockedError)) throw error;
    }
  }
  return { accounts: linked.accountCount, transactions };
}

export interface PurgeResult {
  deleted: number;
  /** Guests kept for the next run because their Plaid item could not be removed. */
  retried: number;
}

// Plaid errors that mean the item is already gone, so deleting the user
// loses nothing.
const ITEM_ALREADY_GONE = new Set(['ITEM_NOT_FOUND', 'INVALID_ACCESS_TOKEN']);

function plaidErrorCode(error: unknown): string | undefined {
  const data = (error as { response?: { data?: { error_code?: unknown } } })?.response?.data;
  return typeof data?.error_code === 'string' ? data.error_code : undefined;
}

/**
 * Deletes expired guest users (cascading to their items, accounts,
 * transactions, and simulation jobs). Each Plaid item is removed at Plaid
 * first; if that fails for any reason other than "already gone", the guest
 * is kept and retried on the next run rather than orphaning a live item.
 * Only rows with isGuest = true are ever touched.
 */
export async function purgeExpiredGuests(now = new Date(), batchSize = 50): Promise<PurgeResult> {
  const expired = await prisma.user.findMany({
    where: { isGuest: true, expiresAt: { lt: now } },
    select: {
      id: true,
      plaidItems: {
        select: {
          id: true,
          plaidItemId: true,
          encryptedAccessToken: true,
          encryptedDataKey: true,
          tokenKeyVersion: true,
        },
      },
    },
    take: batchSize,
  });

  let deleted = 0;
  let retried = 0;
  for (const guest of expired) {
    let itemsGone = true;
    for (const item of guest.plaidItems) {
      try {
        const accessToken = await tokenVault().open({ ...item, userId: guest.id });
        await plaidClient.itemRemove({ access_token: accessToken });
      } catch (error) {
        const code = plaidErrorCode(error);
        if (code && ITEM_ALREADY_GONE.has(code)) continue;
        console.error(`guest purge: Plaid item ${item.id} not removed (${code ?? 'unknown'}): ${describeError(error)}`);
        itemsGone = false;
      }
    }
    if (!itemsGone) {
      retried += 1;
      continue;
    }
    // isGuest in the delete itself, not just the query above: a regular
    // account can never be removed by this path.
    const removed = await prisma.user.deleteMany({ where: { id: guest.id, isGuest: true } });
    deleted += removed.count;
  }
  return { deleted, retried };
}
