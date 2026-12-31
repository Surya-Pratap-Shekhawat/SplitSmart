import { NextResponse } from 'next/server';
import type { z } from 'zod';

// The first 9 codes match docs/CONTRACT.md (v1).
// The remaining codes are domain, HTTP, and supabase/002_hardening.sql extensions.
export type ApiErrorCode =
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'VALIDATION_ERROR'
  | 'INVALID_SPLIT_TOTAL'
  | 'MISSING_IDEMPOTENCY_KEY'
  | 'IDEMPOTENCY_CONFLICT'
  | 'IDEMPOTENCY_MISMATCH'
  | 'INTERNAL_ERROR'
  // Extensions beyond docs/CONTRACT.md's common code list (including 002_hardening.sql)
  | 'CONFLICT'
  | 'SETTLEMENT_NOT_OWED'
  | 'SETTLEMENT_NOT_DUE'
  | 'SETTLEMENT_EXCEEDS_DEBT'
  | 'SETTLEMENT_CURRENCY_MISMATCH'
  | 'ALREADY_REVERSED'
  | 'LAST_ADMIN_REQUIRED'
  | 'PAYLOAD_TOO_LARGE'
  | 'UNSUPPORTED_MEDIA_TYPE';

export const SUPPORTED_CURRENCIES = ['INR', 'USD', 'EUR', 'GBP'] as const;
export type SupportedCurrency = (typeof SUPPORTED_CURRENCIES)[number];

export interface TimelineCursor {
  created_at: string;
  id: string;
}

export interface RpcEnvelope<T> {
  replayed: boolean;
  status: number;
  body: T;
}

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DIGITS_ONLY_REGEX = /^\d+$/;
const BASE64URL_REGEX = /^[A-Za-z0-9_-]+$/;
const ISO_TIMESTAMPTZ_REGEX =
  /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?(?:Z|[+-](?:0\d|1\d|2[0-3]):[0-5]\d)$/;
const UTC_ZERO_OFFSET_REGEX = /[+-]00:00$/;
const MAX_CURSOR_LENGTH = 200;
const textEncoder = new TextEncoder();

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isValidIsoTimestampWithZone(value: string): boolean {
  if (!ISO_TIMESTAMPTZ_REGEX.test(value)) {
    return false;
  }

  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  const calendarDate = new Date(Date.UTC(year, month - 1, day));

  if (
    calendarDate.getUTCFullYear() !== year ||
    calendarDate.getUTCMonth() !== month - 1 ||
    calendarDate.getUTCDate() !== day
  ) {
    return false;
  }

  return Number.isFinite(Date.parse(value));
}

function normalizeUtcOffset(timestamp: string): string {
  // Replace +00:00 / -00:00 with Z without converting through Date, preserving microseconds.
  return timestamp.replace(UTC_ZERO_OFFSET_REGEX, 'Z');
}

function buildSecurityHeaders(init?: HeadersInit): Headers {
  const headers = new Headers(init);
  headers.set('Cache-Control', 'private, no-store');
  headers.set('X-Content-Type-Options', 'nosniff');
  return headers;
}

export function apiOk<T>(
  data: T,
  init?: { status?: number; headers?: HeadersInit }
): NextResponse {
  return NextResponse.json(data, {
    status: init?.status ?? 200,
    headers: buildSecurityHeaders(init?.headers),
  });
}

export function apiError(
  status: number,
  code: ApiErrorCode,
  message: string,
  details?: Record<string, unknown>,
  headers?: HeadersInit
): NextResponse {
  return NextResponse.json(
    {
      error: {
        code,
        message,
        details: details ?? {},
      },
    },
    {
      status,
      headers: buildSecurityHeaders(headers),
    }
  );
}

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_REGEX.test(value);
}

export function isSafePaiseInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function parseUuidParam(
  value: string,
  label: string
): { ok: true; value: string } | { ok: false; response: NextResponse } {
  if (!isUuid(value)) {
    return {
      ok: false,
      response: apiError(
        400,
        'VALIDATION_ERROR',
        `${label} must be a valid UUID.`
      ),
    };
  }

  return { ok: true, value: value.toLowerCase() };
}

export function parseIdempotencyKey(
  request: Request
): { ok: true; value: string } | { ok: false; response: NextResponse } {
  const rawKey = request.headers.get('idempotency-key')?.trim() ?? '';
  if (!rawKey) {
    return {
      ok: false,
      response: apiError(
        400,
        'MISSING_IDEMPOTENCY_KEY',
        'Idempotency-Key header is required.'
      ),
    };
  }

  if (!isUuid(rawKey)) {
    return {
      ok: false,
      response: apiError(
        400,
        'VALIDATION_ERROR',
        'Idempotency-Key header must be a valid UUID.'
      ),
    };
  }

  return { ok: true, value: rawKey.toLowerCase() };
}

export function encodeTimelineCursor(cursor: TimelineCursor): string {
  const payload = JSON.stringify({
    created_at: normalizeUtcOffset(cursor.created_at),
    id: cursor.id.toLowerCase(),
  });
  return Buffer.from(payload, 'utf8').toString('base64url');
}

export function decodeTimelineCursor(raw: string): TimelineCursor | null {
  if (!raw || raw.length > MAX_CURSOR_LENGTH || !BASE64URL_REGEX.test(raw)) {
    return null;
  }

  // Reject non-canonical base64url strings because Buffer ignores stray trailing bits.
  const decodedBytes = Buffer.from(raw, 'base64url');
  if (decodedBytes.toString('base64url') !== raw) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(decodedBytes.toString('utf8'));
  } catch {
    return null;
  }

  if (!isPlainObject(parsed)) {
    return null;
  }

  const keys = Object.keys(parsed);
  if (keys.length !== 2) {
    return null;
  }

  const { created_at: createdAt, id } = parsed;
  if (typeof createdAt !== 'string' || !isValidIsoTimestampWithZone(createdAt)) {
    return null;
  }

  if (!isUuid(id)) {
    return null;
  }

  return {
    created_at: normalizeUtcOffset(createdAt),
    id: id.toLowerCase(),
  };
}

export function parseRpcEnvelope<T>(data: unknown): RpcEnvelope<T> | null {
  if (!isPlainObject(data)) {
    return null;
  }

  const { replayed, status, body } = data;
  if (typeof replayed !== 'boolean') {
    return null;
  }

  if (
    typeof status !== 'number' ||
    !Number.isInteger(status) ||
    status < 200 ||
    status > 599
  ) {
    return null;
  }

  if (!isPlainObject(body)) {
    return null;
  }

  return { replayed, status, body: body as T };
}

export async function readJsonBody<T>(
  request: Request,
  schema: z.ZodType<T>,
  maxBytes = 65_536
): Promise<{ ok: true; data: T } | { ok: false; response: NextResponse }> {
  const rawContentType = request.headers.get('content-type') ?? '';
  const mediaType = rawContentType.split(';', 1)[0]?.trim().toLowerCase() ?? '';

  if (mediaType !== 'application/json') {
    return {
      ok: false,
      response: apiError(
        415,
        'UNSUPPORTED_MEDIA_TYPE',
        'Content-Type must be application/json.'
      ),
    };
  }

  const rawContentLength = request.headers.get('content-length')?.trim();
  if (rawContentLength && DIGITS_ONLY_REGEX.test(rawContentLength)) {
    const declaredBytes = Number(rawContentLength);
    if (Number.isSafeInteger(declaredBytes) && declaredBytes > maxBytes) {
      return {
        ok: false,
        response: apiError(
          413,
          'PAYLOAD_TOO_LARGE',
          `Request body must not exceed ${maxBytes} bytes.`
        ),
      };
    }
  }

  let rawText: string;
  try {
    rawText = await request.text();
  } catch {
    return {
      ok: false,
      response: apiError(400, 'VALIDATION_ERROR', 'Unable to read request body.'),
    };
  }

  if (textEncoder.encode(rawText).byteLength > maxBytes) {
    return {
      ok: false,
      response: apiError(
        413,
        'PAYLOAD_TOO_LARGE',
        `Request body must not exceed ${maxBytes} bytes.`
      ),
    };
  }

  if (!rawText.trim()) {
    return {
      ok: false,
      response: apiError(
        400,
        'VALIDATION_ERROR',
        'Request body must not be empty.'
      ),
    };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch {
    return {
      ok: false,
      response: apiError(
        400,
        'VALIDATION_ERROR',
        'Request body must be valid JSON.'
      ),
    };
  }

  const parsed = schema.safeParse(parsedJson);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => ({
      path: issue.path.map((segment) => String(segment)).join('.'),
      message: issue.message,
    }));

    return {
      ok: false,
      response: apiError(
        400,
        'VALIDATION_ERROR',
        'Request validation failed.',
        { issues }
      ),
    };
  }

  return { ok: true, data: parsed.data };
}

interface PgErrorInfo {
  code: string | null;
  message: string;
}

function readPgErrorInfo(err: unknown): PgErrorInfo {
  if (typeof err !== 'object' || err === null) {
    return { code: null, message: '' };
  }

  const record = err as Record<string, unknown>;
  const code = typeof record.code === 'string' ? record.code : null;
  const message = typeof record.message === 'string' ? record.message : '';
  return { code, message };
}

function stripErrorPrefix(
  message: string,
  prefix: string,
  fallback: string
): string {
  const withoutPrefix = message.slice(prefix.length).trim();
  const firstLine = withoutPrefix.split('\n', 1)[0]?.trim() ?? '';
  return firstLine || fallback;
}

const PG_MESSAGE_PREFIX_RULES: ReadonlyArray<{
  prefix: string;
  status: number;
  code: ApiErrorCode;
  fallback: string;
}> = [
  {
    prefix: 'MISSING_IDEMPOTENCY_KEY:',
    status: 400,
    code: 'MISSING_IDEMPOTENCY_KEY',
    fallback: 'Idempotency-Key header is required.',
  },
  {
    prefix: 'INVALID_SPLIT_TOTAL:',
    status: 400,
    code: 'INVALID_SPLIT_TOTAL',
    fallback: 'Expense splits must add up exactly to the total amount.',
  },
  {
    prefix: 'SETTLEMENT_CURRENCY_MISMATCH:',
    status: 400,
    code: 'SETTLEMENT_CURRENCY_MISMATCH',
    fallback: 'Settlement currency must match the group currency.',
  },
  {
    prefix: 'UNAUTHORIZED:',
    status: 401,
    code: 'UNAUTHORIZED',
    fallback: 'Authentication is required.',
  },
  {
    prefix: 'FORBIDDEN:',
    status: 403,
    code: 'FORBIDDEN',
    fallback: 'You do not have permission to perform this action.',
  },
  {
    prefix: 'NOT_FOUND:',
    status: 404,
    code: 'NOT_FOUND',
    fallback: 'The requested record was not found.',
  },
  {
    prefix: 'ALREADY_REVERSED:',
    status: 409,
    code: 'ALREADY_REVERSED',
    fallback: 'This record has already been reversed.',
  },
  {
    prefix: 'LAST_ADMIN_REQUIRED:',
    status: 409,
    code: 'LAST_ADMIN_REQUIRED',
    fallback: 'A group must keep at least one admin.',
  },
  {
    prefix: 'IDEMPOTENCY_CONFLICT:',
    status: 409,
    code: 'IDEMPOTENCY_CONFLICT',
    fallback: 'An identical request is currently being processed.',
  },
  {
    prefix: 'IDEMPOTENCY_MISMATCH:',
    status: 422,
    code: 'IDEMPOTENCY_MISMATCH',
    fallback:
      'Idempotency-Key was already used with a different request payload.',
  },
  {
    prefix: 'SETTLEMENT_NOT_OWED:',
    status: 409,
    code: 'SETTLEMENT_NOT_OWED',
    fallback: 'The payer currently does not owe money in this group.',
  },
  {
    prefix: 'SETTLEMENT_NOT_DUE:',
    status: 409,
    code: 'SETTLEMENT_NOT_DUE',
    fallback: 'The recipient is not currently owed money in this group.',
  },
  {
    prefix: 'SETTLEMENT_EXCEEDS_DEBT:',
    status: 409,
    code: 'SETTLEMENT_EXCEEDS_DEBT',
    fallback: 'The settlement amount exceeds what is currently owed.',
  },
  {
    prefix: 'IMMUTABLE_EXPENSE:',
    status: 409,
    code: 'CONFLICT',
    fallback: 'Expenses cannot be edited directly. Create a reversal instead.',
  },
  {
    prefix: 'IMMUTABLE_SETTLEMENT:',
    status: 409,
    code: 'CONFLICT',
    fallback: 'Settlements cannot be edited directly. Create a reversal instead.',
  },
];

export function mapPgError(err: unknown): NextResponse {
  const { code, message } = readPgErrorInfo(err);

  // Match domain prefixes before SQLSTATE codes because RPCs reuse SQLSTATEs such as 23505 and 23514.
  if (message.startsWith('VALIDATION_ERROR:')) {
    if (code === '23505') {
      return apiError(
        409,
        'CONFLICT',
        stripErrorPrefix(
          message,
          'VALIDATION_ERROR:',
          'A record with these details already exists.'
        )
      );
    }
    return apiError(
      400,
      'VALIDATION_ERROR',
      stripErrorPrefix(message, 'VALIDATION_ERROR:', 'Invalid request data.')
    );
  }

  for (const rule of PG_MESSAGE_PREFIX_RULES) {
    if (message.startsWith(rule.prefix)) {
      return apiError(
        rule.status,
        rule.code,
        stripErrorPrefix(message, rule.prefix, rule.fallback)
      );
    }
  }

  switch (code) {
    case '22P02':
    case '22003':
    case '22023':
      return apiError(
        400,
        'VALIDATION_ERROR',
        'Invalid input format or value out of range.'
      );
    case '23514':
      return apiError(
        400,
        'VALIDATION_ERROR',
        'One or more values violate validation rules.'
      );
    case '23505':
      return apiError(
        409,
        'CONFLICT',
        'A record with these details already exists.'
      );
    case '23503':
      return apiError(
        409,
        'CONFLICT',
        'This action conflicts with existing financial history or referenced records.'
      );
    case 'P0002':
    case 'PGRST116':
      return apiError(404, 'NOT_FOUND', 'The requested record was not found.');
    case '42501':
      return apiError(
        403,
        'FORBIDDEN',
        'You do not have permission to perform this action.'
      );
    case '40P01':
    case '55P03':
      return apiError(
        409,
        'CONFLICT',
        'Another change conflicted with this request. Please retry.'
      );
    default:
      // Log only the SQLSTATE code so constraint detail strings cannot leak user data.
      console.error('[DB_ERROR]', { code });
      return apiError(
        500,
        'INTERNAL_ERROR',
        'Something went wrong while processing your request.'
      );
  }
}