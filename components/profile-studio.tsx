'use client';

import { AnimatePresence, motion } from 'framer-motion';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Copy,
  Download,
  Lock,
  QrCode,
  RefreshCw,
  RotateCcw,
  X,
} from 'lucide-react';
import { useRouter } from 'next/navigation';
import { QRCodeSVG } from 'qrcode.react';
import {
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from 'react';

import { formatPaise } from '@/components/money-text';
import {
  Button,
  EASE_EDITORIAL,
  FieldLabel,
  Input,
  Keycap,
  SPRING_SNAPPY,
  StatusBadge,
  SurfaceCard,
  cn,
} from '@/components/ui/primitives';
import { useToast } from '@/components/ui/toast';
import { buildUpiUri } from '@/lib/settlement';

export interface ProfileRecord {
  id: string;
  display_name: string;
  email: string | null;
  upi_id: string | null;
  created_at: string;
}

const UPI_REGEX = /^[a-zA-Z0-9._-]{2,}@[a-zA-Z]{2,}$/;
const MAX_UPI_LENGTH = 100;
const MAX_DISPLAY_NAME_LENGTH = 80;
const SAMPLE_NOTE = 'SplitSmart settlement';

const SAMPLE_AMOUNTS: readonly { label: string; paise: number }[] = [
  { label: '₹100', paise: 10000 },
  { label: '₹500', paise: 50000 },
  { label: '₹1,250', paise: 125000 },
];

const UTC_MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

function formatUtcDate(iso: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) {
    return '—';
  }
  const day = String(parsed.getUTCDate()).padStart(2, '0');
  const month = UTC_MONTHS[parsed.getUTCMonth()] ?? '';
  const year = parsed.getUTCFullYear();
  return `${day} ${month} ${year}`;
}

function isProfileRecord(value: unknown): value is ProfileRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const rec = value as Record<string, unknown>;
  return (
    typeof rec.id === 'string' &&
    typeof rec.display_name === 'string' &&
    (rec.email === null || typeof rec.email === 'string') &&
    (rec.upi_id === null || typeof rec.upi_id === 'string') &&
    typeof rec.created_at === 'string'
  );
}

function readApiErrorMessage(body: unknown, fallback: string): string {
  if (typeof body !== 'object' || body === null) {
    return fallback;
  }
  const errObj = (body as Record<string, unknown>).error;
  if (typeof errObj !== 'object' || errObj === null) {
    return fallback;
  }
  const msg = (errObj as Record<string, unknown>).message;
  return typeof msg === 'string' && msg.trim().length > 0 ? msg : fallback;
}

export function ProfileStudio({
  initialProfile,
}: {
  initialProfile: ProfileRecord;
}) {
  const router = useRouter();
  const { toast } = useToast();

  const [baseline, setBaseline] = useState<ProfileRecord>(initialProfile);
  const [draftName, setDraftName] = useState(initialProfile.display_name);
  const [draftUpi, setDraftUpi] = useState(initialProfile.upi_id ?? '');
  const [samplePaise, setSamplePaise] = useState(10000);

  const [isSaving, setIsSaving] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveSuccess, setSaveSuccess] = useState(false);
  const [copiedUri, setCopiedUri] = useState(false);
  const [copiedId, setCopiedId] = useState(false);

  const qrContainerRef = useRef<HTMLDivElement>(null);

  const trimmedName = draftName.trim();
  const trimmedUpi = draftUpi.trim();
  const baselineUpi = baseline.upi_id ?? '';

  const nameError =
    trimmedName.length < 1 || trimmedName.length > MAX_DISPLAY_NAME_LENGTH
      ? 'Display name must be between 1 and 80 characters.'
      : null;

  const upiError =
    trimmedUpi.length === 0
      ? null
      : trimmedUpi.length > MAX_UPI_LENGTH
        ? `UPI ID must be ${MAX_UPI_LENGTH} characters or fewer.`
        : !UPI_REGEX.test(trimmedUpi)
          ? 'Expected format like name@okhdfcbank (letters only after @).'
          : null;

  const nameDirty = trimmedName !== baseline.display_name;
  const upiDirty = trimmedUpi !== baselineUpi;
  const dirtyCount = (nameDirty ? 1 : 0) + (upiDirty ? 1 : 0);
  const isDirty = dirtyCount > 0;
  const hasValidationError = Boolean(nameError || upiError);

  const previewUri = useMemo(() => {
    if (trimmedUpi.length === 0 || upiError !== null) {
      return null;
    }
    return buildUpiUri({
      upiId: trimmedUpi,
      displayName: trimmedName.length > 0 ? trimmedName : 'Member',
      amountPaise: samplePaise,
      currency: 'INR',
      note: SAMPLE_NOTE,
    });
  }, [trimmedUpi, upiError, trimmedName, samplePaise]);

  const uriParams = useMemo(() => {
    if (!previewUri) {
      return [];
    }
    try {
      const parsed = new URL(previewUri);
      const keys = [
        { key: 'pa', label: 'Payee handle' },
        { key: 'pn', label: 'Payee name' },
        { key: 'am', label: 'Amount' },
        { key: 'cu', label: 'Currency' },
        { key: 'tn', label: 'Note' },
      ] as const;

      return keys
        .map((entry) => ({
          key: entry.key,
          label: entry.label,
          value: parsed.searchParams.get(entry.key) ?? '',
        }))
        .filter((entry) => entry.value.length > 0);
    } catch {
      return [];
    }
  }, [previewUri]);

  const qrBadgeStatus: { variant: 'positive' | 'neutral' | 'warning'; label: string } =
    previewUri
      ? { variant: 'positive', label: 'READY' }
      : trimmedUpi.length === 0
        ? { variant: 'neutral', label: 'EMPTY' }
        : { variant: 'warning', label: 'INVALID' };

  const applyProfile = (profile: ProfileRecord) => {
    setBaseline(profile);
    setDraftName(profile.display_name);
    setDraftUpi(profile.upi_id ?? '');
  };

  const handleRefreshProfile = async () => {
    setIsRefreshing(true);
    setSaveError(null);
    setSaveSuccess(false);
    try {
      const response = await fetch('/api/profile', {
        method: 'GET',
        credentials: 'same-origin',
        headers: {
          Accept: 'application/json',
        },
      });

      if (response.status === 401) {
        router.replace('/login?next=/profile');
        return;
      }

      const json: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        const message = readApiErrorMessage(
          json,
          'Could not refresh profile from server.'
        );
        setSaveError(message);
        return;
      }

      const nextProfile =
        typeof json === 'object' && json !== null
          ? (json as Record<string, unknown>).profile
          : null;

      if (!isProfileRecord(nextProfile)) {
        setSaveError('Unexpected response format from /api/profile.');
        return;
      }

      applyProfile(nextProfile);
      window.dispatchEvent(
        new CustomEvent('splitsmart:profile-updated', {
          detail: { display_name: nextProfile.display_name },
        })
      );
      toast({
        variant: 'neutral',
        code: 'SYNCED',
        title: 'Profile reloaded',
      });
    } catch {
      setSaveError('Network error while reloading profile.');
    } finally {
      setIsRefreshing(false);
    }
  };

  const submitChanges = async () => {
    if (!isDirty || hasValidationError || isSaving) {
      return;
    }

    setSaveError(null);
    setSaveSuccess(false);

    const payload: { display_name?: string; upi_id?: string } = {};
    if (nameDirty) {
      payload.display_name = trimmedName;
    }
    if (upiDirty) {
      payload.upi_id = trimmedUpi;
    }

    setIsSaving(true);
    try {
      const response = await fetch('/api/profile', {
        method: 'PATCH',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(payload),
      });

      if (response.status === 401) {
        router.replace('/login?next=/profile');
        return;
      }

      const json: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        const message = readApiErrorMessage(json, 'Could not update profile.');
        setSaveError(message);
        toast({
          variant: 'error',
          code: String(response.status),
          title: 'Save failed',
          description: message,
        });
        return;
      }

      const updated =
        typeof json === 'object' && json !== null
          ? (json as Record<string, unknown>).profile
          : null;

      if (!isProfileRecord(updated)) {
        setSaveError('Unexpected response format from /api/profile.');
        return;
      }

      applyProfile(updated);
      setSaveSuccess(true);
      window.dispatchEvent(
        new CustomEvent('splitsmart:profile-updated', {
          detail: { display_name: updated.display_name },
        })
      );
      toast({
        variant: 'success',
        code: 'SAVED',
        title: 'Profile updated',
      });
    } catch {
      setSaveError('Network error while saving profile changes.');
    } finally {
      setIsSaving(false);
    }
  };

  const handleFormSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void submitChanges();
  };

  const handleFormKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault();
      void submitChanges();
    }
  };

  const handleReset = () => {
    setDraftName(baseline.display_name);
    setDraftUpi(baseline.upi_id ?? '');
    setSaveError(null);
    setSaveSuccess(false);
  };

  const handleCopyText = async (
    value: string,
    target: 'uri' | 'id',
    label: string
  ) => {
    try {
      await navigator.clipboard.writeText(value);
      if (target === 'uri') {
        setCopiedUri(true);
        setTimeout(() => setCopiedUri(false), 2000);
      } else {
        setCopiedId(true);
        setTimeout(() => setCopiedId(false), 2000);
      }
      toast({
        variant: 'success',
        code: 'COPIED',
        title: `${label} copied`,
      });
    } catch {
      toast({
        variant: 'error',
        code: 'CLIPBOARD',
        title: `Could not copy ${label.toLowerCase()}`,
      });
    }
  };

  const handleDownloadSvg = () => {
    const svgElement = qrContainerRef.current?.querySelector('svg');
    if (!svgElement) {
      return;
    }

    try {
      const serializer = new XMLSerializer();
      const rawSvg = serializer.serializeToString(svgElement);
      const xmlDocument = rawSvg.startsWith('<?xml')
        ? rawSvg
        : `<?xml version="1.0" encoding="UTF-8"?>\n${rawSvg}`;

      const blob = new Blob([xmlDocument], {
        type: 'image/svg+xml;charset=utf-8',
      });
      const objectUrl = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = objectUrl;
      anchor.download = 'splitsmart-upi-qr.svg';
      document.body.appendChild(anchor);
      anchor.click();
      document.body.removeChild(anchor);
      setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);

      toast({
        variant: 'success',
        code: 'SVG',
        title: 'QR downloaded',
        description: 'splitsmart-upi-qr.svg',
      });
    } catch {
      toast({
        variant: 'error',
        code: 'EXPORT',
        title: 'Could not export QR SVG',
      });
    }
  };

  return (
    <div className="mx-auto max-w-5xl px-4 py-10 sm:px-6">
      <header className="flex flex-wrap items-end justify-between gap-4 border-b border-line pb-6">
        <div>
          <h1 className="text-[28px] font-semibold tracking-[-0.03em] text-ink">
            Profile &amp; Payment Handle
          </h1>
          <p className="mt-1.5 text-sm text-ink-secondary">
            Manage your display name and optional UPI ID used to generate INR
            settlement deep links.
          </p>
        </div>

        <Button
          variant="secondary"
          size="sm"
          isLoading={isRefreshing}
          onClick={() => void handleRefreshProfile()}
        >
          <RefreshCw className="h-3.5 w-3.5" strokeWidth={1.6} />
          Reload
        </Button>
      </header>

      <div className="mt-6 grid items-start gap-6 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,0.95fr)]">
        <SurfaceCard elevated className="overflow-hidden">
          <div className="flex items-center justify-between gap-3 border-b border-line bg-surface-subtle px-5 py-3.5">
            <h2 className="text-sm font-semibold tracking-[-0.02em] text-ink">
              Account Identity
            </h2>
            <AnimatePresence initial={false}>
              {isDirty && (
                <motion.div
                  initial={{ opacity: 0, scale: 0.96 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.96 }}
                  transition={{ duration: 0.15, ease: EASE_EDITORIAL }}
                >
                  <StatusBadge variant="warning" dot>
                    {dirtyCount} unsaved {dirtyCount === 1 ? 'change' : 'changes'}
                  </StatusBadge>
                </motion.div>
              )}
            </AnimatePresence>
          </div>

          <form
            onSubmit={handleFormSubmit}
            onKeyDown={handleFormKeyDown}
            noValidate
          >
            <div className="space-y-5 p-5">
              <div>
                <FieldLabel
                  htmlFor="profile_email"
                  label="Email address"
                  meta={
                    <span className="inline-flex items-center gap-1">
                      <Lock className="h-3 w-3" strokeWidth={1.6} />
                      Auth synced · Private to you
                    </span>
                  }
                />
                <Input
                  id="profile_email"
                  type="email"
                  value={baseline.email ?? 'No email linked'}
                  disabled
                  readOnly
                />
              </div>

              <div>
                <FieldLabel
                  htmlFor="profile_display_name"
                  label="Display name"
                  meta={`${trimmedName.length}/${MAX_DISPLAY_NAME_LENGTH}`}
                />
                <Input
                  id="profile_display_name"
                  type="text"
                  maxLength={MAX_DISPLAY_NAME_LENGTH}
                  placeholder="Your name in shared groups"
                  hasError={Boolean(nameError)}
                  value={draftName}
                  onChange={(e) => {
                    setDraftName(e.target.value);
                    setSaveSuccess(false);
                    setSaveError(null);
                  }}
                />
                {nameError && (
                  <p className="mt-1.5 text-xs text-negative">{nameError}</p>
                )}
              </div>

              <div>
                <FieldLabel
                  htmlFor="profile_upi_id"
                  label="UPI ID (optional)"
                  meta={`${trimmedUpi.length}/${MAX_UPI_LENGTH}`}
                />
                <Input
                  id="profile_upi_id"
                  type="text"
                  mono
                  maxLength={MAX_UPI_LENGTH}
                  placeholder="name@okhdfcbank"
                  hasError={Boolean(upiError)}
                  value={draftUpi}
                  onChange={(e) => {
                    setDraftUpi(e.target.value);
                    setSaveSuccess(false);
                    setSaveError(null);
                  }}
                  rightSlot={
                    draftUpi.length > 0 ? (
                      <button
                        type="button"
                        onClick={() => {
                          setDraftUpi('');
                          setSaveSuccess(false);
                          setSaveError(null);
                        }}
                        aria-label="Clear UPI ID"
                        className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-ink-muted transition-colors duration-150 hover:bg-surface-subtle hover:text-ink"
                      >
                        <X className="h-3.5 w-3.5" strokeWidth={1.6} />
                      </button>
                    ) : undefined
                  }
                />
                {upiError ? (
                  <p className="mt-1.5 text-xs text-negative">{upiError}</p>
                ) : (
                  <p className="mt-1.5 text-xs leading-relaxed text-ink-muted">
                    Matches <span className="font-mono">handle@provider</span>.
                    Peer email addresses are never exposed inside groups; only
                    your display name and optional UPI handle are shared for
                    INR settlements.
                  </p>
                )}
              </div>

              <AnimatePresence initial={false}>
                {saveError && (
                  <motion.div
                    initial={{ opacity: 0, y: 4 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: -4 }}
                    transition={{ duration: 0.16, ease: EASE_EDITORIAL }}
                    role="alert"
                    className="flex items-start gap-2 rounded-lg border border-negative-border bg-negative-soft p-3 text-xs text-negative"
                  >
                    <AlertCircle
                      className="mt-0.5 h-3.5 w-3.5 shrink-0"
                      strokeWidth={1.6}
                    />
                    <span>{saveError}</span>
                  </motion.div>
                )}
                {saveSuccess && !isDirty && (
                  <motion.div
                    initial={{ opacity: 0, y: 4 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: -4 }}
                    transition={{ duration: 0.16, ease: EASE_EDITORIAL }}
                    role="status"
                    className="flex items-center gap-2 rounded-lg border border-positive-border bg-positive-soft p-3 text-xs text-positive"
                  >
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0" strokeWidth={1.6} />
                    <span>Changes persisted to Postgres via PATCH /api/profile.</span>
                  </motion.div>
                )}
              </AnimatePresence>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line bg-surface-subtle px-5 py-3.5">
              <div className="hidden items-center gap-1.5 text-[11px] text-ink-muted sm:flex">
                <Keycap>Ctrl</Keycap>
                <span>+</span>
                <Keycap>Enter</Keycap>
                <span className="ml-1">to save</span>
              </div>

              <div className="flex w-full items-center justify-end gap-2 sm:w-auto">
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={!isDirty || isSaving}
                  onClick={handleReset}
                >
                  <RotateCcw className="h-3.5 w-3.5" strokeWidth={1.6} />
                  Reset
                </Button>
                <Button
                  type="submit"
                  variant="primary"
                  size="sm"
                  isLoading={isSaving}
                  disabled={!isDirty || hasValidationError}
                >
                  Save changes
                </Button>
              </div>
            </div>
          </form>
        </SurfaceCard>

        <SurfaceCard elevated registrationMarks className="overflow-hidden">
          <div className="flex items-center justify-between gap-3 border-b border-line bg-surface-subtle px-5 py-3.5">
            <h2 className="text-sm font-semibold tracking-[-0.02em] text-ink">
              UPI Deep-Link Studio
            </h2>
            <StatusBadge variant={qrBadgeStatus.variant} mono dot>
              {qrBadgeStatus.label}
            </StatusBadge>
          </div>

          <div className="space-y-4 p-5">
            <div className="flex items-center justify-between gap-3">
              <span className="font-mono text-[10px] font-medium tracking-[0.06em] text-ink-muted uppercase">
                Sample amount
              </span>
              <div
                role="group"
                aria-label="Sample payment amount"
                className="inline-flex items-center rounded-lg border border-line bg-surface-subtle p-0.5"
              >
                {SAMPLE_AMOUNTS.map((chip) => {
                  const active = samplePaise === chip.paise;
                  return (
                    <button
                      key={chip.paise}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setSamplePaise(chip.paise)}
                      className={cn(
                        'money-nums relative z-10 cursor-pointer rounded-md px-2.5 py-1 text-xs font-medium transition-colors duration-150',
                        active
                          ? 'text-ink'
                          : 'text-ink-muted hover:text-ink-secondary'
                      )}
                    >
                      {active && (
                        <motion.span
                          layoutId="upi-sample-chip"
                          transition={SPRING_SNAPPY}
                          className="absolute inset-0 -z-10 rounded-md border border-line bg-surface"
                        />
                      )}
                      {chip.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="ledger-grid flex flex-col items-center justify-center rounded-lg border border-line bg-surface-subtle/60 px-4 py-6">
              {previewUri ? (
                <>
                  <div
                    ref={qrContainerRef}
                    className="rounded-lg border border-[#DDD8CC] bg-[#FFFFFF] p-3.5"
                  >
                    <QRCodeSVG
                      value={previewUri}
                      size={184}
                      level="M"
                      bgColor="#FFFFFF"
                      fgColor="#141413"
                    />
                  </div>
                  <p className="mt-3 text-center text-xs text-ink-secondary">
                    Sample{' '}
                    <span className="money-nums font-medium text-ink">
                      {formatPaise(samplePaise, 'INR')}
                    </span>{' '}
                    INR payment to{' '}
                    <span className="font-medium text-ink">
                      {trimmedName || 'Member'}
                    </span>
                  </p>
                </>
              ) : (
                <div className="flex w-full flex-col items-center rounded-lg border border-dashed border-line-strong bg-surface/70 px-6 py-10 text-center">
                  <div className="inline-flex h-10 w-10 items-center justify-center rounded-lg border border-line bg-surface-subtle text-ink-muted">
                    <QrCode className="h-5 w-5" strokeWidth={1.6} />
                  </div>
                  <p className="mt-3 text-[13px] font-medium text-ink">
                    {trimmedUpi.length === 0
                      ? 'No UPI handle entered'
                      : 'UPI handle format invalid'}
                  </p>
                  <p className="mt-1 max-w-[240px] text-xs leading-relaxed text-ink-muted">
                    Enter a valid UPI handle like{' '}
                    <span className="font-mono text-ink-secondary">
                      name@okhdfcbank
                    </span>{' '}
                    to render a scannable settlement QR.
                  </p>
                </div>
              )}
            </div>

            {previewUri && (
              <>
                <div className="overflow-hidden rounded-lg border border-line bg-surface">
                  <div className="border-b border-line bg-surface-subtle px-3 py-1.5 font-mono text-[10px] font-medium tracking-[0.06em] text-ink-muted uppercase">
                    URI Parameter Anatomy
                  </div>
                  <dl className="divide-y divide-line">
                    {uriParams.map((entry) => (
                      <div
                        key={entry.key}
                        className="flex items-baseline justify-between gap-3 px-3 py-1.5 text-xs"
                      >
                        <dt className="flex shrink-0 items-center gap-2">
                          <span className="money-nums rounded border border-brand-border bg-brand-soft px-1.5 py-0.5 text-[10px] font-medium text-brand">
                            {entry.key}
                          </span>
                          <span className="text-ink-muted">{entry.label}</span>
                        </dt>
                        <dd className="money-nums truncate text-right text-[11.5px] text-ink">
                          {entry.value}
                        </dd>
                      </div>
                    ))}
                  </dl>
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() =>
                      void handleCopyText(previewUri, 'uri', 'UPI URI')
                    }
                  >
                    {copiedUri ? (
                      <Check
                        className="h-3.5 w-3.5 text-positive"
                        strokeWidth={1.6}
                      />
                    ) : (
                      <Copy className="h-3.5 w-3.5" strokeWidth={1.6} />
                    )}
                    {copiedUri ? 'Copied' : 'Copy URI'}
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={handleDownloadSvg}
                  >
                    <Download className="h-3.5 w-3.5" strokeWidth={1.6} />
                    Download SVG
                  </Button>
                </div>
              </>
            )}
          </div>
        </SurfaceCard>
      </div>

      <SurfaceCard className="mt-6 grid divide-y divide-line overflow-hidden sm:grid-cols-2 sm:divide-x sm:divide-y-0">
        <div className="flex items-center justify-between gap-4 px-5 py-4">
          <div className="min-w-0 flex-1">
            <p className="font-mono text-[10px] font-medium tracking-[0.08em] text-ink-muted uppercase">
              Account ID
            </p>
            <p className="money-nums mt-1 truncate text-xs font-medium text-ink">
              {baseline.id}
            </p>
          </div>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => void handleCopyText(baseline.id, 'id', 'Account ID')}
            aria-label="Copy account ID"
          >
            {copiedId ? (
              <Check className="h-3.5 w-3.5 text-positive" strokeWidth={1.6} />
            ) : (
              <Copy className="h-3.5 w-3.5" strokeWidth={1.6} />
            )}
            {copiedId ? 'Copied' : 'Copy'}
          </Button>
        </div>

        <div className="px-5 py-4">
          <p className="font-mono text-[10px] font-medium tracking-[0.08em] text-ink-muted uppercase">
            Member since
          </p>
          <p className="money-nums mt-1 text-xs font-medium text-ink">
            {formatUtcDate(baseline.created_at)}
          </p>
        </div>
      </SurfaceCard>
    </div>
  );
}