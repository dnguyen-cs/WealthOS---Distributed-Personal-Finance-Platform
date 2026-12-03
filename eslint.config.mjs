import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Security review finding 1 (2026-12-02): SDK errors carry their request,
  // credentials included, so the app logs describeError(error) and never
  // the error object, and reaches Plaid only through the sanitizing client.
  // The workers (src/workers) run in Lambda and Batch with AWS SDK errors,
  // which hold no credentials; they are reviewed separately.
  {
    files: ["src/app/**", "src/lib/**", "src/components/**", "src/proxy.ts"],
    ignores: ["src/lib/__tests__/**", "src/lib/wealthsim/__tests__/**"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector:
            "CallExpression[callee.object.name='console'] > Identifier.arguments[name=/^(e|err|error|cause|reason)$/]",
          message:
            "Log describeError(error) from @/lib/log, never the error object: SDK errors carry credentials (security review finding 1).",
        },
        {
          selector:
            "CallExpression[callee.object.name='console'] > ObjectExpression.arguments Property > Identifier.value[name=/^(e|err|error|cause|reason)$/]",
          message:
            "Log describeError(error) from @/lib/log, never the error object: SDK errors carry credentials (security review finding 1).",
        },
      ],
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "plaid",
              importNames: ["PlaidApi"],
              message: "Use plaidClient from @/lib/plaid/client: its errors are sanitized (security review finding 1).",
            },
          ],
        },
      ],
    },
  },
  { files: ["src/lib/plaid/client.ts"], rules: { "no-restricted-imports": "off" } },
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Bundled Lambda artifacts from `pnpm build:lambdas` (gitignored).
    "dist/**",
    // Local agent tooling, including git worktrees with their own builds.
    ".claude/**",
  ]),
]);

export default eslintConfig;
