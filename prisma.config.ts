import 'dotenv/config';
import { defineConfig } from 'prisma/config';

export default defineConfig({
  schema: 'prisma/schema.prisma',
  datasource: {
    // Migrations run as the owner role; the app itself connects as the
    // least-privileged wealthos_app role through DATABASE_URL, which cannot
    // change the schema (security review finding 2). Falls back to
    // DATABASE_URL so `prisma generate` and validation work without it.
    url: process.env.MIGRATION_DATABASE_URL ?? process.env.DATABASE_URL,
  },
  migrations: {
    path: 'prisma/migrations',
  },
});
