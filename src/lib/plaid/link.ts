import { encrypt } from '@/lib/crypto';
import { prisma } from '@/lib/db/prisma';
import { plaidClient } from '@/lib/plaid/client';
import { upsertAccounts } from '@/lib/plaid/accounts';

export class PlaidItemOwnedElsewhereError extends Error {
  constructor() {
    super('This bank connection belongs to another user.');
  }
}

export interface LinkedItem {
  itemId: string;
  accountCount: number;
}

/**
 * Exchanges a Plaid Link public token, stores the item with its access
 * token encrypted at rest, and records its accounts in one transaction.
 * Shared by the Link flow (/api/plaid/exchange) and the guest demo, which
 * mints its public token from Plaid Sandbox instead of the Link widget.
 */
export async function linkPlaidItem(
  userId: string,
  publicToken: string,
  institutionName?: string,
): Promise<LinkedItem> {
  const exchange = await plaidClient.itemPublicTokenExchange({ public_token: publicToken });
  const accessToken = exchange.data.access_token;
  const plaidItemId = exchange.data.item_id;

  const existing = await prisma.plaidItem.findUnique({ where: { plaidItemId } });
  if (existing && existing.userId !== userId) throw new PlaidItemOwnedElsewhereError();

  const accountsResponse = await plaidClient.accountsGet({ access_token: accessToken });

  const item = await prisma.$transaction(async (tx) => {
    const upserted = await tx.plaidItem.upsert({
      where: { plaidItemId },
      create: {
        userId,
        plaidItemId,
        encryptedAccessToken: encrypt(accessToken),
        institutionName,
      },
      update: {
        encryptedAccessToken: encrypt(accessToken),
        institutionName,
      },
    });
    await upsertAccounts(tx, upserted.id, accountsResponse.data.accounts);
    return upserted;
  });

  return { itemId: item.id, accountCount: accountsResponse.data.accounts.length };
}
