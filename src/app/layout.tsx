import type { Metadata } from 'next';
import { Geist, Geist_Mono } from 'next/font/google';
import { Analytics } from '@vercel/analytics/next';
import { SITE_TAGLINE, SITE_URL } from '@/lib/site-stats';
import './globals.css';

const geistSans = Geist({
	variable: '--font-geist-sans',
	subsets: ['latin'],
});

const geistMono = Geist_Mono({
	variable: '--font-geist-mono',
	subsets: ['latin'],
});

export const metadata: Metadata = {
	// Absolute base so the Open Graph and Twitter image URLs resolve when the
	// link is shared (opengraph-image.tsx / twitter-image.tsx are picked up
	// automatically).
	metadataBase: new URL(SITE_URL),
	title: 'WealthOS',
	description: SITE_TAGLINE,
	openGraph: {
		title: 'WealthOS',
		description: SITE_TAGLINE,
		url: SITE_URL,
		siteName: 'WealthOS',
		type: 'website',
	},
	twitter: {
		card: 'summary_large_image',
		title: 'WealthOS',
		description: SITE_TAGLINE,
	},
};

export default function RootLayout({
	children,
}: Readonly<{
	children: React.ReactNode;
}>) {
	return (
		<html
			lang='en'
			className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}>
			<body className='min-h-full flex flex-col'>
				{children}
				<Analytics />
			</body>
		</html>
	);
}
