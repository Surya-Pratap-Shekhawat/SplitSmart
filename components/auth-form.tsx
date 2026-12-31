'use client';

import { AnimatePresence, motion } from 'framer-motion';
import {
  AlertCircle,
  ArrowRight,
  Eye,
  EyeOff,
  MailCheck,
} from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useMemo, useState, type FormEvent } from 'react';

import { AuthSplitPreview } from '@/components/auth-split-preview';
import {
  Button,
  EASE_EDITORIAL,
  FieldLabel,
  Input,
  StatusBadge,
  cn,
} from '@/components/ui/primitives';
import { useToast } from '@/components/ui/toast';
import { buildAuthHref } from '@/lib/navigation';
import { createClient } from '@/lib/supabase/client';

interface AuthFormProps {
  mode: 'login' | 'signup';
  nextPath: string;
}

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function computePasswordStrength(password: string): 0 | 1 | 2 | 3 {
  if (password.length === 0) {
    return 0;
  }
  let score = 0;
  if (password.length >= 8) score += 1;
  if (password.length >= 12 || (/[a-z]/.test(password) && /[A-Z]/.test(password))) {
    score += 1;
  }
  if (/\d/.test(password) && /[^a-zA-Z0-9]/.test(password)) {
    score += 1;
  }
  if (password.length < 8) {
    return 1;
  }
  return Math.min(3, Math.max(1, score)) as 1 | 2 | 3;
}

const STRENGTH_LABEL: Record<0 | 1 | 2 | 3, string> = {
  0: '',
  1: 'Weak',
  2: 'Fair',
  3: 'Strong',
};

const STRENGTH_BAR_CLASS: Record<0|1 | 2 | 3, string> = {
    0: 'bg-surface-muted',
  1: 'bg-negative',
  2: 'bg-warning',
  3: 'bg-positive',
};

export function AuthForm({ mode, nextPath }: AuthFormProps) {
  const router = useRouter();
  const { toast } = useToast();

  const [displayName, setDisplayName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);

  const [formError, setFormError] = useState<string | null>(null);
  const [duplicateEmail, setDuplicateEmail] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<{
    displayName?: string;
    email?: string;
    password?: string;
  }>({});
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [confirmationEmail, setConfirmationEmail] = useState<string | null>(null);

  const isSignup = mode === 'signup';
  const passwordStrength = useMemo(
    () => (isSignup ? computePasswordStrength(password) : 0),
    [isSignup, password]
  );

  const validate = (): {
    ok: boolean;
    normalizedEmail: string;
    trimmedName: string;
  } => {
    const trimmedName = displayName.trim();
    const normalizedEmail = email.trim().toLowerCase();
    const nextErrors: {
      displayName?: string;
      email?: string;
      password?: string;
    } = {};

    if (isSignup) {
      if (trimmedName.length < 1 || trimmedName.length > 80) {
        nextErrors.displayName = 'Display name must be between 1 and 80 characters.';
      }
    }

    if (!EMAIL_REGEX.test(normalizedEmail)) {
      nextErrors.email = 'Enter a valid email address.';
    }

    if (isSignup) {
      if (password.length < 8) {
        nextErrors.password = 'Password must be at least 8 characters.';
      }
    } else if (password.length === 0) {
      nextErrors.password = 'Enter your password.';
    }

    setFieldErrors(nextErrors);
    return {
      ok: Object.keys(nextErrors).length === 0,
      normalizedEmail,
      trimmedName,
    };
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setFormError(null);
    setDuplicateEmail(false);

    const validation = validate();
    if (!validation.ok) {
      return;
    }

    setIsSubmitting(true);
    try {
      const supabase = createClient();

      if (isSignup) {
        const { data, error } = await supabase.auth.signUp({
          email: validation.normalizedEmail,
          password,
          options: {
            data: {
              display_name: validation.trimmedName,
            },
          },
        });

        if (error) {
          setFormError(error.message);
          return;
        }

        // Guard against Supabase anti-enumeration empty identities array.
        if (
          data.user &&
          Array.isArray(data.user.identities) &&
          data.user.identities.length === 0
        ) {
          setDuplicateEmail(true);
          setFormError(
            'An account with this email already exists. Try signing in instead.'
          );
          return;
        }

        if (data.user && !data.session) {
          setConfirmationEmail(validation.normalizedEmail);
          return;
        }

        toast({
          variant: 'success',
          code: 'READY',
          title: 'Account created',
          description: `Signed in as ${validation.trimmedName}.`,
        });
        router.replace(nextPath);
        router.refresh();
        return;
      }

      const { error } = await supabase.auth.signInWithPassword({
        email: validation.normalizedEmail,
        password,
      });

      if (error) {
        setFormError(error.message);
        return;
      }

      toast({
        variant: 'success',
        code: 'AUTH',
        title: 'Signed in',
      });
      router.replace(nextPath);
      router.refresh();
    } catch {
      setFormError('Network error while contacting authentication service.');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="grid min-h-[calc(100dvh-56px)] lg:grid-cols-[minmax(0,1fr)_minmax(0,1.08fr)]">
      <section className="flex flex-col justify-center px-6 py-12 sm:px-10">
        <div className="mx-auto w-full max-w-[404px]">
          <AnimatePresence mode="wait" initial={false}>
            {confirmationEmail ? (
              <motion.div
                key="confirm-email"
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -8 }}
                transition={{ duration: 0.22, ease: EASE_EDITORIAL }}
                className="space-y-5"
              >
                <div className="inline-flex h-10 w-10 items-center justify-center rounded-lg border border-positive-border bg-positive-soft text-positive">
                  <MailCheck className="h-5 w-5" strokeWidth={1.6} />
                </div>

                <div>
                  <h1 className="text-2xl font-semibold tracking-[-0.03em] text-ink">
                    Confirm your email
                  </h1>
                  <p className="mt-2 text-sm leading-relaxed text-ink-secondary">
                    A verification link was sent to{' '}
                    <span className="font-mono text-[13px] text-ink">
                      {confirmationEmail}
                    </span>
                    . Open it to activate your session before signing in.
                  </p>
                </div>

                <Link
                  href={buildAuthHref('login', nextPath)}
                  className="inline-flex h-10 w-full items-center justify-center gap-2 rounded-lg bg-accent px-4 text-sm font-medium text-accent-ink transition-[background-color,transform] duration-150 hover:bg-accent-hover active:scale-[0.985]"
                >
                  Back to sign in
                  <ArrowRight className="h-4 w-4" strokeWidth={1.6} />
                </Link>
              </motion.div>
            ) : (
              <motion.div
                key={mode}
                initial={{ opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -8 }}
                transition={{ duration: 0.2, ease: EASE_EDITORIAL }}
              >
                <StatusBadge variant="neutral" mono dot>
                  AUTHENTICATED LEDGER
                </StatusBadge>

                <h1 className="mt-4 text-[28px] font-semibold leading-tight tracking-[-0.03em] text-ink">
                  {isSignup ? 'Create your account' : 'Sign in to SplitSmart'}
                </h1>

                <p className="mt-2 text-sm leading-relaxed text-ink-secondary">
                  {isSignup
                    ? 'Start tracking shared expenses with integer-paise splits and atomic settlement records.'
                    : 'Access your shared groups, integer-paise balances, and atomic settlement history.'}
                </p>

                {formError && (
                  <div
                    role="alert"
                    className="mt-5 flex items-start gap-2.5 rounded-lg border border-negative-border bg-negative-soft p-3 text-sm text-negative"
                  >
                    <AlertCircle
                      className="mt-0.5 h-4 w-4 shrink-0"
                      strokeWidth={1.6}
                    />
                    <div className="space-y-1">
                      <p className="leading-snug">{formError}</p>
                      {duplicateEmail && (
                        <Link
                          href={buildAuthHref('login', nextPath)}
                          className="inline-flex items-center gap-1 text-xs font-semibold underline underline-offset-2"
                        >
                          Go to sign in
                        </Link>
                      )}
                    </div>
                  </div>
                )}

                <form
                  onSubmit={(e) => void handleSubmit(e)}
                  noValidate
                  className="mt-6 space-y-4"
                >
                  {isSignup && (
                    <div>
                      <FieldLabel
                        htmlFor="display_name"
                        label="Display name"
                        meta={`${displayName.trim().length}/80`}
                      />
                      <Input
                        id="display_name"
                        name="display_name"
                        type="text"
                        autoComplete="name"
                        placeholder="Aarav Mehta"
                        maxLength={80}
                        hasError={Boolean(fieldErrors.displayName)}
                        value={displayName}
                        onChange={(e) => {
                          setDisplayName(e.target.value);
                          if (fieldErrors.displayName) {
                            setFieldErrors((prev) => ({
                              ...prev,
                              displayName: undefined,
                            }));
                          }
                        }}
                      />
                      {fieldErrors.displayName && (
                        <p className="mt-1.5 text-xs text-negative">
                          {fieldErrors.displayName}
                        </p>
                      )}
                    </div>
                  )}

                  <div>
                    <FieldLabel htmlFor="email" label="Email address" />
                    <Input
                      id="email"
                      name="email"
                      type="email"
                      autoComplete="email"
                      placeholder="name@example.com"
                      hasError={Boolean(fieldErrors.email)}
                      value={email}
                      onChange={(e) => {
                        setEmail(e.target.value);
                        if (fieldErrors.email) {
                          setFieldErrors((prev) => ({
                            ...prev,
                            email: undefined,
                          }));
                        }
                      }}
                    />
                    {fieldErrors.email && (
                      <p className="mt-1.5 text-xs text-negative">
                        {fieldErrors.email}
                      </p>
                    )}
                  </div>

                  <div>
                    <FieldLabel
                      htmlFor="password"
                      label="Password"
                      meta={isSignup ? 'min 8 chars' : undefined}
                    />
                    <Input
                      id="password"
                      name="password"
                      type={showPassword ? 'text' : 'password'}
                      autoComplete={
                        isSignup ? 'new-password' : 'current-password'
                      }
                      placeholder={
                        isSignup ? 'At least 8 characters' : 'Enter password'
                      }
                      hasError={Boolean(fieldErrors.password)}
                      value={password}
                      onChange={(e) => {
                        setPassword(e.target.value);
                        if (fieldErrors.password) {
                          setFieldErrors((prev) => ({
                            ...prev,
                            password: undefined,
                          }));
                        }
                      }}
                      rightSlot={
                        <button
                          type="button"
                          onClick={() => setShowPassword((prev) => !prev)}
                          aria-label={
                            showPassword ? 'Hide password' : 'Show password'
                          }
                          className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-ink-muted transition-colors duration-150 hover:bg-surface-subtle hover:text-ink"
                        >
                          {showPassword ? (
                            <EyeOff className="h-4 w-4" strokeWidth={1.6} />
                          ) : (
                            <Eye className="h-4 w-4" strokeWidth={1.6} />
                          )}
                        </button>
                      }
                    />

                    {isSignup && passwordStrength > 0 && (
                      <div className="mt-2 flex items-center gap-2">
                        <div className="grid flex-1 grid-cols-3 gap-1">
                          {[1, 2, 3].map((segment) => (
                            <span
                              key={segment}
                              className={cn(
                                'h-1 rounded-full transition-colors duration-150',
                                segment <= passwordStrength
                                  ? STRENGTH_BAR_CLASS[passwordStrength]
                                  : 'bg-surface-muted'
                              )}
                            />
                          ))}
                        </div>
                        <span className="font-mono text-[10px] uppercase tracking-[0.06em] text-ink-muted">
                          {STRENGTH_LABEL[passwordStrength]}
                        </span>
                      </div>
                    )}

                    {fieldErrors.password && (
                      <p className="mt-1.5 text-xs text-negative">
                        {fieldErrors.password}
                      </p>
                    )}
                  </div>

                  <Button
                    type="submit"
                    size="lg"
                    isLoading={isSubmitting}
                    className="mt-2 w-full"
                  >
                    {isSignup ? 'Create account' : 'Sign in'}
                    <ArrowRight className="h-4 w-4" strokeWidth={1.6} />
                  </Button>
                </form>

                <p className="mt-6 text-center text-sm text-ink-secondary">
                  {isSignup ? (
                    <>
                      Already have an account?{' '}
                      <Link
                        href={buildAuthHref('login', nextPath)}
                        className="font-medium text-ink underline decoration-line-strong underline-offset-4 transition-colors duration-150 hover:text-brand hover:decoration-brand"
                      >
                        Sign in
                      </Link>
                    </>
                  ) : (
                    <>
                      New to SplitSmart?{' '}
                      <Link
                        href={buildAuthHref('signup', nextPath)}
                        className="font-medium text-ink underline decoration-line-strong underline-offset-4 transition-colors duration-150 hover:text-brand hover:decoration-brand"
                      >
                        Create account
                      </Link>
                    </>
                  )}
                </p>

                <div className="mt-8 border-t border-line pt-4">
                  <p className="font-mono text-[11px] leading-relaxed text-ink-muted">
                    Session cookies refreshed via proxy.ts · Passwords hashed by
                    Supabase Auth
                  </p>
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      </section>

      <AuthSplitPreview />
    </div>
  );
}