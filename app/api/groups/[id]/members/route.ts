import { z } from 'zod';

import {
  assertSameOrigin,
  requireGroupAdmin,
  requireGroupMember,
  requireUser,
  requireVerifiedUser,
} from '../../../../../lib/api/auth';
import {
  apiError,
  apiOk,
  isUuid,
  mapPgError,
  parseUuidParam,
  readJsonBody,
} from '../../../../../lib/api/response';
import { createAdminClient } from '../../../../../lib/supabase/admin';

interface RouteContext {
  params: Promise<{ id: string }>;
}

interface MemberProfile {
  user_id: string;
  display_name: string;
  upi_id: string | null;
  role: 'admin' | 'member';
  joined_at: string;
}

interface AddedMembership {
  user_id: string;
  role: 'admin' | 'member';
  joined_at: string;
}

// Strict linear-time email format check; rejects whitespace and control characters.
// Exact .eq() lookup below avoids SQL wildcard behavior from ilike (% and _).
const EMAIL_REGEX =
  /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

// Avoid .default() so input and output types match z.ZodType<T> on both Zod v3 and Zod v4.
const addMemberSchema = z
  .object({
    email: z
      .string()
      .trim()
      .min(3, 'Email address is required.')
      .max(254, 'Email address must not exceed 254 characters.')
      .refine((value) => EMAIL_REGEX.test(value), {
        message: 'Please enter a valid email address.',
      }),
    role: z.enum(['admin', 'member']).optional(),
  })
  .strict();

function parseMemberProfiles(raw: unknown): MemberProfile[] | null {
  if (!Array.isArray(raw)) {
    return null;
  }

  const profiles: MemberProfile[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      return null;
    }

    const record = item as Record<string, unknown>;
    const {
      user_id: userId,
      display_name: displayName,
      upi_id: upiId,
      role,
      joined_at: joinedAt,
    } = record;

    if (
      !isUuid(userId) ||
      typeof displayName !== 'string' ||
      (upiId !== null && typeof upiId !== 'string') ||
      (role !== 'admin' && role !== 'member') ||
      typeof joinedAt !== 'string'
    ) {
      return null;
    }

    // Explicit allowlist ensures peer emails are never exposed.
    profiles.push({
      user_id: userId,
      display_name: displayName,
      upi_id: upiId,
      role,
      joined_at: joinedAt,
    });
  }

  return profiles;
}

function parseAddedMembership(raw: unknown): AddedMembership | null {
  const candidate: unknown = Array.isArray(raw) ? raw[0] : raw;
  if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) {
    return null;
  }

  const record = candidate as Record<string, unknown>;
  const { user_id: userId, role, joined_at: joinedAt } = record;

  if (
    !isUuid(userId) ||
    (role !== 'admin' && role !== 'member') ||
    typeof joinedAt !== 'string'
  ) {
    return null;
  }

  return { user_id: userId, role, joined_at: joinedAt };
}

export async function GET(
  _request: Request,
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

  const { data, error } = await auth.supabase.rpc('get_group_member_profiles', {
    p_group_id: groupId,
  });

  if (error) {
    return mapPgError(error);
  }

  const members = parseMemberProfiles(data);
  if (!members) {
    return apiError(500, 'INTERNAL_ERROR', 'Unexpected group member data.');
  }

  return apiOk({
    group_id: groupId,
    members,
  });
}

export async function POST(
  request: Request,
  context: RouteContext
): Promise<Response> {
  const csrfError = assertSameOrigin(request);
  if (csrfError) {
    return csrfError;
  }

  const { id } = await context.params;
  const groupIdResult = parseUuidParam(id, 'Group ID');
  if (!groupIdResult.ok) {
    return groupIdResult.response;
  }

  const auth = await requireVerifiedUser();
  if (!auth.ok) {
    return auth.response;
  }

  const groupId = groupIdResult.value;
  const membership = await requireGroupAdmin(
    auth.supabase,
    groupId,
    auth.userId
  );
  if (!membership.ok) {
    return membership.response;
  }

  // Production deployments should rate-limit invite lookups here to curb email enumeration by admins.
  const body = await readJsonBody(request, addMemberSchema);
  if (!body.ok) {
    return body.response;
  }

  const normalizedEmail = body.data.email.toLowerCase();
  const role = body.data.role ?? 'member';

  // Narrow elevated read: public.users RLS hides peer emails from authenticated sessions,
  // and service_role holds SELECT only. Never pass adminClient to any RPC.
  const adminClient = createAdminClient();
  const { data: targetData, error: lookupError } = await adminClient
    .from('users')
    .select('id, display_name, upi_id')
    .eq('email', normalizedEmail)
    .maybeSingle();

  if (lookupError) {
    return mapPgError(lookupError);
  }

  if (!targetData) {
    return apiError(
      404,
      'NOT_FOUND',
      'No registered SplitSmart account was found for that email address.'
    );
  }

  const rawTarget: unknown = targetData;
  if (typeof rawTarget !== 'object' || rawTarget === null || Array.isArray(rawTarget)) {
    return apiError(500, 'INTERNAL_ERROR', 'Unexpected user profile record.');
  }

  const targetRecord = rawTarget as Record<string, unknown>;
  const targetUserId = targetRecord.id;
  const targetDisplayName = targetRecord.display_name;
  const targetUpiId = targetRecord.upi_id;

  if (
    !isUuid(targetUserId) ||
    typeof targetDisplayName !== 'string' ||
    (targetUpiId !== null && typeof targetUpiId !== 'string')
  ) {
    return apiError(500, 'INTERNAL_ERROR', 'Unexpected user profile record.');
  }

  // Run the mutation with the caller's session so Postgres verifies auth.uid() and locks the group.
  const { data: addedData, error: rpcError } = await auth.supabase.rpc(
    'add_group_member_atomic',
    {
      p_group_id: groupId,
      p_user_id: targetUserId,
      p_role: role,
    }
  );

  if (rpcError) {
    return mapPgError(rpcError);
  }

  const added = parseAddedMembership(addedData);
  if (!added) {
    console.error('[RPC_ERROR]', { rpc: 'add_group_member_atomic' });
    return apiError(
      500,
      'INTERNAL_ERROR',
      'Unexpected response while adding the group member.'
    );
  }

  return apiOk(
    {
      member: {
        user_id: added.user_id,
        display_name: targetDisplayName,
        upi_id: targetUpiId,
        role: added.role,
        joined_at: added.joined_at,
      },
    },
    { status: 201 }
  );
}