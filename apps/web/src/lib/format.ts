import type { JobHealth, RunState, Schedule } from '@gitvault/contracts';

const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [['year', 31_536_000], ['month', 2_592_000], ['week', 604_800], ['day', 86_400], ['hour', 3_600], ['minute', 60], ['second', 1]];

export function relativeTime(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return '—';
  const secs = (new Date(iso).getTime() - now) / 1000;
  if (Math.abs(secs) < 30) return 'just now';
  for (const [unit, size] of UNITS) {
    if (Math.abs(secs) >= size || unit === 'second') return rtf.format(Math.round(secs / size), unit);
  }
  return '—';
}

/** Time until a future moment, compact: "in 2h 13m", "in 4m", "due now". */
export function countdown(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return '—';
  const mins = Math.round((new Date(iso).getTime() - now) / 60_000);
  if (mins <= 0) return 'due now';
  if (mins < 60) return `in ${mins}m`;
  const h = Math.floor(mins / 60);
  if (h < 48) return `in ${h}h${mins % 60 ? ` ${mins % 60}m` : ''}`;
  return `in ${Math.round(h / 24)} days`;
}

export function dateTime(iso: string | null | undefined): string {
  return iso ? new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '—';
}

/** "Jun 30, 2027": one date style everywhere (the same as dateTime without the time). */
export function date(iso: string | null | undefined): string {
  return iso ? new Date(iso).toLocaleDateString(undefined, { dateStyle: 'medium' }) : '—';
}

/** "8:26 PM": time of day only. `seconds` for logs and run timings. */
export function time(iso: string | null | undefined, seconds = false): string {
  return iso ? new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', ...(seconds ? { second: '2-digit' } : {}) }) : '—';
}

export function duration(ms: number | null | undefined): string {
  if (ms == null) return '—';
  if (ms < 1000) return `${ms} ms`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m ${s % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

export function shortSha(sha: string | null | undefined): string {
  return sha ? sha.slice(0, 8) : '—';
}

export function describeSchedule(s: Schedule): string {
  switch (s.kind) {
    case 'interval':
      if (s.minutes % 1440 === 0) return s.minutes === 1440 ? 'Every day' : `Every ${s.minutes / 1440} days`;
      if (s.minutes % 60 === 0) return s.minutes === 60 ? 'Every hour' : `Every ${s.minutes / 60} hours`;
      return `Every ${s.minutes} minutes`;
    case 'daily':
      return `Daily at ${s.time} (${s.tz})`;
    case 'cron':
      return `Cron: ${s.expression} (${s.tz})`;
  }
}

type Tone = 'green' | 'amber' | 'red' | 'blue' | 'slate';

export const HEALTH: Record<JobHealth, { label: string; tone: Tone }> = {
  healthy: { label: 'Healthy', tone: 'green' },
  warning: { label: 'Warning', tone: 'amber' },
  needs_attention: { label: 'Needs attention', tone: 'red' },
  failing: { label: 'Failing', tone: 'red' },
  stale: { label: 'Stale', tone: 'amber' },
  never_run: { label: 'Never run', tone: 'slate' },
  disabled: { label: 'Disabled', tone: 'slate' },
};

export const RUN_STATE: Record<RunState, { label: string; tone: Tone }> = {
  queued: { label: 'Queued', tone: 'blue' },
  running: { label: 'Running', tone: 'blue' },
  succeeded: { label: 'Succeeded', tone: 'green' },
  succeeded_with_warnings: { label: 'Succeeded (warnings)', tone: 'amber' },
  needs_attention: { label: 'Needs attention', tone: 'red' },
  failed: { label: 'Failed', tone: 'red' },
  retrying: { label: 'Retrying', tone: 'amber' },
  interrupted: { label: 'Interrupted', tone: 'amber' },
  cancelled: { label: 'Cancelled', tone: 'slate' },
};

export const ACTIVE_STATES: RunState[] = ['queued', 'running'];

export const WARNING_TEXT: Record<string, string> = {
  LFS_DETECTED: 'Uses Git LFS: large files are NOT included in the backup.',
  SUBMODULES_DETECTED: 'Uses submodules: their contents are NOT included in the backup.',
  CREDENTIAL_EXPIRING: 'A token used by this job expires soon.',
  CREDENTIAL_EXPIRED: 'A token used by this job has expired.',
};

export const TRIGGER_TEXT: Record<string, string> = {
  scheduled: 'Scheduled', catch_up: 'Catch-up', manual: 'Manual', retry: 'Retry', recovery: 'Recovery', change: 'New commits',
};

export function browserTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}
