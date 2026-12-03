// Creates (or updates) the least-privileged role the app connects as, and
// grants it exactly what the runtime needs: read and write rows in the
// app's tables. No DDL, no TRUNCATE, no migrations table, no CREATE on the
// database or schema. Security review finding 2 (2026-12-02): the app used
// to connect as the master user, which owns every table.
//
//   MIGRATION_DATABASE_URL='<owner URL, the one migrations use>' \
//   APP_DB_PASSWORD="$(openssl rand -hex 32)" pnpm db:app-role
//
// Idempotent: re-running re-applies the grants and sets the password (so it
// is also the rotation tool). The password reaches Postgres only as a
// SCRAM-SHA-256 verifier computed here, so it cannot appear in server
// logs. Against a local database APP_DB_PASSWORD may be omitted, and the
// role gets the documented dev password "wealthos_app". Ends by connecting
// as the new role and proving what it can and cannot do.
import 'dotenv/config';

import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';

import { createPrismaClient } from '@/lib/db/connect';
import { describeError } from '@/lib/log';

const APP_ROLE = 'wealthos_app';
const LOCAL_DEV_PASSWORD = 'wealthos_app';
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', 'db']);

// What the runtime may do; everything else is denied by omission.
const TABLE_PRIVILEGES = 'SELECT, INSERT, UPDATE, DELETE';

// Postgres's own verifier format: SCRAM-SHA-256$<iterations>:<salt>$<StoredKey>:<ServerKey>.
function scramVerifier(password: string): string {
  const iterations = 4096;
  const salt = randomBytes(16);
  const salted = pbkdf2Sync(password, salt, iterations, 32, 'sha256');
  const clientKey = createHmac('sha256', salted).update('Client Key').digest();
  const storedKey = createHash('sha256').update(clientKey).digest();
  const serverKey = createHmac('sha256', salted).update('Server Key').digest();
  return `SCRAM-SHA-256$${iterations}:${salt.toString('base64')}$${storedKey.toString('base64')}:${serverKey.toString('base64')}`;
}

function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function quoteLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function adminUrl(): URL {
  const fromMigration = process.env.MIGRATION_DATABASE_URL;
  // An app password with no owner URL means "for a real database" with the
  // target missing (an empty Read-Host answer deletes the variable). The
  // fallback below would then quietly configure the local database instead.
  if (!fromMigration && process.env.APP_DB_PASSWORD) {
    throw new Error('APP_DB_PASSWORD is set but MIGRATION_DATABASE_URL is not; set the owner URL of the database to configure.');
  }
  const raw = fromMigration || process.env.DATABASE_URL;
  if (!raw) throw new Error('Set MIGRATION_DATABASE_URL to the owner role URL (the one migrations use).');
  const url = new URL(raw);
  // Say where this is about to connect (never the password), so a missing
  // MIGRATION_DATABASE_URL that falls back to the local .env is obvious.
  const source = fromMigration ? 'MIGRATION_DATABASE_URL' : 'DATABASE_URL (MIGRATION_DATABASE_URL is not set)';
  console.log(`owner connection: ${decodeURIComponent(url.username)}@${url.host}${url.pathname} from ${source}`);
  return url;
}

function appPassword(admin: URL): string {
  const given = process.env.APP_DB_PASSWORD;
  if (given) {
    // URL-safe and free of the Unicode normalization SCRAM applies.
    if (!/^[A-Za-z0-9]{32,}$/.test(given)) {
      throw new Error('APP_DB_PASSWORD must be 32+ letters and digits (openssl rand -hex 32).');
    }
    return given;
  }
  if (LOCAL_HOSTS.has(admin.hostname)) return LOCAL_DEV_PASSWORD;
  throw new Error('APP_DB_PASSWORD is required for a non-local database (openssl rand -hex 32).');
}

async function main() {
  const admin = adminUrl();
  const password = appPassword(admin);
  const db = createPrismaClient(admin.toString(), 1);

  try {
    const [{ database, owner }] = await db.$queryRawUnsafe<{ database: string; owner: string }[]>(
      'SELECT current_database() AS database, current_user AS owner',
    );
    if (owner === APP_ROLE) throw new Error(`Connected as ${APP_ROLE}; use the owner role's URL.`);

    const foreign = await db.$queryRawUnsafe<{ tablename: string; tableowner: string }[]>(
      `SELECT tablename, tableowner FROM pg_tables WHERE schemaname = 'public' AND tableowner <> current_user`,
    );
    if (foreign.length > 0) {
      console.warn(`warning: tables not owned by ${owner}: ${foreign.map((t) => `${t.tablename} (${t.tableowner})`).join(', ')}`);
    }

    const role = quoteIdent(APP_ROLE);
    const exists = await db.$queryRawUnsafe<unknown[]>('SELECT 1 FROM pg_roles WHERE rolname = $1', APP_ROLE);
    const attributes = 'LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 60';

    await db.$transaction(async (tx) => {
      const run = (sql: string) => tx.$executeRawUnsafe(sql);
      const verifier = quoteLiteral(scramVerifier(password));
      await run(`${exists.length ? 'ALTER' : 'CREATE'} ROLE ${role} WITH ${attributes} PASSWORD ${verifier}`);
      // Bounds on what one runaway request can hold.
      await run(`ALTER ROLE ${role} SET statement_timeout = '30s'`);
      await run(`ALTER ROLE ${role} SET lock_timeout = '10s'`);
      await run(`ALTER ROLE ${role} SET idle_in_transaction_session_timeout = '60s'`);

      await run(`REVOKE ALL ON DATABASE ${quoteIdent(database)} FROM PUBLIC`);
      await run(`GRANT CONNECT ON DATABASE ${quoteIdent(database)} TO ${role}`);
      await run(`REVOKE CREATE ON SCHEMA public FROM PUBLIC`);
      await run(`GRANT USAGE ON SCHEMA public TO ${role}`);
      await run(`GRANT ${TABLE_PRIVILEGES} ON ALL TABLES IN SCHEMA public TO ${role}`);
      await run(`REVOKE ALL ON TABLE public._prisma_migrations FROM ${role}`);
      await run(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${role}`);
      // Tables and sequences that future migrations create (as this same
      // owner) get the same grants without anyone remembering to.
      await run(`ALTER DEFAULT PRIVILEGES FOR ROLE ${quoteIdent(owner)} IN SCHEMA public GRANT ${TABLE_PRIVILEGES} ON TABLES TO ${role}`);
      await run(`ALTER DEFAULT PRIVILEGES FOR ROLE ${quoteIdent(owner)} IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ${role}`);
    });
    console.log(`${exists.length ? 'updated' : 'created'} role ${APP_ROLE} on ${admin.hostname}/${database} (owner ${owner})`);
  } finally {
    await db.$disconnect();
  }

  await verify(admin, password);
}

// Connects as the app role and checks both directions: everything the app
// needs works, and the things it must never do are refused by Postgres.
async function verify(admin: URL, password: string) {
  const url = new URL(admin.toString());
  url.username = APP_ROLE;
  url.password = password;
  const app = createPrismaClient(url.toString(), 1);
  const results: { check: string; ok: boolean; detail: string }[] = [];
  const denied = /permission denied|must be owner/i;

  async function expectAllowed(check: string, sql: string) {
    try {
      await app.$queryRawUnsafe(sql);
      results.push({ check, ok: true, detail: 'allowed' });
    } catch (error) {
      results.push({ check, ok: false, detail: `refused: ${(error as Error).message.split('\n')[0]}` });
    }
  }

  // Runs inside a transaction that is always rolled back, so even a check
  // that unexpectedly succeeds changes nothing.
  async function expectDenied(check: string, sql: string) {
    let outcome: { ok: boolean; detail: string };
    try {
      await app.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(sql);
        throw new Error('__rollback__');
      });
      outcome = { ok: false, detail: 'ALLOWED (should be denied)' };
    } catch (error) {
      const message = (error as Error).message;
      outcome =
        message === '__rollback__'
          ? { ok: false, detail: 'ALLOWED (should be denied)' }
          : denied.test(message)
            ? { ok: true, detail: 'denied' }
            : { ok: false, detail: `unexpected error: ${message.split('\n')[0]}` };
    }
    results.push({ check, ...outcome });
  }

  try {
    const [who] = await app.$queryRawUnsafe<{ user: string; superuser: boolean; createdb: boolean; createrole: boolean }[]>(
      `SELECT current_user AS user, rolsuper AS superuser, rolcreatedb AS createdb, rolcreaterole AS createrole
         FROM pg_roles WHERE rolname = current_user`,
    );
    results.push({
      check: 'connects as the app role, no admin attributes',
      ok: who.user === APP_ROLE && !who.superuser && !who.createdb && !who.createrole,
      detail: JSON.stringify(who),
    });

    const tables = await app.$queryRawUnsafe<{ tablename: string; dml: boolean }[]>(
      `SELECT tablename,
              has_table_privilege(current_user, quote_ident(tablename), 'SELECT')
          AND has_table_privilege(current_user, quote_ident(tablename), 'INSERT')
          AND has_table_privilege(current_user, quote_ident(tablename), 'UPDATE')
          AND has_table_privilege(current_user, quote_ident(tablename), 'DELETE') AS dml
         FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`,
    );
    const missing = tables.filter((t) => !t.dml).map((t) => t.tablename);
    results.push({
      check: `read and write rows in all ${tables.length} app tables`,
      ok: tables.length > 0 && missing.length === 0,
      detail: missing.length ? `missing on ${missing.join(', ')}` : 'allowed',
    });
    await expectAllowed('select from "User"', 'SELECT count(*)::int FROM "User"');

    const [flags] = await app.$queryRawUnsafe<{ truncate: boolean; dbCreate: boolean; schemaCreate: boolean; migrations: boolean }[]>(
      `SELECT has_table_privilege(current_user, '"User"', 'TRUNCATE') AS truncate,
              has_database_privilege(current_user, current_database(), 'CREATE') AS "dbCreate",
              has_schema_privilege(current_user, 'public', 'CREATE') AS "schemaCreate",
              has_table_privilege(current_user, '_prisma_migrations', 'SELECT') AS migrations`,
    );
    results.push({ check: 'no TRUNCATE, no CREATE on database or schema, no migrations table', ok: !flags.truncate && !flags.dbCreate && !flags.schemaCreate && !flags.migrations, detail: JSON.stringify(flags) });

    await expectDenied('CREATE TABLE', 'CREATE TABLE app_role_probe (id int)');
    await expectDenied('ALTER TABLE "User"', 'ALTER TABLE "User" ADD COLUMN app_role_probe int');
    await expectDenied('DROP TABLE "Transaction"', 'DROP TABLE "Transaction"');
    await expectDenied('TRUNCATE "User"', 'TRUNCATE "User"');
    await expectDenied('read the migrations table', 'SELECT * FROM _prisma_migrations');
    await expectDenied('create a role', `CREATE ROLE app_role_probe`);
  } finally {
    await app.$disconnect();
  }

  for (const r of results) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.check}: ${r.detail}`);
  if (results.some((r) => !r.ok)) {
    console.error('verification failed');
    process.exit(1);
  }
  console.log('verification passed');
}

main().catch((error) => {
  // describeError: name, code, and the first non-empty line, so a refused
  // connection (an AggregateError with an empty message) still says why.
  console.error(`failed: ${describeError(error)}`);
  process.exit(1);
});
