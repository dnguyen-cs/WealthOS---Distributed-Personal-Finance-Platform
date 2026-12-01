import { timingSafeEqual } from 'node:crypto';

import { NextResponse } from 'next/server';

import { purgeExpiredGuests } from '@/lib/demo/guest';

// Daily Vercel Cron job (vercel.json): deletes expired guest demo accounts.
// Vercel sends `Authorization: Bearer <CRON_SECRET>` when CRON_SECRET is
// set in the project's environment. Fails closed: with no secret
// configured, nothing runs.

export const maxDuration = 60;

function authorized(request: Request, secret: string): boolean {
  const presented = Buffer.from(request.headers.get('authorization') ?? '');
  const expected = Buffer.from(`Bearer ${secret}`);
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    return NextResponse.json({ error: 'CRON_SECRET is not configured' }, { status: 503 });
  }
  if (!authorized(request, secret)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const result = await purgeExpiredGuests();
  console.log(`guest purge: deleted ${result.deleted}, retrying ${result.retried} next run`);
  return NextResponse.json(result);
}
