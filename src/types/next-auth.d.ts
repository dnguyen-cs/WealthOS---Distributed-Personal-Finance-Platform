import type { DefaultSession } from 'next-auth';

declare module 'next-auth' {
  interface Session {
    user: {
      id: string;
      /** True for "Try the live demo" accounts, which expire and are purged. */
      isGuest: boolean;
      /** ms epoch when a guest session ends; null for regular accounts. */
      guestExpiresAt: number | null;
    } & DefaultSession['user'];
  }

  interface User {
    isGuest?: boolean;
    guestExpiresAt?: number | null;
  }
}

declare module 'next-auth/jwt' {
  interface JWT {
    id?: string;
    isGuest?: boolean;
    guestExpiresAt?: number | null;
  }
}
