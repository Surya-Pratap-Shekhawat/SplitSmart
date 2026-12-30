import { createServerClient } from '@supabase/ssr';
import { cookies } from 'next/headers';

import { getPublicSupabaseEnv } from './env';

export async function createClient() {
  const { url, publishableKey } = getPublicSupabaseEnv();
  // Always create a fresh client per request so user sessions never leak across requests.
  const cookieStore = await cookies();

  return createServerClient(url, publishableKey, {
    cookies: {
      getAll() {
        return cookieStore.getAll();
      },
      setAll(cookiesToSet) {
        for (const { name, value, options } of cookiesToSet) {
          try {
            cookieStore.set(name, value, options);
          } catch {
            // Server Components cannot mutate response cookies directly in Next.js.
            // Ignoring this write is safe here because proxy.ts refreshes session cookies on each request.
          }
        }
      },
    },
  });
}

export type ServerSupabaseClient = Awaited<ReturnType<typeof createClient>>;