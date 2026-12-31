import type { NextResponse } from 'next/server';

import {
  MAX_AMOUNT_PAISE,
  SettlementError,
  computeNetBalances,
  type LedgerExpense,
  type LedgerSettlement,
  type LedgerSplit,
  type UserBalance,
} from '../settlement';
import type { ServerSupabaseClient } from '../supabase/server';
import {
  SUPPORTED_CURRENCIES,
  apiError,
  isSafePaiseInteger,
  isUuid,
  mapPgError,
  type SupportedCurrency,
} from './response';

export interface GroupSummary {
  id: string;
  name: string;
  currency: SupportedCurrency;
  created_by: string;
  created_at: string;
}

export interface GroupMemberProfile {
  user_id: string;
  display_name: string;
  upi_id: string | null;
  role: 'admin' | 'member';
  joined_at: string;
}

export interface LoadedGroupLedger {
  group: GroupSummary;
  members: GroupMemberProfile[];
  balances: UserBalance[];
}

export type LedgerLoadResult =
  | { ok: true; data: LoadedGroupLedger }
  | { ok: false; response: NextResponse };

interface PgLikeError {
  code?: string;
  message?: string;
}

const PAGE_SIZE = 1000;
// Scale path (v1 -> v2): groups approaching tens of thousands of rows should move to
// atomic materialized balance snapshots + Redis read-through cache invalidated on writes.
const MAX_LEDGER_ROWS = 50_000;
const MAX_SNAPSHOT_ATTEMPTS = 2;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSupportedCurrency(value: string): value is SupportedCurrency {
  return (SUPPORTED_CURRENCIES as readonly string[]).includes(value);
}

function isValidLedgerAmount(value: unknown): value is number {
  return isSafePaiseInteger(value) && value <= MAX_AMOUNT_PAISE;
}

function toSafeDetails(value: unknown): Record<string, unknown> | undefined {
  if (!isPlainRecord(value)) {
    return undefined;
  }
  return value;
}

function parseGroupSummary(raw: unknown): GroupSummary | null {
  if (!isPlainRecord(raw)) {
    return null;
  }

  const {
    id,
    name,
    currency,
    created_by: createdBy,
    created_at: createdAt,
  } = raw;

  if (
    !isUuid(id) ||
    typeof name !== 'string' ||
    typeof currency !== 'string' ||
    !isUuid(createdBy) ||
    typeof createdAt !== 'string'
  ) {
    return null;
  }

  const trimmedCurrency = currency.trim();
  if (!isSupportedCurrency(trimmedCurrency)) {
    return null;
  }

  return {
    id: id.toLowerCase(),
    name,
    currency: trimmedCurrency,
    created_by: createdBy.toLowerCase(),
    created_at: createdAt,
  };
}

function parseMemberProfiles(raw: unknown): GroupMemberProfile[] | null {
  if (!Array.isArray(raw)) {
    return null;
  }

  const members: GroupMemberProfile[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item)) {
      return null;
    }

    const {
      user_id: userId,
      display_name: displayName,
      upi_id: upiId,
      role,
      joined_at: joinedAt,
    } = item;

    if (
      !isUuid(userId) ||
      typeof displayName !== 'string' ||
      (upiId !== null && typeof upiId !== 'string') ||
      (role !== 'admin' && role !== 'member') ||
      typeof joinedAt !== 'string'
    ) {
      return null;
    }

    members.push({
      user_id: userId.toLowerCase(),
      display_name: displayName,
      upi_id: upiId,
      role,
      joined_at: joinedAt,
    });
  }

  return members;
}

function parseLedgerExpenses(rows: readonly unknown[]): LedgerExpense[] | null {
  const expenses: LedgerExpense[] = [];
  for (const row of rows) {
    if (!isPlainRecord(row)) {
      return null;
    }

    const {
      id,
      paid_by: paidBy,
      amount_paise: amountPaise,
      currency,
      status,
      deleted_at: deletedAt,
    } = row;

    if (
      !isUuid(id) ||
      !isUuid(paidBy) ||
      !isValidLedgerAmount(amountPaise) ||
      typeof currency !== 'string' ||
      (status !== 'active' && status !== 'reversed') ||
      (deletedAt !== null && typeof deletedAt !== 'string')
    ) {
      return null;
    }

    expenses.push({
      id: id.toLowerCase(),
      paidBy: paidBy.toLowerCase(),
      amountPaise,
      currency: currency.trim(),
      status,
      deletedAt,
    });
  }

  return expenses;
}

function parseLedgerSplits(rows: readonly unknown[]): LedgerSplit[] | null {
  const splits: LedgerSplit[] = [];
  for (const row of rows) {
    if (!isPlainRecord(row)) {
      return null;
    }

    const {
      expense_id: expenseId,
      user_id: userId,
      amount_paise: amountPaise,
    } = row;

    if (
      !isUuid(expenseId) ||
      !isUuid(userId) ||
      !isValidLedgerAmount(amountPaise)
    ) {
      return null;
    }

    splits.push({
      expenseId: expenseId.toLowerCase(),
      userId: userId.toLowerCase(),
      amountPaise,
    });
  }

  return splits;
}

function parseLedgerSettlements(
  rows: readonly unknown[]
): LedgerSettlement[] | null {
  const settlements: LedgerSettlement[] = [];
  for (const row of rows) {
    if (!isPlainRecord(row)) {
      return null;
    }

    const {
      id,
      from_user_id: fromUserId,
      to_user_id: toUserId,
      amount_paise: amountPaise,
      currency,
      status,
    } = row;

    if (
      !isUuid(id) ||
      !isUuid(fromUserId) ||
      !isUuid(toUserId) ||
      !isValidLedgerAmount(amountPaise) ||
      typeof currency !== 'string' ||
      (status !== 'active' && status !== 'reversed')
    ) {
      return null;
    }

    settlements.push({
      id: id.toLowerCase(),
      fromUserId: fromUserId.toLowerCase(),
      toUserId: toUserId.toLowerCase(),
      amountPaise,
      currency: currency.trim(),
      status,
    });
  }

  return settlements;
}

async function fetchAllRows<T>(
  fetchPage: (
    from: number,
    to: number
  ) => PromiseLike<{ data: readonly T[] | null; error: PgLikeError | null }>
): Promise<{ ok: true; rows: T[] } | { ok: false; response: NextResponse }> {
  const rows: T[] = [];
  let offset = 0;

  // Paginate deterministically with .range() to bypass PostgREST's default 1,000-row cap.
  while (true) {
    const { data, error } = await fetchPage(offset, offset + PAGE_SIZE - 1);
    if (error) {
      return { ok: false, response: mapPgError(error) };
    }

    if (data !== null && !Array.isArray(data)) {
      return {
        ok: false,
        response: apiError(
          500,
          'INTERNAL_ERROR',
          'Unexpected response while loading group ledger data.'
        ),
      };
    }

    const page = data ?? [];
    if (rows.length + page.length > MAX_LEDGER_ROWS) {
      return {
        ok: false,
        response: apiError(
          500,
          'INTERNAL_ERROR',
          'Group ledger exceeds the inline calculation limit.'
        ),
      };
    }

    for (const item of page) {
      rows.push(item);
    }

    if (page.length < PAGE_SIZE) {
      return { ok: true, rows };
    }

    offset += PAGE_SIZE;
  }
}

export function mapSettlementErrorToResponse(
  error: SettlementError
): NextResponse {
  const details = toSafeDetails(error.details);

  switch (error.code) {
    case 'INVALID_SPLIT_TOTAL':
      return apiError(400, 'INVALID_SPLIT_TOTAL', error.message, details);
    case 'VALIDATION_ERROR':
    case 'CURRENCY_MISMATCH':
      return apiError(400, 'VALIDATION_ERROR', error.message, details);
    case 'INVALID_BALANCE_SUM':
      return apiError(
        500,
        'INTERNAL_ERROR',
        'Unable to verify group ledger balances.'
      );
    default:
      return apiError(
        500,
        'INTERNAL_ERROR',
        'Unable to verify group ledger balances.'
      );
  }
}

export async function loadGroupLedgerAndBalances(
  supabase: ServerSupabaseClient,
  groupId: string
): Promise<LedgerLoadResult> {
  const normalizedGroupId = groupId.toLowerCase();

  const [groupResult, profilesResult] = await Promise.all([
    supabase
      .from('groups')
      .select('id, name, currency, created_by, created_at')
      .eq('id', normalizedGroupId)
      .maybeSingle(),
    supabase.rpc('get_group_member_profiles', {
      p_group_id: normalizedGroupId,
    }),
  ]);

  if (groupResult.error) {
    return { ok: false, response: mapPgError(groupResult.error) };
  }

  if (!groupResult.data) {
    return {
      ok: false,
      response: apiError(
        403,
        'FORBIDDEN',
        'You do not have access to this group.'
      ),
    };
  }

  if (profilesResult.error) {
    return { ok: false, response: mapPgError(profilesResult.error) };
  }

  const group = parseGroupSummary(groupResult.data);
  if (!group) {
    return {
      ok: false,
      response: apiError(
        500,
        'INTERNAL_ERROR',
        'Unexpected group configuration.'
      ),
    };
  }

  const members = parseMemberProfiles(profilesResult.data);
  if (!members) {
    return {
      ok: false,
      response: apiError(
        500,
        'INTERNAL_ERROR',
        'Unexpected group member data.'
      ),
    };
  }

  const memberIds = members.map((member) => member.user_id);

  for (let attempt = 1; attempt <= MAX_SNAPSHOT_ATTEMPTS; attempt += 1) {
    const [expensesResult, splitsResult, settlementsResult] = await Promise.all(
      [
        fetchAllRows<unknown>((from, to) =>
          supabase
            .from('expenses')
            .select('id, paid_by, amount_paise, currency, status, deleted_at')
            .eq('group_id', group.id)
            .eq('status', 'active')
            .is('deleted_at', null)
            .order('id', { ascending: true })
            .range(from, to)
        ),
        fetchAllRows<unknown>((from, to) =>
          supabase
            .from('expense_splits')
            .select('expense_id, user_id, amount_paise')
            .eq('group_id', group.id)
            .order('id', { ascending: true })
            .range(from, to)
        ),
        fetchAllRows<unknown>((from, to) =>
          supabase
            .from('settlements')
            .select(
              'id, from_user_id, to_user_id, amount_paise, currency, status'
            )
            .eq('group_id', group.id)
            .eq('status', 'active')
            .order('id', { ascending: true })
            .range(from, to)
        ),
      ]
    );

    if (!expensesResult.ok) {
      return expensesResult;
    }
    if (!splitsResult.ok) {
      return splitsResult;
    }
    if (!settlementsResult.ok) {
      return settlementsResult;
    }

    const expenses = parseLedgerExpenses(expensesResult.rows);
    const splits = parseLedgerSplits(splitsResult.rows);
    const settlements = parseLedgerSettlements(settlementsResult.rows);

    if (!expenses || !splits || !settlements) {
      return {
        ok: false,
        response: apiError(
          500,
          'INTERNAL_ERROR',
          'Unexpected ledger record while calculating balances.'
        ),
      };
    }

    try {
      const balances = computeNetBalances({
        currency: group.currency,
        expenses,
        splits,
        settlements,
        memberIds,
      });

      return {
        ok: true,
        data: { group, members, balances },
      };
    } catch (error) {
      if (
        error instanceof SettlementError &&
        error.code === 'INVALID_SPLIT_TOTAL' &&
        attempt < MAX_SNAPSHOT_ATTEMPTS
      ) {
        // Retry once when a concurrent expense commits between separate expenses and splits reads.
        continue;
      }

      return {
        ok: false,
        response: apiError(
          500,
          'INTERNAL_ERROR',
          'Unable to verify group ledger balances.'
        ),
      };
    }
  }

  return {
    ok: false,
    response: apiError(
      500,
      'INTERNAL_ERROR',
      'Unable to verify group ledger balances.'
    ),
  };
}