import { ImageResponse } from 'next/og';

import { HIGHLIGHTS } from '@/lib/site-stats';

// The card LinkedIn, Slack, and X show when wealthos.danieln.cloud is
// shared. Rendered once at build time; numbers come from site-stats so the
// card always matches the landing page.

export const alt = 'WealthOS: personal finance on a distributed AWS backend';
export const size = { width: 1200, height: 630 };
export const contentType = 'image/png';

const CARD_STATS = HIGHLIGHTS.slice(0, 3);

// Satori positions words separately and leaves visibly uneven gaps
// between them; non-breaking spaces render as ordinary glyphs with even
// spacing. Every line here fits its box, so nothing needs to wrap.
const nbsp = (text: string) => text.replace(/ /g, ' ');

export default function OpengraphImage() {
  return new ImageResponse(
    (
      <div
        style={{
          width: '100%',
          height: '100%',
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'space-between',
          padding: '72px 80px',
          background: '#0a0a0a',
          color: '#ededed',
        }}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
          <div style={{ fontSize: 30, color: '#a3a3a3' }}>
            {nbsp('Personal finance on a distributed AWS backend')}
          </div>
          <div style={{ fontSize: 104, letterSpacing: -3 }}>WealthOS</div>
        </div>
        <div style={{ display: 'flex', gap: 24 }}>
          {CARD_STATS.map((stat) => (
            <div
              key={stat.label}
              style={{
                display: 'flex',
                flexDirection: 'column',
                flex: 1,
                gap: 8,
                padding: '24px 28px',
                border: '2px solid #2e2e2e',
                borderRadius: 20,
              }}
            >
              <div style={{ fontSize: 52 }}>{nbsp(stat.value)}</div>
              <div style={{ fontSize: 26, color: '#a3a3a3' }}>{nbsp(stat.label)}</div>
            </div>
          ))}
        </div>
        <div style={{ fontSize: 28, color: '#a3a3a3' }}>wealthos.danieln.cloud</div>
      </div>
    ),
    size,
  );
}
