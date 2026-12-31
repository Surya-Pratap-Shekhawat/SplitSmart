import type { NextRequest } from 'next/server';
import { z } from 'zod';

import {
  assertSameOrigin,
  requireGroupMember,
  requireUser,
  requireVerifiedUser,
} from '../../../../../lib/api/auth';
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
import { MAX_AMOUNT_PAISE } from '../../../../../lib/settlement';

interface RouteContext {
  params: Promise<{ id: string }>;
}

type SettlementStatus = 'active' | 'reversed';

interface SettlementRow {
  id: string;
  group_id: string;
  from_user_id: string;
  to_user_id: string;
  amount_paise: number;
  currency: string;
  note: string | null;
  status: SettlementStatus;
  reversal_of_id: string | null;
  created_by: string;
  created_at: string;
  reversed_by: string | null;
  reversed_at: string | null;
}

const DEFAULT_PAGE_LIMIT = 25;
const MAX_PAGE_LIMIT = 100;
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

const createSettlementSchema = z
  .object({
    from_user_id: uuidSchema,
    to_user_id: uuidSchema,
    amount_paise: paiseAmountSchema,
    currency: z.enum(SUPPORTED_CURRENCIES),
    note: z.string().trim().max(120).nullable().optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.from_user_id.toLowerCase() !== value.to_user_id.toLowerCase(),
    {
      message: 'Payer and recipient must be different users.',
      path: ['to_user_id'],
    }
  );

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
      status: SettlementStatus | null;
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

  let status: SettlementStatus | null = null;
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

function parseSettlementRow(raw: unknown): SettlementRow | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return null;
  }

  const record = raw as Record<string, unknown>;
  const {
    id,
    group_id: groupId,
    from_user_id: fromUserId,
    to_user_id: toUserId,
    amount_paise: amountPaise,
    currency,
    note,
    status,
    reversal_of_id: reversalOfId,
    created_by: createdBy,
    created_at: createdAt,
    reversed_by: reversedBy,
    reversed_at: reversedAt,
  } = record;

  if (
    !isUuid(id) ||
    !isUuid(groupId) ||
    !isUuid(fromUserId) ||
    !isUuid(toUserId) ||
    !isSafePaiseInteger(amountPaise) ||
    amountPaise > MAX_AMOUNT_PAISE ||
    typeof currency !== 'string' ||
    (note !== null && typeof note !== 'string') ||
    (status !== 'active' && status !== 'reversed') ||
    (reversalOfId !== null && !isUuid(reversalOfId)) ||
    !isUuid(createdBy) ||
    typeof createdAt !== 'string' ||
    (reversedBy !== null && !isUuid(reversedBy)) ||
    (reversedAt !== null && typeof reversedAt !== 'string')
  ) {
    return null;
  }

  return {
    id,
    group_id: groupId,
    from_user_id: fromUserId,
    to_user_id: toUserId,
    amount_paise: amountPaise,
    currency: currency.trim(),
    note,
    status,
    reversal_of_id: reversalOfId,
    created_by: createdBy,
    created_at: createdAt,
    reversed_by: reversedBy,
    reversed_at: reversedAt,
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
  const groupIdResult = parseUuidParam(id, 'group id');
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

  let settlementsQuery = auth.supabase
    .from('settlements')
    .select(
      'id, group_id, from_user_id, to_user_id, amount_paise, currency, note, status, reversal_of_id, created_by, created_at, reversed_by, reversed_at'
    )
    .eq('group_id', groupId);

  if (query.status !== null) {
    settlementsQuery = settlementsQuery.eq('status', query.status);
  }

  if (query.cursor !== null) {
    // Safe filter interpolation: decodeTimelineCursor strictly validates ISO 8601 + UUID values.
    settlementsQuery = settlementsQuery.or(
      `created_at.lt.${query.cursor.created_at},and(created_at.eq.${query.cursor.created_at},id.lt.${query.cursor.id})`
    );
  }

  // Request limit + 1 rows to determine has_more without a separate COUNT(*) query.
  settlementsQuery = settlementsQuery
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(query.limit + 1);

  const [settlementsResult, profilesResult] = await Promise.all([
    settlementsQuery,
    auth.supabase.rpc('get_group_member_profiles', {
      p_group_id: groupId,
    }),
  ]);

  if (settlementsResult.error) {
    return mapPgError(settlementsResult.error);
  }

  if (profilesResult.error) {
    return mapPgError(profilesResult.error);
  }

  const displayNameById = buildDisplayNameMap(profilesResult.data);
  if (!displayNameById) {
    return apiError(500, 'INTERNAL_ERROR', 'Unexpected group member data.');
  }

  const rawSettlements: unknown[] = Array.isArray(settlementsResult.data)
    ? settlementsResult.data
    : [];
  const allSettlements: SettlementRow[] = [];
  for (const rawSettlement of rawSettlements) {
    const parsed = parseSettlementRow(rawSettlement);
    if (!parsed) {
      return apiError(500, 'INTERNAL_ERROR', 'Unexpected settlement record.');
    }
    allSettlements.push(parsed);
  }

  const hasMore = allSettlements.length > query.limit;
  const pageSettlements = hasMore
    ? allSettlements.slice(0, query.limit)
    : allSettlements;
  const lastSettlement = pageSettlements[pageSettlements.length - 1];
  const nextCursor =
    hasMore && lastSettlement
      ? encodeTimelineCursor({
          created_at: lastSettlement.created_at,
          id: lastSettlement.id,
        })
      : null;

  const settlements = pageSettlements.map((settlement) => ({
    ...settlement,
    from_display_name:
      displayNameById.get(settlement.from_user_id.toLowerCase()) ??
      UNKNOWN_MEMBER_LABEL,
    to_display_name:
      displayNameById.get(settlement.to_user_id.toLowerCase()) ??
      UNKNOWN_MEMBER_LABEL,
    created_by_name:
      displayNameById.get(settlement.created_by.toLowerCase()) ??
      UNKNOWN_MEMBER_LABEL,
    reversed_by_name:
      settlement.reversed_by === null
        ? null
        : (displayNameById.get(settlement.reversed_by.toLowerCase()) ??
          UNKNOWN_MEMBER_LABEL),
  }));

  return apiOk({
    group_id: groupId,
    settlements,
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

  const bodyResult = await readJsonBody(request, createSettlementSchema);
  if (!bodyResult.ok) {
    return bodyResult.response;
  }

  const body = bodyResult.data;
  const fromUserId = body.from_user_id.toLowerCase();
  const toUserId = body.to_user_id.toLowerCase();
  const callerId = auth.userId.toLowerCase();
  const normalizedNote =
    body.note === undefined || body.note === null || body.note === ''
      ? null
      : body.note;

  // Defense-in-depth before acquiring the DB lock; record_settlement_atomic re-checks under lock.
  if (
    callerId !== fromUserId &&
    callerId !== toUserId &&
    membership.role !== 'admin'
  ) {
    return apiError(
      403,
      'FORBIDDEN',
      'Only a participant or group admin can record this settlement.'
    );
  }

  const { data, error } = await auth.supabase.rpc('record_settlement_atomic', {
    p_group_id: groupId,
    p_idempotency_key: idempotencyResult.value,
    p_from_user_id: fromUserId,
    p_to_user_id: toUserId,
    p_amount_paise: body.amount_paise,
    p_currency: body.currency,
    p_note: normalizedNote,
  });

  if (error) {
    return mapPgError(error);
  }

  const envelope = parseRpcEnvelope<{ settlement: Record<string, unknown> }>(
    data
  );
  if (!envelope) {
    return apiError(
      500,
      'INTERNAL_ERROR',
      'Unexpected response while recording settlement.'
    );
  }

  return apiOk(envelope.body, {
    status: envelope.status,
    // Surface replays explicitly so clients and tests can distinguish cached retries.
    headers: envelope.replayed ? { 'X-Idempotent-Replay': 'true' } : undefined,
  });
}