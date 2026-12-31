import { z } from 'zod';

import {
  assertSameOrigin,
  requireGroupAdmin,
  requireGroupMember,
  requireUser,
  requireVerifiedUser,
} from '../../../../lib/api/auth';
import {
  apiError,
  apiOk,
  isUuid,
  mapPgError,
  parseUuidParam,
  readJsonBody,
} from '../../../../lib/api/response';

interface RouteContext {
  params: Promise<{ id: string }>;
}

interface GroupRecord {
  id: string;
  name: string;
  currency: string;
  created_by: string;
  created_at: string;
}

interface MemberProfile {
  user_id: string;
  display_name: string;
  upi_id: string | null;
  role: 'admin' | 'member';
  joined_at: string;
}

// .strict() rejects attempts to modify immutable fields such as currency or created_by.
const updateGroupSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(2, 'Group name must be at least 2 characters.')
      .max(80, 'Group name must not exceed 80 characters.'),
  })
  .strict();

function parseGroupRecord(raw: unknown): GroupRecord | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return null;
  }

  const record = raw as Record<string, unknown>;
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
    currency: currency.trim(),
    created_by: createdBy,
    created_at: createdAt,
  };
}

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

    // Explicit allowlist ensures peer emails are never serialized.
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

  const [groupResult, membersResult] = await Promise.all([
    auth.supabase
      .from('groups')
      .select('id, name, currency, created_by, created_at')
      .eq('id', groupId)
      .maybeSingle(),
    auth.supabase.rpc('get_group_member_profiles', {
      p_group_id: groupId,
    }),
  ]);

  if (groupResult.error) {
    return mapPgError(groupResult.error);
  }

  if (membersResult.error) {
    return mapPgError(membersResult.error);
  }

  if (!groupResult.data) {
    // Return 403 rather than 404 so removed/non-members cannot probe group UUIDs.
    return apiError(403, 'FORBIDDEN', 'You do not have access to this group.');
  }

  const group = parseGroupRecord(groupResult.data);
  const members = parseMemberProfiles(membersResult.data);
  if (!group || !members) {
    return apiError(500, 'INTERNAL_ERROR', 'Unexpected group profile data.');
  }

  return apiOk({
    group,
    role: membership.role,
    members,
  });
}

export async function PATCH(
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

  const body = await readJsonBody(request, updateGroupSchema);
  if (!body.ok) {
    return body.response;
  }

  // Use maybeSingle() so a concurrent demotion filtered by RLS returns 403 instead of 404.
  const { data, error } = await auth.supabase
    .from('groups')
    .update({ name: body.data.name })
    .eq('id', groupId)
    .select('id, name, currency, created_by, created_at')
    .maybeSingle();

  if (error) {
    return mapPgError(error);
  }

  if (!data) {
    return apiError(403, 'FORBIDDEN', 'You do not have access to this group.');
  }

  const group = parseGroupRecord(data);
  if (!group) {
    return apiError(500, 'INTERNAL_ERROR', 'Unexpected group record.');
  }

  return apiOk({ group });
}