import { SyncButton } from '@/components/portfolio/SyncButton';
import { formatCurrency, formatPlaidLabel } from '@/lib/format';

export interface AccountItem {
  id: string;
  name: string;
  mask: string | null;
  type: string;
  subtype: string | null;
  currentBalance: number;
  isoCurrencyCode: string;
}

export interface BankItem {
  id: string;
  institutionName: string | null;
  accounts: AccountItem[];
}

export function AccountList({ items }: { items: BankItem[] }) {
  return (
    <div className="flex flex-col gap-6">
      {items.map((item) => (
        <section key={item.id} className="rounded-xl border border-black/10 p-5 dark:border-white/15">
          <div className="flex items-center justify-between gap-3">
            <h3 className="font-medium">{item.institutionName ?? 'Bank'}</h3>
            <SyncButton itemId={item.id} />
          </div>
          {/* grid-cols-1 (minmax(0, 1fr)), not an implicit column: an
              implicit track grows to the longest truncated account name
              and pushed the cards past a phone's screen edge. */}
          <ul className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
            {item.accounts.map((account) => (
              <li
                key={account.id}
                className="flex items-baseline justify-between gap-3 rounded-lg border border-black/10 px-4 py-3 dark:border-white/10"
              >
                <div className="min-w-0">
                  {/* Only the name truncates: the mask is what tells two
                      similar long names apart, so it always stays visible. */}
                  <p className="flex min-w-0 text-sm font-medium">
                    <span className="truncate">{account.name}</span>
                    {account.mask && (
                      <span className="shrink-0 whitespace-pre opacity-50"> ••{account.mask}</span>
                    )}
                  </p>
                  <p className="text-xs opacity-60">
                    {formatPlaidLabel(account.subtype ?? account.type)}
                  </p>
                </div>
                <p className="shrink-0 text-sm font-medium tabular-nums">
                  {formatCurrency(account.currentBalance, account.isoCurrencyCode)}
                </p>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}
