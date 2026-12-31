import {
  OPTIMAL_MAX_PARTICIPANTS,
  SettlementError,
  assertSupportedCurrency,
  assertValidAmountPaise,
  assertValidId,
  bigIntToJsonCount,
  bigIntToSafeNumber,
  compareIds,
  type DebtTransfer,
  type DemoPresetMember,
  type LedgerExpense,
  type LedgerSettlement,
  type LedgerSplit,
  type RecordStatus,
  type SimplificationResult,
  type UserBalance,
} from './types';

export interface ComputeNetBalancesInput {
  currency: string;
  expenses: readonly LedgerExpense[];
  splits: readonly LedgerSplit[];
  settlements: readonly LedgerSettlement[];
  memberIds?: readonly string[];
}

interface NonZeroBalance {
  userId: string;
  amount: bigint;
}

interface HeapNode {
  userId: string;
  remaining: bigint;
}

interface StringQueue {
  items: string[];
  head: number;
}

const ZERO = BigInt(0);

// 6-member preset with zero exact opposite pairs: greedy emits 5 transfers, optimal emits 4.
export const OPTIMAL_DEMO_PRESET: readonly DemoPresetMember[] = Object.freeze([
  { userId: 'demo-aarav', displayName: 'Aarav', netBalancePaise: -70000 },
  { userId: 'demo-diya', displayName: 'Diya', netBalancePaise: 40000 },
  { userId: 'demo-kabir', displayName: 'Kabir', netBalancePaise: 30000 },
  { userId: 'demo-meera', displayName: 'Meera', netBalancePaise: -60000 },
  { userId: 'demo-rohan', displayName: 'Rohan', netBalancePaise: -20000 },
  { userId: 'demo-ananya', displayName: 'Ananya', netBalancePaise: 80000 },
]);

function isRecordStatus(value: unknown): value is RecordStatus {
  return value === 'active' || value === 'reversed';
}

function addBalance(map: Map<string, bigint>, userId: string, delta: bigint): void {
  map.set(userId, (map.get(userId) ?? ZERO) + delta);
}

// Length-prefixed key prevents collisions even if IDs contain separator characters.
function buildSplitKey(expenseId: string, userId: string): string {
  return `${expenseId.length}:${expenseId}|${userId}`;
}

function compareHeapNodes(a: HeapNode, b: HeapNode): number {
  if (a.remaining !== b.remaining) {
    return a.remaining > b.remaining ? -1 : 1;
  }
  return compareIds(a.userId, b.userId);
}

class MaxHeap<T> {
  private readonly items: T[] = [];

  constructor(private readonly compare: (a: T, b: T) => number) {}

  get size(): number {
    return this.items.length;
  }

  push(value: T): void {
    this.items.push(value);
    this.siftUp(this.items.length - 1);
  }

  pop(): T | undefined {
    const length = this.items.length;
    if (length === 0) {
      return undefined;
    }
    const top = this.items[0];
    const last = this.items.pop();
    if (length > 1 && last !== undefined) {
      this.items[0] = last;
      this.siftDown(0);
    }
    return top;
  }

  private siftUp(index: number): void {
    let cur = index;
    while (cur > 0) {
      const parent = (cur - 1) >> 1;
      const curItem = this.items[cur];
      const parentItem = this.items[parent];
      if (
        curItem === undefined ||
        parentItem === undefined ||
        this.compare(curItem, parentItem) >= 0
      ) {
        break;
      }
      this.items[cur] = parentItem;
      this.items[parent] = curItem;
      cur = parent;
    }
  }

  private siftDown(index: number): void {
    let cur = index;
    const length = this.items.length;
    while (true) {
      const left = cur * 2 + 1;
      const right = left + 1;
      let best = cur;

      const bestItem = this.items[best];
      const leftItem = this.items[left];
      if (
        left < length &&
        bestItem !== undefined &&
        leftItem !== undefined &&
        this.compare(leftItem, bestItem) < 0
      ) {
        best = left;
      }

      const updatedBestItem = this.items[best];
      const rightItem = this.items[right];
      if (
        right < length &&
        updatedBestItem !== undefined &&
        rightItem !== undefined &&
        this.compare(rightItem, updatedBestItem) < 0
      ) {
        best = right;
      }

      if (best === cur) {
        break;
      }
      const curItem = this.items[cur];
      const chosenItem = this.items[best];
      if (curItem === undefined || chosenItem === undefined) {
        break;
      }
      this.items[cur] = chosenItem;
      this.items[best] = curItem;
      cur = best;
    }
  }
}

function normalizeAndValidateBalances(
  balances: readonly UserBalance[]
): NonZeroBalance[] {
  if (!Array.isArray(balances)) {
    throw new SettlementError(
      'VALIDATION_ERROR',
      'balances must be an array.',
      {}
    );
  }

  const seenIds = new Set<string>();
  let totalSum = ZERO;
  const nonZero: NonZeroBalance[] = [];

  for (let i = 0; i < balances.length; i += 1) {
    const entry = balances[i];
    if (typeof entry !== 'object' || entry === null) {
      throw new SettlementError(
        'VALIDATION_ERROR',
        `balances[${i}] must be an object.`,
        { index: i }
      );
    }
    const userId = assertValidId(entry.userId, `balances[${i}].userId`);
    if (seenIds.has(userId)) {
      throw new SettlementError(
        'VALIDATION_ERROR',
        `Duplicate userId "${userId}" in balances.`,
        { userId }
      );
    }
    seenIds.add(userId);

    const net = entry.netBalancePaise;
    if (typeof net !== 'number' || !Number.isSafeInteger(net)) {
      throw new SettlementError(
        'VALIDATION_ERROR',
        `netBalancePaise for user "${userId}" must be a safe integer.`,
        { userId }
      );
    }

    const netBig = BigInt(net);
    totalSum += netBig;
    if (netBig !== ZERO) {
      nonZero.push({ userId, amount: netBig });
    }
  }

  if (totalSum !== ZERO) {
    throw new SettlementError(
      'INVALID_BALANCE_SUM',
      `Net balances must sum to 0 paise, but got ${String(bigIntToJsonCount(totalSum))}.`,
      { sumPaise: bigIntToJsonCount(totalSum) }
    );
  }

  return nonZero.sort((a, b) => compareIds(a.userId, b.userId));
}

function settleZeroSumGreedy(entries: readonly NonZeroBalance[]): DebtTransfer[] {
  const debtors = new MaxHeap<HeapNode>(compareHeapNodes);
  const creditors = new MaxHeap<HeapNode>(compareHeapNodes);

  for (const entry of entries) {
    if (entry.amount < ZERO) {
      debtors.push({ userId: entry.userId, remaining: -entry.amount });
    } else if (entry.amount > ZERO) {
      creditors.push({ userId: entry.userId, remaining: entry.amount });
    }
  }

  const transfers: DebtTransfer[] = [];

  while (debtors.size > 0 && creditors.size > 0) {
    const debtor = debtors.pop();
    const creditor = creditors.pop();
    if (debtor === undefined || creditor === undefined) {
      break;
    }

    const transferAmount =
      debtor.remaining <= creditor.remaining ? debtor.remaining : creditor.remaining;
    const amountPaise = bigIntToSafeNumber(transferAmount, 'transferAmountPaise');

    if (amountPaise <= 0 || debtor.userId === creditor.userId) {
      throw new SettlementError(
        'VALIDATION_ERROR',
        'Generated invalid settlement transfer.',
        { fromUserId: debtor.userId, toUserId: creditor.userId, amountPaise }
      );
    }

    transfers.push({
      fromUserId: debtor.userId,
      toUserId: creditor.userId,
      amountPaise,
    });

    const debtorLeft = debtor.remaining - transferAmount;
    const creditorLeft = creditor.remaining - transferAmount;
    if (debtorLeft > ZERO) {
      debtors.push({ userId: debtor.userId, remaining: debtorLeft });
    }
    if (creditorLeft > ZERO) {
      creditors.push({ userId: creditor.userId, remaining: creditorLeft });
    }
  }

  return transfers;
}

function assertValidTransfers(transfers: readonly DebtTransfer[]): void {
  for (let i = 0; i < transfers.length; i += 1) {
    const transfer = transfers[i];
    if (transfer === undefined) {
      continue;
    }
    if (transfer.fromUserId === transfer.toUserId) {
      throw new SettlementError(
        'VALIDATION_ERROR',
        `Self-transfer generated for user "${transfer.fromUserId}".`,
        { index: i, userId: transfer.fromUserId }
      );
    }
    if (!Number.isSafeInteger(transfer.amountPaise) || transfer.amountPaise < 1) {
      throw new SettlementError(
        'VALIDATION_ERROR',
        `Transfer amount at index ${i} must be a positive safe integer.`,
        { index: i, amountPaise: transfer.amountPaise }
      );
    }
  }
}

export function computeNetBalances(input: ComputeNetBalancesInput): UserBalance[] {
  assertSupportedCurrency(input.currency);

  if (
    !Array.isArray(input.expenses) ||
    !Array.isArray(input.splits) ||
    !Array.isArray(input.settlements)
  ) {
    throw new SettlementError(
      'VALIDATION_ERROR',
      'expenses, splits, and settlements must be arrays.',
      {}
    );
  }

  const balances = new Map<string, bigint>();

  if (input.memberIds !== undefined) {
    if (!Array.isArray(input.memberIds)) {
      throw new SettlementError('VALIDATION_ERROR', 'memberIds must be an array.', {});
    }
    const seenMembers = new Set<string>();
    for (let i = 0; i < input.memberIds.length; i += 1) {
      const memberId = assertValidId(input.memberIds[i] as string, `memberIds[${i}]`);
      if (seenMembers.has(memberId)) {
        throw new SettlementError(
          'VALIDATION_ERROR',
          `Duplicate memberId "${memberId}" in memberIds.`,
          { memberId }
        );
      }
      seenMembers.add(memberId);
      balances.set(memberId, ZERO);
    }
  }

  const seenExpenseIds = new Set<string>();
  const activeExpenseMap = new Map<string, { paidBy: string; amount: bigint }>();

  for (let i = 0; i < input.expenses.length; i += 1) {
    const expense = input.expenses[i];
    if (typeof expense !== 'object' || expense === null) {
      throw new SettlementError('VALIDATION_ERROR', `expenses[${i}] must be an object.`, {
        index: i,
      });
    }
    const expenseId = assertValidId(expense.id, `expenses[${i}].id`);
    if (seenExpenseIds.has(expenseId)) {
      throw new SettlementError(
        'VALIDATION_ERROR',
        `Duplicate expense id "${expenseId}".`,
        { expenseId }
      );
    }
    seenExpenseIds.add(expenseId);

    if (!isRecordStatus(expense.status)) {
      throw new SettlementError(
        'VALIDATION_ERROR',
        `Invalid status "${String(expense.status)}" on expense "${expenseId}".`,
        { expenseId, status: expense.status }
      );
    }

    if (expense.status !== 'active' || expense.deletedAt !== null) {
      continue;
    }

    if (expense.currency !== input.currency) {
      throw new SettlementError(
        'CURRENCY_MISMATCH',
        `Expense "${expenseId}" uses currency "${expense.currency}", expected "${input.currency}".`,
        { expenseId, expectedCurrency: input.currency, actualCurrency: expense.currency }
      );
    }

    const paidBy = assertValidId(expense.paidBy, `expenses[${i}].paidBy`);
    const amount = BigInt(
      assertValidAmountPaise(expense.amountPaise, `expenses[${i}].amountPaise`)
    );

    activeExpenseMap.set(expenseId, { paidBy, amount });
    addBalance(balances, paidBy, amount);
  }

  const seenSplitKeys = new Set<string>();
  const splitTotalsByExpense = new Map<string, bigint>();

  for (let i = 0; i < input.splits.length; i += 1) {
    const split = input.splits[i];
    if (typeof split !== 'object' || split === null) {
      throw new SettlementError('VALIDATION_ERROR', `splits[${i}] must be an object.`, {
        index: i,
      });
    }
    const expenseId = assertValidId(split.expenseId, `splits[${i}].expenseId`);
    const userId = assertValidId(split.userId, `splits[${i}].userId`);
    const amount = BigInt(
      assertValidAmountPaise(split.amountPaise, `splits[${i}].amountPaise`)
    );

    const key = buildSplitKey(expenseId, userId);
    if (seenSplitKeys.has(key)) {
      throw new SettlementError(
        'VALIDATION_ERROR',
        `Duplicate split for expense "${expenseId}" and user "${userId}".`,
        { expenseId, userId }
      );
    }
    seenSplitKeys.add(key);

    if (!activeExpenseMap.has(expenseId)) {
      continue;
    }

    addBalance(balances, userId, -amount);
    splitTotalsByExpense.set(
      expenseId,
      (splitTotalsByExpense.get(expenseId) ?? ZERO) + amount
    );
  }

  for (const [expenseId, activeExpense] of activeExpenseMap) {
    const splitTotal = splitTotalsByExpense.get(expenseId) ?? ZERO;
    if (splitTotal !== activeExpense.amount) {
      throw new SettlementError(
        'INVALID_SPLIT_TOTAL',
        `Active expense "${expenseId}" splits total ${String(bigIntToJsonCount(splitTotal))}, expected ${String(bigIntToJsonCount(activeExpense.amount))}.`,
        {
          expenseId,
          expectedPaise: bigIntToJsonCount(activeExpense.amount),
          actualPaise: bigIntToJsonCount(splitTotal),
        }
      );
    }
  }

  const seenSettlementIds = new Set<string>();

  for (let i = 0; i < input.settlements.length; i += 1) {
    const settlement = input.settlements[i];
    if (typeof settlement !== 'object' || settlement === null) {
      throw new SettlementError(
        'VALIDATION_ERROR',
        `settlements[${i}] must be an object.`,
        { index: i }
      );
    }
    const settlementId = assertValidId(settlement.id, `settlements[${i}].id`);
    if (seenSettlementIds.has(settlementId)) {
      throw new SettlementError(
        'VALIDATION_ERROR',
        `Duplicate settlement id "${settlementId}".`,
        { settlementId }
      );
    }
    seenSettlementIds.add(settlementId);

    if (!isRecordStatus(settlement.status)) {
      throw new SettlementError(
        'VALIDATION_ERROR',
        `Invalid status "${String(settlement.status)}" on settlement "${settlementId}".`,
        { settlementId, status: settlement.status }
      );
    }

    if (settlement.status !== 'active') {
      continue;
    }

    if (settlement.currency !== input.currency) {
      throw new SettlementError(
        'CURRENCY_MISMATCH',
        `Settlement "${settlementId}" uses currency "${settlement.currency}", expected "${input.currency}".`,
        {
          settlementId,
          expectedCurrency: input.currency,
          actualCurrency: settlement.currency,
        }
      );
    }

    const fromUserId = assertValidId(
      settlement.fromUserId,
      `settlements[${i}].fromUserId`
    );
    const toUserId = assertValidId(settlement.toUserId, `settlements[${i}].toUserId`);
    if (fromUserId === toUserId) {
      throw new SettlementError(
        'VALIDATION_ERROR',
        `Settlement "${settlementId}" cannot transfer from a user to themselves.`,
        { settlementId, userId: fromUserId }
      );
    }

    const amount = BigInt(
      assertValidAmountPaise(settlement.amountPaise, `settlements[${i}].amountPaise`)
    );

    // Payer reduces debt (+amount); recipient reduces amount owed (-amount).
    addBalance(balances, fromUserId, amount);
    addBalance(balances, toUserId, -amount);
  }

  let totalSum = ZERO;
  const result: UserBalance[] = [];

  for (const [userId, balanceBig] of balances) {
    totalSum += balanceBig;
    result.push({
      userId,
      netBalancePaise: bigIntToSafeNumber(balanceBig, `netBalancePaise(${userId})`),
    });
  }

  if (totalSum !== ZERO) {
    throw new SettlementError(
      'INVALID_BALANCE_SUM',
      `Computed net balances must sum to 0 paise, but got ${String(bigIntToJsonCount(totalSum))}.`,
      { sumPaise: bigIntToJsonCount(totalSum) }
    );
  }

  return result.sort((a, b) => compareIds(a.userId, b.userId));
}

export function simplifyDebtsGreedy(balances: readonly UserBalance[]): DebtTransfer[] {
  const nonZero = normalizeAndValidateBalances(balances);
  const transfers = settleZeroSumGreedy(nonZero);
  assertValidTransfers(transfers);
  return transfers;
}

function enqueueUser(map: Map<bigint, StringQueue>, magnitude: bigint, userId: string): void {
  const queue = map.get(magnitude);
  if (queue === undefined) {
    map.set(magnitude, { items: [userId], head: 0 });
  } else {
    queue.items.push(userId);
  }
}

function dequeueUnpaired(
  map: Map<bigint, StringQueue>,
  magnitude: bigint,
  paired: ReadonlySet<string>
): string | undefined {
  const queue = map.get(magnitude);
  if (queue === undefined) {
    return undefined;
  }
  while (queue.head < queue.items.length) {
    const candidate = queue.items[queue.head];
    queue.head += 1;
    if (candidate !== undefined && !paired.has(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

// Pairing exact opposites (-x, +x) preserves optimality: if x and -x sat in two
// separate zero-sum subsets S1 and S2, regrouping into {x, -x} and (S1 \ {x}) U (S2 \ {-x})
// produces the same subset count while shrinking the DP state space by 4x per pair.
function reduceExactPairs(nonZero: readonly NonZeroBalance[]): {
  pairedTransfers: DebtTransfer[];
  remaining: NonZeroBalance[];
} {
  const debtorQueues = new Map<bigint, StringQueue>();
  const creditorQueues = new Map<bigint, StringQueue>();

  for (const entry of nonZero) {
    if (entry.amount < ZERO) {
      enqueueUser(debtorQueues, -entry.amount, entry.userId);
    } else {
      enqueueUser(creditorQueues, entry.amount, entry.userId);
    }
  }

  const paired = new Set<string>();
  const pairedTransfers: DebtTransfer[] = [];

  for (const entry of nonZero) {
    if (paired.has(entry.userId)) {
      continue;
    }
    if (entry.amount < ZERO) {
      const magnitude = -entry.amount;
      const partner = dequeueUnpaired(creditorQueues, magnitude, paired);
      if (partner !== undefined) {
        paired.add(entry.userId);
        paired.add(partner);
        pairedTransfers.push({
          fromUserId: entry.userId,
          toUserId: partner,
          amountPaise: bigIntToSafeNumber(magnitude, 'transferAmountPaise'),
        });
      }
    } else {
      const magnitude = entry.amount;
      const partner = dequeueUnpaired(debtorQueues, magnitude, paired);
      if (partner !== undefined) {
        paired.add(entry.userId);
        paired.add(partner);
        pairedTransfers.push({
          fromUserId: partner,
          toUserId: entry.userId,
          amountPaise: bigIntToSafeNumber(magnitude, 'transferAmountPaise'),
        });
      }
    }
  }

  const remaining = nonZero.filter((entry) => !paired.has(entry.userId));
  return { pairedTransfers, remaining };
}

// Maximizes zero-sum prefix splits across mask permutations in O(m * 2^m).
// Adding element i to mask\i starts a new zero-sum subset whenever subsetSum[mask] === 0,
// so total minimum transfers across the m remaining users equals m - dp[fullMask].
function solveOptimalSubsets(remaining: readonly NonZeroBalance[]): DebtTransfer[] {
  const m = remaining.length;
  const totalMasks = 1 << m;
  const subsetSum: bigint[] = new Array<bigint>(totalMasks).fill(ZERO);

  for (let mask = 1; mask < totalMasks; mask += 1) {
    const lsb = mask & -mask;
    const bitIndex = 31 - Math.clz32(lsb);
    const prevSum = subsetSum[mask ^ lsb] ?? ZERO;
    const item = remaining[bitIndex];
    subsetSum[mask] = prevSum + (item !== undefined ? item.amount : ZERO);
  }

  const dp = new Int8Array(totalMasks);
  const prevBit = new Int8Array(totalMasks);
  prevBit.fill(-1);

  for (let mask = 1; mask < totalMasks; mask += 1) {
    let bestPrev = -1;
    let bestBit = -1;
    let tmp = mask;

    while (tmp !== 0) {
      const lsb = tmp & -tmp;
      const bitIndex = 31 - Math.clz32(lsb);
      const candidate = dp[mask ^ lsb];
      if (candidate !== undefined && candidate > bestPrev) {
        bestPrev = candidate;
        bestBit = bitIndex;
      }
      tmp ^= lsb;
    }

    dp[mask] = bestPrev + (subsetSum[mask] === ZERO ? 1 : 0);
    prevBit[mask] = bestBit;
  }

  const order: number[] = [];
  let cursor = totalMasks - 1;
  while (cursor !== 0) {
    const bitIndex = prevBit[cursor];
    if (bitIndex === undefined || bitIndex < 0) {
      throw new SettlementError(
        'VALIDATION_ERROR',
        'Failed to reconstruct optimal settlement partition.',
        {}
      );
    }
    order.push(bitIndex);
    cursor ^= 1 << bitIndex;
  }
  order.reverse();

  const transfers: DebtTransfer[] = [];
  let prefixSum = ZERO;
  let group: NonZeroBalance[] = [];

  for (const index of order) {
    const member = remaining[index];
    if (member === undefined) {
      continue;
    }
    group.push(member);
    prefixSum += member.amount;

    if (prefixSum === ZERO) {
      transfers.push(...settleZeroSumGreedy(group));
      group = [];
    }
  }

  return transfers;
}

export function simplifyDebtsOptimal(
  balances: readonly UserBalance[]
): SimplificationResult {
  const nonZero = normalizeAndValidateBalances(balances);
  const nonZeroParticipants = nonZero.length;

  if (nonZeroParticipants === 0) {
    return {
      mode: 'optimal',
      transfers: [],
      fellBackToGreedy: false,
      nonZeroParticipants: 0,
    };
  }

  const { pairedTransfers, remaining } = reduceExactPairs(nonZero);

  if (remaining.length === 0) {
    assertValidTransfers(pairedTransfers);
    return {
      mode: 'optimal',
      transfers: pairedTransfers,
      fellBackToGreedy: false,
      nonZeroParticipants,
    };
  }

  // Exact zero-sum set partitioning is NP-hard; bound exponential DP strictly to 14 unpaired users.
  if (remaining.length > OPTIMAL_MAX_PARTICIPANTS) {
    const fallbackTransfers = [...pairedTransfers, ...settleZeroSumGreedy(remaining)];
    assertValidTransfers(fallbackTransfers);
    return {
      mode: 'optimal',
      transfers: fallbackTransfers,
      fellBackToGreedy: true,
      nonZeroParticipants,
    };
  }

  const optimalTransfers = [...pairedTransfers, ...solveOptimalSubsets(remaining)];
  assertValidTransfers(optimalTransfers);

  return {
    mode: 'optimal',
    transfers: optimalTransfers,
    fellBackToGreedy: false,
    nonZeroParticipants,
  };
}