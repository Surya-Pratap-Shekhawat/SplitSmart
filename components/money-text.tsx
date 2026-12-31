import { MAX_AMOUNT_PAISE, type SupportedCurrency } from '@/lib/settlement';
import { cn } from '@/components/ui/primitives';

export interface MoneyParts {
  sign: string;
  symbol: string;
  major: string;
  minor: string;
}

export interface FormatPaiseOptions {
  showSign?: boolean;
  hideDecimalsWhenWhole?: boolean;
}

export type MoneyTone = 'auto' | 'default' | 'positive' | 'negative' | 'muted';

const CURRENCY_SYMBOLS: Record<SupportedCurrency, string> = {
  INR: '₹',
  USD: '$',
  EUR: '€',
  GBP: '£',
};

const RUPEE_INPUT_REGEX = /^\d{1,9}(?:\.\d{1,2})?$/;
const ZERO = BigInt(0);
const ONE = BigInt(1);
const HUNDRED = BigInt(100);
const MAX_AMOUNT_PAISE_BIGINT = BigInt(MAX_AMOUNT_PAISE);
const MINUS_SIGN = '\u2212';

function groupIndianDigits(digits: string): string {
  if (digits.length <= 3) {
    return digits;
  }
  const lastThree = digits.slice(-3);
  let remaining = digits.slice(0, -3);
  const groups: string[] = [];

  while (remaining.length > 2) {
    groups.unshift(remaining.slice(-2));
    remaining = remaining.slice(0, -2);
  }
  if (remaining.length > 0) {
    groups.unshift(remaining);
  }
  return `${groups.join(',')},${lastThree}`;
}

function groupWesternDigits(digits: string): string {
  if (digits.length <= 3) {
    return digits;
  }
  let remaining = digits;
  const groups: string[] = [];

  while (remaining.length > 3) {
    groups.unshift(remaining.slice(-3));
    remaining = remaining.slice(0, -3);
  }
  if (remaining.length > 0) {
    groups.unshift(remaining);
  }
  return groups.join(',');
}

export function splitPaiseParts(
  amountPaise: number,
  currency: SupportedCurrency = 'INR',
  options?: { showSign?: boolean }
): MoneyParts | null {
  if (typeof amountPaise !== 'number' || !Number.isSafeInteger(amountPaise)) {
    return null;
  }

  const value = BigInt(amountPaise);
  const isNegative = value < ZERO;
  const abs = isNegative ? -value : value;

  const sign = isNegative
    ? MINUS_SIGN
    : options?.showSign && value > ZERO
      ? '+'
      : '';

  const majorRaw = (abs / HUNDRED).toString();
  const minor = (abs % HUNDRED).toString().padStart(2, '0');
  const major =
    currency === 'INR'
      ? groupIndianDigits(majorRaw)
      : groupWesternDigits(majorRaw);

  return {
    sign,
    symbol: CURRENCY_SYMBOLS[currency],
    major,
    minor,
  };
}

export function formatPaise(
  amountPaise: number,
  currency: SupportedCurrency = 'INR',
  options?: FormatPaiseOptions
): string {
  const parts = splitPaiseParts(amountPaise, currency, {
    showSign: options?.showSign,
  });
  if (!parts) {
    return '—';
  }
  if (options?.hideDecimalsWhenWhole && parts.minor === '00') {
    return `${parts.sign}${parts.symbol}${parts.major}`;
  }
  return `${parts.sign}${parts.symbol}${parts.major}.${parts.minor}`;
}

export function parseRupeeInputToPaise(raw: string): number | null {
  const trimmed = raw.trim();
  if (!RUPEE_INPUT_REGEX.test(trimmed)) {
    return null;
  }

  const [wholePart, fracPart = ''] = trimmed.split('.');
  if (wholePart === undefined) {
    return null;
  }

  const paddedFrac = fracPart.padEnd(2, '0');
  const paise = BigInt(wholePart) * HUNDRED + BigInt(paddedFrac);

  if (paise < ONE || paise > MAX_AMOUNT_PAISE_BIGINT) {
    return null;
  }

  return Number(paise);
}

interface MoneyTextProps {
  amountPaise: number;
  currency?: SupportedCurrency;
  showSign?: boolean;
  tone?: MoneyTone;
  mutedDecimals?: boolean;
  className?: string;
}

const TONE_CLASSES: Record<Exclude<MoneyTone, 'auto'>, string> = {
  default: 'text-ink',
  positive: 'text-positive',
  negative: 'text-negative',
  muted: 'text-ink-muted',
};

export function MoneyText({
  amountPaise,
  currency = 'INR',
  showSign = false,
  tone = 'default',
  mutedDecimals = false,
  className,
}: MoneyTextProps) {
  const parts = splitPaiseParts(amountPaise, currency, { showSign });
  if (!parts) {
    return (
      <span className={cn('money-nums whitespace-nowrap text-ink-muted', className)}>
        —
      </span>
    );
  }

  const resolvedTone: Exclude<MoneyTone, 'auto'> =
    tone === 'auto'
      ? amountPaise > 0
        ? 'positive'
        : amountPaise < 0
          ? 'negative'
          : 'muted'
      : tone;

  return (
    <span
      className={cn(
        'money-nums whitespace-nowrap',
        TONE_CLASSES[resolvedTone],
        className
      )}
    >
      {parts.sign}
      {parts.symbol}
      {parts.major}
      <span className={mutedDecimals ? 'opacity-60' : undefined}>
        .{parts.minor}
      </span>
    </span>
  );
}