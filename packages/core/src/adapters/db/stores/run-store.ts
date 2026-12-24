import { and, asc, desc, eq, gt, inArray, lt, sql } from 'drizzle-orm';
import type { RunState, RunTrigger } from '../../../domain/run-state';
import type { Db } from '../connection';
import { jobs, runBranchResults, runSteps, runs } from '../schema';

export type RunRow = typeof runs.$inferSelect;
export type BranchResultRow = typeof runBranchResults.$inferSelect;
export type StepRow = typeof runSteps.$inferSelect;
export type BranchResultInsert = Omit<typeof runBranchResults.$inferInsert, 'id' | 'runId'>;

export interface EnqueueInput {
  jobId: number;
  sourceRepositoryId: number;
  trigger: RunTrigger;
  attempt?: number;
  previousRunId?: number | null;
  notBefore: Date;
  now: Date;
}

export interface FinishInput {
  state: RunState;
  finishedAt: Date;
  errorCategory: string | null;
  errorMessage: string | null;
  branches: BranchResultInsert[];
}

function isUniqueViolation(e: unknown): boolean {
  return typeof e === 'object' && e !== null && 'code' in e && String((e as { code: unknown }).code).startsWith('SQLITE_CONSTRAINT_UNIQUE');
}

export class RunStore {
  constructor(private readonly db: Db) {}

  transaction<T>(fn: () => T): T {
    return this.db.$client.transaction(fn).immediate();
  }

  /**
   * Queues a run. Returns null if the job already has a queued/running run:
   * the partial unique index runs_one_active_per_job_uq makes a second one impossible.
   */
  enqueue(i: EnqueueInput): RunRow | null {
    try {
      return this.db.insert(runs).values({
        jobId: i.jobId, sourceRepositoryId: i.sourceRepositoryId, trigger: i.trigger,
        attempt: i.attempt ?? 1, previousRunId: i.previousRunId ?? null,
        state: 'queued', notBefore: i.notBefore, queuedAt: i.now,
      }).returning().get();
    } catch (e) {
      if (isUniqueViolation(e)) return null;
      throw e;
    }
  }

  activeRunForJob(jobId: number): RunRow | undefined {
    return this.db.select().from(runs).where(and(eq(runs.jobId, jobId), inArray(runs.state, ['queued', 'running']))).get();
  }

  anyActive(): boolean {
    return this.db.select({ id: runs.id }).from(runs).where(inArray(runs.state, ['queued', 'running'])).limit(1).get() !== undefined;
  }

  /**
   * Atomically claims the next runnable run (docs/05 §5.2). One statement, so two
   * worker loops can never claim the same run; the per-source unique index is the safety net.
   */
  claimNext(now: Date, workerId: string): RunRow | undefined {
    try {
      const row = this.db.$client.prepare(`
        UPDATE runs SET state = 'running', started_at = @now, worker_id = @workerId
        WHERE id = (
          SELECT q.id FROM runs q
          WHERE q.state = 'queued' AND q.not_before <= @now
            AND NOT EXISTS (SELECT 1 FROM runs a WHERE a.state = 'running' AND a.source_repository_id = q.source_repository_id)
          ORDER BY q.not_before, q.id LIMIT 1
        )
        RETURNING id`).get({ now: now.getTime(), workerId }) as { id: number } | undefined;
      return row ? this.get(row.id) : undefined;
    } catch (e) {
      if (isUniqueViolation(e)) return undefined; // lost a race; try again next poll
      throw e;
    }
  }

  get(id: number): RunRow | undefined {
    return this.db.select().from(runs).where(eq(runs.id, id)).get();
  }

  branchResults(runId: number): BranchResultRow[] {
    return this.db.select().from(runBranchResults).where(eq(runBranchResults.runId, runId)).orderBy(asc(runBranchResults.id)).all();
  }

  list(f: { jobId?: number; states?: RunState[]; limit: number; before?: number }): (RunRow & { jobName: string })[] {
    return this.db
      .select({ r: runs, jobName: jobs.name })
      .from(runs).innerJoin(jobs, eq(jobs.id, runs.jobId))
      .where(and(
        f.jobId ? eq(runs.jobId, f.jobId) : undefined,
        f.states && f.states.length > 0 ? inArray(runs.state, f.states) : undefined,
        f.before ? lt(runs.id, f.before) : undefined,
      ))
      .orderBy(desc(runs.id)).limit(f.limit).all()
      .map((x) => ({ ...x.r, jobName: x.jobName }));
  }

  /** The run that continued this one (retry/recovery), if any. */
  nextAttempt(runId: number): RunRow | undefined {
    return this.db.select().from(runs).where(eq(runs.previousRunId, runId)).get();
  }

  /** Records the final state and per-branch results in one transaction. */
  finish(id: number, f: FinishInput): void {
    this.transaction(() => {
      const changed = f.branches.filter((b) => b.action === 'create' || b.action === 'fast-forward').length;
      const commits = f.branches.reduce((n, b) => n + (b.commitsAdded ?? 0), 0);
      this.db.update(runs).set({
        state: f.state, finishedAt: f.finishedAt, errorCategory: f.errorCategory, errorMessage: f.errorMessage,
        branchesTotal: f.branches.length || null, branchesChanged: f.branches.length ? changed : null,
        commitsAdded: f.branches.length ? commits : null,
      }).where(eq(runs.id, id)).run();
      if (f.branches.length > 0) this.db.insert(runBranchResults).values(f.branches.map((b) => ({ ...b, runId: id }))).run();
    });
  }

  appendStep(runId: number, level: 'info' | 'warn' | 'error', message: string, at: Date): void {
    this.db.$client.prepare(`
      INSERT INTO run_steps (run_id, seq, at, level, message)
      VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM run_steps WHERE run_id = ?), ?, ?, ?)`)
      .run(runId, runId, at.getTime(), level, message.slice(0, 4000));
  }

  steps(runId: number, afterSeq: number): StepRow[] {
    return this.db.select().from(runSteps).where(and(eq(runSteps.runId, runId), gt(runSteps.seq, afterSeq))).orderBy(asc(runSteps.seq)).limit(1000).all();
  }

  /** Marks every running run as interrupted (worker startup). Returns them. */
  interruptRunning(now: Date): RunRow[] {
    return this.db.update(runs).set({ state: 'interrupted', finishedAt: now, errorCategory: 'INTERNAL', errorMessage: 'GitVault stopped while this backup was running.' })
      .where(eq(runs.state, 'running')).returning().all();
  }

  cancelQueuedForJob(jobId: number, now: Date): number {
    return this.db.update(runs).set({ state: 'cancelled', finishedAt: now })
      .where(and(eq(runs.jobId, jobId), eq(runs.state, 'queued'))).run().changes;
  }

  cancelIfQueued(id: number, now: Date): boolean {
    return this.db.update(runs).set({ state: 'cancelled', finishedAt: now }).where(and(eq(runs.id, id), eq(runs.state, 'queued'))).run().changes === 1;
  }

  lastSuccessAt(jobId: number): Date | null {
    const row = this.db.select({ at: sql<number | null>`max(${runs.finishedAt})` }).from(runs)
      .where(and(eq(runs.jobId, jobId), inArray(runs.state, ['succeeded', 'succeeded_with_warnings']))).get();
    return row?.at ? new Date(row.at) : null;
  }

  latestRun(jobId: number): RunRow | undefined {
    return this.db.select().from(runs).where(eq(runs.jobId, jobId)).orderBy(desc(runs.id)).limit(1).get();
  }

  /** Per destination branch: the latest verified backup (sha + time) and the latest result's action. */
  branchStatus(jobId: number): Map<string, { lastSha: string | null; lastAt: Date | null; lastAction: string | null; lfs: boolean; submodules: boolean }> {
    const rows = this.db.$client.prepare(`
      SELECT b.destination_branch AS branch, b.action, b.verified, b.new_dst_tip AS sha, r.finished_at AS at,
             b.lfs_detected AS lfs, b.submodules_detected AS sub
      FROM run_branch_results b JOIN runs r ON r.id = b.run_id
      WHERE r.job_id = ? ORDER BY r.id ASC`).all(jobId) as { branch: string; action: string; verified: number; sha: string | null; at: number; lfs: number; sub: number }[];
    const out = new Map<string, { lastSha: string | null; lastAt: Date | null; lastAction: string | null; lfs: boolean; submodules: boolean }>();
    for (const r of rows) {
      const prev = out.get(r.branch) ?? { lastSha: null, lastAt: null, lastAction: null, lfs: false, submodules: false };
      prev.lastAction = r.action;
      prev.lfs = r.lfs === 1;
      prev.submodules = r.sub === 1;
      if (r.verified === 1 && r.sha) {
        prev.lastSha = r.sha;
        prev.lastAt = new Date(r.at);
      }
      out.set(r.branch, prev);
    }
    return out;
  }

  /** Retention (docs/05 §5.4): keeps each job's latest successful run regardless of age. Batched. */
  deleteOldRuns(cutoff: Date, batch = 1000): number {
    let total = 0;
    const stmt = this.db.$client.prepare(`
      DELETE FROM runs WHERE id IN (
        SELECT id FROM runs
        WHERE finished_at < @cutoff
          AND state NOT IN ('queued', 'running')
          AND id NOT IN (
            SELECT keep_id FROM (
              SELECT (SELECT r2.id FROM runs r2 WHERE r2.job_id = j.id AND r2.state IN ('succeeded','succeeded_with_warnings')
                      ORDER BY r2.finished_at DESC LIMIT 1) AS keep_id
              FROM jobs j
            ) WHERE keep_id IS NOT NULL)
        LIMIT @batch)`);
    for (;;) {
      const n = stmt.run({ cutoff: cutoff.getTime(), batch }).changes;
      total += n;
      if (n < batch) return total;
    }
  }

  deleteOldSteps(cutoff: Date, batch = 5000): number {
    let total = 0;
    const stmt = this.db.$client.prepare(`
      DELETE FROM run_steps WHERE id IN (
        SELECT s.id FROM run_steps s JOIN runs r ON r.id = s.run_id WHERE r.finished_at < ? LIMIT ?)`);
    for (;;) {
      const n = stmt.run(cutoff.getTime(), batch).changes;
      total += n;
      if (n < batch) return total;
    }
  }
}
