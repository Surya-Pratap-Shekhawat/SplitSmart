import { Suspense } from 'react';
import type { Metadata } from 'next';

import { AuthForm } from '@/components/auth-form';
import { Skeleton } from '@/components/ui/primitives';
import { sanitizeNextPath } from '@/lib/navigation';

export const metadata: Metadata = {
  title: 'Create account',
};

interface SignupPageProps {
  searchParams: Promise<{ next?: string | string[] }>;
}

function AuthPageFallback() {
  return (
    <div className="grid min-h-[calc(100dvh-56px)] lg:grid-cols-[minmax(0,1fr)_minmax(0,1.08fr)]">
      <div className="flex items-center justify-center px-6 py-12 sm:px-10 lg:border-r lg:border-line">
        <div className="w-full max-w-[404px] space-y-5">
          <Skeleton className="h-5 w-36" />
          <div className="space-y-2">
            <Skeleton className="h-8 w-64" />
            <Skeleton className="h-4 w-full" />
          </div>
          <div className="space-y-4 pt-2">
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full rounded-lg" />
          </div>
        </div>
      </div>
      <div className="hidden ledger-grid bg-surface-subtle/50 p-10 lg:flex lg:items-center lg:justify-center xl:p-14">
        <Skeleton className="h-[440px] w-full max-w-lg rounded-xl" />
      </div>
    </div>
  );
}

async function SignupContent({ searchParams }: SignupPageProps) {
  const params = await searchParams;
  const nextPath = sanitizeNextPath(params.next);

  return <AuthForm mode="signup" nextPath={nextPath} />;
}

export default function SignupPage({ searchParams }: SignupPageProps) {
  return (
    <Suspense fallback={<AuthPageFallback />}>
      <SignupContent searchParams={searchParams} />
    </Suspense>
  );
}