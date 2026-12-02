import { createPrismaClient } from './connect';

// DATABASE_URL is the app's own least-privileged role (security review
// finding 2): it can read and write rows, nothing else. Connection details
// and TLS live in ./connect.ts.

// cache on globalThis so Next.js dev hot-reload doesn't leak connections
const globalForPrisma = globalThis as unknown as {
  prisma?: ReturnType<typeof createPrismaClient>;
};

export const prisma = globalForPrisma.prisma ?? createPrismaClient(process.env.DATABASE_URL);

if (process.env.NODE_ENV !== 'production') globalForPrisma.prisma = prisma;
