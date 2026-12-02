export function formatCurrency(amount: number, currency = 'USD'): string {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(amount);
}

// Axis ticks and stat tiles: $1.2M instead of $1,200,000.00
export function formatCurrencyCompact(amount: number, currency = 'USD'): string {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency,
    notation: 'compact',
    maximumFractionDigits: 1,
  }).format(amount);
}

// Plaid enum-style values ("FOOD_AND_DRINK", "credit card", "hsa") in
// sentence case, with account acronyms kept in capitals. CSS `capitalize`
// could do neither: it printed "Food And Drink" and "Hsa".
const ACRONYMS = new Set([
  'cd', 'hsa', 'ira', 'sep', 'ugma', 'utma', 'tfsa', 'rrsp', 'rrif', 'resp', 'rdsp', 'lira',
  'gic', 'ebt', 'ach', 'atm',
]);

export function formatPlaidLabel(value: string | null | undefined): string {
  if (!value) return '-';
  const words = value.replaceAll('_', ' ').trim().toLowerCase().split(/\s+/);
  return words
    .map((word, index) => {
      if (ACRONYMS.has(word)) return word.toUpperCase();
      return index === 0 ? word.charAt(0).toUpperCase() + word.slice(1) : word;
    })
    .join(' ');
}

// The noun for a count in running text: "1 trade", "3 trades", "0 trades".
export function pluralize(count: number, singular: string, plural = `${singular}s`): string {
  return count === 1 ? singular : plural;
}

// Plaid @db.Date values come back as UTC midnight; format in UTC to avoid day shift
export function formatDate(date: Date): string {
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(date);
}
