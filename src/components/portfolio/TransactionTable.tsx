import { formatCurrency, formatDate, formatPlaidLabel } from '@/lib/format';

export interface TransactionRow {
  id: string;
  date: Date;
  name: string;
  merchantName: string | null;
  category: string | null;
  pending: boolean;
  // Plaid convention: positive = money out, negative = money in
  amount: number;
  isoCurrencyCode: string;
  accountName: string;
}

// Five columns on a phone put Amount behind a sideways scroll with no hint
// it was there. Below `sm` the table is Description and Amount, with the
// date and category on a second line; from `sm` up it is the full table.
const wideOnly = 'hidden sm:table-cell';

export function TransactionTable({ transactions }: { transactions: TransactionRow[] }) {
  return (
    <div className="overflow-x-auto rounded-xl border border-black/10 dark:border-white/15">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-black/10 text-left dark:border-white/15">
            <th className={`${wideOnly} px-4 py-3 font-medium opacity-60`}>Date</th>
            <th className="px-4 py-3 font-medium opacity-60">Description</th>
            <th className={`${wideOnly} px-4 py-3 font-medium opacity-60`}>Account</th>
            <th className={`${wideOnly} px-4 py-3 font-medium opacity-60`}>Category</th>
            <th className="px-4 py-3 text-right font-medium opacity-60">Amount</th>
          </tr>
        </thead>
        <tbody>
          {transactions.map((t) => {
            const inflow = t.amount < 0;
            return (
              <tr
                key={t.id}
                className="border-b border-black/5 last:border-b-0 dark:border-white/10"
              >
                <td className={`${wideOnly} whitespace-nowrap px-4 py-3 opacity-70`}>
                  {formatDate(t.date)}
                </td>
                {/* w-full + max-w-0 on a phone: the cell takes the width left
                    after Amount and truncates inside it, instead of pushing
                    the row wider than the screen. */}
                <td className="w-full max-w-0 px-4 py-3 sm:w-auto sm:max-w-64">
                  <p className="truncate">
                    {t.merchantName ?? t.name}
                    {t.pending && <span className="ml-2 text-xs opacity-50">pending</span>}
                  </p>
                  <p className="truncate text-xs opacity-60 sm:hidden">
                    {formatDate(t.date)}
                    {t.category && ` · ${formatPlaidLabel(t.category)}`}
                  </p>
                </td>
                <td className={`${wideOnly} whitespace-nowrap px-4 py-3 opacity-70`}>
                  {t.accountName}
                </td>
                <td className={`${wideOnly} whitespace-nowrap px-4 py-3 opacity-70`}>
                  {formatPlaidLabel(t.category)}
                </td>
                <td
                  className={`whitespace-nowrap px-4 py-3 text-right tabular-nums ${
                    inflow ? 'text-emerald-600 dark:text-emerald-400' : ''
                  }`}
                >
                  {formatCurrency(-t.amount, t.isoCurrencyCode)}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
