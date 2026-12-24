import type { Metadata } from "next";
import { Inter, JetBrains_Mono } from "next/font/google";
import { ToastProvider } from "@/components/providers/ToastProvider";
import { PostHogProvider } from "@/app/_components/posthog-provider";
import { GoogleAnalytics } from "@/app/_components/google-analytics";
import { SITE_URL } from "@/lib/site-config";
import "./globals.css";

const inter = Inter({
  variable: "--font-inter",
  subsets: ["latin"],
});

const jetbrainsMono = JetBrains_Mono({
  variable: "--font-jetbrains-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: { default: 'Ships Itself — Turn raw signals into shipped growth', template: '%s | Ships Itself' },
  description: 'Ships Itself turns raw user signals into a prioritized roadmap — and ships the fixes. AI product management for indie devs and solo SaaS founders.',
  authors: [{ name: 'Ships Itself' }],
  robots: 'index, follow',
  verification: { google: 'wDt9ncF0rhWuDIZ_UZhl5lnZoXbJo8NaTrGcEYiAhCA' },
  metadataBase: new URL(SITE_URL),
  openGraph: {
    title: 'Ships Itself — Turn raw signals into shipped growth',
    description: 'Turn raw user signals into a prioritized roadmap — and ship the fixes. Automatically.',
    url: SITE_URL,
    siteName: 'Ships Itself',
    locale: 'en_US',
    type: 'website',
  },
  twitter: {
    card: 'summary_large_image',
    title: 'Ships Itself — Turn raw signals into shipped growth',
    description: 'Turn raw user signals into a prioritized roadmap — and ship the fixes. Automatically.',
  },
  icons: {
    icon: '/favicon.svg',
  },
  manifest: '/site.webmanifest',
  appleWebApp: {
    capable: true,
    statusBarStyle: 'black-translucent',
    title: 'Ships Itself',
  },
  other: {
    'theme-color': '#0d9488',
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="en"
      className={`${inter.variable} ${jetbrainsMono.variable} h-full antialiased`}
    >
      <body className="min-h-full flex flex-col bg-[var(--bg)]">
        <PostHogProvider>
          {children}
        </PostHogProvider>
        <ToastProvider />
        <GoogleAnalytics />
        <script
          src={`${SITE_URL}/widget.js`}
          data-project="bb7ec56a-5ef9-4bc1-af84-b206af76e039"
          data-color="#0d9488"
          data-avoid="content"
          data-hide-below="640"
          async
        />
      </body>
    </html>
  );
}
