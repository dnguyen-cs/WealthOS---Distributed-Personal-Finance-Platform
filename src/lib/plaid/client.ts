import { Configuration, PlaidApi, PlaidEnvironments } from 'plaid';

import { withSanitizedErrors } from '@/lib/plaid/errors';

const configuration = new Configuration({
  basePath: PlaidEnvironments[process.env.PLAID_ENV ?? 'sandbox'],
  baseOptions: {
    headers: {
      'PLAID-CLIENT-ID': process.env.PLAID_CLIENT_ID,
      'PLAID-SECRET': process.env.PLAID_SECRET,
    },
  },
});

// Errors from every call are rebuilt without their request, which holds
// the client secret and access tokens (src/lib/plaid/errors.ts). Import
// this client, never PlaidApi directly (enforced in eslint.config.mjs).
export const plaidClient = withSanitizedErrors(new PlaidApi(configuration));
