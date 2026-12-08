// Public-facing headline numbers, shared by the landing page and its
// Open Graph image so the two cannot drift apart. Every figure is a
// measured result recorded in README.md (Highlights / Benchmarks /
// Measurements) and bench-results/; when one changes, update it here and
// in the README together.

export const REPO_URL =
  'https://github.com/dnguyen-cs/WealthOS---Distributed-Personal-Finance-Platform';

export const SITE_URL = 'https://wealthos.danieln.cloud';

export const SITE_TAGLINE =
  'A personal finance app built to measure cloud systems: link a bank, race two Monte Carlo engines on AWS, and watch live market data stream in.';

export interface Highlight {
  value: string;
  label: string;
  detail: string;
}

export const HIGHLIGHTS: Highlight[] = [
  {
    value: '25.6 s',
    label: '100M Monte Carlo paths',
    detail: '64 Go workers on AWS Batch, about $0.035 per job',
  },
  {
    value: '228 ms',
    label: 'p50 ingest to screen',
    detail: 'Live Coinbase trades pushed over a WebSocket after each commit; 1,011 ms when the tile polled',
  },
  {
    value: '2.5e-15',
    label: 'Node vs Go divergence',
    detail: 'Bit-exact random streams in two languages; results agree to 15 digits',
  },
  {
    value: '~29x',
    label: 'Variance reduction',
    detail: 'Antithetic variates: the same confidence interval with ~97% fewer paths',
  },
  {
    value: 'Identical',
    label: 'Results after a mid-job crash',
    detail: 'Killing a worker mid-job still yields byte-identical results, locally and on Fargate',
  },
  {
    value: '$0',
    label: 'Idle compute',
    detail: 'Workers and streaming sessions scale to zero when nobody is using them',
  },
];

export interface Module {
  name: string;
  forUser: string;
  underTheHood: string;
}

export const MODULES: Module[] = [
  {
    name: 'Core app',
    forUser: 'Link bank accounts and see balances, transactions, and net worth.',
    underTheHood:
      'Plaid transactions/sync applied with its cursor in one transaction, encrypted access tokens, a DynamoDB sync lease, Aurora Serverless v2.',
  },
  {
    name: 'WealthSim',
    forUser:
      'Project a portfolio up to 60 years out, or race the Node.js and Go engines on the same seed.',
    underTheHood:
      'Chunks fan out over SQS to stateless Lambda or Fargate workers; mergeable histograms in S3 are combined when you read the result.',
  },
  {
    name: 'PortfolioPulse',
    forUser: 'Watch live BTC, ETH, and SOL prices with 1-minute bars and latency percentiles.',
    underTheHood:
      'An on-demand session holds a Coinbase websocket; Kinesis enhanced fan-out feeds exactly-once bar merges in DynamoDB, and each commit is pushed to the browser over a WebSocket.',
  },
];

export interface Flow {
  name: string;
  steps: string[];
}

export const FLOWS: Flow[] = [
  {
    name: 'WealthSim',
    steps: [
      'Next.js API',
      'SQS, one queue per engine',
      'Node or Go workers on Lambda / Fargate',
      'Histogram per chunk in S3',
      'Merged on read',
    ],
  },
  {
    name: 'PortfolioPulse',
    steps: [
      'Coinbase websocket',
      'Ingest Lambda',
      'Kinesis, enhanced fan-out',
      'Consumer Lambda',
      'DynamoDB bars',
      'WebSocket push',
      'Dashboard tile',
    ],
  },
];
