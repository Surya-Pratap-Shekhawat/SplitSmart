import {
  MAX_PERCENT_BPS,
  SettlementError,
  assertValidAmountPaise,
  assertValidId,
  assertValidPositiveBigIntShare,
  bigIntToJsonCount,
  compareIds,
  type ComputedSplit,
  type SplitInputItem,
  type SplitType,
} from './types';

export interface ComputeSplitsInput {
  amountPaise: number;
  paidBy: string;
  splitType: SplitType;
  splits: readonly SplitInputItem[];
}

const ZERO = BigInt(0);
const ONE = BigInt(1);
const BPS_DENOMINATOR = BigInt(MAX_PERCENT_BPS);

function isProvided(value: number | null | undefined): boolean {
  return value !== undefined && value !== null;
}

function isSplitType(value: unknown): value is SplitType {
  return value === 'equal' || value === 'exact' || value === 'percent';
}

function assertValidPercentBps(value: unknown, userId: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new SettlementError(
      'VALIDATION_ERROR',
      `percentBps for user "${userId}" must be a safe integer.`,
      { userId }
    );
  }
  if (value < 1 || value > MAX_PERCENT_BPS) {
    throw new SettlementError(
      'VALIDATION_ERROR',
      `percentBps for user "${userId}" must be between 1 and ${MAX_PERCENT_BPS}.`,
      { userId, min: 1, max: MAX_PERCENT_BPS, received: value }
    );
  }
  return value;
}

function computeEqualSplits(
  totalAmountPaise: number,
  items: ReadonlyArray<{ userId: string; raw: SplitInputItem }>
): ComputedSplit[] {
  for (const entry of items) {
    if (isProvided(entry.raw.amountPaise) || isProvided(entry.raw.percentBps)) {
      throw new SettlementError(
        'VALIDATION_ERROR',
        `Equal splits must not include amountPaise or percentBps (found on user "${entry.userId}").`,
        { userId: entry.userId }
      );
    }
  }

  const count = items.length;
  if (totalAmountPaise < count) {
    throw new SettlementError(
      'VALIDATION_ERROR',
      `Cannot split ${totalAmountPaise} paise equally among ${count} participants without a zero-paise share.`,
      { amountPaise: totalAmountPaise, participantCount: count }
    );
  }

  const sorted = [...items].sort((a, b) => compareIds(a.userId, b.userId));
  const totalBig = BigInt(totalAmountPaise);
  const countBig = BigInt(count);
  const base = totalBig / countBig;
  const remainder = Number(totalBig % countBig);

  // Assign leftover paise to the earliest IDs so output matches Postgres ORDER BY user_id ASC.
  return sorted.map((entry, index) => {
    const share = index < remainder ? base + ONE : base;
    return {
      userId: entry.userId,
      amountPaise: assertValidPositiveBigIntShare(share, `split(${entry.userId})`),
      percentBps: null,
    };
  });
}

function computeExactSplits(
  totalAmountPaise: number,
  items: ReadonlyArray<{ userId: string; raw: SplitInputItem }>
): ComputedSplit[] {
  let sum = ZERO;
  const computed: ComputedSplit[] = [];

  for (const entry of items) {
    if (isProvided(entry.raw.percentBps)) {
      throw new SettlementError(
        'VALIDATION_ERROR',
        `Exact splits must not include percentBps (found on user "${entry.userId}").`,
        { userId: entry.userId }
      );
    }
    const share = assertValidAmountPaise(
      entry.raw.amountPaise,
      `splits[${entry.userId}].amountPaise`
    );
    sum += BigInt(share);
    computed.push({ userId: entry.userId, amountPaise: share, percentBps: null });
  }

  const expectedBig = BigInt(totalAmountPaise);
  if (sum !== expectedBig) {
    const actualPaise = bigIntToJsonCount(sum);
    throw new SettlementError(
      'INVALID_SPLIT_TOTAL',
      `Splits must add up to ${totalAmountPaise} paise, but got ${String(actualPaise)}.`,
      { expectedPaise: totalAmountPaise, actualPaise }
    );
  }

  return computed.sort((a, b) => compareIds(a.userId, b.userId));
}

function computePercentSplits(
  totalAmountPaise: number,
  items: ReadonlyArray<{ userId: string; raw: SplitInputItem }>
): ComputedSplit[] {
  interface WorkingRow {
    userId: string;
    percentBps: number;
    share: bigint;
    remNumerator: bigint;
  }

  const totalBig = BigInt(totalAmountPaise);
  let bpsSum = ZERO;
  let floorTotal = ZERO;
  const rows: WorkingRow[] = [];

  for (const entry of items) {
    if (isProvided(entry.raw.amountPaise)) {
      throw new SettlementError(
        'VALIDATION_ERROR',
        `Percent splits must not include amountPaise (found on user "${entry.userId}").`,
        { userId: entry.userId }
      );
    }
    const percentBps = assertValidPercentBps(entry.raw.percentBps, entry.userId);
    bpsSum += BigInt(percentBps);

    // BigInt product avoids floating-point drift and overflow near MAX_AMOUNT_PAISE.
    const product = totalBig * BigInt(percentBps);
    const floorShare = product / BPS_DENOMINATOR;
    const remNumerator = product % BPS_DENOMINATOR;
    floorTotal += floorShare;

    rows.push({
      userId: entry.userId,
      percentBps,
      share: floorShare,
      remNumerator,
    });
  }

  if (bpsSum !== BPS_DENOMINATOR) {
    const actualBps = bigIntToJsonCount(bpsSum);
    throw new SettlementError(
      'VALIDATION_ERROR',
      `Percent splits must add up to ${MAX_PERCENT_BPS} basis points, but got ${String(actualBps)}.`,
      { expectedBps: MAX_PERCENT_BPS, actualBps }
    );
  }

  const leftover = Number(totalBig - floorTotal);

  // Largest-remainder distribution; tie-break by userId ASC for parity with Postgres.
  const order = [...rows].sort((a, b) => {
    if (a.remNumerator !== b.remNumerator) {
      return a.remNumerator > b.remNumerator ? -1 : 1;
    }
    return compareIds(a.userId, b.userId);
  });

  for (let i = 0; i < leftover; i += 1) {
    const row = order[i];
    if (row !== undefined) {
      row.share += ONE;
    }
  }

  return rows
    .sort((a, b) => compareIds(a.userId, b.userId))
    .map((row) => {
      if (row.share < ONE) {
        throw new SettlementError(
          'VALIDATION_ERROR',
          `Percent split produces a zero-paise share for user "${row.userId}".`,
          { userId: row.userId, amountPaise: totalAmountPaise, percentBps: row.percentBps }
        );
      }
      return {
        userId: row.userId,
        amountPaise: assertValidPositiveBigIntShare(row.share, `split(${row.userId})`),
        percentBps: row.percentBps,
      };
    });
}

export function computeSplits(input: ComputeSplitsInput): ComputedSplit[] {
  const totalAmountPaise = assertValidAmountPaise(input.amountPaise, 'amountPaise');
  // Payer is allowed to also appear in splits; only self-transfers in settlements are forbidden.
  assertValidId(input.paidBy, 'paidBy');

  if (!isSplitType(input.splitType)) {
    throw new SettlementError(
      'VALIDATION_ERROR',
      `Invalid splitType "${String(input.splitType)}". Expected "equal", "exact", or "percent".`,
      { splitType: input.splitType }
    );
  }

  if (!Array.isArray(input.splits) || input.splits.length === 0) {
    throw new SettlementError(
      'VALIDATION_ERROR',
      'splits must be a non-empty array.',
      {}
    );
  }

  const seenUserIds = new Set<string>();
  const normalized: Array<{ userId: string; raw: SplitInputItem }> = [];

  for (let i = 0; i < input.splits.length; i += 1) {
    const raw = input.splits[i];
    if (typeof raw !== 'object' || raw === null) {
      throw new SettlementError(
        'VALIDATION_ERROR',
        `splits[${i}] must be an object.`,
        { index: i }
      );
    }
    const userId = assertValidId(raw.userId, `splits[${i}].userId`);
    if (seenUserIds.has(userId)) {
      throw new SettlementError(
        'VALIDATION_ERROR',
        `Duplicate participant userId "${userId}" in splits.`,
        { userId }
      );
    }
    seenUserIds.add(userId);
    normalized.push({ userId, raw });
  }

  let result: ComputedSplit[];
  switch (input.splitType) {
    case 'equal':
      result = computeEqualSplits(totalAmountPaise, normalized);
      break;
    case 'exact':
      result = computeExactSplits(totalAmountPaise, normalized);
      break;
    case 'percent':
      result = computePercentSplits(totalAmountPaise, normalized);
      break;
  }

  // Post-condition guard verifying conservation and positive shares across every mode.
  let finalSum = ZERO;
  for (const row of result) {
    assertValidAmountPaise(row.amountPaise, `computedSplit(${row.userId})`);
    finalSum += BigInt(row.amountPaise);
  }
  if (finalSum !== BigInt(totalAmountPaise)) {
    throw new SettlementError(
      'INVALID_SPLIT_TOTAL',
      `Computed splits total ${String(bigIntToJsonCount(finalSum))}, expected ${totalAmountPaise}.`,
      { expectedPaise: totalAmountPaise, actualPaise: bigIntToJsonCount(finalSum) }
    );
  }

  return result;
}