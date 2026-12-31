import type { NextRequest } from 'next/server';
import { z } from 'zod';

import {
  assertSameOrigin,
  requireUser,
  requireVerifiedUser,
} from '../../../lib/api/auth';
import {
  apiError,
  apiOk,
  isUuid,
  mapPgError,
  readJsonBody,
} from '../../../lib/api/response';

interface ProfileRow {
  id: string;
  display_name: string;
  email: string | null;
  upi_id: string | null;
  created_at: string;
}

const UPI_ID_REGEX = /^[a-zA-Z0-9._-]{2,}@[a-zA-Z]{2,}$/;

const updateProfileSchema = z
  .object({
    display_name: z.string().trim().min(1).max(80).optional(),
    upi_id: z
      .string()
      .trim()
      .max(100, 'UPI ID must be 100 characters or fewer.')
      .refine(
        (value) => value === '' || UPI_ID_REGEX.test(value),
        'UPI ID must be a valid handle (for example, name@bank).'
      )
      .nullable()
      .optional(),
  })
  .strict()
  .refine(
    (value) => value.display_name !== undefined || value.upi_id !== undefined,
    'Provide at least display_name or upi_id to update.'
  );

function parseProfileRow(raw: unknown): ProfileRow | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return null;
  }

  const record = raw as Record<string, unknown>;
  const {
    id,
    display_name: displayName,
    email,
    upi_id: upiId,
    created_at: createdAt,
  } = record;

  if (
    !isUuid(id) ||
    typeof displayName !== 'string' ||
    (email !== null && typeof email !== 'string') ||
    (upiId !== null && typeof upiId !== 'string') ||
    typeof createdAt !== 'string'
  ) {
    return null;
  }

  return {
    id: id.toLowerCase(),
    display_name: displayName,
    email,
    upi_id: upiId,
    created_at: createdAt,
  };
}

export async function GET(): Promise<Response> {
  const auth = await requireUser();
  if (!auth.ok) {
    return auth.response;
  }

  const { data, error } = await auth.supabase
    .from('users')
    .select('id, display_name, email, upi_id, created_at')
    .eq('id', auth.userId)
    .maybeSingle();

  if (error) {
    return mapPgError(error);
  }

  if (!data) {
    return apiError(404, 'NOT_FOUND', 'Profile not found.');
  }

  const profile = parseProfileRow(data);
  if (!profile) {
    return apiError(500, 'INTERNAL_ERROR', 'Unexpected profile data.');
  }

  return apiOk({ profile });
}

export async function PATCH(request: NextRequest): Promise<Response> {
  const csrfFailure = assertSameOrigin(request);
  if (csrfFailure) {
    return csrfFailure;
  }

  const auth = await requireVerifiedUser();
  if (!auth.ok) {
    return auth.response;
  }

  const bodyResult = await readJsonBody(request, updateProfileSchema);
  if (!bodyResult.ok) {
    return bodyResult.response;
  }

  const body = bodyResult.data;
  const patch: { display_name?: string; upi_id?: string | null } = {};

  if (body.display_name !== undefined) {
    patch.display_name = body.display_name;
  }
  if (body.upi_id !== undefined) {
    patch.upi_id =
      body.upi_id === null || body.upi_id === '' ? null : body.upi_id;
  }

  const { data, error } = await auth.supabase
    .from('users')
    .update(patch)
    .eq('id', auth.userId)
    .select('id, display_name, email, upi_id, created_at')
    .maybeSingle();

  if (error) {
    return mapPgError(error);
  }

  if (!data) {
    return apiError(404, 'NOT_FOUND', 'Profile not found.');
  }

  const profile = parseProfileRow(data);
  if (!profile) {
    return apiError(500, 'INTERNAL_ERROR', 'Unexpected profile data.');
  }

  return apiOk({ profile });
}