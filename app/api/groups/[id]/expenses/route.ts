import type { NextRequest } from 'next/server';
import { z } from 'zod';

import {
  assertSameOrigin,
  requireGroupMember,
  requireUser,
  requireVerifiedUser,
} from '../../../../../lib/api/auth';
import { mapSettlementErrorToResponse } from '../../../../../lib/api/ledger';
import {
  SUPPORTED_CURRENCIES,
  apiError,
  apiOk,
  decodeTimelineCursor,
  encodeTimelineCursor,
  isSafePaiseInteger,
  isUuid,
  mapPgError,
  parseIdempotencyKey,
  parseRpcEnvelope,
  parseUuidParam,
  readJsonBody,
  type TimelineCursor,
} from '../../../../../lib/api/response';
import {
  MAX_AMOUNT_PAISE,
  MAX_PERCENT_BPS,
  SettlementError,
  computeSplits,
  type SplitInputItem,
} from '../../../../../lib/settlement';

interface RouteContext {
  params: Promise<{ id: string }>;
}

type ExpenseStatus = 'active' | 'reversed';
type SplitType = 'equal' | 'exact' | 'percent';

interface ExpenseRow {
  id: string;
  group_id: string;
  paid_by: string;
  description: string;
  amount_paise: number;
  currency: string;
  split_type: SplitType;
  status: ExpenseStatus;
  reversal_of_id: string | null;
  created_by: string;
  created_at: string;
  deleted_at: string | null;
  reversed_by: string | null;
  reversed_at: string | null;
}

interface SplitRow {
  id: string;
  expense_id: string;
  user_id: string;
  amount_paise: number;
  percent_bps: number | null;
}

interface EnrichedSplitRow extends SplitRow {
  display_name: string;
}

type RpcSplitPayload = {
  user_id: string;
  amount_paise?: number;
  percent_bps?: number;
};

const DEFAULT_PAGE_LIMIT = 25;
const MAX_PAGE_LIMIT = 100;
const MAX_SPLIT_ITEMS = 500;
const DIGITS_ONLY_REGEX = /^\d+$/;
const UNKNOWN_MEMBER_LABEL = 'Unknown Member';

const uuidSchema = z
  .string()
  .refine((value) => isUuid(value), 'Must be a valid UUID.');

const paiseAmountSchema = z
  .number()
  .refine(
    (value) => isSafePaiseInteger(value) && value <= MAX_AMOUNT_PAISE,
    `Amount must be a safe integer between 1 and ${MAX_AMOUNT_PAISE}.`
  );

const percentBpsSchema = z
  .number()
  .refine(
    (value) =>
      Number.isSafeInteger(value) && value >= 1 && value <= MAX_PERCENT_BPS,
    `percent_bps must be an integer between 1 and ${MAX_PERCENT_BPS}.`
  );

const createExpenseSchema = z
  .object({
    description: z.string().trim().min(1).max(120),
    paid_by: uuidSchema,
    amount_paise: paiseAmountSchema,
    currency: z.enum(SUPPORTED_CURRENCIES),
    split_type: z.enum(['equal', 'exact', 'percent']),
    splits: z
      .array(
        z
          .object({
            user_id: uuidSchema,
            amount_paise: paiseAmountSchema.optional(),
            percent_bps: percentBpsSchema.optional(),
          })
          .strict()
      )
      .min(1)
      .max(MAX_SPLIT_ITEMS),
  })
  .strict();

function readSingleQueryParam(
  searchParams: URLSearchParams,
  key: string
): { ok: true; value: string | null } | { ok: false; message: string } {
  const values = searchParams.getAll(key);
  if (values.length === 0) {
    return { ok: true, value: null };
  }
  if (values.length > 1) {
    return {
      ok: false,
      message: `Query parameter "${key}" must appear only once.`,
    };
  }
  return { ok: true, value: values[0] ?? null };
}

function parseQueryParams(searchParams: URLSearchParams):
  | {
      ok: true;
      limit: number;
      status: ExpenseStatus | null;
      cursor: TimelineCursor | null;
    }
  | { ok: false; response: Response } {
  const rawLimitResult = readSingleQueryParam(searchParams, 'limit');
  if (!rawLimitResult.ok) {
    return {
      ok: false,
      response: apiError(400, 'VALIDATION_ERROR', rawLimitResult.message),
    };
  }

  let limit = DEFAULT_PAGE_LIMIT;
  if (rawLimitResult.value !== null) {
    const rawLimit = rawLimitResult.value;
    if (!DIGITS_ONLY_REGEX.test(rawLimit)) {
      return {
        ok: false,
        response: apiError(
          400,
          'VALIDATION_ERROR',
          `Query parameter "limit" must be an integer between 1 and ${MAX_PAGE_LIMIT}.`
        ),
      };
    }

    const parsedLimit = Number(rawLimit);
    if (
      !Number.isSafeInteger(parsedLimit) ||
      parsedLimit < 1 ||
      parsedLimit > MAX_PAGE_LIMIT
    ) {
      return {
        ok: false,
        response: apiError(
          400,
          'VALIDATION_ERROR',
          `Query parameter "limit" must be an integer between 1 and ${MAX_PAGE_LIMIT}.`
        ),
      };
    }
    limit = parsedLimit;
  }

  const rawStatusResult = readSingleQueryParam(searchParams, 'status');
  if (!rawStatusResult.ok) {
    return {
      ok: false,
      response: apiError(400, 'VALIDATION_ERROR', rawStatusResult.message),
    };
  }

  let status: ExpenseStatus | null = null;
  if (rawStatusResult.value !== null) {
    if (
      rawStatusResult.value !== 'active' &&
      rawStatusResult.value !== 'reversed'
    ) {
      return {
        ok: false,
        response: apiError(
          400,
          'VALIDATION_ERROR',
          'Query parameter "status" must be "active" or "reversed".'
        ),
      };
    }
    status = rawStatusResult.value;
  }

  const rawCursorResult = readSingleQueryParam(searchParams, 'cursor');
  if (!rawCursorResult.ok) {
    return {
      ok: false,
      response: apiError(400, 'VALIDATION_ERROR', rawCursorResult.message),
    };
  }

  let cursor: TimelineCursor | null = null;
  if (rawCursorResult.value !== null) {
    cursor = decodeTimelineCursor(rawCursorResult.value);
    if (!cursor) {
      return {
        ok: false,
        response: apiError(
          400,
          'VALIDATION_ERROR',
          'Invalid pagination cursor.'
        ),
      };
    }
  }

  return { ok: true, limit, status, cursor };
}

function parseExpenseRow(raw: unknown): ExpenseRow | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return null;
  }

  const record = raw as Record<string, unknown>;
  const {
    id,
    group_id: groupId,
    paid_by: paidBy,
    description,
    amount_paise: amountPaise,
    currency,
    split_type: splitType,
    status,
    reversal_of_id: reversalOfId,
    created_by: createdBy,
    created_at: createdAt,
    deleted_at: deletedAt,
    reversed_by: reversedBy,
    reversed_at: reversedAt,
  } = record;

  if (
    !isUuid(id) ||
    !isUuid(groupId) ||
    !isUuid(paidBy) ||
    typeof description !== 'string' ||
    !isSafePaiseInteger(amountPaise) ||
    typeof currency !== 'string' ||
    (splitType !== 'equal' &&
      splitType !== 'exact' &&
      splitType !== 'percent') ||
    (status !== 'active' && status !== 'reversed') ||
    (reversalOfId !== null && !isUuid(reversalOfId)) ||
    !isUuid(createdBy) ||
    typeof createdAt !== 'string' ||
    (deletedAt !== null && typeof deletedAt !== 'string') ||
    (reversedBy !== null && !isUuid(reversedBy)) ||
    (reversedAt !== null && typeof reversedAt !== 'string')
  ) {
    return null;
  }

  return {
    id,
    group_id: groupId,
    paid_by: paidBy,
    description,
    amount_paise: amountPaise,
    currency: currency.trim(),
    split_type: splitType,
    status,
    reversal_of_id: reversalOfId,
    created_by: createdBy,
    created_at: createdAt,
    deleted_at: deletedAt,
    reversed_by: reversedBy,
    reversed_at: reversedAt,
  };
}

function parseSplitRow(raw: unknown): SplitRow | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return null;
  }

  const record = raw as Record<string, unknown>;
  const {
    id,
    expense_id: expenseId,
    user_id: userId,
    amount_paise: amountPaise,
    percent_bps: percentBps,
  } = record;

  if (
    !isUuid(id) ||
    !isUuid(expenseId) ||
    !isUuid(userId) ||
    !isSafePaiseInteger(amountPaise) ||
    (percentBps !== null &&
      (typeof percentBps !== 'number' ||
        !Number.isInteger(percentBps) ||
        percentBps < 1 ||
        percentBps > 10_000))
  ) {
    return null;
  }

  return {
    id,
    expense_id: expenseId,
    user_id: userId,
    amount_paise: amountPaise,
    percent_bps: percentBps,
  };
}

function buildDisplayNameMap(raw: unknown): Map<string, string> | null {
  if (!Array.isArray(raw)) {
    return null;
  }

  const map = new Map<string, string>();
  for (const item of raw) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      return null;
    }

    const record = item as Record<string, unknown>;
    const userId = record.user_id;
    const displayName = record.display_name;

    if (!isUuid(userId) || typeof displayName !== 'string') {
      return null;
    }

    map.set(userId.toLowerCase(), displayName);
  }

  return map;
}

export async function GET(
  request: NextRequest,
  context: RouteContext
): Promise<Response> {
  const { id } = await context.params;
  const groupIdResult = parseUuidParam(id, 'Group ID');
  if (!groupIdResult.ok) {
    return groupIdResult.response;
  }

  const auth = await requireUser();
  if (!auth.ok) {
    return auth.response;
  }

  const groupId = groupIdResult.value;
  const membership = await requireGroupMember(
    auth.supabase,
    groupId,
    auth.userId
  );
  if (!membership.ok) {
    return membership.response;
  }

  const query = parseQueryParams(request.nextUrl.searchParams);
  if (!query.ok) {
    return query.response;
  }

  let expensesQuery = auth.supabase
    .from('expenses')
    .select(
      'id, group_id, paid_by, description, amount_paise, currency, split_type, status, reversal_of_id, created_by, created_at, deleted_at, reversed_by, reversed_at'
    )
    .eq('group_id', groupId);

  if (query.status !== null) {
    expensesQuery = expensesQuery.eq('status', query.status);
  }

  if (query.cursor !== null) {
    // Safe filter interpolation: decodeTimelineCursor strictly validates ISO 8601 + UUID values.
    expensesQuery = expensesQuery.or(
      `created_at.lt.${query.cursor.created_at},and(created_at.eq.${query.cursor.created_at},id.lt.${query.cursor.id})`
    );
  }

  // Request limit + 1 rows to determine has_more without a separate COUNT(*) query.
  expensesQuery = expensesQuery
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(query.limit + 1);

  const [expensesResult, profilesResult] = await Promise.all([
    expensesQuery,
    auth.supabase.rpc('get_group_member_profiles', {
      p_group_id: groupId,
    }),
  ]);

  if (expensesResult.error) {
    return mapPgError(expensesResult.error);
  }

  if (profilesResult.error) {
    return mapPgError(profilesResult.error);
  }

  const displayNameById = buildDisplayNameMap(profilesResult.data);
  if (!displayNameById) {
    return apiError(500, 'INTERNAL_ERROR', 'Unexpected group member data.');
  }

  const rawExpenses: unknown[] = Array.isArray(expensesResult.data)
    ? expensesResult.data
    : [];
  const allExpenses: ExpenseRow[] = [];
  for (const rawExpense of rawExpenses) {
    const parsed = parseExpenseRow(rawExpense);
    if (!parsed) {
      return apiError(500, 'INTERNAL_ERROR', 'Unexpected expense record.');
    }
    allExpenses.push(parsed);
  }

  const hasMore = allExpenses.length > query.limit;
  const pageExpenses = hasMore
    ? allExpenses.slice(0, query.limit)
    : allExpenses;
  const lastExpense = pageExpenses[pageExpenses.length - 1];
  const nextCursor =
    hasMore && lastExpense
      ? encodeTimelineCursor({
          created_at: lastExpense.created_at,
          id: lastExpense.id,
        })
      : null;

  const splitsByExpenseId = new Map<string, EnrichedSplitRow[]>();

  if (pageExpenses.length > 0) {
    const pageExpenseIds = pageExpenses.map((expense) => expense.id);
    const { data: splitsData, error: splitsError } = await auth.supabase
      .from('expense_splits')
      .select('id, expense_id, user_id, amount_paise, percent_bps')
      .eq('group_id', groupId)
      .in('expense_id', pageExpenseIds)
      .order('user_id', { ascending: true });

    if (splitsError) {
      return mapPgError(splitsError);
    }

    const rawSplits: unknown[] = Array.isArray(splitsData) ? splitsData : [];
    for (const rawSplit of rawSplits) {
      const split = parseSplitRow(rawSplit);
      if (!split) {
        return apiError(
          500,
          'INTERNAL_ERROR',
          'Unexpected expense split record.'
        );
      }

      const enrichedSplit: EnrichedSplitRow = {
        ...split,
        display_name:
          displayNameById.get(split.user_id.toLowerCase()) ??
          UNKNOWN_MEMBER_LABEL,
      };

      const existing = splitsByExpenseId.get(split.expense_id);
      if (existing) {
        existing.push(enrichedSplit);
      } else {
        splitsByExpenseId.set(split.expense_id, [enrichedSplit]);
      }
    }
  }

  const expenses = pageExpenses.map((expense) => ({
    ...expense,
    paid_by_name:
      displayNameById.get(expense.paid_by.toLowerCase()) ??
      UNKNOWN_MEMBER_LABEL,
    created_by_name:
      displayNameById.get(expense.created_by.toLowerCase()) ??
      UNKNOWN_MEMBER_LABEL,
    reversed_by_name:
      expense.reversed_by === null
        ? null
        : (displayNameById.get(expense.reversed_by.toLowerCase()) ??
          UNKNOWN_MEMBER_LABEL),
    splits: splitsByExpenseId.get(expense.id) ?? [],
  }));

  return apiOk({
    group_id: groupId,
    expenses,
    next_cursor: nextCursor,
    has_more: hasMore,
  });
}

export async function POST(
  request: NextRequest,
  context: RouteContext
): Promise<Response> {
  const csrfFailure = assertSameOrigin(request);
  if (csrfFailure) {
    return csrfFailure;
  }

  const { id } = await context.params;
  const groupIdResult = parseUuidParam(id, 'group id');
  if (!groupIdResult.ok) {
    return groupIdResult.response;
  }

  const idempotencyResult = parseIdempotencyKey(request);
  if (!idempotencyResult.ok) {
    return idempotencyResult.response;
  }

  const auth = await requireVerifiedUser();
  if (!auth.ok) {
    return auth.response;
  }

  const groupId = groupIdResult.value;
  const membership = await requireGroupMember(
    auth.supabase,
    groupId,
    auth.userId
  );
  if (!membership.ok) {
    return membership.response;
  }

  const bodyResult = await readJsonBody(request, createExpenseSchema);
  if (!bodyResult.ok) {
    return bodyResult.response;
  }

  const body = bodyResult.data;
  const paidBy = body.paid_by.toLowerCase();

  const splitInputs: SplitInputItem[] = body.splits.map((split) => {
    const userId = split.user_id.toLowerCase();
    if (split.amount_paise !== undefined && split.percent_bps !== undefined) {
      return {
        userId,
        amountPaise: split.amount_paise,
        percentBps: split.percent_bps,
      };
    }
    if (split.amount_paise !== undefined) {
      return { userId, amountPaise: split.amount_paise };
    }
    if (split.percent_bps !== undefined) {
      return { userId, percentBps: split.percent_bps };
    }
    return { userId };
  });

  // Fast-fail preflight before taking the group lock. Postgres create_expense_atomic
  // remains authoritative under lock_group_for_mutation and enforces totals via trigger.
  try {
    computeSplits({
      amountPaise: body.amount_paise,
      paidBy,
      splitType: body.split_type,
      splits: splitInputs,
    });
  } catch (error) {
    if (error instanceof SettlementError) {
      return mapSettlementErrorToResponse(error);
    }
    return apiError(400, 'VALIDATION_ERROR', 'Invalid split configuration.');
  }

  const rpcSplits: RpcSplitPayload[] = [];
  for (const split of splitInputs) {
    if (body.split_type === 'equal') {
      rpcSplits.push({ user_id: split.userId });
    } else if (body.split_type === 'exact') {
      if (split.amountPaise == null) {
        return apiError(
          400,
          'VALIDATION_ERROR',
          'Exact splits require amount_paise.'
        );
      }
      rpcSplits.push({
        user_id: split.userId,
        amount_paise: split.amountPaise,
      });
    } else {
      if (split.percentBps == null) {
        return apiError(
          400,
          'VALIDATION_ERROR',
          'Percent splits require percent_bps.'
        );
      }
      rpcSplits.push({
        user_id: split.userId,
        percent_bps: split.percentBps,
      });
    }
  }

  const { data, error } = await auth.supabase.rpc('create_expense_atomic', {
    p_group_id: groupId,
    p_idempotency_key: idempotencyResult.value,
    p_description: body.description,
    p_paid_by: paidBy,
    p_amount_paise: body.amount_paise,
    p_currency: body.currency,
    p_split_type: body.split_type,
    p_splits: rpcSplits,
  });

  if (error) {
    return mapPgError(error);
  }

  const envelope = parseRpcEnvelope<{
    expense: Record<string, unknown>;
    splits: Record<string, unknown>[];
  }>(data);
  if (!envelope) {
    return apiError(
      500,
      'INTERNAL_ERROR',
      'Unexpected response while creating expense.'
    );
  }

  return apiOk(envelope.body, {
    status: envelope.status,
    // Surface replays explicitly so clients and tests can distinguish cached retries.
    headers: envelope.replayed ? { 'X-Idempotent-Replay': 'true' } : undefined,
  });
}