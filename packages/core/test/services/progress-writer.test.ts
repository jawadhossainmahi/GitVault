import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunProgress } from '../../src/domain/run-progress';
import { ProgressWriter } from '../../src/services/progress-writer';

const at = (phase: RunProgress['phase'], percent: number | null = null): RunProgress => ({
  phase, branch: null, branchIndex: null, branchTotal: null,
  transfer: percent === null ? null : { label: 'Downloading', percent, done: null, total: null, bytes: null, rate: null },
});

describe('ProgressWriter', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('writes phase changes at once and coalesces fast updates to the latest one', async () => {
    const written: RunProgress[] = [];
    const w = new ProgressWriter(async (p) => { written.push(p); }, { intervalMs: 800, now: () => Date.now() });
    w.push(at('fetching'));
    w.push(at('fetching', 10)); // new transfer kind: immediate
    w.push(at('fetching', 20));
    w.push(at('fetching', 30));
    w.push(at('fetching', 40));
    await vi.advanceTimersByTimeAsync(0);
    expect(written.map((p) => p.transfer?.percent ?? null)).toEqual([null, 10]);
    await vi.advanceTimersByTimeAsync(800);
    expect(written.map((p) => p.transfer?.percent ?? null)).toEqual([null, 10, 40]); // 20 and 30 skipped
    w.push(at('pushing')); // phase change: immediate
    await vi.advanceTimersByTimeAsync(0);
    expect(written.at(-1)!.phase).toBe('pushing');
    await w.close();
  });

  it('stops writing once closed, and a failing write never throws', async () => {
    let calls = 0;
    const errors: unknown[] = [];
    const w = new ProgressWriter(async () => { calls++; throw new Error('db down'); }, { onError: (e) => errors.push(e) });
    w.push(at('reading'));
    await w.close();
    w.push(at('verifying'));
    await vi.advanceTimersByTimeAsync(2000);
    expect(calls).toBe(1);
    expect(errors).toHaveLength(1);
  });
});
