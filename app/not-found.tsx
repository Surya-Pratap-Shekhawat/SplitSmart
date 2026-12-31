import Link from 'next/link';
import { ArrowRight, FlaskConical } from 'lucide-react';

import { StatusBadge, SurfaceCard } from '@/components/ui/primitives';

export default function NotFound() {
  return (
    <section className="ledger-grid flex min-h-[calc(100dvh-56px)] items-center justify-center px-4 py-16">
      <SurfaceCard
        elevated
        registrationMarks
        className="w-full max-w-md p-8 text-center"
      >
        <div className="mb-5 flex justify-center">
          <StatusBadge variant="neutral" mono dot>
            LEDGER ROUTE
          </StatusBadge>
        </div>

        <p className="money-nums text-6xl font-semibold tracking-[-0.04em] text-ink">
          404
        </p>

        <h1 className="mt-3 text-xl font-semibold tracking-[-0.02em] text-ink">
          Route not found
        </h1>

        <p className="mt-2 text-sm leading-relaxed text-ink-secondary">
          This path does not map to an active SplitSmart ledger view or API
          screen.
        </p>

        <div className="mt-7 flex flex-col gap-2.5 sm:flex-row sm:justify-center">
          <Link
            href="/groups"
            className="inline-flex h-10 items-center justify-center gap-2 rounded-lg bg-accent px-4 text-sm font-medium text-accent-ink transition-[background-color,transform] duration-150 hover:bg-accent-hover active:scale-[0.985]"
          >
            Go to groups
            <ArrowRight className="h-4 w-4" strokeWidth={1.6} />
          </Link>
          <Link
            href="/demo"
            className="inline-flex h-10 items-center justify-center gap-2 rounded-lg border border-line bg-surface px-4 text-sm font-medium text-ink transition-[background-color,border-color,transform] duration-150 hover:border-line-strong hover:bg-surface-subtle active:scale-[0.985]"
          >
            <FlaskConical className="h-4 w-4 text-ink-muted" strokeWidth={1.6} />
            Open Demo Lab
          </Link>
        </div>
      </SurfaceCard>
    </section>
  );
}