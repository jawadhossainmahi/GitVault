import type { BranchResultInsert, RunRow, RunStore } from '../adapters/db/stores/run-store';
import type { RunState } from '../domain/run-state';
import type { Sha } from '../domain/types';
import type { GitVaultError } from '../errors/gitvault-error';
import type { Clock, Logger } from '../ports';
import type { BranchResult, SyncOutcome } from './sync-engine';

export const MAX_ATTEMPTS = 4; // first attempt + 3 retries
export const BACKOFF_MS = [60_000, 5 * 60_000, 15 * 60_000];

/** Claims runs and records outcomes, including retry scheduling (module design §6.6). */
export class RunQueue {
  constructor(private readonly deps: { runs: RunStore; clock: Clock; logger: Logger }) {}

  claimNext(workerId: string): RunRow | undefined {
    return this.deps.runs.claimNext(this.deps.clock.now(), workerId);
  }

  /** Records a finished run. Transient failures with attempts left become "retrying" + a new queued attempt. */
  complete(run: RunRow, outcome: SyncOutcome): { state: RunState; retryRunId: number | null } {
    const now = this.deps.clock.now();
    const branches = outcome.branches.map(toInsert);
    const retryable = outcome.state === 'failed' && isRetryable(outcome);
    const canRetry = retryable && run.attempt < MAX_ATTEMPTS;
    const state: RunState = canRetry ? 'retrying' : outcome.state;

    let retryRunId: number | null = null;
    this.deps.runs.transaction(() => {
      this.deps.runs.finish(run.id, {
        state, finishedAt: now, branches,
        errorCategory: outcome.error?.category ?? null,
        errorMessage: outcome.error?.userMessage ?? null,
      });
      if (canRetry) {
        const wait = retryDelay(outcome.error, run.attempt, now);
        const next = this.deps.runs.enqueue({
          jobId: run.jobId, sourceRepositoryId: run.sourceRepositoryId, trigger: 'retry',
          attempt: run.attempt + 1, previousRunId: run.id, notBefore: new Date(now.getTime() + wait), now,
        });
        retryRunId = next?.id ?? null;
      }
    });
    this.deps.logger.info('run finished', { runId: run.id, state, retryRunId });
    return { state, retryRunId };
  }
}

function isRetryable(o: SyncOutcome): boolean {
  if (o.error && o.branches.length === 0) return o.error.retryable; // run-level failure
  const failed = o.branches.filter((b) => b.action === 'error');
  return failed.length > 0 && failed.every((b) => b.error?.retryable === true);
}

export function retryDelay(error: GitVaultError | null, attempt: number, now: Date): number {
  if (error?.category === 'RATE_LIMITED' && error.retryAfter) {
    return Math.max(error.retryAfter.getTime() - now.getTime(), 1_000);
  }
  return BACKOFF_MS[Math.min(attempt - 1, BACKOFF_MS.length - 1)]!;
}

function toInsert(b: BranchResult): BranchResultInsert {
  return {
    sourceBranch: b.sourceBranch,
    destinationBranch: b.destinationBranch,
    action: b.action,
    attentionReason: b.attentionReason,
    srcTip: b.srcTip as Sha | null,
    oldDstTip: b.oldDstTip,
    newDstTip: b.newDstTip,
    commitsAdded: b.commitsAdded,
    verified: b.verified,
    lfsDetected: b.warnings.includes('LFS_DETECTED'),
    submodulesDetected: b.warnings.includes('SUBMODULES_DETECTED'),
    errorCategory: b.error?.category ?? null,
    errorMessage: b.error?.message ?? null,
  };
}
