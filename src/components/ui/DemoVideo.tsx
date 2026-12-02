'use client';

import { useEffect, useRef } from 'react';

// The landing-page demo recording (scripts/demo-capture.ts, MODE=record
// then MODE=encode). The file is only fetched once the player is near the
// viewport, so it never competes with the page's first paint. It plays
// muted and looped like a GIF; visitors who prefer reduced motion get the
// poster and controls instead of autoplay.
export function DemoVideo() {
  const ref = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    const video = ref.current;
    if (!video) return;
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        observer.disconnect();
        video.src = '/demo.mp4';
        if (reduceMotion) {
          video.controls = true;
          return;
        }
        // Autoplay can still be refused (data saver, some browsers): fall
        // back to controls rather than a frozen poster.
        video.play().catch(() => {
          video.controls = true;
        });
      },
      { rootMargin: '200px' },
    );
    observer.observe(video);
    return () => observer.disconnect();
  }, []);

  return (
    <video
      ref={ref}
      poster="/demo-poster.jpg"
      muted
      loop
      playsInline
      preload="none"
      width={1024}
      height={720}
      aria-label="Demo recording: starting the guest demo, Pulse going live and stopping, then a race between the Node.js and Go engines"
      className="h-auto w-full rounded-xl border border-black/10 dark:border-white/15"
    />
  );
}
