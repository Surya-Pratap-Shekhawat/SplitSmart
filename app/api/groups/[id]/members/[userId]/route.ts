import type { NextRequest } from 'next/server';
import { z } from 'zod';

import {
  assertSameOrigin,
  requireGroupAdmin,
  requireGroupMember,
  requireVerifiedUser,
} from '../../../../../../lib/api/auth';
import {
  apiError,
  apiOk,
  isUuid,
  mapPgError,
  parseUuidParam,
  readJsonBody,
} from '../../../../../../lib/api/response';

interface RouteContext {
  params: Promise<{ id: string; userId: string }>;
}

interface MemberRow {
  group_id: string;
  user_id: string;
  role: 'admin' | 'member';
  joined_at: string;
}

const updateMemberRoleSchema = z
  .object({
    role: z.enum(['admin', 'member']),
  })
  .strict();

function parseMemberRow(raw: unknown): MemberRow | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return null;
  }

  const record = raw as Record<string, unknown>;
  const {
    group_id: groupId,
    user_id: userId,
    role,
    joined_at: joinedAt,
  } = record;

  if (
    !isUuid(groupId) ||
    !isUuid(userId) ||
    (role !== 'admin' && role !== 'member') ||
    typeof joinedAt !== 'string'
  ) {
    return null;
  }

  return {
    group_id: groupId.toLowerCase(),
    user_id: userId.toLowerCase(),
    role,
    joined_at: joinedAt,
  };
}

function readPgErrorCode(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) {
    return null;
  }
  const code = (error as Record<string, unknown>).code;
  return typeof code === 'string' ? code : null;
}

export async function PATCH(
  request: NextRequest,
  context: RouteContext
): Promise<Response> {
  const csrfFailure = assertSameOrigin(request);
  if (csrfFailure) {
    return csrfFailure;
  }

  const { id, userId } = await context.params;
  const groupIdResult = parseUuidParam(id, 'group id');
  if (!groupIdResult.ok) {
    return groupIdResult.response;
  }

  const targetUserIdResult = parseUuidParam(userId, 'user id');
  if (!targetUserIdResult.ok) {
    return targetUserIdResult.response;
  }

  const auth = await requireVerifiedUser();
  if (!auth.ok) {
    return auth.response;
  }

  const groupId = groupIdResult.value;
  const targetUserId = targetUserIdResult.value;
  const adminCheck = await requireGroupAdmin(
    auth.supabase,
    groupId,
    auth.userId
  );
  if (!adminCheck.ok) {
    return adminCheck.response;
  }

  const bodyResult = await readJsonBody(request, updateMemberRoleSchema);
  if (!bodyResult.ok) {
    return bodyResult.response;
  }

  const { data, error } = await auth.supabase.rpc(
    'update_group_member_role_atomic',
    {
      p_group_id: groupId,
      p_user_id: targetUserId,
      p_role: bodyResult.data.role,
    }
  );

  if (error) {
    return mapPgError(error);
  }

  const member = parseMemberRow(data);
  if (!member) {
    return apiError(
      500,
      'INTERNAL_ERROR',
      'Unexpected response while updating member role.'
    );
  }

  return apiOk({ member });
}

export async function DELETE(
  request: NextRequest,
  context: RouteContext
): Promise<Response> {
  const csrfFailure = assertSameOrigin(request);
  if (csrfFailure) {
    return csrfFailure;
  }

  const { id, userId } = await context.params;
  const groupIdResult = parseUuidParam(id, 'group id');
  if (!groupIdResult.ok) {
    return groupIdResult.response;
  }

  const targetUserIdResult = parseUuidParam(userId, 'user id');
  if (!targetUserIdResult.ok) {
    return targetUserIdResult.response;
  }

  const auth = await requireVerifiedUser();
  if (!auth.ok) {
    return auth.response;
  }

  const groupId = groupIdResult.value;
  const targetUserId = targetUserIdResult.value;
  const membership = await requireGroupMember(
    auth.supabase,
    groupId,
    auth.userId
  );
  if (!membership.ok) {
    return membership.response;
  }

  if (
    membership.role !== 'admin' &&
    auth.userId.toLowerCase() !== targetUserId
  ) {
    return apiError(
      403,
      'FORBIDDEN',
      'Only a group admin or the leaving member can remove this membership.'
    );
  }

  const { data, error } = await auth.supabase.rpc(
    'remove_group_member_atomic',
    {
      p_group_id: groupId,
      p_user_id: targetUserId,
    }
  );

  if (error) {
    if (readPgErrorCode(error) === '23503') {
      return apiError(
        409,
        'CONFLICT',
        'Members with existing expense or settlement history cannot be removed.'
      );
    }
    return mapPgError(error);
  }

  if (data !== true) {
    return apiError(
      500,
      'INTERNAL_ERROR',
      'Unexpected response while removing member.'
    );
  }

  return apiOk({
    removed: true,
    group_id: groupId,
    user_id: targetUserId,
  });
}