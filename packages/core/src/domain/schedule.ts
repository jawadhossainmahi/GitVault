import { Cron } from 'croner';
import type { Schedule, ValidationIssue } from './types';

export const MIN_INTERVAL_MINUTES = 15;
const MAX_INTERVAL_MINUTES = 7 * 24 * 60;
const DAY_MS = 24 * 60 * 60 * 1000;

function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function dailyToCron(time: string): string {
  const [h, m] = time.split(':');
  return `${Number(m)} ${Number(h)} * * *`;
}

export function validateSchedule(s: Schedule, path = 'schedule'): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  switch (s.kind) {
    case 'interval':
      if (!Number.isInteger(s.minutes) || s.minutes < MIN_INTERVAL_MINUTES || s.minutes > MAX_INTERVAL_MINUTES) {
        issues.push({ path: `${path}.minutes`, message: `Interval must be between ${MIN_INTERVAL_MINUTES} minutes and 7 days.` });
      }
      break;
    case 'daily':
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(s.time)) issues.push({ path: `${path}.time`, message: 'Time must be HH:MM (24-hour).' });
      if (!isValidTimeZone(s.tz)) issues.push({ path: `${path}.tz`, message: `Unknown time zone "${s.tz}".` });
      break;
    case 'cron': {
      if (!isValidTimeZone(s.tz)) issues.push({ path: `${path}.tz`, message: `Unknown time zone "${s.tz}".` });
      try {
        const cron = new Cron(s.expression, { timezone: s.tz, paused: true });
        const runs = cron.nextRuns(2);
        if (runs.length === 2 && runs[1]!.getTime() - runs[0]!.getTime() < MIN_INTERVAL_MINUTES * 60_000) {
          issues.push({ path: `${path}.expression`, message: `Runs must be at least ${MIN_INTERVAL_MINUTES} minutes apart.` });
        }
      } catch {
        issues.push({ path: `${path}.expression`, message: 'Invalid cron expression.' });
      }
      break;
    }
  }
  return issues;
}

/**
 * Next run time strictly after `now`.
 * Returning a time after now (not the next missed slot) is what makes catch-up
 * run exactly once after the PC was off, instead of once per missed slot.
 *
 * Interval slots are anchored: anchor + k × interval, so "every hour" keeps the same minute.
 */
export function nextRunAfter(s: Schedule, anchor: Date, now: Date): Date {
  if (s.kind === 'interval') {
    const step = s.minutes * 60_000;
    const elapsed = now.getTime() - anchor.getTime();
    const k = elapsed < 0 ? 0 : Math.floor(elapsed / step) + 1;
    return new Date(anchor.getTime() + k * step);
  }
  const expression = s.kind === 'daily' ? dailyToCron(s.time) : s.expression;
  const next = new Cron(expression, { timezone: s.tz, paused: true }).nextRun(now);
  if (!next) throw new Error(`Schedule has no future runs: ${expression}`);
  return next;
}

/** Upcoming run times, for the wizard preview. */
export function upcomingRuns(s: Schedule, anchor: Date, now: Date, count: number): Date[] {
  const result: Date[] = [];
  let cursor = now;
  for (let i = 0; i < count; i++) {
    cursor = nextRunAfter(s, anchor, cursor);
    result.push(cursor);
  }
  return result;
}

/** FR-MON-3: a job is stale with no success within max(2 × interval, 24 h). */
export function staleThresholdMs(s: Schedule, now = new Date()): number {
  let typical: number;
  if (s.kind === 'interval') typical = s.minutes * 60_000;
  else if (s.kind === 'daily') typical = DAY_MS;
  else {
    const runs = new Cron(s.expression, { timezone: s.tz, paused: true }).nextRuns(2, now);
    typical = runs.length === 2 ? runs[1]!.getTime() - runs[0]!.getTime() : DAY_MS;
  }
  return Math.max(2 * typical, DAY_MS);
}
