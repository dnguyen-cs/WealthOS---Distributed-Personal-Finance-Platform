import NextAuth from 'next-auth';
import Credentials from 'next-auth/providers/credentials';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { prisma } from '@/lib/db/prisma';
import { fixedWindowLimit } from '@/lib/rate-limit';
import { clientIp } from '@/lib/request-ip';

const credentialsSchema = z.object({
  email: z.email(),
  password: z.string().min(1),
});

export const { handlers, auth, signIn, signOut } = NextAuth({
  session: { strategy: 'jwt' },
  pages: { signIn: '/login' },
  providers: [
    Credentials({
      credentials: {
        email: { label: 'Email', type: 'email' },
        password: { label: 'Password', type: 'password' },
      },
      async authorize(credentials, request) {
        // Attempts are counted per IP, successes included: Auth.js can only
        // surface a generic failure from here, so the limit (20 per 15 min)
        // stays far above any legitimate use while still smothering
        // credential stuffing. Fail closed - a DynamoDB outage rejects
        // logins rather than opening an unmetered guessing window.
        const attempts = await fixedWindowLimit(
          `rl:login:${clientIp(request)}`,
          20,
          15 * 60,
        );
        if (!attempts.allowed) return null;

        const parsed = credentialsSchema.safeParse(credentials);
        if (!parsed.success) return null;

        const user = await prisma.user.findUnique({
          where: { email: parsed.data.email.toLowerCase() },
        });
        if (!user) return null;

        const valid = await bcrypt.compare(parsed.data.password, user.passwordHash);
        if (!valid) return null;

        return {
          id: user.id,
          email: user.email,
          name: user.name,
          isGuest: user.isGuest,
          guestExpiresAt: user.expiresAt?.getTime() ?? null,
        };
      },
    }),
  ],
  callbacks: {
    jwt({ token, user }) {
      if (user?.id) {
        token.id = user.id;
        token.isGuest = user.isGuest === true;
        token.guestExpiresAt = user.guestExpiresAt ?? null;
      }
      // A guest demo session ends with its account (the daily purge
      // deletes expired guests). Returning null makes Auth.js clear the
      // session cookie, so an expired guest is simply signed out, including
      // in the proxy, without a database lookup on every request.
      if (
        token.isGuest &&
        typeof token.guestExpiresAt === 'number' &&
        Date.now() >= token.guestExpiresAt
      ) {
        return null;
      }
      return token;
    },
    session({ session, token }) {
      session.user.id = token.id as string;
      session.user.isGuest = token.isGuest === true;
      session.user.guestExpiresAt =
        typeof token.guestExpiresAt === 'number' ? token.guestExpiresAt : null;
      return session;
    },
  },
});
