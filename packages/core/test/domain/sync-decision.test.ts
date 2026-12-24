import { describe, expect, it } from 'vitest';
import { ancestryFrom, decideBranchAction, type Ancestry, type BranchFacts } from '../../src/domain/sync-decision';
import type { Sha } from '../../src/domain/types';

const A = 'a'.repeat(40) as Sha;
const B = 'b'.repeat(40) as Sha;

describe('decideBranchAction: SRS §6 rules', () => {
  it.each<[string, BranchFacts, ReturnType<typeof decideBranchAction>]>([
    ['rule 6: source branch missing', { srcTip: null, dstTip: A, ancestry: null }, { kind: 'needs-attention', reason: 'source-missing' }],
    ['rule 6: source missing, destination missing', { srcTip: null, dstTip: null, ancestry: null }, { kind: 'needs-attention', reason: 'source-missing' }],
    ['rule 1: destination missing → create', { srcTip: A, dstTip: null, ancestry: null }, { kind: 'create', sha: A }],
    ['rule 2: equal tips → noop', { srcTip: A, dstTip: A, ancestry: 'equal' }, { kind: 'noop' }],
    ['rule 2: equal tips even without ancestry', { srcTip: A, dstTip: A, ancestry: null }, { kind: 'noop' }],
    ['rule 3: destination behind → fast-forward', { srcTip: B, dstTip: A, ancestry: 'dst-behind' }, { kind: 'fast-forward', from: A, to: B }],
    ['rule 4: destination ahead', { srcTip: B, dstTip: A, ancestry: 'dst-ahead' }, { kind: 'needs-attention', reason: 'dst-ahead' }],
    ['rule 5: diverged', { srcTip: B, dstTip: A, ancestry: 'diverged' }, { kind: 'needs-attention', reason: 'diverged' }],
    ['inconsistent facts (different tips, "equal") → refuse', { srcTip: B, dstTip: A, ancestry: 'equal' }, { kind: 'needs-attention', reason: 'diverged' }],
  ])('%s', (_name, facts, expected) => {
    expect(decideBranchAction(facts)).toEqual(expected);
  });

  it('throws when both tips exist, differ, and ancestry is unknown', () => {
    expect(() => decideBranchAction({ srcTip: B, dstTip: A, ancestry: null })).toThrow();
  });

  it('INVARIANT: never moves the destination unless it is a create or a true fast-forward', () => {
    const tips = [null, A, B];
    const ancestries: (Ancestry | null)[] = [null, 'equal', 'dst-behind', 'dst-ahead', 'diverged'];
    for (const srcTip of tips) for (const dstTip of tips) for (const ancestry of ancestries) {
      let action;
      try {
        action = decideBranchAction({ srcTip, dstTip, ancestry });
      } catch {
        continue; // refusing to decide is always safe
      }
      if (action.kind === 'create') expect(dstTip).toBeNull();
      if (action.kind === 'fast-forward') {
        expect(ancestry).toBe('dst-behind');
        expect(action.from).toBe(dstTip);
      }
    }
  });
});

describe('ancestryFrom', () => {
  it('maps the two ancestry checks', () => {
    expect(ancestryFrom(true, true)).toBe('equal');
    expect(ancestryFrom(true, false)).toBe('dst-behind');
    expect(ancestryFrom(false, true)).toBe('dst-ahead');
    expect(ancestryFrom(false, false)).toBe('diverged');
  });
});
