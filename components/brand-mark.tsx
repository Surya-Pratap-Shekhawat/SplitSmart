import { cn } from '@/components/ui/primitives';

interface BrandMarkProps {
  size?: number;
  showWordmark?: boolean;
  showTag?: boolean;
  className?: string;
}

export function BrandMark({
  size = 24,
  showWordmark = true,
  showTag = false,
  className,
}: BrandMarkProps) {
  return (
    <span className={cn('inline-flex items-center gap-2.5 select-none', className)}>
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        aria-hidden="true"
        className="shrink-0 text-ink"
      >
        <rect
          x="1.25"
          y="1.25"
          width="21.5"
          height="21.5"
          rx="6"
          stroke="currentColor"
          strokeWidth="1.5"
        />
        <path
          d="M6.25 7.5H10.5L12 12L10.5 16.5H6.25"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          d="M17.75 7.5H13.5L12 12L13.5 16.5H17.75"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          opacity="0.45"
        />
        <circle cx="12" cy="12" r="2.25" fill="var(--brand)" />
      </svg>

      {showWordmark && (
        <span className="inline-flex items-center gap-2">
          <span className="text-[15px] font-semibold tracking-[-0.03em] text-ink">
            SplitSmart
          </span>
          {showTag && (
            <span className="hidden rounded border border-line bg-surface-subtle px-1.5 py-0.5 font-mono text-[10px] font-medium leading-none tracking-[0.09em] text-ink-muted uppercase sm:inline-flex">
              LEDGER
            </span>
          )}
        </span>
      )}
    </span>
  );
}