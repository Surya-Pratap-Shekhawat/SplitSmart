'use client';

import { motion } from 'framer-motion';
import { useMemo, useState } from 'react';

import {
  MoneyText,
  formatPaise,
  parseRupeeInputToPaise,
} from '@/components/money-text';
import {
  SPRING_SNAPPY,
  StatusBadge,
  SurfaceCard,
  cn,
} from '@/components/ui/primitives';
import { computeSplits } from '@/lib/settlement';

type PreviewMode = 'equal' | 'percent';
type PreviewView = 'ledger' | 'payload';

interface DemoParticipant {
  userId: string;
  rank: number;
  tag: string;
  name: string;
  initial: string;
  percentBps: number;
  segmentClass: string;
  dotClass: string;
}

const PARTICIPANTS: readonly DemoParticipant[] = [
  {
    userId: '01000000-0000-4000-8000-000000000001',
    rank: 1,
    tag: '01-a',
    name: 'Aarav',
    initial: 'A',
    percentBps: 3333,
    segmentClass: 'bg-brand',
    dotClass: 'bg-brand',
  },
  {
    userId: '02000000-0000-4000-8000-000000000002',
    rank: 2,
    tag: '02-d',
    name: 'Diya',
    initial: 'D',
    percentBps: 3333,
    segmentClass: 'bg-ink',
    dotClass: 'bg-ink',
  },
  {
    userId: '03000000-0000-4000-8000-000000000003',
    rank: 3,
    tag: '03-k',
    name: 'Kabir',
    initial: 'K',
    percentBps: 3334,
    segmentClass: 'bg-ink-muted',
    dotClass: 'bg-ink-muted',
  },
];

const PRESET_AMOUNTS: readonly { label: string; raw: string; paise: number }[] = [
  { label: '₹100', raw: '100.00', paise: 10000 },
  { label: '₹250', raw: '250.00', paise: 25000 },
  { label: '₹1,000', raw: '1000.00', paise: 100000 },
  { label: '₹10,000.01', raw: '10000.01', paise: 1000001 },
];

const MIN_THREE_WAY_PAISE = 3;

export function AuthSplitPreview() {
  const [mode, setMode] = useState<PreviewMode>('equal');
  const [view, setView] = useState<PreviewView>('ledger');
  const [rawAmount, setRawAmount] = useState('100.00');
  const [activePaise, setActivePaise] = useState(10000);

  const parsedPaise = useMemo(
    () => parseRupeeInputToPaise(rawAmount),
    [rawAmount]
  );

  const inputError = useMemo(() => {
    if (rawAmount.trim() === '') {
      return 'Enter an amount in INR (up to 2 decimal places).';
    }
    if (parsedPaise === null) {
      return 'Use digits only with at most 2 decimals (max 999,999,999.99).';
    }
    if (parsedPaise < MIN_THREE_WAY_PAISE) {
      return 'Minimum ₹0.03 required so each of the 3 participants owes at least ₹0.01.';
    }
    return null;
  }, [rawAmount, parsedPaise]);

  const handleAmountChange = (nextValue: string) => {
    setRawAmount(nextValue);
    const nextPaise = parseRupeeInputToPaise(nextValue);
    if (nextPaise !== null && nextPaise >= MIN_THREE_WAY_PAISE) {
      setActivePaise(nextPaise);
    }
  };

  const calculation = useMemo(() => {
    const splitsInput =
      mode === 'equal'
        ? PARTICIPANTS.map((p) => ({ userId: p.userId }))
        : PARTICIPANTS.map((p) => ({
            userId: p.userId,
            percentBps: p.percentBps,
          }));

    const computed = computeSplits({
      amountPaise: activePaise,
      paidBy: PARTICIPANTS[0]!.userId,
      splitType: mode,
      splits: splitsInput,
    });

    const totalBig = BigInt(activePaise);
    let exactSumBig = BigInt(0);
    let floorSumBig = BigInt(0);

    const byId = new Map(PARTICIPANTS.map((p) => [p.userId, p]));

    const rows = computed.map((item) => {
      const participant = byId.get(item.userId)!;
      const shareBig = BigInt(item.amountPaise);
      exactSumBig += shareBig;

      const floorBig =
        mode === 'equal'
          ? totalBig / BigInt(PARTICIPANTS.length)
          : (totalBig * BigInt(item.percentBps ?? participant.percentBps)) /
            BigInt(10000);;

      floorSumBig += floorBig;
      const remainderBig = shareBig - floorBig;

      return {
        ...participant,
        amountPaise: item.amountPaise,
        percentBps: item.percentBps,
        remainderPaise: remainderBig > BigInt(0) ? Number(remainderBig) : 0,
      };
    });

    const driftBig = totalBig - floorSumBig;

    return {
      rows,
      exactSumPaise: Number(exactSumBig),
      floorSumPaise: Number(floorSumBig),
      driftPaise: Number(driftBig),
      deltaPaise: Number(totalBig - exactSumBig),
    };
  }, [activePaise, mode]);

  return (
    <aside className="ledger-grid hidden flex-col justify-between gap-8 border-l border-line bg-surface-subtle/50 p-10 lg:flex xl:p-14">
      <div className="flex items-center justify-between gap-3">
        <span className="font-mono text-[11px] font-medium tracking-[0.08em] text-ink-muted uppercase">
          Live Engine Preview
        </span>
        <span className="rounded-md border border-line bg-surface px-2 py-0.5 font-mono text-[11px] text-ink-secondary">
          lib/settlement/split.ts
        </span>
      </div>

      <SurfaceCard elevated registrationMarks className="overflow-hidden">
        <div className="flex items-center justify-between gap-3 border-b border-line bg-surface-subtle px-5 py-3">
          <span className="text-[13px] font-semibold tracking-[-0.01em] text-ink">
            Split Engine Inspector
          </span>
          <StatusBadge variant="brand" mono dot>
            EXACT PARITY
          </StatusBadge>
        </div>

        <div className="space-y-5 p-5">
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div
              role="group"
              aria-label="Split allocation mode"
              className="inline-flex items-center rounded-lg border border-line bg-surface-subtle p-0.5"
            >
              {(
                [
                  { id: 'equal', label: 'Equal (1/3)' },
                  { id: 'percent', label: 'Percent (33.33 / 33.33 / 33.34)' },
                ] as const
              ).map((option) => {
                const active = mode === option.id;
                return (
                  <button
                    key={option.id}
                    type="button"
                    onClick={() => setMode(option.id)}
                    aria-pressed={active}
                    className={cn(
                      'relative z-10 cursor-pointer rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors duration-150',
                      active
                        ? 'text-ink'
                        : 'text-ink-muted hover:text-ink-secondary'
                    )}
                  >
                    {active && (
                      <motion.span
                        layoutId="auth-mode-pill"
                        transition={SPRING_SNAPPY}
                        className="absolute inset-0 -z-10 rounded-md border border-line bg-surface"
                      />
                    )}
                    {option.label}
                  </button>
                );
              })}
            </div>

            <div
              role="group"
              aria-label="Output format"
              className="inline-flex items-center rounded-lg border border-line bg-surface-subtle p-0.5"
            >
              {(
                [
                  { id: 'ledger', label: 'Ledger' },
                  { id: 'payload', label: 'Payload' },
                ] as const
              ).map((option) => {
                const active = view === option.id;
                return (
                  <button
                    key={option.id}
                    type="button"
                    onClick={() => setView(option.id)}
                    aria-pressed={active}
                    className={cn(
                      'relative z-10 cursor-pointer rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors duration-150',
                      active
                        ? 'text-ink'
                        : 'text-ink-muted hover:text-ink-secondary'
                    )}
                  >
                    {active && (
                      <motion.span
                        layoutId="auth-view-pill"
                        transition={SPRING_SNAPPY}
                        className="absolute inset-0 -z-10 rounded-md border border-line bg-surface"
                      />
                    )}
                    {option.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative flex-1 min-w-[150px]">
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 font-mono text-sm text-ink-muted"
                >
                  ₹
                </span>
                <input
                  type="text"
                  inputMode="decimal"
                  aria-label="Sample bill amount in rupees"
                  value={rawAmount}
                  onChange={(e) => handleAmountChange(e.target.value)}
                  className={cn(
                    'money-nums h-9 w-full rounded-md border bg-surface pr-3 pl-7 text-sm font-medium text-ink transition-colors duration-150 focus:outline-none focus:ring-2',
                    inputError
                      ? 'border-negative focus:border-negative focus:ring-negative/20'
                      : 'border-line hover:border-line-strong focus:border-brand focus:ring-brand/20'
                  )}
                />
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {PRESET_AMOUNTS.map((preset) => {
                  const selected = activePaise === preset.paise && !inputError;
                  return (
                    <button
                      key={preset.paise}
                      type="button"
                      onClick={() => handleAmountChange(preset.raw)}
                      className={cn(
                        'money-nums h-9 cursor-pointer rounded-md border px-2.5 text-xs font-medium transition-[background-color,border-color,color] duration-150',
                        selected
                          ? 'border-accent bg-accent text-accent-ink'
                          : 'border-line bg-surface-subtle text-ink-secondary hover:border-line-strong hover:text-ink'
                      )}
                    >
                      {preset.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {inputError && (
              <p className="text-xs text-negative">{inputError}</p>
            )}
          </div>

          {view === 'ledger' ? (
            <div className="space-y-4">
              <div
                aria-label="Proportional share bar"
                className="flex h-2 w-full gap-px overflow-hidden rounded-full bg-line"
              >
                {calculation.rows.map((row) => (
                  <div
                    key={row.userId}
                    style={{ flexGrow: row.amountPaise }}
                    className={cn('h-full min-w-0', row.segmentClass)}
                    title={`${row.name}: ${formatPaise(row.amountPaise, 'INR')}`}
                  />
                ))}
              </div>

              <div className="divide-y divide-line overflow-hidden rounded-lg border border-line bg-surface">
                {calculation.rows.map((row) => (
                  <div
                    key={row.userId}
                    className="flex items-center justify-between gap-3 px-3.5 py-2.5"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <span
                        aria-hidden="true"
                        className={cn('h-2 w-2 shrink-0 rounded-full', row.dotClass)}
                      />
                      <span className="truncate text-[13px] font-medium text-ink">
                        {row.name}
                      </span>
                      <span className="inline-flex shrink-0 items-center rounded border border-line bg-surface-subtle px-1.5 py-0.5 font-mono text-[10px] text-ink-muted">
                        #{row.rank} · {row.tag}
                      </span>
                      {mode === 'percent' && row.percentBps !== null && (
                        <span className="money-nums inline-flex shrink-0 items-center rounded border border-line bg-surface-subtle px-1.5 py-0.5 text-[10px] text-ink-secondary">
                          {row.percentBps} bps
                        </span>
                      )}
                    </div>

                    <div className="flex shrink-0 items-center gap-2">
                      {row.remainderPaise > 0 && (
                        <StatusBadge variant="brand" mono>
                          +{formatPaise(row.remainderPaise, 'INR')}
                        </StatusBadge>
                      )}
                      <MoneyText
                        amountPaise={row.amountPaise}
                        currency="INR"
                        mutedDecimals
                        className="text-[13px] font-medium"
                      />
                    </div>
                  </div>
                ))}
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="rounded-lg border border-line bg-surface-subtle p-3">
                  <p className="font-mono text-[10px] font-medium tracking-[0.06em] text-ink-muted uppercase">
                    Naive Float Truncation
                  </p>
                  <div className="mt-1.5 flex items-baseline justify-between gap-2">
                    <MoneyText
                      amountPaise={calculation.floorSumPaise}
                      currency="INR"
                      className="text-sm font-medium text-ink-secondary"
                    />
                    {calculation.driftPaise > 0 ? (
                      <span className="money-nums rounded border border-negative-border bg-negative-soft px-1.5 py-0.5 text-[10px] font-medium text-negative">
                        −{formatPaise(calculation.driftPaise, 'INR')} drift
                      </span>
                    ) : (
                      <span className="money-nums rounded border border-line bg-surface px-1.5 py-0.5 text-[10px] font-medium text-ink-muted">
                        no drift
                      </span>
                    )}
                  </div>
                </div>

                <div className="rounded-lg border border-positive-border bg-positive-soft p-3">
                  <p className="font-mono text-[10px] font-medium tracking-[0.06em] text-positive uppercase">
                    SplitSmart BigInt
                  </p>
                  <div className="mt-1.5 flex items-baseline justify-between gap-2">
                    <MoneyText
                      amountPaise={calculation.exactSumPaise}
                      currency="INR"
                      tone="positive"
                      className="text-sm font-semibold"
                    />
                    <span className="money-nums rounded border border-positive-border bg-surface px-1.5 py-0.5 text-[10px] font-medium text-positive">
                      Δ {formatPaise(calculation.deltaPaise, 'INR')}
                    </span>
                  </div>
                </div>
              </div>
            </div>
          ) : (
            <div className="space-y-2.5">
              <div className="overflow-x-auto rounded-lg border border-line bg-surface-subtle p-3.5 font-mono text-[11.5px] leading-relaxed">
                <div className="mb-2 flex items-center justify-between border-b border-line pb-2 text-[10px] uppercase tracking-[0.06em] text-ink-muted">
                  <span>POST /api/groups/{'{id}'}/expenses</span>
                  <span>integer-paise</span>
                </div>
                <pre className="money-nums text-ink-secondary">
                  <code>
                    {'{\n'}
                    {'  '}<span className="text-ink">&quot;amount_paise&quot;</span>:{' '}
                    <span className="text-brand">{activePaise}</span>,{'\n'}
                    {'  '}<span className="text-ink">&quot;currency&quot;</span>:{' '}
                    <span className="text-positive">&quot;INR&quot;</span>,{'\n'}
                    {'  '}<span className="text-ink">&quot;split_type&quot;</span>:{' '}
                    <span className="text-positive">&quot;{mode}&quot;</span>,{'\n'}
                    {'  '}<span className="text-ink">&quot;splits&quot;</span>: [{'\n'}
                    {calculation.rows.map((row, idx) => (
                      <span key={row.userId}>
                        {'    { '}
                        <span className="text-ink">&quot;user_id&quot;</span>:{' '}
                        <span className="text-positive">&quot;{row.userId}&quot;</span>,{' '}
                        <span className="text-ink">&quot;amount_paise&quot;</span>:{' '}
                        <span className="text-brand">{row.amountPaise}</span>
                        {mode === 'percent' && row.percentBps !== null ? (
                          <>
                            , <span className="text-ink">&quot;percent_bps&quot;</span>:{' '}
                            <span className="text-brand">{row.percentBps}</span>
                          </>
                        ) : null}
                        {' }'}
                        {idx < calculation.rows.length - 1 ? ',' : ''}
                        {'\n'}
                      </span>
                    ))}
                    {'  ]\n'}
                    {'}'}
                  </code>
                </pre>
              </div>
              <p className="text-[11px] leading-relaxed text-ink-muted">
                Integer paise end-to-end. Verified by Postgres deferrable trigger
                at COMMIT.
              </p>
            </div>
          )}
        </div>
      </SurfaceCard>

      <div className="grid grid-cols-3 divide-x divide-line border-t border-line pt-5">
        <div className="pr-4">
          <p className="font-mono text-[10px] font-medium tracking-[0.08em] text-ink-muted uppercase">
            Storage
          </p>
          <p className="money-nums mt-1 text-xs font-medium text-ink">
            BIGINT paise
          </p>
        </div>
        <div className="px-4">
          <p className="font-mono text-[10px] font-medium tracking-[0.08em] text-ink-muted uppercase">
            Locking
          </p>
          <p className="money-nums mt-1 text-xs font-medium text-ink">
            FOR NO KEY UPDATE
          </p>
        </div>
        <div className="pl-4">
          <p className="font-mono text-[10px] font-medium tracking-[0.08em] text-ink-muted uppercase">
            Retries
          </p>
          <p className="money-nums mt-1 text-xs font-medium text-ink">
            Idempotency-Key
          </p>
        </div>
      </div>
    </aside>
  );
}