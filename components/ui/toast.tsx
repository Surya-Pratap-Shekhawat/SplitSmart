'use client';

import { AnimatePresence, motion } from 'framer-motion';
import { X } from 'lucide-react';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';

import { EASE_EDITORIAL, cn } from '@/components/ui/primitives';

export type ToastVariant = 'neutral' | 'success' | 'error' | 'warning';

export interface ToastInput {
  title: string;
  description?: string;
  variant?: ToastVariant;
  code?: string;
}

interface ToastItem extends ToastInput {
  id: string;
  variant: ToastVariant;
}

interface ToastContextValue {
  toast: (input: ToastInput) => void;
}

const MAX_VISIBLE_TOASTS = 3;
const AUTO_DISMISS_MS = 3800;

const STRIPE_CLASSES: Record<ToastVariant, string> = {
  neutral: 'bg-ink-muted',
  success: 'bg-positive',
  error: 'bg-negative',
  warning: 'bg-warning',
};

const CODE_CLASSES: Record<ToastVariant, string> = {
  neutral: 'bg-surface-subtle border-line text-ink-muted',
  success: 'bg-positive-soft border-positive-border text-positive',
  error: 'bg-negative-soft border-negative-border text-negative',
  warning: 'bg-warning-soft border-warning-border text-warning',
};

const ToastContext = createContext<ToastContextValue | null>(null);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
const timersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const counterRef = useRef(0);

  const dismiss = useCallback((id: string) => {
    const timer = timersRef.current.get(id);
    if (timer) {
      clearTimeout(timer);
      timersRef.current.delete(id);
    }
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const toast = useCallback(
    (input: ToastInput) => {
      counterRef.current += 1;
      const id = `toast-${Date.now()}-${counterRef.current}`;
      const item: ToastItem = {
        id,
        title: input.title,
        description: input.description,
        variant: input.variant ?? 'neutral',
        code: input.code,
      };

      setToasts((prev) => {
        const next = [...prev, item];
        if (next.length > MAX_VISIBLE_TOASTS) {
          const evicted = next.slice(0, next.length - MAX_VISIBLE_TOASTS);
          for (const removed of evicted) {
            const timer = timersRef.current.get(removed.id);
            if (timer) {
              clearTimeout(timer);
              timersRef.current.delete(removed.id);
            }
          }
          return next.slice(-MAX_VISIBLE_TOASTS);
        }
        return next;
      });

      const timer = setTimeout(() => {
        dismiss(id);
      }, AUTO_DISMISS_MS);
      timersRef.current.set(id, timer);
    },
    [dismiss]
  );

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      for (const timer of timers.values()) {
        clearTimeout(timer);
      }
      timers.clear();
    };
  }, []);

  const value = useMemo<ToastContextValue>(() => ({ toast }), [toast]);

  return (
    <ToastContext.Provider value={value}>
      {children}
      <div
        aria-live="polite"
        aria-relevant="additions"
        className="pointer-events-none fixed right-5 bottom-5 z-50 flex w-[min(360px,calc(100vw-2.5rem))] flex-col gap-2"
      >
        <AnimatePresence mode="popLayout" initial={false}>
          {toasts.map((item) => (
            <motion.div
              key={item.id}
              layout
              role={item.variant === 'error' ? 'alert' : 'status'}
              initial={{ opacity: 0, y: 12, scale: 0.98 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 8, scale: 0.98 }}
              transition={{ duration: 0.2, ease: EASE_EDITORIAL }}
              className="hairline-elevated pointer-events-auto relative flex overflow-hidden rounded-lg border border-line bg-surface"
            >
              <span
                aria-hidden="true"
                className={cn('w-[3px] shrink-0', STRIPE_CLASSES[item.variant])}
              />
              <div className="flex flex-1 items-start justify-between gap-3 px-3.5 py-3">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    {item.code && (
                      <span
                        className={cn(
                          'inline-flex shrink-0 items-center rounded border px-1.5 py-0.5 font-mono text-[10px] font-medium leading-none tracking-[0.06em] uppercase',
                          CODE_CLASSES[item.variant]
                        )}
                      >
                        {item.code}
                      </span>
                    )}
                    <p className="truncate text-[13px] font-medium text-ink">
                      {item.title}
                    </p>
                  </div>
                  {item.description && (
                    <p className="mt-1 text-xs leading-relaxed text-ink-secondary">
                      {item.description}
                    </p>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => dismiss(item.id)}
                  aria-label="Dismiss notification"
                  className="inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-ink-muted transition-colors duration-150 hover:bg-surface-subtle hover:text-ink"
                >
                  <X className="h-3.5 w-3.5" strokeWidth={1.6} />
                </button>
              </div>
            </motion.div>
          ))}
        </AnimatePresence>
      </div>
    </ToastContext.Provider>
  );
}

export function useToast(): ToastContextValue {
  const ctx = useContext(ToastContext);
  if (!ctx) {
    throw new Error('useToast must be used within a ToastProvider.');
  }
  return ctx;
}