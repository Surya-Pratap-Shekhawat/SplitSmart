export interface PublicSupabaseEnv {
  url: string;
  publishableKey: string;
}

export function getPublicSupabaseEnv(): PublicSupabaseEnv {
  // Static literal property access is required so Next.js inlines public env vars into browser bundles.
  const rawUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const rawPublishableKey = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;

  const url = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!url) {
    throw new Error(
      'Missing NEXT_PUBLIC_SUPABASE_URL. Add it to .env.local and restart the server.'
    );
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    throw new Error(
      'Invalid NEXT_PUBLIC_SUPABASE_URL. Expected a valid http:// or https:// URL.'
    );
  }

  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error(
      'Invalid NEXT_PUBLIC_SUPABASE_URL protocol. Expected http:// or https://.'
    );
  }

  const publishableKey =
    typeof rawPublishableKey === 'string' ? rawPublishableKey.trim() : '';
  if (!publishableKey) {
    throw new Error(
      'Missing NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY. Add your sb_publishable_... key to .env.local and restart the server.'
    );
  }

  if (publishableKey.toLowerCase().startsWith('sb_secret_')) {
    throw new Error(
      'Unsafe NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: detected a secret key prefix (sb_secret_). Never expose a server secret key in public configuration.'
    );
  }

  return { url, publishableKey };
}