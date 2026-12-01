// Shown inside route loading skeletons, revealed after 3s by CSS
// (`.reveal-after-delay` in globals.css). Most loads finish before then and
// never show it; the slow case is Aurora resuming from 0 ACU (measured at
// 13.7s), where a silent skeleton reads as broken. Deliberately not a client
// component: on a full page load React does not hydrate a streamed loading
// fallback until the real page arrives, so a JavaScript timer would never run.
export function SlowNotice() {
  // The reveal sits on a wrapper because its animation ends at opacity 1,
  // which would override the text's own opacity-70.
  return (
    <div className="reveal-after-delay">
      <p role="status" className="text-sm opacity-70">
        Waking the database. The first visit after a quiet period takes about 15 seconds.
      </p>
    </div>
  );
}
