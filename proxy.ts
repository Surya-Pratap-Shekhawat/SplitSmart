import { createServerClient } from '@supabase/ssr';
import { type NextRequest, NextResponse } from 'next/server';

import { getPublicSupabaseEnv } from './lib/supabase/env';

const NO_STORE_CACHE_CONTROL = 'private, no-store';

function hasSupabaseCookies(
  request: NextRequest,
  response: NextResponse
): boolean {
  return (
    request.cookies.getAll().some((cookie) => cookie.name.startsWith('sb-')) ||
    response.cookies.getAll().some((cookie) => cookie.name.startsWith('sb-'))
  );
}

function getSafeNextPath(pathname: string, search: string): string {
  const candidate = `${pathname}${search}`;
  if (
    !candidate.startsWith('/') ||
    candidate.startsWith('//') ||
    candidate.includes('\\')
  ) {
    return '/groups';
  }

  try {
    const parsed = new URL(candidate, 'http://localhost');
    if (parsed.origin !== 'http://localhost') {
      return '/groups';
    }
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return '/groups';
  }
}

function redirectWithCookies(
  targetUrl: URL,
  sourceResponse: NextResponse
): NextResponse {
  const redirectResponse = NextResponse.redirect(targetUrl);

  // Copy every cookie set/refreshed during getClaims() so browsers do not lose rotated tokens.
  for (const cookie of sourceResponse.cookies.getAll()) {
    redirectResponse.cookies.set(cookie);
  }

  redirectResponse.headers.set('Cache-Control', NO_STORE_CACHE_CONTROL);
  return redirectResponse;
}

export async function proxy(request: NextRequest) {
  const { url, publishableKey } = getPublicSupabaseEnv();

  let didSetAuthCookie = false;
  let supabaseResponse = NextResponse.next({ request });

  const supabase = createServerClient(url, publishableKey, {
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet) {
        if (cookiesToSet.length > 0) {
          didSetAuthCookie = true;
        }

        for (const { name, value } of cookiesToSet) {
          request.cookies.set(name, value);
        }

        supabaseResponse = NextResponse.next({ request });

        for (const { name, value, options } of cookiesToSet) {
          supabaseResponse.cookies.set(name, value, options);
        }
      },
    },
  });

  // Do not place logic between createServerClient and getClaims() so cookie refresh stays atomic.
  const { data, error } = await supabase.auth.getClaims();

  const isSignedIn =
    !error &&
    typeof data?.claims?.sub === 'string' &&
    data.claims.sub.length > 0;

  const { pathname, search } = request.nextUrl;
  const isApiRoute = pathname === '/api' || pathname.startsWith('/api/');
  const isGroupsPage = pathname === '/groups' || pathname.startsWith('/groups/');
  const isAuthPage =
    pathname === '/login' ||
    pathname.startsWith('/login/') ||
    pathname === '/signup' ||
    pathname.startsWith('/signup/');

  if (
    isApiRoute ||
    isGroupsPage ||
    isAuthPage ||
    didSetAuthCookie ||
    hasSupabaseCookies(request, supabaseResponse)
  ) {
    supabaseResponse.headers.set('Cache-Control', NO_STORE_CACHE_CONTROL);
  }

  // Let /api/* pass through with refreshed cookies so Route Handlers return JSON 401/403.
  if (!isApiRoute && isGroupsPage && !isSignedIn) {
    const loginUrl = request.nextUrl.clone();
    loginUrl.pathname = '/login';
    loginUrl.search = '';
    loginUrl.searchParams.set('next', getSafeNextPath(pathname, search));
    return redirectWithCookies(loginUrl, supabaseResponse);
  }

  // Intentionally do not auto-redirect /login -> /groups here to avoid redirect loops if a
  // session claim looks valid locally but is revoked upstream on a protected route check.
  return supabaseResponse;
}

export const config = {
  matcher: [
    '/((?!_next/static|_next/image|favicon\\.ico|sitemap\\.xml|robots\\.txt|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico|woff|woff2)$).*)',
  ],
};