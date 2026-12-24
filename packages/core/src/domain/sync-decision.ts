import type { Sha } from './types';

/**
 * THE most important function in GitVault (SRS §6).
 *
 * The sync engine gathers facts with git; this function decides what to do.
 * It performs no I/O, so every rule is unit-testable in milliseconds.
 *
 * Invariant: no input ever produces an action that removes a commit from the destination.
 */
export type Ancestry =
  | 'equal'
  | 'dst-behind' // destination tip is an ancestor of source tip → fast-forward possible
  | 'dst-ahead' // source tip is an ancestor of destination tip → destination has extra commits
  | 'diverged'; // neither contains the other (force-push upstream, or destination modified)

export interface BranchFacts {
  srcTip: Sha | null; // null = source branch does not exist
  dstTip: Sha | null; // null = destination branch does not exist yet
  ancestry: Ancestry | null; // required when both tips exist
}

export type AttentionReason = 'dst-ahead' | 'diverged' | 'source-missing';

export type BranchAction =
  | { kind: 'create'; sha: Sha }
  | { kind: 'noop' }
  | { kind: 'fast-forward'; from: Sha; to: Sha }
  | { kind: 'needs-attention'; reason: AttentionReason };

export function decideBranchAction(f: BranchFacts): BranchAction {
  if (f.srcTip === null) return { kind: 'needs-attention', reason: 'source-missing' }; // rule 6
  if (f.dstTip === null) return { kind: 'create', sha: f.srcTip }; // rule 1
  if (f.srcTip === f.dstTip) return { kind: 'noop' }; // rule 2

  switch (f.ancestry) {
    case 'equal':
      // Tips differ but ancestry says equal: inconsistent facts. Refuse to act.
      return { kind: 'needs-attention', reason: 'diverged' };
    case 'dst-behind':
      return { kind: 'fast-forward', from: f.dstTip, to: f.srcTip }; // rule 3
    case 'dst-ahead':
      return { kind: 'needs-attention', reason: 'dst-ahead' }; // rule 4
    case 'diverged':
      return { kind: 'needs-attention', reason: 'diverged' }; // rule 5
    case null:
      throw new Error('decideBranchAction: ancestry is required when both tips exist');
  }
}

/** Maps the two ancestry checks the engine performs into one Ancestry value. */
export function ancestryFrom(dstIsAncestorOfSrc: boolean, srcIsAncestorOfDst: boolean): Ancestry {
  if (dstIsAncestorOfSrc && srcIsAncestorOfDst) return 'equal';
  if (dstIsAncestorOfSrc) return 'dst-behind';
  if (srcIsAncestorOfDst) return 'dst-ahead';
  return 'diverged';
}
