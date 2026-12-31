'use client';

import { AnimatePresence, motion } from 'framer-motion';
import { LogOut, Menu, X } from 'lucide-react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';

import { BrandMark } from '@/components/brand-mark';
import { ThemeToggle } from '@/components/theme-toggle';
import {
  Button,
  EASE_EDITORIAL,
  SPRING_SNAPPY,
  cn,
} from '@/components/ui/primitives';
import { useToast } from '@/components/ui/toast';
import { createClient } from '@/lib/supabase/client';

export interface InitialViewer {
  userId: string;
  displayName: string;
}

interface NavItem {
  href: string;
  label: string;
  isActive: (pathname: string) => boolean;
}

const NAV_ITEMS: readonly NavItem[] = [
  {
    href: '/groups',
    label: 'Groups',
    isActive: (p) => p === '/groups' || p.startsWith('/groups/'),
  },
  {
    href: '/demo',
    label: 'Demo Lab',
    isActive: (p) => p === '/demo' || p.startsWith('/demo/'),
  },
  {
    href: '/profile',
    label: 'Profile',
    isActive: (p) => p === '/profile' || p.startsWith('/profile/'),
  },
];

function getInitials(displayName: string): string {
  const parts = displayName
    .trim()
    .split(/\s+/)
    .filter((part) => part.length > 0);
  if (parts.length === 0) {
    return 'M';
  }
  const first = parts[0]?.[0] ?? 'M';
  const second = parts.length > 1 ? (parts[1]?.[0] ?? '') : '';
  return `${first}${second}`.toUpperCase();
}

function readMetadataDisplayName(userMetadata: unknown): string | null {
  if (typeof userMetadata !== 'object' || userMetadata === null) {
    return null;
  }
  const raw = (userMetadata as Record<string, unknown>).display_name;
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 80) : null;
}

export function Navbar({
  initialViewer,
}: {
  initialViewer: InitialViewer | null;
}) {
  const pathname = usePathname() ?? '/';
  const router = useRouter();
  const { toast } = useToast();

  const [viewer, setViewer] = useState<InitialViewer | null>(initialViewer);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [isSigningOut, setIsSigningOut] = useState(false);
  const syncRequestIdRef = useRef(0);

  const isAuthRoute = pathname === '/login' || pathname === '/signup';

  const closeMobile = useCallback(() => {
    setMobileOpen(false);
  }, []);

  useEffect(() => {
    setMobileOpen(false);
  }, [pathname]);

  useEffect(() => {
    if (!mobileOpen) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setMobileOpen(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [mobileOpen]);

  useEffect(() => {
    const supabase = createClient();
    let mounted = true;

    const syncVerifiedViewer = async () => {
      const requestId = ++syncRequestIdRef.current;
      try {
        const { data, error } = await supabase.auth.getUser();
        if (!mounted || requestId !== syncRequestIdRef.current) {
          return;
        }
        if (error || !data.user) {
          setViewer(null);
          return;
        }

        const user = data.user;
        const { data: profileRow } = await supabase
          .from('users')
          .select('display_name')
          .eq('id', user.id)
          .maybeSingle();

        if (!mounted || requestId !== syncRequestIdRef.current) {
          return;
        }

        const dbName =
          typeof profileRow?.display_name === 'string'
            ? profileRow.display_name.trim()
            : '';

        const fallbackName =
          readMetadataDisplayName(user.user_metadata) ?? 'Member';

        setViewer({
          userId: user.id,
          displayName: dbName.length > 0 ? dbName.slice(0, 80) : fallbackName,
        });
      } catch {
        if (!mounted || requestId !== syncRequestIdRef.current) {
          return;
        }
        setViewer(null);
      }
    };

    const { data: authListener } = supabase.auth.onAuthStateChange((event) => {
      if (event === 'SIGNED_OUT') {
        syncRequestIdRef.current += 1;
        setViewer(null);
        return;
      }
      if (
        event === 'SIGNED_IN' ||
        event === 'USER_UPDATED' ||
        event === 'TOKEN_REFRESHED'
      ) {
        void syncVerifiedViewer();
      }
    });

    const handleProfileUpdated = (event: Event) => {
      const customEvent = event as CustomEvent<{ display_name?: unknown }>;
      const rawName = customEvent.detail?.display_name;
      if (typeof rawName !== 'string') {
        return;
      }
      const trimmed = rawName.trim();
      if (trimmed.length === 0) {
        return;
      }
      setViewer((prev) =>
        prev ? { ...prev, displayName: trimmed.slice(0, 80) } : prev
      );
    };

    window.addEventListener('splitsmart:profile-updated', handleProfileUpdated);

    return () => {
      mounted = false;
      authListener.subscription.unsubscribe();
      window.removeEventListener(
        'splitsmart:profile-updated',
        handleProfileUpdated
      );
    };
  }, []);

  const handleSignOut = async () => {
    setIsSigningOut(true);
    try {
      const supabase = createClient();
      const { error } = await supabase.auth.signOut();
      if (error) {
        toast({
          variant: 'error',
          code: 'ERROR',
          title: 'Could not sign out',
          description: error.message,
        });
        return;
      }
      setViewer(null);
      setMobileOpen(false);
      toast({
        variant: 'neutral',
        code: 'SIGNED OUT',
        title: 'Signed out',
      });
      router.replace('/login');
      router.refresh();
    } finally {
      setIsSigningOut(false);
    }
  };

  if (isAuthRoute) {
    return (
      <header className="sticky top-0 z-40 h-14 border-b border-line bg-bg/88 backdrop-blur-md">
        <div className="mx-auto flex h-full w-full items-center justify-between px-4 sm:px-6 lg:px-8">
          <Link href="/" className="inline-flex items-center rounded-md">
            <BrandMark showTag />
          </Link>
          <div className="flex items-center gap-3">
            <Link
              href="/demo"
              className="rounded-md px-2.5 py-1.5 text-[13px] font-medium text-ink-secondary transition-colors duration-150 hover:bg-surface-subtle hover:text-ink"
            >
              Demo Lab
            </Link>
            <ThemeToggle />
          </div>
        </div>
      </header>
    );
  }

  return (
    <header className="sticky top-0 z-40 h-14 border-b border-line bg-bg/88 backdrop-blur-md">
      <div className="mx-auto flex h-full max-w-7xl items-center justify-between gap-4 px-4 sm:px-6">
        <Link href="/" className="inline-flex shrink-0 items-center rounded-md">
          <BrandMark showTag />
        </Link>

        <nav
          aria-label="Primary navigation"
          className="hidden items-center gap-0.5 rounded-lg border border-line bg-surface-subtle p-1 md:flex"
        >
          {NAV_ITEMS.map((item) => {
            const active = item.isActive(pathname);
            return (
              <Link
                key={item.href}
                href={item.href}
                aria-current={active ? 'page' : undefined}
                className={cn(
                  'relative z-10 inline-flex h-7 items-center rounded-md px-3 text-[13px] font-medium transition-colors duration-150',
                  active
                    ? 'text-ink'
                    : 'text-ink-muted hover:text-ink-secondary'
                )}
              >
                {active && (
                  <motion.span
                    layoutId="navbar-active-tab"
                    transition={SPRING_SNAPPY}
                    className="absolute inset-0 -z-10 rounded-md border border-line bg-surface"
                  />
                )}
                {item.label}
              </Link>
            );
          })}
        </nav>

        <div className="flex items-center gap-2.5">
          <ThemeToggle />

          <div className="hidden items-center gap-2 md:flex">
            {viewer ? (
              <>
                <Link
                  href="/profile"
                  className="inline-flex h-8 max-w-[190px] items-center gap-2 rounded-lg border border-line bg-surface px-2.5 text-[13px] font-medium text-ink transition-[background-color,border-color] duration-150 hover:border-line-strong hover:bg-surface-subtle"
                >
                  <span
                    aria-hidden="true"
                    className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-brand-border bg-brand-soft font-mono text-[10px] font-semibold text-brand"
                  >
                    {getInitials(viewer.displayName)}
                  </span>
                  <span className="truncate">{viewer.displayName}</span>
                </Link>
                <Button
                  variant="ghost"
                  size="sm"
                  isLoading={isSigningOut}
                  onClick={() => void handleSignOut()}
                >
                  <LogOut className="h-3.5 w-3.5" strokeWidth={1.6} />
                  Sign out
                </Button>
              </>
            ) : (
              <>
                <Link
                  href="/login"
                  className="inline-flex h-8 items-center justify-center rounded-lg border border-line bg-surface px-3 text-[13px] font-medium text-ink transition-[background-color,border-color,transform] duration-150 hover:border-line-strong hover:bg-surface-subtle active:scale-[0.985]"
                >
                  Sign in
                </Link>
                <Link
                  href="/signup"
                  className="inline-flex h-8 items-center justify-center rounded-lg bg-accent px-3 text-[13px] font-medium text-accent-ink transition-[background-color,transform] duration-150 hover:bg-accent-hover active:scale-[0.985]"
                >
                  Create account
                </Link>
              </>
            )}
          </div>

          <button
            type="button"
            aria-label={mobileOpen ? 'Close navigation menu' : 'Open navigation menu'}
            aria-expanded={mobileOpen}
            onClick={() => setMobileOpen((prev) => !prev)}
            className="inline-flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg border border-line bg-surface text-ink transition-colors duration-150 hover:bg-surface-subtle md:hidden"
          >
            {mobileOpen ? (
              <X className="h-4 w-4" strokeWidth={1.6} />
            ) : (
              <Menu className="h-4 w-4" strokeWidth={1.6} />
            )}
          </button>
        </div>
      </div>

      <AnimatePresence initial={false}>
        {mobileOpen && (
          <motion.div
            initial={{ opacity: 0, y: -6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -6 }}
            transition={{ duration: 0.18, ease: EASE_EDITORIAL }}
            className="hairline-elevated border-b border-line bg-surface px-4 py-4 md:hidden"
          >
            <nav aria-label="Mobile navigation" className="flex flex-col gap-1">
              {NAV_ITEMS.map((item) => {
                const active = item.isActive(pathname);
                return (
                  <Link
                    key={item.href}
                    href={item.href}
                    onClick={closeMobile}
                    aria-current={active ? 'page' : undefined}
                    className={cn(
                      'flex h-10 items-center justify-between rounded-lg border px-3 text-sm font-medium transition-colors duration-150',
                      active
                        ? 'border-line bg-surface-subtle text-ink'
                        : 'border-transparent text-ink-secondary hover:bg-surface-subtle hover:text-ink'
                    )}
                  >
                    {item.label}
                  </Link>
                );
              })}
            </nav>

            <div className="mt-3 border-t border-line pt-3">
              {viewer ? (
                <div className="flex items-center justify-between gap-3">
                  <Link
                    href="/profile"
                    onClick={closeMobile}
                    className="flex min-w-0 items-center gap-2.5 text-sm font-medium text-ink"
                  >
                    <span
                      aria-hidden="true"
                      className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-brand-border bg-brand-soft font-mono text-[11px] font-semibold text-brand"
                    >
                      {getInitials(viewer.displayName)}
                    </span>
                    <span className="truncate">{viewer.displayName}</span>
                  </Link>
                  <Button
                    variant="secondary"
                    size="sm"
                    isLoading={isSigningOut}
                    onClick={() => void handleSignOut()}
                  >
                    <LogOut className="h-3.5 w-3.5" strokeWidth={1.6} />
                    Sign out
                  </Button>
                </div>
              ) : (
                <div className="grid grid-cols-2 gap-2">
                  <Link
                    href="/login"
                    onClick={closeMobile}
                    className="inline-flex h-10 items-center justify-center rounded-lg border border-line bg-surface text-sm font-medium text-ink hover:bg-surface-subtle"
                  >
                    Sign in
                  </Link>
                  <Link
                    href="/signup"
                    onClick={closeMobile}
                    className="inline-flex h-10 items-center justify-center rounded-lg bg-accent text-sm font-medium text-accent-ink hover:bg-accent-hover"
                  >
                    Create account
                  </Link>
                </div>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </header>
  );
}