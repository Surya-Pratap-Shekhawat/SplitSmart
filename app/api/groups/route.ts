import { z } from 'zod';

import {
  assertSameOrigin,
  requireUser,
  requireVerifiedUser,
} from '../../../lib/api/auth';
import {
  SUPPORTED_CURRENCIES,
  apiError,
  apiOk,
  isUuid,
  mapPgError,
  readJsonBody,
} from '../../../lib/api/response';

interface GroupRecord {
  id: string;
  name: string;
  currency: string;
  created_by: string;
  created_at: string;
}

interface GroupListItem extends GroupRecord {
  role: 'admin' | 'member';
  joined_at: string;
}

// Avoid .default() so input and output types match z.ZodType<T> on both Zod v3 and Zod v4.
const createGroupSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(2, 'Group name must be at least 2 characters.')
      .max(80, 'Group name must not exceed 80 characters.'),
    currency: z.enum(SUPPORTED_CURRENCIES).optional(),
  })
  .strict();

function parseGroupRecord(raw: unknown): GroupRecord | null {
  const candidate: unknown = Array.isArray(raw) ? raw[0] : raw;
  if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) {
    return null;
  }

  const record = candidate as Record<string, unknown>;
  const { id, name, currency, created_by: createdBy, created_at: createdAt } = record;

  if (
    !isUuid(id) ||
    typeof name !== 'string' ||
    typeof currency !== 'string' ||
    !isUuid(createdBy) ||
    typeof createdAt !== 'string'
  ) {
    return null;
  }

  return {
    id,
    name,
    // Trim CHAR(3) trailing padding consistently across PostgREST responses.
    currency: currency.trim(),
    created_by: createdBy,
    created_at: createdAt,
  };
}

export async function GET(): Promise<Response> {
  const auth = await requireUser();
  if (!auth.ok) {
    return auth.response;
  }

  const { data, error } = await auth.supabase
    .from('group_members')
    .select(
      'role, joined_at, groups!inner(id, name, currency, created_by, created_at)'
    )
    .eq('user_id', auth.userId)
    .order('joined_at', { ascending: false });

  if (error) {
    return mapPgError(error);
  }

  const rows: unknown[] = Array.isArray(data) ? data : [];
  const groups: GroupListItem[] = [];

  for (const row of rows) {
    if (typeof row !== 'object' || row === null || Array.isArray(row)) {
      return apiError(500, 'INTERNAL_ERROR', 'Unexpected group membership record.');
    }

    const record = row as Record<string, unknown>;
    const role = record.role;
    const joinedAt = record.joined_at;
    const group = parseGroupRecord(record.groups);

    if (
      !group ||
      (role !== 'admin' && role !== 'member') ||
      typeof joinedAt !== 'string'
    ) {
      return apiError(500, 'INTERNAL_ERROR', 'Unexpected group membership record.');
    }

    groups.push({
      ...group,
      role,
      joined_at: joinedAt,
    });
  }

  return apiOk({ groups });
}

export async function POST(request: Request): Promise<Response> {
  const csrfError = assertSameOrigin(request);
  if (csrfError) {
    return csrfError;
  }

  const auth = await requireVerifiedUser();
  if (!auth.ok) {
    return auth.response;
  }

  const body = await readJsonBody(request, createGroupSchema);
  if (!body.ok) {
    return body.response;
  }

  const currency = body.data.currency ?? 'INR';

  const { data, error } = await auth.supabase.rpc('create_group_atomic', {
    p_name: body.data.name,
    p_currency: currency,
  });

  if (error) {
    return mapPgError(error);
  }

  const group = parseGroupRecord(data);
  if (!group) {
    console.error('[RPC_ERROR]', { rpc: 'create_group_atomic' });
    return apiError(
      500,
      'INTERNAL_ERROR',
      'Unexpected response while creating the group.'
    );
  }

  return apiOk(
    {
      group: {
        ...group,
        role: 'admin' as const,
      },
    },
    { status: 201 }
  );
}