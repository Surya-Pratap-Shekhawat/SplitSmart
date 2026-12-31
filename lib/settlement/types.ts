export const MAX_AMOUNT_PAISE = 999_999_999_999;
export const MAX_PERCENT_BPS = 10_000;
export const SUPPORTED_CURRENCIES = ['INR', 'USD', 'EUR', 'GBP'] as const;
export const OPTIMAL_MAX_PARTICIPANTS = 14;

export type SupportedCurrency = (typeof SUPPORTED_CURRENCIES)[number];
export type SplitType = 'equal' | 'exact' | 'percent';
export type RecordStatus = 'active' | 'reversed';
export type SettlementErrorCode =
  | 'VALIDATION_ERROR'
  | 'INVALID_SPLIT_TOTAL'
  | 'INVALID_BALANCE_SUM'
  | 'CURRENCY_MISMATCH';

export interface SplitInputItem {
  userId: string;
  amountPaise?: number | null;
  percentBps?: number | null;
}

export interface ComputedSplit {
  userId: string;
  amountPaise: number;
  percentBps: number | null;
}

export interface LedgerExpense {
  id: string;
  paidBy: string;
  amountPaise: number;
  currency: string;
  status: RecordStatus;
  deletedAt: string | null;
}

export interface LedgerSplit {
  expenseId: string;
  userId: string;
  amountPaise: number;
}

export interface LedgerSettlement {
  id: string;
  fromUserId: string;
  toUserId: string;
  amountPaise: number;
  currency: string;
  status: RecordStatus;
}

export interface UserBalance {
  userId: string;
  netBalancePaise: number;
}

export interface DebtTransfer {
  fromUserId: string;
  toUserId: string;
  amountPaise: number;
}

export interface SimplificationResult {
  mode: 'greedy' | 'optimal';
  transfers: DebtTransfer[];
  fellBackToGreedy: boolean;
  nonZeroParticipants: number;
}

export interface DemoPresetMember {
  userId: string;
  displayName: string;
  netBalancePaise: number;
}

const SUPPORTED_CURRENCY_SET: ReadonlySet<string> = new Set(SUPPORTED_CURRENCIES);
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const ONE_BIGINT = BigInt(1);
const MAX_AMOUNT_BIGINT = BigInt(MAX_AMOUNT_PAISE);

export class SettlementError extends Error {
  readonly code: SettlementErrorCode;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(
    code: SettlementErrorCode,
    message: string,
    details: Record<string, unknown> = {}
  ) {
    super(message);
    this.name = 'SettlementError';
    this.code = code;
    this.details = Object.freeze({ ...details });
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

// Deterministic UTF-16 code-unit comparison matching Postgres C/UUID ASCII ordering.
export function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function assertSupportedCurrency(
  currency: string
): asserts currency is SupportedCurrency {
  if (typeof currency !== 'string' || !SUPPORTED_CURRENCY_SET.has(currency)) {
    throw new SettlementError(
      'CURRENCY_MISMATCH',
      `Unsupported currency "${String(currency)}". Supported currencies are ${SUPPORTED_CURRENCIES.join(', ')}.`,
      { currency, supportedCurrencies: SUPPORTED_CURRENCIES }
    );
  }
}

export function assertValidId(id: string, fieldName: string): string {
  if (typeof id !== 'string') {
    throw new SettlementError('VALIDATION_ERROR', `${fieldName} must be a string.`, {
      fieldName,
    });
  }
  const trimmed = id.trim();
  if (trimmed.length === 0) {
    throw new SettlementError(
      'VALIDATION_ERROR',
      `${fieldName} must be a non-empty string.`,
      { fieldName }
    );
  }
  return trimmed;
}

export function assertValidAmountPaise(value: unknown, fieldName: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new SettlementError(
      'VALIDATION_ERROR',
      `${fieldName} must be a safe integer in paise.`,
      { fieldName, received: typeof value === 'number' ? value : typeof value }
    );
  }
  if (value < 1 || value > MAX_AMOUNT_PAISE) {
    throw new SettlementError(
      'VALIDATION_ERROR',
      `${fieldName} must be between 1 and ${MAX_AMOUNT_PAISE} paise.`,
      { fieldName, min: 1, max: MAX_AMOUNT_PAISE, received: value }
    );
  }
  return value;
}

export function bigIntToSafeNumber(value: bigint, fieldName: string): number {
  if (value < MIN_SAFE_BIGINT || value > MAX_SAFE_BIGINT) {
    throw new SettlementError(
      'VALIDATION_ERROR',
      `${fieldName} exceeds the JavaScript safe integer range.`,
      { fieldName, value: value.toString() }
    );
  }
  return Number(value);
}

export function bigIntToJsonCount(value: bigint): number | string {
  return value >= MIN_SAFE_BIGINT && value <= MAX_SAFE_BIGINT
    ? Number(value)
    : value.toString();
}

export function assertValidPositiveBigIntShare(
  value: bigint,
  fieldName: string
): number {
  if (value < ONE_BIGINT || value > MAX_AMOUNT_BIGINT) {
    throw new SettlementError(
      'VALIDATION_ERROR',
      `${fieldName} must be between 1 and ${MAX_AMOUNT_PAISE} paise.`,
      { fieldName, min: 1, max: MAX_AMOUNT_PAISE, value: value.toString() }
    );
  }
  return Number(value);
}