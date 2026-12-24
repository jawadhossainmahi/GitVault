import { describe, expect, it } from 'vitest';
import { defaultDestination, validateMappings } from '../../src/domain/mapping';
import { findCycle, type SyncEdge } from '../../src/domain/loop-detection';
import type { BranchName } from '../../src/domain/types';

describe('mapping rules', () => {
  it('owned destinations keep the name, shared get the prefix', () => {
    expect(defaultDestination('main' as BranchName, 'owned')).toBe('main');
    expect(defaultDestination('main' as BranchName, 'shared')).toBe('gitvault/main');
  });

  it('enforces the gitvault/ prefix for shared destinations', () => {
    expect(validateMappings([{ source: 'main', destination: 'main' }], 'shared')).toHaveLength(1);
    expect(validateMappings([{ source: 'main', destination: 'gitvault/' }], 'shared').length).toBeGreaterThanOrEqual(1);
    expect(validateMappings([{ source: 'main', destination: 'gitvault/main' }], 'shared')).toEqual([]);
    expect(validateMappings([{ source: 'main', destination: 'main' }], 'owned')).toEqual([]);
  });

  it('rejects empty lists, duplicates and invalid names', () => {
    expect(validateMappings([], 'owned')[0]!.path).toBe('mappings');
    const dup = validateMappings([{ source: 'a', destination: 'x' }, { source: 'a', destination: 'x' }], 'owned');
    expect(dup.map((i) => i.path)).toEqual(['mappings.1.source', 'mappings.1.destination']);
    expect(validateMappings([{ source: '-bad', destination: 'ok' }], 'owned')[0]!.path).toBe('mappings.0.source');
  });
});

const e = (fromRepo: number, fromBranch: string, toRepo: number, toBranch: string): SyncEdge =>
  ({ from: { repoId: fromRepo, branch: fromBranch }, to: { repoId: toRepo, branch: toBranch } });

describe('findCycle', () => {
  it('detects a direct loop', () => {
    const cycle = findCycle([e(1, 'main', 2, 'main')], [e(2, 'main', 1, 'main')]);
    expect(cycle?.map((n) => `${n.repoId}:${n.branch}`)).toEqual(['2:main', '1:main', '2:main']);
  });
  it('detects a 3-hop loop', () => {
    expect(findCycle([e(1, 'a', 2, 'a'), e(2, 'a', 3, 'a')], [e(3, 'a', 1, 'a')])).not.toBeNull();
  });
  it('detects a self-edge (same repo, same branch)', () => {
    expect(findCycle([], [e(1, 'main', 1, 'main')])).not.toBeNull();
  });
  it('allows same repo with a different branch', () => {
    expect(findCycle([], [e(1, 'main', 1, 'gitvault/main')])).toBeNull();
  });
  it('allows the reverse direction on different branches', () => {
    expect(findCycle([e(1, 'main', 2, 'gitvault/main')], [e(2, 'main', 1, 'gitvault/main')])).toBeNull();
  });
  it('allows a chain without a loop', () => {
    expect(findCycle([e(1, 'a', 2, 'a')], [e(2, 'a', 3, 'a')])).toBeNull();
  });
});
