import { describe, expect, it } from 'vitest';
import { nextRunAfter, staleThresholdMs, upcomingRuns, validateSchedule } from '../../src/domain/schedule';
import { aggregateRunState, assertTransition, canTransition } from '../../src/domain/run-state';
import { deriveJobHealth } from '../../src/domain/job-health';

const t = (iso: string) => new Date(iso);
const HOUR = 3_600_000;

describe('schedule', () => {
  it('validates intervals, times, zones and cron', () => {
    expect(validateSchedule({ kind: 'interval', minutes: 15 })).toEqual([]);
    expect(validateSchedule({ kind: 'interval', minutes: 5 })).toHaveLength(1);
    expect(validateSchedule({ kind: 'daily', time: '25:00', tz: 'UTC' })).toHaveLength(1);
    expect(validateSchedule({ kind: 'daily', time: '02:00', tz: 'Mars/Base' })).toHaveLength(1);
    expect(validateSchedule({ kind: 'cron', expression: 'not cron', tz: 'UTC' })).toHaveLength(1);
    expect(validateSchedule({ kind: 'cron', expression: '* * * * *', tz: 'UTC' })).toHaveLength(1); // every minute: too often
    expect(validateSchedule({ kind: 'cron', expression: '0 */6 * * *', tz: 'Asia/Dhaka' })).toEqual([]);
  });

  it('interval slots are anchored to the creation time', () => {
    const anchor = t('2026-12-24T10:07:00Z');
    expect(nextRunAfter({ kind: 'interval', minutes: 60 }, anchor, t('2026-12-24T10:30:00Z'))).toEqual(t('2026-12-24T11:07:00Z'));
  });

  it('catch-up: after 3 days off, the next run is the first slot AFTER now (runs once, not 72 times)', () => {
    const anchor = t('2026-12-20T00:00:00Z');
    const now = t('2026-12-23T05:30:00Z');
    expect(nextRunAfter({ kind: 'interval', minutes: 60 }, anchor, now)).toEqual(t('2026-12-23T06:00:00Z'));
  });

  it('exactly on a slot moves to the following slot (strictly after now)', () => {
    const anchor = t('2026-12-24T00:00:00Z');
    expect(nextRunAfter({ kind: 'interval', minutes: 60 }, anchor, t('2026-12-24T01:00:00Z'))).toEqual(t('2026-12-24T02:00:00Z'));
  });

  it('daily schedules respect the time zone', () => {
    // 02:00 in Dhaka (UTC+6) = 20:00 UTC the previous day
    const next = nextRunAfter({ kind: 'daily', time: '02:00', tz: 'Asia/Dhaka' }, t('2026-12-01T00:00:00Z'), t('2026-12-24T12:00:00Z'));
    expect(next).toEqual(t('2026-12-24T20:00:00Z'));
  });

  it('upcomingRuns returns increasing times', () => {
    const runs = upcomingRuns({ kind: 'interval', minutes: 30 }, t('2026-12-24T00:00:00Z'), t('2026-12-24T00:10:00Z'), 3);
    expect(runs).toEqual([t('2026-12-24T00:30:00Z'), t('2026-12-24T01:00:00Z'), t('2026-12-24T01:30:00Z')]);
  });

  it('stale threshold is max(2 × interval, 24 h)', () => {
    expect(staleThresholdMs({ kind: 'interval', minutes: 60 })).toBe(24 * HOUR);
    expect(staleThresholdMs({ kind: 'interval', minutes: 24 * 60 })).toBe(48 * HOUR);
  });
});

describe('run state machine', () => {
  it('allows only legal transitions', () => {
    expect(canTransition('queued', 'running')).toBe(true);
    expect(canTransition('running', 'succeeded')).toBe(true);
    expect(canTransition('succeeded', 'running')).toBe(false);
    expect(canTransition('queued', 'succeeded')).toBe(false);
    expect(() => assertTransition('failed', 'queued')).toThrow();
  });

  it('aggregates with priority failed > needs_attention > warnings > succeeded', () => {
    const ok = { action: 'noop' as const, attentionReason: null, warnings: [] };
    const warn = { ...ok, warnings: ['LFS_DETECTED' as const] };
    const att = { action: 'needs-attention' as const, attentionReason: 'diverged' as const, warnings: [] };
    const fail = { action: 'error' as const, attentionReason: null, warnings: [] };
    expect(aggregateRunState([ok, ok])).toBe('succeeded');
    expect(aggregateRunState([ok, warn])).toBe('succeeded_with_warnings');
    expect(aggregateRunState([warn, att])).toBe('needs_attention');
    expect(aggregateRunState([att, fail])).toBe('failed');
  });
});

describe('deriveJobHealth', () => {
  const base = { enabled: true, schedule: { kind: 'interval' as const, minutes: 60 }, createdAt: t('2026-12-01T00:00:00Z'), now: t('2026-12-24T12:00:00Z') };
  it('covers each health value', () => {
    expect(deriveJobHealth({ ...base, enabled: false, lastRunState: null, lastSuccessAt: null })).toBe('disabled');
    expect(deriveJobHealth({ ...base, createdAt: t('2026-12-24T11:00:00Z'), lastRunState: null, lastSuccessAt: null })).toBe('never_run');
    expect(deriveJobHealth({ ...base, lastRunState: null, lastSuccessAt: null })).toBe('stale');
    expect(deriveJobHealth({ ...base, lastRunState: 'needs_attention', lastSuccessAt: t('2026-12-24T11:00:00Z') })).toBe('needs_attention');
    expect(deriveJobHealth({ ...base, lastRunState: 'failed', lastSuccessAt: t('2026-12-24T11:00:00Z') })).toBe('failing');
    expect(deriveJobHealth({ ...base, lastRunState: 'succeeded', lastSuccessAt: t('2026-12-20T00:00:00Z') })).toBe('stale');
    expect(deriveJobHealth({ ...base, lastRunState: 'succeeded_with_warnings', lastSuccessAt: t('2026-12-24T11:00:00Z') })).toBe('warning');
    expect(deriveJobHealth({ ...base, lastRunState: 'succeeded', lastSuccessAt: t('2026-12-24T11:00:00Z') })).toBe('healthy');
  });
});
