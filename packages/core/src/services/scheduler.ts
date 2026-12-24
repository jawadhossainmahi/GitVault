import type { JobStore } from '../adapters/db/stores/job-store';
import type { RunStore } from '../adapters/db/stores/run-store';
import { nextRunAfter } from '../domain/schedule';
import type { Clock, Logger } from '../ports';

const CATCH_UP_GRACE_MS = 2 * 60_000;

/**
 * Enqueues due jobs (module design §6.5). Called every 30 s by the worker.
 * next_run_at always moves to the first slot strictly after now, so a PC that
 * was off for three days runs each job ONCE, not once per missed slot.
 */
export class Scheduler {
  constructor(private readonly deps: { jobs: JobStore; runs: RunStore; clock: Clock; logger: Logger }) {}

  tick(): { enqueued: number[] } {
    const now = this.deps.clock.now();
    const enqueued: number[] = [];
    this.deps.jobs.transaction(() => {
      for (const job of this.deps.jobs.dueJobs(now)) {
        const late = now.getTime() - job.nextRunAt.getTime() > CATCH_UP_GRACE_MS;
        if (!this.deps.runs.activeRunForJob(job.id)) {
          const run = this.deps.runs.enqueue({
            jobId: job.id, sourceRepositoryId: job.sourceRepositoryId,
            trigger: late ? 'catch_up' : 'scheduled', notBefore: now, now,
          });
          if (run) enqueued.push(run.id);
        }
        this.deps.jobs.setNextRunAt(job.id, nextRunAfter(job.schedule, job.scheduleAnchorAt, now));
      }
    });
    if (enqueued.length > 0) this.deps.logger.info('scheduled runs', { count: enqueued.length });
    return { enqueued };
  }
}
