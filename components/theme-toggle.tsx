'use client';

import { motion } from 'framer-motion';
import { Moon, Sun } from 'lucide-react';
import { useTheme } from 'next-themes';
import { useSyncExternalStore } from 'react';

import { SPRING_SNAPPY, cn } from '@/components/ui/primitives';

const emptySubscribe = () => () => {};
const getClientSnapshot = () => true;
const getServerSnapshot = () => false;

export function ThemeToggle() {
  const mounted = useSyncExternalStore(
    emptySubscribe,
    getClientSnapshot,
    getServerSnapshot
  );
  const { resolvedTheme, setTheme } = useTheme();

  if (!mounted) {
    return (
      <div
        aria-hidden="true"
        className="h-8 w-[60px] shrink-0 rounded-lg border border-line bg-surface-subtle"
      />
    );
  }

  const isDark = resolvedTheme === 'dark';

  return (
    <div
      role="group"
      aria-label="Color theme"
      className="relative inline-flex h-8 w-[60px] shrink-0 items-center rounded-lg border border-line bg-surface-subtle p-0.5"
    >
      <button
        type="button"
        onClick={() => setTheme('light')}
        aria-label="Switch to light mode"
        aria-pressed={!isDark}
        className={cn(
          'relative z-10 inline-flex h-7 flex-1 cursor-pointer items-center justify-center rounded-md transition-colors duration-150',
          !isDark ? 'text-ink' : 'text-ink-muted hover:text-ink-secondary'
        )}
      >
        {!isDark && (
          <motion.span
            layoutId="theme-toggle-thumb"
            transition={SPRING_SNAPPY}
            className="absolute inset-0 -z-10 rounded-md border border-line bg-surface"
          />
        )}
        <Sun className="h-3.5 w-3.5" strokeWidth={1.6} />
      </button>

      <button
        type="button"
        onClick={() => setTheme('dark')}
        aria-label="Switch to dark mode"
        aria-pressed={isDark}
        className={cn(
          'relative z-10 inline-flex h-7 flex-1 cursor-pointer items-center justify-center rounded-md transition-colors duration-150',
          isDark ? 'text-ink' : 'text-ink-muted hover:text-ink-secondary'
        )}
      >
        {isDark && (
          <motion.span
            layoutId="theme-toggle-thumb"
            transition={SPRING_SNAPPY}
            className="absolute inset-0 -z-10 rounded-md border border-line bg-surface"
          />
        )}
        <Moon className="h-3.5 w-3.5" strokeWidth={1.6} />
      </button>
    </div>
  );
}