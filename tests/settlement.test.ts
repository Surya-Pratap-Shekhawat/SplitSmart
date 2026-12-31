import { describe, expect, it } from 'vitest';
import {
  MAX_AMOUNT_PAISE,
  OPTIMAL_DEMO_PRESET,
  OPTIMAL_MAX_PARTICIPANTS,
  SettlementError,
  buildUpiUri,
  computeNetBalances,
  computeSplits,
  simplifyDebtsGreedy,
  simplifyDebtsOptimal,
  type DebtTransfer,
  type LedgerExpense,
  type LedgerSettlement,
  type LedgerSplit,
  type UserBalance,
} from '../lib/settlement';

function expectSettlementError(
  fn: () => unknown,
  expectedCode: SettlementError['code']
): SettlementError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(SettlementError);
    const settlementErr = err as SettlementError;
    expect(settlementErr.code).toBe(expectedCode);
    return settlementErr;
  }
  throw new Error(`Expected SettlementError(${expectedCode}), but no error was thrown.`);
}

function assertTransfersSettleBalances(
  balances: readonly UserBalance[],
  transfers: readonly DebtTransfer[]
): void {
  const remaining = new Map<string, bigint>();
  for (const row of balances) {
    remaining.set(row.userId, BigInt(row.netBalancePaise));
  }

  for (const transfer of transfers) {
    expect(transfer.fromUserId).not.toBe(transfer.toUserId);
    expect(Number.isSafeInteger(transfer.amountPaise)).toBe(true);
    expect(transfer.amountPaise).toBeGreaterThan(0);

    const amount = BigInt(transfer.amountPaise);
    remaining.set(transfer.fromUserId, (remaining.get(transfer.fromUserId) ?? BigInt(0)) + amount);
    remaining.set(transfer.toUserId, (remaining.get(transfer.toUserId) ?? BigInt(0)) - amount);
  }

  for (const [userId, value] of remaining) {
    expect(value, `Expected settled balance 0 for ${userId}`).toBe(BigInt(0));
  }
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffleWithSeed<T>(items: readonly T[], seed: number): T[] {
  const copy = [...items];
  const nextRand = mulberry32(seed);
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(nextRand() * (i + 1));
    const tmp = copy[i]!;
    copy[i] = copy[j]!;
    copy[j] = tmp;
  }
  return copy;
}

describe('computeSplits — equal mode', () => {
  it('splits 10000 paise (Rs 100) 3 ways deterministically as 3334, 3333, 3333', () => {
    const result = computeSplits({
      amountPaise: 10000,
      paidBy: 'aarav',
      splitType: 'equal',
      splits: [{ userId: 'kabir' }, { userId: 'aarav' }, { userId: 'diya' }],
    });

    expect(result).toEqual([
      { userId: 'aarav', amountPaise: 3334, percentBps: null },
      { userId: 'diya', amountPaise: 3333, percentBps: null },
      { userId: 'kabir', amountPaise: 3333, percentBps: null },
    ]);

    const total = result.reduce((acc, row) => acc + row.amountPaise, 0);
    expect(total).toBe(10000);
  });

  it('produces identical output regardless of input ordering', () => {
    const baseInput = [
      { userId: 'u4' },
      { userId: 'u2' },
      { userId: 'u5' },
      { userId: 'u1' },
      { userId: 'u3' },
    ];

    const expected = computeSplits({
      amountPaise: 10003,
      paidBy: 'u1',
      splitType: 'equal',
      splits: baseInput,
    });

    for (let seed = 1; seed <= 5; seed += 1) {
      const shuffled = computeSplits({
        amountPaise: 10003,
        paidBy: 'u1',
        splitType: 'equal',
        splits: shuffleWithSeed(baseInput, seed),
      });
      expect(shuffled).toEqual(expected);
    }
  });

  it('handles 1 paisa split 1 way and allows payer in splits', () => {
    const result = computeSplits({
      amountPaise: 1,
      paidBy: 'aarav',
      splitType: 'equal',
      splits: [{ userId: 'aarav' }],
    });

    expect(result).toEqual([{ userId: 'aarav', amountPaise: 1, percentBps: null }]);
  });

  it('rejects 2 paise split 3 ways (zero-paise share)', () => {
    expectSettlementError(
      () =>
        computeSplits({
          amountPaise: 2,
          paidBy: 'aarav',
          splitType: 'equal',
          splits: [{ userId: 'aarav' }, { userId: 'diya' }, { userId: 'kabir' }],
        }),
      'VALIDATION_ERROR'
    );
  });

  it('rejects stray amountPaise or percentBps in equal mode', () => {
    expectSettlementError(
      () =>
        computeSplits({
          amountPaise: 1000,
          paidBy: 'u1',
          splitType: 'equal',
          splits: [{ userId: 'u1', amountPaise: 500 }, { userId: 'u2' }],
        }),
      'VALIDATION_ERROR'
    );

    expectSettlementError(
      () =>
        computeSplits({
          amountPaise: 1000,
          paidBy: 'u1',
          splitType: 'equal',
          splits: [{ userId: 'u1' }, { userId: 'u2', percentBps: 5000 }],
        }),
      'VALIDATION_ERROR'
    );
  });
});

describe('computeSplits — exact mode', () => {
  it('accepts matching exact shares sorted by userId ASC', () => {
    const result = computeSplits({
      amountPaise: 10000,
      paidBy: 'u1',
      splitType: 'exact',
      splits: [
        { userId: 'u3', amountPaise: 2500 },
        { userId: 'u1', amountPaise: 4500 },
        { userId: 'u2', amountPaise: 3000 },
      ],
    });

    expect(result).toEqual([
      { userId: 'u1', amountPaise: 4500, percentBps: null },
      { userId: 'u2', amountPaise: 3000, percentBps: null },
      { userId: 'u3', amountPaise: 2500, percentBps: null },
    ]);
  });

  it('throws INVALID_SPLIT_TOTAL for sums of 9999 and 10001', () => {
    const under = expectSettlementError(
      () =>
        computeSplits({
          amountPaise: 10000,
          paidBy: 'u1',
          splitType: 'exact',
          splits: [
            { userId: 'u1', amountPaise: 5000 },
            { userId: 'u2', amountPaise: 4999 },
          ],
        }),
      'INVALID_SPLIT_TOTAL'
    );
    expect(under.details).toEqual({ expectedPaise: 10000, actualPaise: 9999 });

    const over = expectSettlementError(
      () =>
        computeSplits({
          amountPaise: 10000,
          paidBy: 'u1',
          splitType: 'exact',
          splits: [
            { userId: 'u1', amountPaise: 5000 },
            { userId: 'u2', amountPaise: 5001 },
          ],
        }),
      'INVALID_SPLIT_TOTAL'
    );
    expect(over.details).toEqual({ expectedPaise: 10000, actualPaise: 10001 });
  });

  it('rejects stray percentBps in exact mode', () => {
    expectSettlementError(
      () =>
        computeSplits({
          amountPaise: 10000,
          paidBy: 'u1',
          splitType: 'exact',
          splits: [
            { userId: 'u1', amountPaise: 5000, percentBps: 5000 },
            { userId: 'u2', amountPaise: 5000 },
          ],
        }),
      'VALIDATION_ERROR'
    );
  });
});

describe('computeSplits — percent mode (largest remainder)', () => {
  it('computes exact 3333 / 3333 / 3334 shares on 10000 and 1000 paise', () => {
    const onTenThousand = computeSplits({
      amountPaise: 10000,
      paidBy: 'u1',
      splitType: 'percent',
      splits: [
        { userId: 'u1', percentBps: 3333 },
        { userId: 'u2', percentBps: 3333 },
        { userId: 'u3', percentBps: 3334 },
      ],
    });
    expect(onTenThousand).toEqual([
      { userId: 'u1', amountPaise: 3333, percentBps: 3333 },
      { userId: 'u2', amountPaise: 3333, percentBps: 3333 },
      { userId: 'u3', amountPaise: 3334, percentBps: 3334 },
    ]);

    const onOneThousand = computeSplits({
      amountPaise: 1000,
      paidBy: 'u1',
      splitType: 'percent',
      splits: [
        { userId: 'u1', percentBps: 3333 },
        { userId: 'u2', percentBps: 3333 },
        { userId: 'u3', percentBps: 3334 },
      ],
    });
    expect(onOneThousand).toEqual([
      { userId: 'u1', amountPaise: 333, percentBps: 3333 },
      { userId: 'u2', amountPaise: 333, percentBps: 3333 },
      { userId: 'u3', amountPaise: 334, percentBps: 3334 },
    ]);
  });

  it('breaks equal remainder ties deterministically by userId ASC', () => {
    // 1005 * 3000 % 10000 = 5000 for both "b" and "z"; 1 leftover paisa must go to "b".
    const result = computeSplits({
      amountPaise: 1005,
      paidBy: 'a',
      splitType: 'percent',
      splits: [
        { userId: 'z', percentBps: 3000 },
        { userId: 'a', percentBps: 4000 },
        { userId: 'b', percentBps: 3000 },
      ],
    });

    expect(result).toEqual([
      { userId: 'a', amountPaise: 402, percentBps: 4000 },
      { userId: 'b', amountPaise: 302, percentBps: 3000 },
      { userId: 'z', amountPaise: 301, percentBps: 3000 },
    ]);
  });

  it('uses BigInt math accurately at MAX_AMOUNT_PAISE where JS numbers overflow', () => {
    const result = computeSplits({
      amountPaise: MAX_AMOUNT_PAISE,
      paidBy: 'u1',
      splitType: 'percent',
      splits: [
        { userId: 'u1', percentBps: 9999 },
        { userId: 'u2', percentBps: 1 },
      ],
    });

    expect(result).toEqual([
      { userId: 'u1', amountPaise: 999_899_999_999, percentBps: 9999 },
      { userId: 'u2', amountPaise: 100_000_000, percentBps: 1 },
    ]);
  });

  it('rejects bad bps totals, zero-paise shares, stray amountPaise, and float bps', () => {
    expectSettlementError(
      () =>
        computeSplits({
          amountPaise: 1000,
          paidBy: 'u1',
          splitType: 'percent',
          splits: [
            { userId: 'u1', percentBps: 5000 },
            { userId: 'u2', percentBps: 4999 },
          ],
        }),
      'VALIDATION_ERROR'
    );

    expectSettlementError(
      () =>
        computeSplits({
          amountPaise: 10,
          paidBy: 'u1',
          splitType: 'percent',
          splits: [
            { userId: 'u1', percentBps: 9900 },
            { userId: 'u2', percentBps: 100 },
          ],
        }),
      'VALIDATION_ERROR'
    );

    expectSettlementError(
      () =>
        computeSplits({
          amountPaise: 1000,
          paidBy: 'u1',
          splitType: 'percent',
          splits: [
            { userId: 'u1', percentBps: 5000, amountPaise: 500 },
            { userId: 'u2', percentBps: 5000 },
          ],
        }),
      'VALIDATION_ERROR'
    );

    expectSettlementError(
      () =>
        computeSplits({
          amountPaise: 1000,
          paidBy: 'u1',
          splitType: 'percent',
          splits: [
            { userId: 'u1', percentBps: 33.33 },
            { userId: 'u2', percentBps: 66.67 },
          ],
        }),
      'VALIDATION_ERROR'
    );
  });
});

describe('input validation', () => {
  it('rejects negative, zero, float, NaN, Infinity, and over-limit amounts', () => {
    const invalidAmounts = [-500, 0, 100.5, Number.NaN, Number.POSITIVE_INFINITY, MAX_AMOUNT_PAISE + 1];

    for (const amountPaise of invalidAmounts) {
      expectSettlementError(
        () =>
          computeSplits({
            amountPaise,
            paidBy: 'u1',
            splitType: 'equal',
            splits: [{ userId: 'u1' }],
          }),
        'VALIDATION_ERROR'
      );
    }
  });

  it('rejects duplicate userIds (including after trimming), empty splits, blank paidBy, and unsupported currencies', () => {
    expectSettlementError(
      () =>
        computeSplits({
          amountPaise: 1000,
          paidBy: 'u1',
          splitType: 'equal',
          splits: [{ userId: ' u1 ' }, { userId: 'u1' }],
        }),
      'VALIDATION_ERROR'
    );

    expectSettlementError(
      () =>
        computeSplits({
          amountPaise: 1000,
          paidBy: 'u1',
          splitType: 'equal',
          splits: [],
        }),
      'VALIDATION_ERROR'
    );

    expectSettlementError(
      () =>
        computeSplits({
          amountPaise: 1000,
          paidBy: '   ',
          splitType: 'equal',
          splits: [{ userId: 'u1' }],
        }),
      'VALIDATION_ERROR'
    );

    expectSettlementError(
      () =>
        computeNetBalances({
          currency: 'JPY',
          expenses: [],
          splits: [],
          settlements: [],
        }),
      'CURRENCY_MISMATCH'
    );

    expectSettlementError(
      () =>
        computeNetBalances({
          currency: 'inr',
          expenses: [],
          splits: [],
          settlements: [],
        }),
      'CURRENCY_MISMATCH'
    );
  });
});

describe('computeNetBalances', () => {
  it('includes only active non-deleted expenses/settlements and keeps 0-balance members', () => {
    const expenses: LedgerExpense[] = [
      { id: 'e1', paidBy: 'aarav', amountPaise: 10000, currency: 'INR', status: 'active', deletedAt: null },
      { id: 'e2', paidBy: 'diya', amountPaise: 5000, currency: 'INR', status: 'reversed', deletedAt: '2026-12-01T00:00:00Z' },
      { id: 'e3', paidBy: 'kabir', amountPaise: 4000, currency: 'INR', status: 'active', deletedAt: '2026-12-02T00:00:00Z' },
    ];
    const splits: LedgerSplit[] = [
      { expenseId: 'e1', userId: 'aarav', amountPaise: 3334 },
      { expenseId: 'e1', userId: 'diya', amountPaise: 3333 },
      { expenseId: 'e1', userId: 'kabir', amountPaise: 3333 },
      { expenseId: 'e2', userId: 'aarav', amountPaise: 5000 },
      { expenseId: 'e3', userId: 'diya', amountPaise: 4000 },
    ];
    const settlements: LedgerSettlement[] = [
      { id: 's1', fromUserId: 'diya', toUserId: 'aarav', amountPaise: 1000, currency: 'INR', status: 'active' },
      { id: 's2', fromUserId: 'kabir', toUserId: 'aarav', amountPaise: 2000, currency: 'INR', status: 'reversed' },
    ];

    const balances = computeNetBalances({
      currency: 'INR',
      expenses,
      splits,
      settlements,
      memberIds: ['aarav', 'diya', 'kabir', 'meera'],
    });

    expect(balances).toEqual([
      { userId: 'aarav', netBalancePaise: 5666 },
      { userId: 'diya', netBalancePaise: -2333 },
      { userId: 'kabir', netBalancePaise: -3333 },
      { userId: 'meera', netBalancePaise: 0 },
    ]);
    expect(balances.reduce((acc, b) => acc + b.netBalancePaise, 0)).toBe(0);
  });

  it('rejects currency mismatches, duplicate IDs, duplicate splits with separator chars, bad split totals, and self-settlements', () => {
    expectSettlementError(
      () =>
        computeNetBalances({
          currency: 'INR',
          expenses: [
            { id: 'e1', paidBy: 'u1', amountPaise: 1000, currency: 'USD', status: 'active', deletedAt: null },
          ],
          splits: [{ expenseId: 'e1', userId: 'u2', amountPaise: 1000 }],
          settlements: [],
        }),
      'CURRENCY_MISMATCH'
    );

    expectSettlementError(
      () =>
        computeNetBalances({
          currency: 'INR',
          expenses: [
            { id: 'e1', paidBy: 'u1', amountPaise: 1000, currency: 'INR', status: 'active', deletedAt: null },
            { id: 'e1', paidBy: 'u2', amountPaise: 1000, currency: 'INR', status: 'active', deletedAt: null },
          ],
          splits: [],
          settlements: [],
        }),
      'VALIDATION_ERROR'
    );

    expectSettlementError(
      () =>
        computeNetBalances({
          currency: 'INR',
          expenses: [],
          splits: [
            { expenseId: 'e|1', userId: 'u1', amountPaise: 500 },
            { expenseId: 'e|1', userId: 'u1', amountPaise: 500 },
          ],
          settlements: [],
        }),
      'VALIDATION_ERROR'
    );

    // Distinct IDs containing "|" must not falsely collide.
    const noCollision = computeNetBalances({
      currency: 'INR',
      expenses: [
        { id: 'e|1', paidBy: 'u1', amountPaise: 500, currency: 'INR', status: 'active', deletedAt: null },
        { id: 'e', paidBy: 'u1', amountPaise: 500, currency: 'INR', status: 'active', deletedAt: null },
      ],
      splits: [
        { expenseId: 'e|1', userId: 'u2', amountPaise: 500 },
        { expenseId: 'e', userId: '1|u2', amountPaise: 500 },
      ],
      settlements: [],
    });
    expect(noCollision).toEqual([
      { userId: '1|u2', netBalancePaise: -500 },
      { userId: 'u1', netBalancePaise: 1000 },
      { userId: 'u2', netBalancePaise: -500 },
    ]);

    expectSettlementError(
      () =>
        computeNetBalances({
          currency: 'INR',
          expenses: [
            { id: 'e1', paidBy: 'u1', amountPaise: 1000, currency: 'INR', status: 'active', deletedAt: null },
          ],
          splits: [{ expenseId: 'e1', userId: 'u2', amountPaise: 999 }],
          settlements: [],
        }),
      'INVALID_SPLIT_TOTAL'
    );

    expectSettlementError(
      () =>
        computeNetBalances({
          currency: 'INR',
          expenses: [],
          splits: [],
          settlements: [
            { id: 's1', fromUserId: 'u1', toUserId: 'u1', amountPaise: 500, currency: 'INR', status: 'active' },
          ],
        }),
      'VALIDATION_ERROR'
    );
  });

  it('computes multiple MAX_AMOUNT_PAISE expenses accurately via BigInt', () => {
    const balances = computeNetBalances({
      currency: 'INR',
      expenses: [
        { id: 'e1', paidBy: 'u1', amountPaise: MAX_AMOUNT_PAISE, currency: 'INR', status: 'active', deletedAt: null },
        { id: 'e2', paidBy: 'u1', amountPaise: MAX_AMOUNT_PAISE, currency: 'INR', status: 'active', deletedAt: null },
      ],
      splits: [
        { expenseId: 'e1', userId: 'u2', amountPaise: MAX_AMOUNT_PAISE },
        { expenseId: 'e2', userId: 'u3', amountPaise: MAX_AMOUNT_PAISE },
      ],
      settlements: [],
    });

    expect(balances).toEqual([
      { userId: 'u1', netBalancePaise: MAX_AMOUNT_PAISE * 2 },
      { userId: 'u2', netBalancePaise: -MAX_AMOUNT_PAISE },
      { userId: 'u3', netBalancePaise: -MAX_AMOUNT_PAISE },
    ]);
  });
});

describe('debt simplification — circular, optimal vs greedy, fallback & perf', () => {
  it('simplifies circular debt A->B->C->A (Rs 100 each) to 0 transfers in both modes', () => {
    const balances = computeNetBalances({
      currency: 'INR',
      expenses: [
        { id: 'e1', paidBy: 'A', amountPaise: 10000, currency: 'INR', status: 'active', deletedAt: null },
        { id: 'e2', paidBy: 'B', amountPaise: 10000, currency: 'INR', status: 'active', deletedAt: null },
        { id: 'e3', paidBy: 'C', amountPaise: 10000, currency: 'INR', status: 'active', deletedAt: null },
      ],
      splits: [
        { expenseId: 'e1', userId: 'B', amountPaise: 10000 },
        { expenseId: 'e2', userId: 'C', amountPaise: 10000 },
        { expenseId: 'e3', userId: 'A', amountPaise: 10000 },
      ],
      settlements: [],
    });

    expect(balances).toEqual([
      { userId: 'A', netBalancePaise: 0 },
      { userId: 'B', netBalancePaise: 0 },
      { userId: 'C', netBalancePaise: 0 },
    ]);
    expect(simplifyDebtsGreedy(balances)).toEqual([]);
    expect(simplifyDebtsOptimal(balances)).toEqual({
      mode: 'optimal',
      transfers: [],
      fellBackToGreedy: false,
      nonZeroParticipants: 0,
    });
  });

  it('proves OPTIMAL_DEMO_PRESET yields 5 greedy transfers vs 4 optimal transfers', () => {
    const balances: UserBalance[] = OPTIMAL_DEMO_PRESET.map((member) => ({
      userId: member.userId,
      netBalancePaise: member.netBalancePaise,
    }));

    const greedy = simplifyDebtsGreedy(balances);
    const optimal = simplifyDebtsOptimal(balances);

    expect(greedy).toHaveLength(5);
    expect(optimal.mode).toBe('optimal');
    expect(optimal.fellBackToGreedy).toBe(false);
    expect(optimal.nonZeroParticipants).toBe(6);
    expect(optimal.transfers).toHaveLength(4);

    assertTransfersSettleBalances(balances, greedy);
    assertTransfersSettleBalances(balances, optimal.transfers);
  });

  it('pre-reduces 16 exact opposite pairs into 8 transfers without hitting fallback', () => {
    const balances: UserBalance[] = [];
    for (let i = 1; i <= 8; i += 1) {
      const amount = i * 1000;
      balances.push({ userId: `d${String(i).padStart(2, '0')}`, netBalancePaise: -amount });
      balances.push({ userId: `c${String(i).padStart(2, '0')}`, netBalancePaise: amount });
    }

    const result = simplifyDebtsOptimal(balances);
    expect(result.nonZeroParticipants).toBe(16);
    expect(result.fellBackToGreedy).toBe(false);
    expect(result.transfers).toHaveLength(8);
    assertTransfersSettleBalances(balances, result.transfers);
  });

  it('falls back to greedy when more than 14 non-zero participants have no exact pairs', () => {
    const values = [
      -101, -103, -107, -109, -113, -127, -131, -137, -62,
      151, 157, 163, 167, 173, 179,
    ];
    expect(values.length).toBe(OPTIMAL_MAX_PARTICIPANTS + 1);

    const balances: UserBalance[] = values.map((netBalancePaise, index) => ({
      userId: `p${String(index + 1).padStart(2, '0')}`,
      netBalancePaise,
    }));

    const result = simplifyDebtsOptimal(balances);
    expect(result.mode).toBe('optimal');
    expect(result.nonZeroParticipants).toBe(15);
    expect(result.fellBackToGreedy).toBe(true);
    assertTransfersSettleBalances(balances, result.transfers);
  });

  it('completes 14 unpaired users in optimal mode and 1,000 users in greedy under 200ms', () => {
    const fourteenValues = [
      -101, -103, -107, -109, -113, -127, -131, -169,
      149, 151, 157, 163, 167, 173,
    ];
    const fourteenBalances: UserBalance[] = fourteenValues.map((netBalancePaise, index) => ({
      userId: `o${String(index + 1).padStart(2, '0')}`,
      netBalancePaise,
    }));

    const optStart = performance.now();
    const optResult = simplifyDebtsOptimal(fourteenBalances);
    const optDurationMs = performance.now() - optStart;

    expect(optResult.fellBackToGreedy).toBe(false);
    expect(optDurationMs).toBeLessThan(200);
    assertTransfersSettleBalances(fourteenBalances, optResult.transfers);

    const thousandBalances: UserBalance[] = [];
    let runningSum = 0;
    for (let i = 0; i < 999; i += 1) {
      const value = i % 2 === 0 ? -(i + 10) : i + 17;
      runningSum += value;
      thousandBalances.push({
        userId: `m${String(i).padStart(4, '0')}`,
        netBalancePaise: value,
      });
    }
    thousandBalances.push({ userId: 'm0999', netBalancePaise: -runningSum });

    const greedyStart = performance.now();
    const greedyResult = simplifyDebtsGreedy(thousandBalances);
    const greedyDurationMs = performance.now() - greedyStart;

    expect(greedyDurationMs).toBeLessThan(200);
    assertTransfersSettleBalances(thousandBalances, greedyResult);
  });

  it('rejects non-zero balance sums cleanly', () => {
    expectSettlementError(
      () =>
        simplifyDebtsGreedy([
          { userId: 'u1', netBalancePaise: 500 },
          { userId: 'u2', netBalancePaise: -499 },
        ]),
      'INVALID_BALANCE_SUM'
    );

    expectSettlementError(
      () =>
        simplifyDebtsOptimal([
          { userId: 'u1', netBalancePaise: 500 },
          { userId: 'u2', netBalancePaise: -499 },
        ]),
      'INVALID_BALANCE_SUM'
    );
  });
});

describe('buildUpiUri', () => {
  it('formats integer paise accurately and encodes spaces as %20', () => {
    expect(
      buildUpiUri({
        upiId: '  aarav.sharma@okhdfcbank  ',
        displayName: 'Aarav   Sharma',
        amountPaise: 1005,
        currency: 'INR',
        note: 'Dinner at Hauz Khas',
      })
    ).toBe(
      'upi://pay?pa=aarav.sharma%40okhdfcbank&pn=Aarav%20Sharma&am=10.05&cu=INR&tn=Dinner%20at%20Hauz%20Khas'
    );

    expect(
      buildUpiUri({
        upiId: 'diya@ybl',
        displayName: 'Diya',
        amountPaise: 100,
        currency: 'INR',
      })
    ).toBe('upi://pay?pa=diya%40ybl&pn=Diya&am=1.00&cu=INR');
  });

  it('strips control characters, caps text at 50 chars, and defaults empty displayName to Member', () => {
    const uri = buildUpiUri({
      upiId: 'kabir_1@oksbi',
      displayName: '\u0000  \n\t  ',
      amountPaise: 25050,
      currency: 'INR',
      note: `Trip\u0007\u001f${'A'.repeat(60)}`,
    });

    expect(uri).not.toBeNull();
    expect(uri).toContain('pn=Member&am=250.50&cu=INR');
    expect(uri).not.toContain('+');
    expect(uri).toContain(`&tn=Trip%20${'A'.repeat(45)}`);
  });

  it('returns null for non-INR currencies, missing upiId, or malformed upiId', () => {
    expect(
      buildUpiUri({ upiId: 'aarav@oksbi', displayName: 'Aarav', amountPaise: 500, currency: 'USD' })
    ).toBeNull();
    expect(
      buildUpiUri({ upiId: null, displayName: 'Aarav', amountPaise: 500, currency: 'INR' })
    ).toBeNull();
    expect(
      buildUpiUri({ upiId: 'invalid-upi', displayName: 'Aarav', amountPaise: 500, currency: 'INR' })
    ).toBeNull();
    expect(
      buildUpiUri({ upiId: 'a@b', displayName: 'Aarav', amountPaise: 500, currency: 'INR' })
    ).toBeNull();
  });
});

describe('determinism and conservation invariants (fixed seed)', () => {
  it('preserves exact conservation across randomized splits and settlements', () => {
    const nextRand = mulberry32(20261231);

    for (let trial = 0; trial < 40; trial += 1) {
      const count = 2 + Math.floor(nextRand() * 7);
      const amountPaise = count + Math.floor(nextRand() * 500_000);
      const ids = Array.from({ length: count }, (_, idx) => `u${idx}`);

      const equalSplits = computeSplits({
        amountPaise,
        paidBy: ids[0]!,
        splitType: 'equal',
        splits: shuffleWithSeed(
          ids.map((userId) => ({ userId })),
          trial + 100
        ),
      });
      expect(equalSplits.reduce((acc, s) => acc + s.amountPaise, 0)).toBe(amountPaise);

      const baseBps = Math.floor(10_000 / count);
      const remBps = 10_000 - baseBps * count;
      const percentSplits = computeSplits({
        amountPaise: Math.max(amountPaise, 10_000),
        paidBy: ids[0]!,
        splitType: 'percent',
        splits: shuffleWithSeed(
          ids.map((userId, idx) => ({
            userId,
            percentBps: idx < remBps ? baseBps + 1 : baseBps,
          })),
          trial + 200
        ),
      });
      expect(percentSplits.reduce((acc, s) => acc + s.amountPaise, 0)).toBe(
        Math.max(amountPaise, 10_000)
      );

      const rawValues: number[] = [];
      let sum = 0;
      for (let i = 0; i < count - 1; i += 1) {
        const val = Math.floor(nextRand() * 20_000) - 10_000;
        rawValues.push(val);
        sum += val;
      }
      rawValues.push(-sum);

      const balances: UserBalance[] = ids.map((userId, idx) => ({
        userId,
        netBalancePaise: rawValues[idx]!,
      }));

      const greedy = simplifyDebtsGreedy(balances);
      const optimal = simplifyDebtsOptimal(balances);

      expect(optimal.fellBackToGreedy).toBe(false);
      expect(optimal.transfers.length).toBeLessThanOrEqual(greedy.length);
      assertTransfersSettleBalances(balances, greedy);
      assertTransfersSettleBalances(balances, optimal.transfers);

      const reshuffled = shuffleWithSeed(balances, trial + 300);
      expect(simplifyDebtsGreedy(reshuffled)).toEqual(greedy);
      expect(simplifyDebtsOptimal(reshuffled)).toEqual(optimal);
    }
  });
});