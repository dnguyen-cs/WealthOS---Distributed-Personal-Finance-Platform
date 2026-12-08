// Simulation sizes the run form offers, limited to what this deployment's
// run guard accepts (WEALTHSIM_MAX_PATHS; 2M on the hosted demo), so the
// form never offers a size the server will refuse.

export interface PathCountOption {
  value: number;
  label: string;
}

export const PATH_COUNT_OPTIONS: readonly PathCountOption[] = [
  { value: 100_000, label: '100K paths' },
  { value: 500_000, label: '500K paths' },
  { value: 1_000_000, label: '1M paths' },
  { value: 2_000_000, label: '2M paths' },
  { value: 5_000_000, label: '5M paths' },
];

const PREFERRED_DEFAULT = 1_000_000;

const compact = new Intl.NumberFormat('en-US', { notation: 'compact' });

/** The offered sizes at or under `maxPaths`; the cap itself if every preset is over it. */
export function pathCountOptions(maxPaths: number): PathCountOption[] {
  const allowed = PATH_COUNT_OPTIONS.filter((option) => option.value <= maxPaths);
  if (allowed.length > 0) return allowed;
  return [{ value: maxPaths, label: `${compact.format(maxPaths)} paths` }];
}

/** 1M paths when offered, otherwise the largest size offered. */
export function defaultPathCount(options: readonly PathCountOption[]): number {
  return options.some((option) => option.value === PREFERRED_DEFAULT)
    ? PREFERRED_DEFAULT
    : options[options.length - 1].value;
}
