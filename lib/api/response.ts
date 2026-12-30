import { NextResponse } from 'next/server';
import type { z } from 'zod';

// The first 9 codes match docs/CONTRACT.md (v1).
// The remaining codes are domain/HTTP extensions for settlements, conflicts, and body checks.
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
  // Extensions beyond docs/CONTRACT.md's common code list
  | 'CONFLICT'
  | 'SETTLEMENT_NOT_OWED'
  | 'SETTLEMENT_NOT_DUE'
  | 'SETTLEMENT_EXCEEDS_DEBT'
  | 'SETTLEMENT_CURRENCY_MISMATCH'
  | 'PAYLOAD_TOO_LARGE'
  | 'UNSUPPORTED_MEDIA_TYPE';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DIGITS_ONLY_REGEX = /^\d+$/;
const textEncoder = new TextEncoder();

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
    prefix: 'SETTLEMENT_CURRENCY_MISMATCH:',
    status: 400,
    code: 'SETTLEMENT_CURRENCY_MISMATCH',
    fallback: 'Settlement currency must match the group currency.',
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
  {
    prefix: 'VALIDATION_ERROR:',
    status: 400,
    code: 'VALIDATION_ERROR',
    fallback: 'Invalid request data.',
  },
];

export function mapPgError(err: unknown): NextResponse {
  const { code, message } = readPgErrorInfo(err);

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
    case '23503':
      return apiError(
        400,
        'VALIDATION_ERROR',
        'Referenced record does not exist or is invalid.'
      );
    case '23505':
      return apiError(
        409,
        'CONFLICT',
        'A record with these details already exists.'
      );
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
    case 'PGRST116':
      return apiError(404, 'NOT_FOUND', 'The requested record was not found.');
    default:
      console.error('[DB_ERROR]', { code, message });
      return apiError(
        500,
        'INTERNAL_ERROR',
        'Something went wrong while processing your request.'
      );
  }
}