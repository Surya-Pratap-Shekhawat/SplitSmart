import { Suspense } from 'react';
import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { AlertCircle } from 'lucide-react';

import {
  ProfileStudio,
  type ProfileRecord,
} from '@/components/profile-studio';
import { Skeleton, SurfaceCard } from '@/components/ui/primitives';
import { createClient } from '@/lib/supabase/server';

export const metadata: Metadata = {
  title: 'Profile & UPI Handle',
};

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function ProfilePageFallback() {
  return (
    <section className="mx-auto max-w-5xl px-4 py-10 sm:px-6">
      <div className="mb-8 space-y-2 border-b border-line pb-5">
        <Skeleton className="h-8 w-72" />
        <Skeleton className="h-4 w-96 max-w-full" />
      </div>
      <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,0.95fr)]">
        <Skeleton className="h-[340px] w-full rounded-xl" />
        <Skeleton className="h-[380px] w-full rounded-xl" />
      </div>
      <Skeleton className="mt-6 h-20 w-full rounded-xl" />
    </section>
  );
}

async function ProfileContent() {
  const supabase = await createClient();
  const { data: claimsData, error: claimsError } =
    await supabase.auth.getClaims();

  const sub =
    typeof claimsData?.claims?.sub === 'string'
      ? claimsData.claims.sub
      : null;

  if (claimsError || !sub || !UUID_REGEX.test(sub)) {
    redirect('/login?next=/profile');
  }

  const { data: row, error: profileError } = await supabase
    .from('users')
    .select('id, display_name, email, upi_id, created_at')
    .eq('id', sub)
    .maybeSingle();

  if (
    profileError ||
    !row ||
    typeof row.id !== 'string' ||
    typeof row.display_name !== 'string' ||
    (row.email !== null && typeof row.email !== 'string') ||
    (row.upi_id !== null && typeof row.upi_id !== 'string') ||
    typeof row.created_at !== 'string'
  ) {
    return (
      <section className="mx-auto flex min-h-[calc(100dvh-56px)] max-w-xl items-center px-4 py-16">
        <SurfaceCard elevated className="w-full p-7">
          <div className="flex items-start gap-3">
            <AlertCircle
              className="mt-0.5 h-5 w-5 shrink-0 text-negative"
              strokeWidth={1.6}
            />
            <div>
              <h1 className="text-lg font-semibold tracking-[-0.02em] text-ink">
                Profile record unavailable
              </h1>
              <p className="mt-1.5 text-sm leading-relaxed text-ink-secondary">
                Profile record unavailable. Please sign out and sign in again.
              </p>
              <div className="mt-5 flex flex-wrap gap-2.5">
                <Link
                  href="/login?next=/profile"
                  className="inline-flex h-9 items-center justify-center rounded-lg bg-accent px-4 text-[13px] font-medium text-accent-ink hover:bg-accent-hover"
                >
                  Sign in again
                </Link>
                <Link
                  href="/groups"
                  className="inline-flex h-9 items-center justify-center rounded-lg border border-line bg-surface px-4 text-[13px] font-medium text-ink hover:bg-surface-subtle"
                >
                  Go to groups
                </Link>
              </div>
            </div>
          </div>
        </SurfaceCard>
      </section>
    );
  }

  const initialProfile: ProfileRecord = {
    id: row.id,
    display_name: row.display_name,
    email: row.email,
    upi_id: row.upi_id,
    created_at: row.created_at,
  };

  return <ProfileStudio initialProfile={initialProfile} />;
}

export default function ProfilePage() {
  return (
    <Suspense fallback={<ProfilePageFallback />}>
      <ProfileContent />
    </Suspense>
  );
}