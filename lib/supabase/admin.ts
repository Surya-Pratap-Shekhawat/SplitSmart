import 'server-only';

/**
 * Elevated Supabase client.
 *
 * Bypasses RLS. Never use for routine group reads/writes, and NEVER use to call
 * RPCs that rely on `auth.uid()` (such as `record_settlement_atomic`). Only use
 * after explicit server-side auth + group-admin checks (e.g., looking up a user
 * profile by email during an invite flow).
 */
import { createClient } from '@supabase/supabase-js';

import { getPublicSupabaseEnv } from './env';

function getServerSecretKey(): string {
  const rawSecretKey = process.env.SUPABASE_SECRET_KEY;
  const secretKey = typeof rawSecretKey === 'string' ? rawSecretKey.trim() : '';

  if (!secretKey) {
    throw new Error(
      'Missing SUPABASE_SECRET_KEY. Add your server-only sb_secret_... key to .env.local without any public prefix.'
    );
  }

  if (secretKey.toLowerCase().startsWith('sb_publishable_')) {
    throw new Error(
      'Invalid SUPABASE_SECRET_KEY: detected a publishable key prefix (sb_publishable_). Provide your server-only sb_secret_... key.'
    );
  }

  return secretKey;
}

export function createAdminClient() {
  // Validate lazily at call time so `next build` does not fail when runtime secrets
  // are absent during static build analysis.
  const { url } = getPublicSupabaseEnv();
  const secretKey = getServerSecretKey();

  return createClient(url, secretKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
      detectSessionInUrl: false,
    },
  });
}