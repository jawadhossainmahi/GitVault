import type { AttentionReason } from './sync-decision';

export const RUN_STATES = [
  'queued', 'running', 'succeeded', 'succeeded_with_warnings',
  'needs_attention', 'failed', 'retrying', 'interrupted', 'cancelled',
] as const;
export type RunState = (typeof RUN_STATES)[number];

export const RUN_TRIGGERS = ['scheduled', 'catch_up', 'manual', 'retry', 'recovery', 'change'] as const;
export type RunTrigger = (typeof RUN_TRIGGERS)[number];

export const FINAL_STATES: ReadonlySet<RunState> = new Set([
  'succeeded', 'succeeded_with_warnings', 'needs_attention', 'failed', 'retrying', 'interrupted', 'cancelled',
]);
export const SUCCESS_STATES: ReadonlySet<RunState> = new Set(['succeeded', 'succeeded_with_warnings']);

const TRANSITIONS: Record<RunState, readonly RunState[]> = {
  queued: ['running', 'cancelled'],
  running: ['succeeded', 'succeeded_with_warnings', 'needs_attention', 'failed', 'retrying', 'interrupted'],
  succeeded: [], succeeded_with_warnings: [], needs_attention: [], failed: [],
  retrying: [], interrupted: [], cancelled: [],
};

export function canTransition(from: RunState, to: RunState): boolean {
  return TRANSITIONS[from].includes(to);
}

export function assertTransition(from: RunState, to: RunState): void {
  if (!canTransition(from, to)) throw new Error(`Illegal run state transition: ${from} → ${to}`);
}

export const BRANCH_ACTIONS = ['create', 'noop', 'fast-forward', 'needs-attention', 'error'] as const;
export type BranchResultAction = (typeof BRANCH_ACTIONS)[number];
export type BranchWarning = 'LFS_DETECTED' | 'SUBMODULES_DETECTED';

export interface BranchOutcome {
  action: BranchResultAction;
  attentionReason: AttentionReason | null;
  warnings: BranchWarning[];
  errorRetryable?: boolean;
}

/**
 * Combines per-branch outcomes into the run's final state.
 * Priority: failed > needs_attention > succeeded_with_warnings > succeeded.
 */
export function aggregateRunState(branches: BranchOutcome[]): RunState {
  if (branches.some((b) => b.action === 'error')) return 'failed';
  if (branches.some((b) => b.action === 'needs-attention')) return 'needs_attention';
  if (branches.some((b) => b.warnings.length > 0)) return 'succeeded_with_warnings';
  return 'succeeded';
}
