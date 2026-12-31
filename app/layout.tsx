import { Suspense } from 'react';
import type { Metadata, Viewport } from 'next';
import { JetBrains_Mono, Plus_Jakarta_Sans } from 'next/font/google';
import type { ReactNode } from 'react';

import { BrandMark } from '@/components/brand-mark';
import { Navbar, type InitialViewer } from '@/components/navbar';
import { ThemeProvider } from '@/components/theme-provider';
import { ToastProvider } from '@/components/ui/toast';
import { createClient } from '@/lib/supabase/server';

import './globals.css';

const plusJakartaSans = Plus_Jakarta_Sans({
  subsets: ['latin'],
  weight: ['400', '500', '600', '700'],
  variable: '--font-plus-jakarta-sans',
  display: 'swap',
});

const jetbrainsMono = JetBrains_Mono({
  subsets: ['latin'],
  weight: ['400', '500', '600'],
  variable: '--font-jetbrains-mono',
  display: 'swap',
});

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const metadata: Metadata = {
  title: {
    default: 'SplitSmart',
    template: '%s — SplitSmart',
  },
  description:
    'Exact integer-paise expense splitting, optimal debt simplification, and atomic settlement ledgers.',
};

export const viewport: Viewport = {
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: '#F6F4EE' },
    { media: '(prefers-color-scheme: dark)', color: '#0B0B0A' },
  ],
};

function readMetaDisplayName(claims: unknown): string | null {
  if (typeof claims !== 'object' || claims === null) {
    return null;
  }
  const meta = (claims as Record<string, unknown>).user_metadata;
  if (typeof meta !== 'object' || meta === null) {
    return null;
  }
  const rawName = (meta as Record<string, unknown>).display_name;
  if (typeof rawName !== 'string') {
    return null;
  }
  const trimmed = rawName.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 80) : null;
}

// Display hydration only — never an authorization boundary.
async function getInitialViewer(): Promise<InitialViewer | null> {
  try {
    const supabase = await createClient();
    const { data, error } = await supabase.auth.getClaims();
    if (error || !data?.claims) {
      return null;
    }

    const sub = data.claims.sub;
    if (typeof sub !== 'string' || !UUID_REGEX.test(sub)) {
      return null;
    }

    const { data: userRow } = await supabase
      .from('users')
      .select('display_name')
      .eq('id', sub)
      .maybeSingle();

    const dbName =
      typeof userRow?.display_name === 'string'
        ? userRow.display_name.trim()
        : '';

    const displayName =
      dbName.length > 0
        ? dbName.slice(0, 80)
        : (readMetaDisplayName(data.claims) ?? 'Member');

    return {
      userId: sub,
      displayName,
    };
  } catch {
    return null;
  }
}

function NavbarFallback() {
  return (
    <header className="sticky top-0 z-40 h-14 border-b border-line bg-bg/88 backdrop-blur-md">
      <div className="mx-auto flex h-full max-w-6xl items-center justify-between gap-4 px-4 sm:px-6">
        <BrandMark showTag />
        <div className="flex items-center gap-2.5">
          <div className="h-8 w-[60px] rounded-lg border border-line bg-surface-subtle" />
          <div className="h-8 w-28 animate-pulse rounded-lg bg-surface-muted" />
        </div>
      </div>
    </header>
  );
}

async function NavbarLoader() {
  const viewer = await getInitialViewer();
  return <Navbar initialViewer={viewer} />;
}

export default function RootLayout({
  children,
}: Readonly<{
  children: ReactNode;
}>) {
  return (
    <html
      lang="en"
      suppressHydrationWarning
      className={`${plusJakartaSans.variable} ${jetbrainsMono.variable}`}
    >
      <body className="bg-bg text-ink font-sans antialiased overflow-x-hidden">
        <a href="#main-content" className="skip-link">
          Skip to main content
        </a>
        <ThemeProvider>
          <ToastProvider>
            <Suspense fallback={<NavbarFallback />}>
              <NavbarLoader />
            </Suspense>
            <main
              id="main-content"
              className="min-h-[calc(100dvh-56px)]"
            >
              {children}
            </main>
          </ToastProvider>
        </ThemeProvider>
      </body>
    </html>
  );
}