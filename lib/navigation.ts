const AUTH_PREFIXES = ['/login', '/signup'] as const;
const LOCAL_ORIGIN = 'http://splitsmart.local';
const CONTROL_CHAR_REGEX = /[\u0000-\u001f\u007f]/;

function hasAuthPrefix(pathname: string): boolean {
  const lower = pathname.toLowerCase();
  return AUTH_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

function containsUnsafePathChars(value: string): boolean {
  if (
    value.includes('\\') ||
    CONTROL_CHAR_REGEX.test(value) ||
    /%5c/i.test(value)
  ) {
    return true;
  }

  try {
    const decoded = decodeURIComponent(value);
    if (
      decoded.includes('\\') ||
      decoded.startsWith('//') ||
      CONTROL_CHAR_REGEX.test(decoded)
    ) {
      return true;
    }
  } catch {
    return true;
  }

  return false;
}

export function sanitizeNextPath(
  raw: string | string[] | undefined,
  fallback = '/groups'
): string {
  const candidate = (Array.isArray(raw) ? raw[0] : raw)?.trim() ?? '';
  if (!candidate || !candidate.startsWith('/') || candidate.startsWith('//')) {
    return fallback;
  }

  if (containsUnsafePathChars(candidate) || hasAuthPrefix(candidate)) {
    return fallback;
  }

  try {
    const parsed = new URL(candidate, LOCAL_ORIGIN);
    if (parsed.origin !== LOCAL_ORIGIN) {
      return fallback;
    }
    if (
      !parsed.pathname.startsWith('/') ||
      parsed.pathname.startsWith('//') ||
      containsUnsafePathChars(parsed.pathname) ||
      hasAuthPrefix(parsed.pathname)
    ) {
      return fallback;
    }
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return fallback;
  }
}

export function buildAuthHref(
  mode: 'login' | 'signup',
  nextPath: string
): string {
  const safeNext = sanitizeNextPath(nextPath);
  const basePath = mode === 'login' ? '/login' : '/signup';
  if (safeNext === '/groups') {
    return basePath;
  }
  return `${basePath}?next=${encodeURIComponent(safeNext)}`;
}