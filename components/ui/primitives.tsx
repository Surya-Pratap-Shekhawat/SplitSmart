import {
  forwardRef,
  type ButtonHTMLAttributes,
  type HTMLAttributes,
  type InputHTMLAttributes,
  type ReactNode,
} from 'react';
import { Loader2 } from 'lucide-react';

export function cn(
  ...inputs: Array<string | false | null | undefined>
): string {
  return inputs.filter(Boolean).join(' ');
}

export const SPRING_SNAPPY = {
  type: 'spring',
  stiffness: 460,
  damping: 36,
  mass: 0.7,
} as const;

export const EASE_EDITORIAL = [0.22, 1, 0.36, 1] as const;

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'brand';
export type ButtonSize = 'sm' | 'md' | 'lg';

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  isLoading?: boolean;
}

const BUTTON_VARIANT_CLASSES: Record<ButtonVariant, string> = {
  primary:
    'bg-accent text-accent-ink hover:bg-accent-hover border border-transparent',
  secondary:
    'bg-surface text-ink border border-line hover:bg-surface-subtle hover:border-line-strong',
  ghost:
    'bg-transparent text-ink-secondary border border-transparent hover:bg-surface-subtle hover:text-ink',
  danger:
    'bg-negative-soft text-negative border border-negative-border hover:bg-negative hover:text-[#FFFFFF] hover:border-negative',
  brand:
    'bg-brand text-[#FFFFFF] border border-transparent hover:opacity-90',
};

const BUTTON_SIZE_CLASSES: Record<ButtonSize, string> = {
  sm: 'h-8 px-3 text-[13px] rounded-lg gap-1.5',
  md: 'h-10 px-4 text-sm rounded-lg gap-2',
  lg: 'h-11 px-5 text-sm rounded-lg gap-2',
};

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(
  function Button(
    {
      className,
      variant = 'primary',
      size = 'md',
      isLoading = false,
      disabled,
      type = 'button',
      children,
      ...props
    },
    ref
  ) {
    const isDisabled = Boolean(disabled) || isLoading;

    return (
      <button
        ref={ref}
        type={type}
        disabled={isDisabled}
        aria-busy={isLoading || undefined}
        className={cn(
          'relative inline-flex cursor-pointer items-center justify-center whitespace-nowrap font-medium select-none transition-[background-color,border-color,color,transform,opacity] duration-150 active:scale-[0.985] disabled:pointer-events-none disabled:opacity-50',
          BUTTON_VARIANT_CLASSES[variant],
          BUTTON_SIZE_CLASSES[size],
          className
        )}
        {...props}
      >
        <span
          className={cn(
            'inline-flex items-center justify-center gap-[inherit]',
            isLoading && 'opacity-0'
          )}
        >
          {children}
        </span>
        {isLoading && (
          <span className="pointer-events-none absolute inset-0 inline-flex items-center justify-center">
            <Loader2 className="h-4 w-4 animate-spin" strokeWidth={1.75} />
          </span>
        )}
      </button>
    );
  }
);

interface InputProps extends InputHTMLAttributes<HTMLInputElement> {
  hasError?: boolean;
  mono?: boolean;
  leftSlot?: ReactNode;
  rightSlot?: ReactNode;
  containerClassName?: string;
}

export const Input = forwardRef<HTMLInputElement, InputProps>(function Input(
  {
    className,
    containerClassName,
    hasError = false,
    mono = false,
    leftSlot,
    rightSlot,
    ...props
  },
  ref
) {
  const inputClasses = cn(
    'h-10 w-full rounded-md border bg-surface text-sm text-ink placeholder:text-ink-muted transition-[border-color,background-color,color] duration-150 hover:border-line-strong focus:outline-none focus:ring-2 disabled:cursor-not-allowed disabled:bg-surface-subtle disabled:text-ink-secondary',
    hasError
      ? 'border-negative focus:border-negative focus:ring-negative/20'
      : 'border-line focus:border-brand focus:ring-brand/20',
    mono && 'font-mono tracking-[-0.01em]',
    leftSlot ? 'pl-9' : 'pl-3',
    rightSlot ? 'pr-10' : 'pr-3',
    className
  );

  if (!leftSlot && !rightSlot) {
    return <input ref={ref} className={inputClasses} {...props} />;
  }

  return (
    <div className={cn('relative flex items-center', containerClassName)}>
      {leftSlot && (
        <span className="pointer-events-none absolute left-3 inline-flex items-center text-ink-muted">
          {leftSlot}
        </span>
      )}
      <input ref={ref} className={inputClasses} {...props} />
      {rightSlot && (
        <span className="absolute right-1.5 inline-flex items-center">
          {rightSlot}
        </span>
      )}
    </div>
  );
});

interface FieldLabelProps {
  label: string;
  meta?: ReactNode;
  htmlFor?: string;
  className?: string;
}

export function FieldLabel({
  label,
  meta,
  htmlFor,
  className,
}: FieldLabelProps) {
  return (
    <div className={cn('mb-1.5 flex items-baseline justify-between gap-2', className)}>
      <label
        htmlFor={htmlFor}
        className="text-[13px] font-medium text-ink"
      >
        {label}
      </label>
      {meta !== undefined && (
        <span className="font-mono text-[11px] text-ink-muted tabular-nums">
          {meta}
        </span>
      )}
    </div>
  );
}

export type StatusBadgeVariant =
  | 'neutral'
  | 'brand'
  | 'positive'
  | 'negative'
  | 'warning';

interface StatusBadgeProps extends HTMLAttributes<HTMLSpanElement> {
  variant?: StatusBadgeVariant;
  dot?: boolean;
  mono?: boolean;
}

const BADGE_CLASSES: Record<StatusBadgeVariant, string> = {
  neutral: 'bg-surface-subtle border-line text-ink-secondary',
  brand: 'bg-brand-soft border-brand-border text-brand',
  positive: 'bg-positive-soft border-positive-border text-positive',
  negative: 'bg-negative-soft border-negative-border text-negative',
  warning: 'bg-warning-soft border-warning-border text-warning',
};

const BADGE_DOT_CLASSES: Record<StatusBadgeVariant, string> = {
  neutral: 'bg-ink-muted',
  brand: 'bg-brand',
  positive: 'bg-positive',
  negative: 'bg-negative',
  warning: 'bg-warning',
};

export function StatusBadge({
  variant = 'neutral',
  dot = false,
  mono = false,
  className,
  children,
  ...props
}: StatusBadgeProps) {
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-[11px] font-medium leading-4 whitespace-nowrap',
        mono && 'font-mono text-[10px] tracking-[0.06em] uppercase',
        BADGE_CLASSES[variant],
        className
      )}
      {...props}
    >
      {dot && (
        <span
          aria-hidden="true"
          className={cn('h-1.5 w-1.5 rounded-full shrink-0', BADGE_DOT_CLASSES[variant])}
        />
      )}
      {children}
    </span>
  );
}

interface SurfaceCardProps extends HTMLAttributes<HTMLDivElement> {
  elevated?: boolean;
  subtle?: boolean;
  registrationMarks?: boolean;
}

export const SurfaceCard = forwardRef<HTMLDivElement, SurfaceCardProps>(
  function SurfaceCard(
    {
      className,
      elevated = false,
      subtle = false,
      registrationMarks = false,
      children,
      ...props
    },
    ref
  ) {
    return (
      <div
        ref={ref}
        className={cn(
          'rounded-xl border border-line',
          subtle ? 'bg-surface-subtle' : 'bg-surface',
          elevated && 'hairline-elevated',
          registrationMarks && 'relative',
          className
        )}
        {...props}
      >
        {registrationMarks && (
          <>
            <span
              aria-hidden="true"
              className="pointer-events-none absolute -top-px -left-px h-2.5 w-2.5 border-t border-l border-[var(--reg-mark)] rounded-tl-xl"
            />
            <span
              aria-hidden="true"
              className="pointer-events-none absolute -top-px -right-px h-2.5 w-2.5 border-t border-r border-[var(--reg-mark)] rounded-tr-xl"
            />
            <span
              aria-hidden="true"
              className="pointer-events-none absolute -bottom-px -left-px h-2.5 w-2.5 border-b border-l border-[var(--reg-mark)] rounded-bl-xl"
            />
            <span
              aria-hidden="true"
              className="pointer-events-none absolute -bottom-px -right-px h-2.5 w-2.5 border-b border-r border-[var(--reg-mark)] rounded-br-xl"
            />
          </>
        )}
        {children}
      </div>
    );
  }
);

export function Keycap({
  className,
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  return (
    <kbd
      className={cn(
        'inline-flex items-center rounded-md border border-line bg-surface-subtle px-1.5 py-0.5 font-mono text-[10px] font-medium leading-none text-ink-muted',
        className
      )}
    >
      {children}
    </kbd>
  );
}

export function Skeleton({ className }: { className?: string }) {
  return (
    <div
      aria-hidden="true"
      className={cn('animate-pulse rounded-md bg-surface-muted', className)}
    />
  );
}