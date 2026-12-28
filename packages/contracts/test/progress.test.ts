import { describe, expect, it } from 'vitest';
import { estimateProgressPercent, type RunProgress } from '../src/common';

describe('overall progress estimate', () => {
  const p = (x: Partial<RunProgress>): RunProgress => ({ phase: 'preparing', branch: null, branchIndex: null, branchTotal: null, transfer: null, ...x });
  const tr = (label: string, percent: number) => ({ label, percent, done: null, total: null, bytes: null, rate: null });

  it('moves forward through the phases and stays within 0-100', () => {
    const seq = [
      p({}), p({ phase: 'reading' }),
      p({ phase: 'fetching', transfer: tr('Downloading', 50) }),
      p({ phase: 'fetching', transfer: tr('Unpacking', 50) }),
      p({ phase: 'pushing', branchIndex: 1, branchTotal: 2 }),
      p({ phase: 'pushing', branchIndex: 2, branchTotal: 2, transfer: tr('Uploading', 100) }),
      p({ phase: 'verifying' }), p({ phase: 'inspecting' }),
    ].map(estimateProgressPercent);
    for (let i = 1; i < seq.length; i++) expect(seq[i]).toBeGreaterThan(seq[i - 1]!);
    expect(Math.max(...seq)).toBeLessThanOrEqual(100);
  });

  it('copes with missing or odd branch counts', () => {
    expect(estimateProgressPercent(p({ phase: 'pushing', branchIndex: null, branchTotal: null }))).toBe(56);
    expect(estimateProgressPercent(p({ phase: 'pushing', branchIndex: 9, branchTotal: 2 }))).toBeLessThanOrEqual(90);
  });
});
