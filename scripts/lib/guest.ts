// "Try the live demo" guests for the browser-driven scripts (demo-capture,
// bench-pulse-glass). Each guest is created through the real landing-page
// button, so a script never needs a password; guests count against the
// site's per-IP limit (5 an hour) and the daily purge deletes them.
import type { Browser, BrowserContext, Page } from 'playwright-core';

export type StorageState = Awaited<ReturnType<BrowserContext['storageState']>>;

/** Creates one guest on `base` and returns its cookies for reuse across contexts. */
export async function createGuest(browser: Browser, base: string): Promise<StorageState> {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.goto(`${base}/`);
    await page.getByRole('button', { name: 'Try the live demo' }).click();
    await waitForDemo(page);
    return await context.storageState();
  } finally {
    await context.close();
  }
}

// Resolves on the dashboard, or fails at once with the page's own message
// (per-IP limit, daily budget) instead of a two-minute URL timeout.
export async function waitForDemo(page: Page): Promise<void> {
  const refusal = page.locator('p[aria-live="polite"] .text-red-600');
  const outcome = await Promise.race([
    page.waitForURL('**/dashboard', { timeout: 120_000 }).then(() => null),
    refusal.waitFor({ timeout: 120_000 }).then(() => refusal.textContent()),
  ]);
  if (outcome !== null) throw new Error(`demo refused: ${outcome}`);
}

/** The session cookie header for plain HTTP and WebSocket requests to `base`. */
export function cookieHeader(state: StorageState, base: string): string {
  const host = new URL(base).hostname;
  return state.cookies
    .filter((cookie) => host === cookie.domain.replace(/^\./, '') || host.endsWith(cookie.domain))
    .map((cookie) => `${cookie.name}=${cookie.value}`)
    .join('; ');
}
