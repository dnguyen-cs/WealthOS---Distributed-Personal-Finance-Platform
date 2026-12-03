import { prisma } from '@/lib/db/prisma';
import { describeError } from '@/lib/log';
import { TOKEN_KEY_VERSION, tokenVault, type StoredToken } from '@/lib/plaid/token-vault';

/**
 * An item's access token for a Plaid call. A row still on the legacy
 * scheme (version 1) is re-sealed with envelope encryption on the way, so
 * old rows migrate simply by being used. The upgrade is best effort: if it
 * cannot run (KMS unreachable, not configured yet), the call still gets
 * its token and the row is upgraded on a later use. The conditional update
 * means a concurrent upgrade of the same row is harmless.
 */
export async function accessTokenFor(item: StoredToken & { id: string }): Promise<string> {
  const vault = tokenVault();
  const token = await vault.open(item);
  if (item.tokenKeyVersion < TOKEN_KEY_VERSION) {
    try {
      const sealed = await vault.seal(token, item);
      await prisma.plaidItem.updateMany({
        where: { id: item.id, tokenKeyVersion: item.tokenKeyVersion },
        data: sealed,
      });
    } catch (error) {
      console.error(`plaid token upgrade deferred for item ${item.id}: ${describeError(error)}`);
    }
  }
  return token;
}
