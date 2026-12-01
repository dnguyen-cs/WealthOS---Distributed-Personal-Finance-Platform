import { NextResponse } from 'next/server';
import { z } from 'zod';
import { auth } from '@/lib/auth';
import { linkPlaidItem, PlaidItemOwnedElsewhereError } from '@/lib/plaid/link';

const bodySchema = z.object({
  public_token: z.string().min(1),
  institution_name: z.string().trim().min(1).max(200).optional(),
});

export async function POST(request: Request) {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: 'public_token is required' }, { status: 400 });
  }

  try {
    const linked = await linkPlaidItem(
      session.user.id,
      parsed.data.public_token,
      parsed.data.institution_name,
    );
    return NextResponse.json(linked, { status: 201 });
  } catch (error) {
    if (error instanceof PlaidItemOwnedElsewhereError) {
      return NextResponse.json({ error: error.message }, { status: 409 });
    }
    throw error;
  }
}
