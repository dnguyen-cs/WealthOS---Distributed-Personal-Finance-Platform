// Drives the real site in a local Chrome (playwright-core, no bundled
// browser) for the Phase 9 browser pass and the demo recording. Every run
// that signs in uses the public "Try the live demo" button, so it creates
// guest accounts that the daily purge deletes; it never needs a password.
//
//   MODE=audit  pnpm exec tsx scripts/demo-capture.ts
//     Screenshots each page in light and dark at desktop and phone width,
//     runs one race at phone width (AUDIT_RACE=0 skips it), and reports
//     console errors, failed requests, and horizontal overflow
//     (demo-capture/audit/).
//   MODE=record pnpm exec tsx scripts/demo-capture.ts
//     Warms the Pulse stream (Go live, then Stop) so the recording shows the
//     0.6s warm start (WARM_PULSE=0 skips this when a session ran in the last
//     few hours, which also saves a guest from the per-IP limit), then records the demo flow at 1280x720 in dark mode
//     with a visible cursor, from Chrome's screencast frames rebuilt into
//     demo-capture/record/raw.mp4 by ffmpeg (+ markers.json).
//   MODE=encode pnpm exec tsx scripts/demo-capture.ts
//     Cuts the guest-setup wait out of the recording and writes
//     public/demo.mp4, public/demo-poster.jpg (POSTER_OFFSET picks the
//     frame, in seconds after Pulse goes live), and .github/assets/demo.gif
//     (needs ffmpeg on PATH).
//
// BASE defaults to the live site; BROWSER_CHANNEL defaults to "chrome"
// ("msedge" also works). The repo is CommonJS, so no top-level await.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import {
  chromium,
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
  type Locator,
  type Page,
} from 'playwright-core';

const BASE = (process.env.BASE ?? 'https://wealthos.danieln.cloud').replace(/\/$/, '');
const OUT = path.resolve(process.env.OUT ?? 'demo-capture');
const CHANNEL = process.env.BROWSER_CHANNEL ?? 'chrome';
const MODE = process.env.MODE ?? 'audit';

type StorageState = Awaited<ReturnType<BrowserContext['storageState']>>;

const VIEWPORTS: Record<string, BrowserContextOptions> = {
  desktop: { viewport: { width: 1280, height: 800 } },
  phone: {
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
  },
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// One guest per run, created through the real landing-page button, then
// reused across contexts through its cookies.
async function createGuest(browser: Browser): Promise<StorageState> {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(`${BASE}/`);
  await page.getByRole('button', { name: 'Try the live demo' }).click();
  await waitForDemo(page);
  const state = await context.storageState();
  await context.close();
  return state;
}

// Resolves on the dashboard, or fails at once with the page's own message
// (per-IP limit, daily budget) instead of a two-minute URL timeout.
async function waitForDemo(page: Page): Promise<void> {
  const refusal = page.locator('p[aria-live="polite"] .text-red-600');
  const outcome = await Promise.race([
    page.waitForURL('**/dashboard', { timeout: 120_000 }).then(() => null),
    refusal.waitFor({ timeout: 120_000 }).then(() => refusal.textContent()),
  ]);
  if (outcome !== null) throw new Error(`demo refused: ${outcome}`);
}

interface PageIssues {
  name: string;
  consoleErrors: string[];
  failedRequests: string[];
  overflow: string[];
}

function watch(page: Page): Omit<PageIssues, 'name' | 'overflow'> {
  const issues = { consoleErrors: [] as string[], failedRequests: [] as string[] };
  page.on('console', (message) => {
    if (message.type() === 'error') issues.consoleErrors.push(message.text().slice(0, 200));
  });
  page.on('pageerror', (error) => issues.consoleErrors.push(`pageerror: ${error.message}`));
  page.on('response', (response) => {
    if (response.status() >= 400) {
      issues.failedRequests.push(`${response.status()} ${response.url().replace(BASE, '')}`);
    }
  });
  return issues;
}

// Compares against the device width the context was created with, not
// window.innerWidth: with mobile emulation an overflowing page widens the
// layout viewport to fit, so innerWidth grows with the overflow and a
// self-comparison never fires (this hid the account-list overflow).
async function overflowing(page: Page, deviceWidth: number): Promise<string[]> {
  return page.evaluate((width) => {
    if (document.documentElement.scrollWidth <= width + 1) return [];
    return [
      `page is ${document.documentElement.scrollWidth}px wide on a ${width}px screen`,
      ...[...document.querySelectorAll('body *')]
        .filter((element) => element.getBoundingClientRect().right > width + 1)
        .slice(0, 5)
        .map((element) => `${element.tagName}.${String(element.className).slice(0, 60)}`),
    ];
  }, deviceWidth);
}

async function audit(): Promise<void> {
  const dir = path.join(OUT, 'audit');
  mkdirSync(dir, { recursive: true });
  const browser = await chromium.launch({ channel: CHANNEL, headless: true });
  const report: PageIssues[] = [];

  try {
    const guest = await createGuest(browser);
    for (const theme of ['light', 'dark'] as const) {
      for (const [device, options] of Object.entries(VIEWPORTS)) {
        const shots: { name: string; url: string; signedIn: boolean; ready: string }[] = [
          { name: 'landing', url: '/', signedIn: false, ready: 'Measured, not claimed' },
          { name: 'login', url: '/login', signedIn: false, ready: 'Sign in to WealthOS' },
          { name: 'register', url: '/register', signedIn: false, ready: 'Create' },
          { name: 'dashboard', url: '/dashboard', signedIn: true, ready: 'Net worth' },
          { name: 'simulations', url: '/dashboard/simulations', signedIn: true, ready: 'Run a simulation' },
        ];
        for (const shot of shots) {
          const context = await browser.newContext({
            ...options,
            colorScheme: theme,
            ...(shot.signedIn ? { storageState: guest } : {}),
          });
          const page = await context.newPage();
          const issues = watch(page);
          await page.goto(`${BASE}${shot.url}`);
          await page.getByText(shot.ready, { exact: false }).first().waitFor({ timeout: 60_000 });
          await sleep(1_500);
          const name = `${theme}-${device}-${shot.name}`;

          // The race runs once, at phone width in light mode: it is the
          // check the earlier desktop passes had not covered. AUDIT_RACE=0
          // skips it (a local stack without the queue and worker containers).
          if (
            process.env.AUDIT_RACE !== '0' &&
            shot.name === 'simulations' &&
            theme === 'light' &&
            device === 'phone'
          ) {
            await page.getByRole('button', { name: 'Race both engines' }).click();
            await page.getByText('Results verified').waitFor({ timeout: 120_000 });
            await sleep(1_500);
          }

          await page.screenshot({ path: path.join(dir, `${name}.png`), fullPage: true });
          report.push({
            name,
            ...issues,
            overflow: await overflowing(page, options.viewport?.width ?? 1280),
          });
          await context.close();
        }
      }
    }
  } finally {
    await browser.close();
  }

  writeFileSync(path.join(dir, 'report.json'), JSON.stringify(report, null, 2));
  const problems = report.filter(
    (entry) => entry.consoleErrors.length || entry.failedRequests.length || entry.overflow.length,
  );
  console.log(`audited ${report.length} page states; ${problems.length} with issues`);
  for (const entry of problems) console.log(JSON.stringify(entry));
}

// A visible cursor: headless recordings have none, so viewers could not
// see what is being clicked. Position survives navigations via
// sessionStorage.
const CURSOR_SCRIPT = `
(() => {
  const draw = () => {
    if (document.getElementById('__demo_cursor')) return;
    const dot = document.createElement('div');
    dot.id = '__demo_cursor';
    Object.assign(dot.style, {
      position: 'fixed', left: '0', top: '0', width: '20px', height: '20px',
      margin: '-10px 0 0 -10px', borderRadius: '50%', zIndex: '2147483647',
      pointerEvents: 'none', background: 'rgba(255,255,255,0.9)',
      border: '2px solid rgba(20,20,20,0.75)', boxShadow: '0 1px 6px rgba(0,0,0,0.4)',
      transition: 'scale 0.12s ease-out',
    });
    const saved = JSON.parse(sessionStorage.getItem('__demo_cursor') || '[-50,-50]');
    dot.style.transform = 'translate(' + saved[0] + 'px,' + saved[1] + 'px)';
    document.body.appendChild(dot);
    document.addEventListener('mousemove', (e) => {
      dot.style.transform = 'translate(' + e.clientX + 'px,' + e.clientY + 'px)';
      sessionStorage.setItem('__demo_cursor', JSON.stringify([e.clientX, e.clientY]));
    }, true);
    document.addEventListener('mousedown', () => { dot.style.scale = '0.7'; }, true);
    document.addEventListener('mouseup', () => { dot.style.scale = '1'; }, true);
  };
  if (document.body) draw(); else document.addEventListener('DOMContentLoaded', draw);
})();
`;

async function humanClick(page: Page, target: Locator): Promise<void> {
  await target.scrollIntoViewIfNeeded();
  const box = await target.boundingBox();
  if (!box) throw new Error('click target has no box');
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 24 });
  await sleep(300);
  await page.mouse.down();
  await sleep(90);
  await page.mouse.up();
}

// Moves the cursor off what was just clicked, toward what the viewer
// should watch, so it never sits on a label that is about to change.
async function glance(page: Page, target: Locator, fx = 0.5, fy = 0.5): Promise<void> {
  const box = await target.boundingBox();
  if (!box) return;
  await page.mouse.move(box.x + box.width * fx, box.y + box.height * fy, { steps: 30 });
}

// A full-page screenshot and the URL of whatever was on screen when a run
// failed: a timeout alone cannot say whether it was the login page, the
// dashboard error page, or the right page in an unexpected state.
async function saveFailure(page: Page, name: string): Promise<void> {
  const file = path.join(OUT, `failure-${name}.png`);
  await page.screenshot({ path: file, fullPage: true }).catch(() => undefined);
  console.error(`${name} failed on ${page.url()}; screenshot: ${file}`);
}

async function warmPulse(browser: Browser, guest: StorageState): Promise<void> {
  const context = await browser.newContext({ storageState: guest });
  const page = await context.newPage();
  try {
    await page.goto(`${BASE}/dashboard`);
    const tile = page.locator('section', { has: page.getByRole('heading', { name: 'PortfolioPulse' }) });
    const goLive = tile.getByRole('button', { name: 'Go live' });
    // Case-sensitive: plain getByText('LIVE') also matches the tile's
    // "Live crypto trades..." description and returns at once.
    const live = tile.getByText(/^LIVE/);
    // Wait for the tile to show either state rather than sampling
    // isVisible() once: a one-shot check that ran before the tile was on
    // screen skipped the click and then waited four minutes for a badge
    // that could never appear.
    await goLive.or(live).first().waitFor({ timeout: 90_000 });
    if (await goLive.isVisible()) {
      console.log('warming Pulse (a cold start can take ~90s)...');
      await goLive.click();
    }
    await live.waitFor({ timeout: 240_000 });
    await sleep(5_000);
    await tile.getByRole('button', { name: 'Stop' }).click();
    await goLive.waitFor({ timeout: 60_000 });
    console.log('Pulse is warm and stopped');
  } catch (error) {
    await saveFailure(page, 'warm-pulse');
    throw error;
  } finally {
    await context.close();
  }
}

async function record(): Promise<void> {
  const dir = path.join(OUT, 'record');
  mkdirSync(dir, { recursive: true });
  const browser = await chromium.launch({ channel: CHANNEL, headless: true });
  const markers: Record<string, number> = {};
  let recording: Page | undefined;

  try {
    if (process.env.WARM_PULSE !== '0') await warmPulse(browser, await createGuest(browser));

    const context = await browser.newContext({
      viewport: { width: 1280, height: 720 },
      colorScheme: 'dark',
    });
    await context.addInitScript(CURSOR_SCRIPT);
    const page = await context.newPage();
    recording = page;

    // Chrome's own screencast instead of Playwright's recordVideo, which
    // needs a separate Playwright ffmpeg download. Each frame arrives with
    // its swap timestamp, so the system ffmpeg can rebuild real timing.
    const framesDir = path.join(dir, 'frames');
    rmSync(framesDir, { recursive: true, force: true });
    mkdirSync(framesDir, { recursive: true });
    const frames: { file: string; at: number }[] = [];
    const cdp = await context.newCDPSession(page);
    cdp.on('Page.screencastFrame', (event) => {
      const file = `f${String(frames.length).padStart(5, '0')}.jpg`;
      writeFileSync(path.join(framesDir, file), Buffer.from(event.data, 'base64'));
      const at = event.metadata.timestamp ? event.metadata.timestamp * 1000 : Date.now();
      frames.push({ file, at });
      void cdp.send('Page.screencastFrameAck', { sessionId: event.sessionId });
    });
    await cdp.send('Page.startScreencast', {
      format: 'jpeg',
      quality: 92,
      maxWidth: 1280,
      maxHeight: 720,
    });
    const mark = (name: string) => {
      markers[name] = Date.now();
    };

    await page.goto(`${BASE}/`);
    await page.getByText('Measured, not claimed').waitFor();
    mark('landing'); // the screencast starts on the empty page before this
    await page.mouse.move(1000, 300); // empty space right of the hero copy
    await sleep(2_500);
    await page.evaluate(() => window.scrollTo({ top: 540, behavior: 'smooth' }));
    await sleep(2_200);
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'smooth' }));
    await sleep(1_200);

    // Measured before the click: the button is renamed "Setting up your
    // demo…" by it, so a locator by its old name would never match again.
    const demoButton = page.getByRole('button', { name: 'Try the live demo' });
    const row = await demoButton.locator('xpath=..').boundingBox();
    await humanClick(page, demoButton);
    mark('demoClick');
    if (row) {
      // Just past the button row, so the new label and notice stay readable.
      await page.mouse.move(row.x + row.width + 60, row.y + row.height / 2, { steps: 30 });
    }
    await waitForDemo(page);
    await page.getByText('Net worth').waitFor({ timeout: 60_000 });
    mark('dashboard');
    // The cursor arrives where it waited on the landing page, which on the
    // dashboard is the Pulse description; park it in the empty header space.
    const simulationsLink = page.getByRole('link', { name: 'Simulations' });
    await glance(page, simulationsLink, -1.5);
    await sleep(2_500);

    const tile = page.locator('section', { has: page.getByRole('heading', { name: 'PortfolioPulse' }) });
    // The empty right end of BTC's price line: the eye goes to the prices,
    // and the button (now Stop), the LIVE badge, the % change, and the
    // sparkline all stay uncovered.
    const btcPrice = tile
      .locator('div.rounded-lg', { has: page.getByText('BTC-USD', { exact: true }) })
      .locator('p.text-xl');
    await humanClick(page, tile.getByRole('button', { name: 'Go live' }));
    mark('goLive');
    await glance(page, btcPrice, 0.85);
    await tile.getByText(/^LIVE/).waitFor({ timeout: 120_000 });
    mark('live');
    await sleep(7_000);
    await humanClick(page, tile.getByRole('button', { name: 'Stop' }));
    mark('stop');
    // Toward the next click, into the empty header space: Stop adds a
    // status line that pushes the cards down, so a spot in the tile would
    // land on a label.
    await glance(page, simulationsLink, -1.5);
    await tile.getByRole('button', { name: 'Go live' }).waitFor({ timeout: 60_000 });
    await sleep(1_500);

    await humanClick(page, simulationsLink);
    await page.getByText('Run a simulation').waitFor({ timeout: 60_000 });
    await sleep(1_500);
    const raceButton = page.getByRole('button', { name: 'Race both engines' });
    await humanClick(page, raceButton);
    mark('race');
    await glance(page, raceButton, 2.6); // empty space right of the buttons
    await page.getByText('Results verified').waitFor({ timeout: 120_000 });
    mark('verified');
    await sleep(1_200);
    await page.evaluate(() => window.scrollBy({ top: 320, behavior: 'smooth' }));
    await sleep(3_500);
    mark('end');

    await cdp.send('Page.stopScreencast');
    await context.close();
    if (frames.length < 2) throw new Error(`screencast produced ${frames.length} frames`);

    // Markers relative to the first frame, then the frames as an ffmpeg
    // concat list where each frame lasts until the next one arrived.
    const start = frames[0].at;
    for (const name of Object.keys(markers)) markers[name] = (markers[name] - start) / 1000;
    const endAt = start + markers.end * 1000;
    const lines: string[] = [];
    frames.forEach((frame, index) => {
      const next = index + 1 < frames.length ? frames[index + 1].at : endAt;
      lines.push(`file '${frame.file}'`, `duration ${Math.max(0.001, (next - frame.at) / 1000).toFixed(4)}`);
    });
    lines.push(`file '${frames[frames.length - 1].file}'`); // concat repeats the last entry's duration rule
    writeFileSync(path.join(framesDir, 'frames.txt'), `${lines.join('\n')}\n`);
    ffmpeg([
      '-f', 'concat', '-safe', '0', '-i', path.join(framesDir, 'frames.txt'),
      '-fps_mode', 'cfr', '-r', '30', '-c:v', 'libx264', '-preset', 'slow', '-crf', '16',
      '-pix_fmt', 'yuv420p', path.join(dir, 'raw.mp4'),
    ]);
    console.log(`${frames.length} frames over ${markers.end.toFixed(1)}s`);
  } catch (error) {
    if (recording && !recording.isClosed()) await saveFailure(recording, 'record');
    throw error;
  } finally {
    await browser.close();
  }

  writeFileSync(path.join(dir, 'markers.json'), JSON.stringify(markers, null, 2));
  console.log('recorded', JSON.stringify(markers));
}

function ffmpeg(args: string[]): void {
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', ...args], { stdio: 'inherit' });
}

// Must match the width and height on the landing page's <video>.
const OUTPUT = { width: 1024, height: 720 };

function encode(): void {
  const dir = path.join(OUT, 'record');
  const raw = path.join(dir, 'raw.mp4');
  const markers = JSON.parse(readFileSync(path.join(dir, 'markers.json'), 'utf8')) as Record<
    string,
    number
  >;

  // Keep the click and ~1.6s of "Setting up your demo…", then jump to the
  // populated dashboard: the ~13s wait is real but makes a poor loop.
  // Start on the painted landing page: a blank first frame would be the
  // still that GitHub shows viewers who turned off animated images, and a
  // dark flash on every loop.
  const start = markers.landing ?? 0;
  const cutFrom = markers.demoClick + 1.6;
  const cutTo = markers.dashboard - 0.4;
  const end = markers.end;
  // Crop to the site's 896px content column plus 64px each side: the page
  // is centered in the 1280px frame, so the rest is empty margin, and
  // dropping it makes the text about 25% larger wherever the video is shown
  // scaled down (GitHub's ~840px README column, the landing page figure).
  // The layout is identical at 1024px and 1280px (both above Tailwind lg).
  const trimmed = path.join(dir, 'trimmed.mp4');
  ffmpeg([
    '-i', raw,
    '-filter_complex',
    `[0:v]trim=${start}:${cutFrom},setpts=PTS-STARTPTS[a];` +
      `[0:v]trim=${cutTo}:${end},setpts=PTS-STARTPTS[b];` +
      `[a][b]concat=n=2:v=1,crop=${OUTPUT.width}:${OUTPUT.height}:(iw-${OUTPUT.width})/2:0[v]`,
    '-map', '[v]', '-c:v', 'libx264', '-preset', 'slow', '-crf', '18', '-pix_fmt', 'yuv420p', trimmed,
  ]);

  mkdirSync('public', { recursive: true });
  mkdirSync(path.join('.github', 'assets'), { recursive: true });

  ffmpeg([
    '-i', trimmed, '-c:v', 'libx264', '-preset', 'slow', '-crf', '24', '-tune', 'stillimage', '-pix_fmt', 'yuv420p',
    '-movflags', '+faststart', '-an', path.join('public', 'demo.mp4'),
  ]);

  // Poster: the dashboard with Pulse live, POSTER_OFFSET seconds into the
  // session (default 5). It is the one frame every visitor sees, so look at
  // it after each take: the stats line changes every second.
  const shift = cutTo - cutFrom;
  const posterAt = Math.max(0, markers.live + Number(process.env.POSTER_OFFSET ?? 5) - shift - start);
  ffmpeg(['-ss', posterAt.toFixed(2), '-i', trimmed, '-frames:v', '1', '-q:v', '4', path.join('public', 'demo-poster.jpg')]);

  // README GIF: one shared palette, only changed regions re-encoded per
  // frame. Starts at full width and 12 fps, steps down if it would be too
  // heavy for a README (GitHub's limit for inline images is 10 MB).
  const gif = path.join('.github', 'assets', 'demo.gif');
  for (const [fps, width] of [[12, OUTPUT.width], [10, OUTPUT.width], [10, 896], [8, 800]] as const) {
    ffmpeg([
      '-i', trimmed,
      '-filter_complex',
      `fps=${fps},scale=${width}:-1:flags=lanczos,split[s0][s1];` +
        `[s0]palettegen=max_colors=128:stats_mode=diff[p];[s1][p]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle`,
      gif,
    ]);
    const mb = statSync(gif).size / 1e6;
    console.log(`gif ${fps}fps ${width}px: ${mb.toFixed(1)} MB`);
    if (mb <= 8) break;
  }

  for (const file of [path.join('public', 'demo.mp4'), path.join('public', 'demo-poster.jpg'), gif]) {
    console.log(`${file}: ${(statSync(file).size / 1e6).toFixed(2)} MB`);
  }
  console.log('intermediate files:', readdirSync(dir).join(', '));
}

async function main(): Promise<void> {
  if (MODE === 'audit') await audit();
  else if (MODE === 'record') await record();
  else if (MODE === 'encode') encode();
  else throw new Error(`unknown MODE ${MODE} (audit | record | encode)`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
