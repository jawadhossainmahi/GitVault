import { staleThresholdMs } from './schedule';
import type { RunState } from './run-state';
import type { Schedule } from './types';

export const JOB_HEALTH = ['healthy', 'warning', 'needs_attention', 'failing', 'stale', 'never_run', 'disabled'] as const;
export type JobHealth = (typeof JOB_HEALTH)[number];

export interface JobHealthInput {
  enabled: boolean;
  lastRunState: RunState | null; // most recent run, any state
  lastSuccessAt: Date | null;
  createdAt: Date;
  schedule: Schedule;
  now: Date;
}

/** Health shown on the dashboard. Derived, never stored. */
export function deriveJobHealth(i: JobHealthInput): JobHealth {
  if (!i.enabled) return 'disabled';
  if (i.lastRunState === null) {
    // A new job that hasn't run yet is only "stale" once its threshold passes.
    return i.now.getTime() - i.createdAt.getTime() > staleThresholdMs(i.schedule, i.now) ? 'stale' : 'never_run';
  }
  if (i.lastRunState === 'needs_attention') return 'needs_attention';
  if (i.lastRunState === 'failed') return 'failing';
  const reference = i.lastSuccessAt ?? i.createdAt;
  if (i.now.getTime() - reference.getTime() > staleThresholdMs(i.schedule, i.now)) return 'stale';
  if (i.lastRunState === 'succeeded_with_warnings') return 'warning';
  return 'healthy';
}
