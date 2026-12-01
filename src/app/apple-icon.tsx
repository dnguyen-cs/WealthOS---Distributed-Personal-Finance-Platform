import { ImageResponse } from 'next/og';

// Home-screen icon for iOS (which ignores SVG favicons); same mark as
// icon.svg. iOS applies its own rounded mask, so the tile is full-bleed.

export const size = { width: 180, height: 180 };
export const contentType = 'image/png';

export default function AppleIcon() {
  return new ImageResponse(
    (
      <div
        style={{
          width: '100%',
          height: '100%',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          background: '#171717',
        }}
      >
        <svg width="120" height="120" viewBox="0 0 32 32">
          <polyline
            points="6,22 12,16 17,19 26,9"
            fill="none"
            stroke="#ededed"
            strokeWidth="3"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </div>
    ),
    size,
  );
}
