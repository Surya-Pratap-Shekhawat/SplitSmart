import type { NextResponse } from 'next/server';

import {
  createClient,
  type ServerSupabaseClient,
} from '../supabase/server';
import { apiError, isUuid, mapPgError } from './response';

export type AuthSuccess = {
  ok: true;
  userId: string;
  email: string | null;
  supabase: ServerSupabaseClient;
};

export type AuthFailure = {
  ok: false;
  response: NextResponse;
};

export type MemberSuccess = {
  ok: true;
  role: 'admin' | 'member';
};

export function assertSameOrigin(request: Request): NextResponse | null {
  // Protects cookie-authenticated mutating routes against browser CSRF alongside SameSite cookies.
  const secFetchSite = request.headers
    .get('sec-fetch-site')
    ?.trim()
    .toLowerCase();
  if (secFetchSite === 'cross-site') {
    return apiError(403, 'FORBIDDEN', 'Cross-origin request blocked.');
  }

  const origin = request.headers.get('origin')?.trim();
  // Allow non-browser callers (CLI tests without an Origin header).
  if (!origin) {
    return null;
  }

  let originHost: string;
  try {
    originHost = new URL(origin).host.toLowerCase();
  } catch {
    return apiError(403, 'FORBIDDEN', 'Cross-origin request blocked.');
  }

  const rawHost =
    request.headers.get('x-forwarded-host') ?? request.headers.get('host');
  const expectedHost = rawHost?.split(',', 1)[0]?.trim().toLowerCase() ?? '';

  if (!expectedHost || originHost !== expectedHost) {
    return apiError(403, 'FORBIDDEN', 'Cross-origin request blocked.');
  }

  return null;
}

export async function requireUser(): Promise<AuthSuccess | AuthFailure> {
  const supabase = await createClient();
  const { data, error } = await supabase.auth.getClaims();

  const claims = data?.claims;
  const sub = claims?.sub;
  if (error || !isUuid(sub)) {
    return {
      ok: false,
      response: apiError(401, 'UNAUTHORIZED', 'Authentication required.'),
    };
  }

  const email = typeof claims?.email === 'string' ? claims.email : null;
  return { ok: true, userId: sub, email, supabase };
}

export async function requireVerifiedUser(): Promise<
  AuthSuccess | AuthFailure
> {
  // Contacts Supabase Auth directly so revoked, banned, or deleted accounts fail immediately.
  const supabase = await createClient();
  const { data, error } = await supabase.auth.getUser();

  const user = data?.user;
  if (error || !user || !isUuid(user.id)) {
    return {
      ok: false,
      response: apiError(401, 'UNAUTHORIZED', 'Authentication required.'),
    };
  }

  const email = typeof user.email === 'string' ? user.email : null;
  return { ok: true, userId: user.id, email, supabase };
}

export async function requireGroupMember(
  supabase: ServerSupabaseClient,
  groupId: string,
  userId: string
): Promise<MemberSuccess | AuthFailure> {
  if (!isUuid(groupId) || !isUuid(userId)) {
    return {
      ok: false,
      response: apiError(
        400,
        'VALIDATION_ERROR',
        'Group ID and user ID must be valid UUIDs.'
      ),
    };
  }

  // Defense-in-depth alongside Postgres RLS policies and row-locking checks inside RPCs.
  const { data, error } = await supabase
    .from('group_members')
    .select('role')
    .eq('group_id', groupId)
    .eq('user_id', userId)
    .maybeSingle();

  if (error) {
    return { ok: false, response: mapPgError(error) };
  }

  if (!data) {
    // Keep the message generic so non-members cannot probe whether a group UUID exists.
    return {
      ok: false,
      response: apiError(
        403,
        'FORBIDDEN',
        'You do not have access to this group.'
      ),
    };
  }

  if (data.role !== 'admin' && data.role !== 'member') {
    return {
      ok: false,
      response: apiError(
        500,
        'INTERNAL_ERROR',
        'Unexpected group membership role.'
      ),
    };
  }

  return { ok: true, role: data.role };
}

export async function requireGroupAdmin(
  supabase: ServerSupabaseClient,
  groupId: string,
  userId: string
): Promise<MemberSuccess | AuthFailure> {
  const membership = await requireGroupMember(supabase, groupId, userId);
  if (!membership.ok) {
    return membership;
  }

  if (membership.role !== 'admin') {
    return {
      ok: false,
      response: apiError(
        403,
        'FORBIDDEN',
        'Only a group admin can perform this action.'
      ),
    };
  }

  return membership;
}