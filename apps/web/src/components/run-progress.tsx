import { useEffect, useState } from 'react';
import { estimateProgressPercent, type RunProgress, type RunState } from '@gitvault/contracts';
import { Icon } from './icons';
import { cn } from './ui';

/** The stages shown to the user ("inspecting" is part of Verify). */
const STAGES: { key: RunProgress['phase']; label: string }[] = [
  { key: 'preparing', label: 'Prepare' },
  { key: 'reading', label: 'Read branches' },
  { key: 'fetching', label: 'Download' },
  { key: 'pushing', label: 'Back up' },
  { key: 'verifying', label: 'Verify' },
];
const stageOf = (p: RunProgress | null) => (!p ? 0 : p.phase === 'inspecting' ? 4 : Math.max(0, STAGES.findIndex((s) => s.key === p.phase)));

/** What is happening right now, in one line: "Downloading 45% · 1.20 MiB at 600 KiB/s". */
export function progressText(p: RunProgress | null, state: RunState): string {
  if (state === 'queued') return 'Waiting for the worker';
  if (!p) return 'Starting…';
  const t = p.transfer;
  const transfer = t ? [`${t.label}${t.percent !== null ? ` ${t.percent}%` : ''}`, t.bytes && t.rate ? `${t.bytes} at ${t.rate}` : t.bytes].filter(Boolean).join(' · ') : null;
  switch (p.phase) {
    case 'preparing': return 'Checking source and destination';
    case 'reading': return 'Reading branches';
    case 'fetching': return transfer ?? 'Downloading new commits';
    case 'pushing': {
      const which = p.branch ? `Backing up ${p.branch}${p.branchTotal && p.branchTotal > 1 ? ` (${p.branchIndex} of ${p.branchTotal})` : ''}` : 'Backing up';
      return transfer ? `${which} · ${transfer}` : which;
    }
    case 'verifying': return 'Verifying the backup';
    case 'inspecting': return 'Final checks';
  }
}

/** Seconds since `iso`, ticking every second (null while not started). */
export function useElapsed(iso: string | null | undefined): number | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!iso) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [iso]);
  return iso ? Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000)) : null;
}

export const clock = (s: number) => (s >= 3600 ? `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`);

/** The bar itself: grows smoothly with the estimate; sweeps when there is nothing to measure yet. */
function Bar({ percent, label, className }: { percent: number | null; label: string; className?: string }) {
  return (
    <div role="progressbar" aria-label="Backup progress" aria-valuemin={0} aria-valuemax={100}
      aria-valuenow={percent === null ? undefined : Math.round(percent)} aria-valuetext={label}
      className={cn('relative h-1.5 overflow-hidden rounded-full bg-sunken', className)}>
      {percent === null
        ? <span className="progress-sweep absolute inset-y-0 w-1/3 rounded-full bg-accent" />
        : <span className="absolute inset-y-0 left-0 rounded-full bg-accent transition-[width] duration-700 ease-out" style={{ width: `${Math.max(2, Math.min(100, percent))}%` }} />}
    </div>
  );
}

/** Compact bar + one line, for lists (Overview, run history, repository page). */
export function RunProgressBar({ progress, state, startedAt, className }: { progress: RunProgress | null; state: RunState; startedAt?: string | null; className?: string }) {
  const elapsed = useElapsed(state === 'running' ? startedAt : null);
  const text = progressText(progress, state);
  return (
    <div className={cn('min-w-0 space-y-1', className)}>
      <Bar percent={progress && state === 'running' ? estimateProgressPercent(progress) : null} label={text} />
      <p className="flex min-w-0 items-baseline justify-between gap-2 text-xs text-muted">
        <span className="truncate" title={text}>{text}</span>
        {elapsed !== null && <span className="shrink-0 tabular-nums">{clock(elapsed)}</span>}
      </p>
    </div>
  );
}

/** Full live view on the run page: stages, bar, what git is doing and how fast. */
export function RunProgressPanel({ progress, state, startedAt }: { progress: RunProgress | null; state: RunState; startedAt: string | null }) {
  const elapsed = useElapsed(state === 'running' ? startedAt : null);
  const current = state === 'queued' ? -1 : stageOf(progress);
  const percent = progress && state === 'running' ? estimateProgressPercent(progress) : null;
  const t = progress?.transfer;
  const text = progressText(progress, state);

  return (
    <section aria-label="Live progress" className="glass animate-rise-in rounded-card p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="flex items-center gap-2.5 text-[15px] font-semibold text-fg">
          <span className="relative flex h-2.5 w-2.5" aria-hidden>
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-accent opacity-60 motion-reduce:animate-none" />
            <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-accent" />
          </span>
          {state === 'queued' ? 'Waiting to start' : 'Backing up now'}
        </p>
        <p className="text-[13px] tabular-nums text-muted">
          {percent !== null && <span className="mr-3">about {Math.round(percent)}%</span>}
          {elapsed !== null && <span title="Time since the backup started">{clock(elapsed)}</span>}
        </p>
      </div>

      <ol className="mt-4 grid grid-cols-5 gap-2" aria-label="Stages">
        {STAGES.map((s, i) => {
          const done = i < current;
          const now = i === current;
          return (
            <li key={s.key} aria-current={now ? 'step' : undefined} className="min-w-0">
              <span className={cn('block h-1 rounded-full transition-colors duration-500', done ? 'bg-accent' : now ? 'bg-accent/60' : 'bg-line-strong')} />
              <span className={cn('mt-2 flex items-center gap-1 truncate text-xs', done ? 'text-fg' : now ? 'font-semibold text-accent-text' : 'text-muted')}>
                {done && <Icon name="check" className="h-3 w-3 shrink-0" />}{s.label}
              </span>
            </li>
          );
        })}
      </ol>

      <Bar percent={percent} label={text} className="mt-4 h-2" />
      <div className="mt-2.5 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-[13px]">
        <span className="min-w-0 text-fg" aria-live="polite">{text}</span>
        {t && (t.total !== null || t.rate) && (
          <span className="tabular-nums text-muted">
            {t.total !== null && t.done !== null && <>{t.done.toLocaleString()} of {t.total.toLocaleString()} objects</>}
            {t.rate && <>{t.total !== null ? ' · ' : ''}{t.rate}</>}
          </span>
        )}
      </div>
      <p className="mt-3 text-xs text-subtle">The percentage is an estimate; the stages and git's own numbers are exact.</p>
    </section>
  );
}
