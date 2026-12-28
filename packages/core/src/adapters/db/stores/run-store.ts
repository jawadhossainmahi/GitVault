import { and, asc, desc, eq, gt, gte, inArray, like, lt, or, sql } from 'drizzle-orm';
import type { RunState, RunTrigger } from '../../../domain/run-state';
import type { RunProgress } from '../../../domain/run-progress';
import { affectedRows, insertId, isUniqueViolation, parseDbDate, type Db } from '../connection';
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

export interface RunTotals { runs: number; succeeded: number; problems: number; queued: number; running: number; commitsAdded: number }
export interface ActivityRow { jobId: number; state: RunState; startedAt: Date | null; finishedAt: Date; commitsAdded: number | null }

export interface BranchStatus { lastSha: string | null; lastAt: Date | null; lastAction: string | null; lfs: boolean; submodules: boolean }

export class RunStore {
  constructor(private readonly db: Db) {}

  transaction<T>(fn: () => Promise<T>): Promise<T> {
    return this.db.transaction(fn);
  }

  /**
   * Queues a run. Returns null if the job already has a queued/running run:
   * the unique index runs_one_active_per_job_uq (on a generated column) makes a second one impossible.
   */
  async enqueue(i: EnqueueInput): Promise<RunRow | null> {
    try {
      const id = insertId(await this.db.q.insert(runs).values({
        jobId: i.jobId, sourceRepositoryId: i.sourceRepositoryId, trigger: i.trigger,
        attempt: i.attempt ?? 1, previousRunId: i.previousRunId ?? null,
        state: 'queued', notBefore: i.notBefore, queuedAt: i.now,
      }));
      return (await this.get(id))!;
    } catch (e) {
      if (isUniqueViolation(e)) return null;
      throw e;
    }
  }

  async activeRunForJob(jobId: number): Promise<RunRow | undefined> {
    const [row] = await this.db.q.select().from(runs).where(and(eq(runs.jobId, jobId), inArray(runs.state, ['queued', 'running']))).limit(1);
    return row;
  }

  /** Counts over every run still in history (runs older than the retention period are gone). */
  async totals(jobId?: number): Promise<RunTotals> {
    const n = (expr: ReturnType<typeof sql>) => sql<number>`coalesce(${expr}, 0)`.mapWith(Number);
    const [row] = await this.db.q.select({
      runs: n(sql`count(*)`),
      succeeded: n(sql`sum(${runs.state} in ('succeeded', 'succeeded_with_warnings'))`),
      problems: n(sql`sum(${runs.state} in ('needs_attention', 'failed'))`),
      queued: n(sql`sum(${runs.state} = 'queued')`),
      running: n(sql`sum(${runs.state} = 'running')`),
      commitsAdded: n(sql`sum(${runs.commitsAdded})`),
    }).from(runs).where(jobId === undefined ? undefined : eq(runs.jobId, jobId));
    return row ?? { runs: 0, succeeded: 0, problems: 0, queued: 0, running: 0, commitsAdded: 0 };
  }

  /** Finished runs since `since`, newest first (charts). Capped so a busy history can't bloat the response. */
  async finishedSince(since: Date, jobId?: number, limit = 3000): Promise<ActivityRow[]> {
    const rows = await this.db.q.select({ jobId: runs.jobId, state: runs.state, startedAt: runs.startedAt, finishedAt: runs.finishedAt, commitsAdded: runs.commitsAdded })
      .from(runs)
      .where(jobId === undefined ? gte(runs.finishedAt, since) : and(gte(runs.finishedAt, since), eq(runs.jobId, jobId)))
      .orderBy(desc(runs.finishedAt)).limit(limit);
    return rows.filter((r): r is ActivityRow => r.finishedAt !== null);
  }

  async anyActive(): Promise<boolean> {
    const [row] = await this.db.q.select({ id: runs.id }).from(runs).where(inArray(runs.state, ['queued', 'running'])).limit(1);
    return row !== undefined;
  }

  /**
   * Atomically claims the next runnable run (docs/05 §5.2): pick and mark it in one transaction
   * under the write lock, so two worker loops never claim the same run. The unique index
   * runs_one_running_per_source_uq is the safety net for "one backup per source mirror".
   */
  async claimNext(now: Date, workerId: string): Promise<RunRow | undefined> {
    try {
      const id = await this.db.transaction(async () => {
        const [next] = await this.db.select<{ id: number }>(sql`
          SELECT q.id FROM runs q
          WHERE q.state = 'queued' AND q.not_before <= ${now}
            AND NOT EXISTS (SELECT 1 FROM runs a WHERE a.state = 'running' AND a.source_repository_id = q.source_repository_id)
          ORDER BY q.not_before, q.id LIMIT 1 FOR UPDATE`);
        if (!next) return undefined;
        const n = affectedRows(await this.db.q.update(runs).set({ state: 'running', startedAt: now, workerId })
          .where(and(eq(runs.id, next.id), eq(runs.state, 'queued'))));
        return n === 1 ? next.id : undefined;
      });
      return id === undefined ? undefined : this.get(id);
    } catch (e) {
      if (isUniqueViolation(e)) return undefined; // lost a race; try again next poll
      throw e;
    }
  }

  async get(id: number): Promise<RunRow | undefined> {
    const [row] = await this.db.q.select().from(runs).where(eq(runs.id, id)).limit(1);
    return row;
  }

  async branchResults(runId: number): Promise<BranchResultRow[]> {
    return this.db.q.select().from(runBranchResults).where(eq(runBranchResults.runId, runId)).orderBy(asc(runBranchResults.id));
  }

  /** Newest first. `search` matches the job name, the error message or the run number. */
  async list(f: { jobId?: number; states?: RunState[]; limit: number; before?: number; search?: string }): Promise<(RunRow & { jobName: string })[]> {
    const term = f.search?.trim();
    const pattern = term ? `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : undefined;
    const asId = term && /^#?\d+$/.test(term) ? Number(term.replace('#', '')) : undefined;
    const rows = await this.db.q
      .select({ r: runs, jobName: jobs.name })
      .from(runs).innerJoin(jobs, eq(jobs.id, runs.jobId))
      .where(and(
        f.jobId ? eq(runs.jobId, f.jobId) : undefined,
        f.states && f.states.length > 0 ? inArray(runs.state, f.states) : undefined,
        f.before ? lt(runs.id, f.before) : undefined,
        pattern ? or(like(jobs.name, pattern), like(runs.errorMessage, pattern), asId !== undefined ? eq(runs.id, asId) : undefined) : undefined,
      ))
      .orderBy(desc(runs.id)).limit(f.limit);
    return rows.map((x) => ({ ...x.r, jobName: x.jobName }));
  }

  /** The run that continued this one (retry/recovery), if any. */
  async nextAttempt(runId: number): Promise<RunRow | undefined> {
    const [row] = await this.db.q.select().from(runs).where(eq(runs.previousRunId, runId)).limit(1);
    return row;
  }

  /** Records the final state and per-branch results in one transaction. */
  async finish(id: number, f: FinishInput): Promise<void> {
    await this.transaction(async () => {
      const changed = f.branches.filter((b) => b.action === 'create' || b.action === 'fast-forward').length;
      const commits = f.branches.reduce((n, b) => n + (b.commitsAdded ?? 0), 0);
      await this.db.q.update(runs).set({
        state: f.state, finishedAt: f.finishedAt, errorCategory: f.errorCategory, errorMessage: f.errorMessage,
        branchesTotal: f.branches.length || null, branchesChanged: f.branches.length ? changed : null,
        commitsAdded: f.branches.length ? commits : null, progressJson: null,
      }).where(eq(runs.id, id));
      if (f.branches.length > 0) await this.db.q.insert(runBranchResults).values(f.branches.map((b) => ({ ...b, runId: id })));
    });
  }

  /**
   * Live progress (display only). A plain single-row UPDATE, no write lock: it runs about once a
   * second. Only a running run is touched, so a late write can't bring progress back after finish().
   */
  async setProgress(id: number, progress: RunProgress | null): Promise<void> {
    await this.db.q.update(runs).set({ progressJson: progress ? JSON.stringify(progress) : null })
      .where(and(eq(runs.id, id), eq(runs.state, 'running')));
  }

  async appendStep(runId: number, level: 'info' | 'warn' | 'error', message: string, at: Date): Promise<void> {
    // INSERT … SELECT computes the next seq in the same statement (MySQL can't subquery the target table in VALUES).
    for (let attempt = 0; ; attempt++) {
      try {
        await this.db.run(sql`
          INSERT INTO run_steps (run_id, seq, at, level, message)
          SELECT ${runId}, COALESCE(MAX(seq), 0) + 1, ${at}, ${level}, ${message.slice(0, 4000)} FROM run_steps WHERE run_id = ${runId}`);
        return;
      } catch (e) {
        if (attempt < 3 && isUniqueViolation(e)) continue; // two steps at the same instant: take the next seq
        throw e;
      }
    }
  }

  async steps(runId: number, afterSeq: number): Promise<StepRow[]> {
    return this.db.q.select().from(runSteps).where(and(eq(runSteps.runId, runId), gt(runSteps.seq, afterSeq))).orderBy(asc(runSteps.seq)).limit(1000);
  }

  /** Marks every running run as interrupted (worker startup). Returns them. */
  async interruptRunning(now: Date): Promise<RunRow[]> {
    return this.transaction(async () => {
      const running = await this.db.q.select().from(runs).where(eq(runs.state, 'running'));
      if (running.length === 0) return [];
      await this.db.q.update(runs).set({ state: 'interrupted', finishedAt: now, errorCategory: 'INTERNAL', errorMessage: 'GitVault stopped while this backup was running.' })
        .where(inArray(runs.id, running.map((r) => r.id)));
      return this.db.q.select().from(runs).where(inArray(runs.id, running.map((r) => r.id)));
    });
  }

  async cancelQueuedForJob(jobId: number, now: Date): Promise<number> {
    return affectedRows(await this.db.q.update(runs).set({ state: 'cancelled', finishedAt: now })
      .where(and(eq(runs.jobId, jobId), eq(runs.state, 'queued'))));
  }

  async cancelIfQueued(id: number, now: Date): Promise<boolean> {
    return affectedRows(await this.db.q.update(runs).set({ state: 'cancelled', finishedAt: now }).where(and(eq(runs.id, id), eq(runs.state, 'queued')))) === 1;
  }

  async lastSuccessAt(jobId: number): Promise<Date | null> {
    const [row] = await this.db.q.select({ at: sql`max(${runs.finishedAt})`.mapWith(runs.finishedAt) }).from(runs)
      .where(and(eq(runs.jobId, jobId), inArray(runs.state, ['succeeded', 'succeeded_with_warnings'])));
    return row?.at ?? null;
  }

  async latestRun(jobId: number): Promise<RunRow | undefined> {
    const [row] = await this.db.q.select().from(runs).where(eq(runs.jobId, jobId)).orderBy(desc(runs.id)).limit(1);
    return row;
  }

  /** Per destination branch: the latest verified backup (sha + time) and the latest result's action. */
  async branchStatus(jobId: number): Promise<Map<string, BranchStatus>> {
    const rows = await this.db.select<{ branch: string; action: string; verified: number; sha: string | null; at: string | Date; lfs: number; sub: number }>(sql`
      SELECT b.destination_branch AS branch, b.action, b.verified, b.new_dst_tip AS sha, r.finished_at AS at,
             b.lfs_detected AS lfs, b.submodules_detected AS sub
      FROM run_branch_results b JOIN runs r ON r.id = b.run_id
      WHERE r.job_id = ${jobId} ORDER BY r.id ASC`);
    const out = new Map<string, BranchStatus>();
    for (const r of rows) {
      const prev = out.get(r.branch) ?? { lastSha: null, lastAt: null, lastAction: null, lfs: false, submodules: false };
      prev.lastAction = r.action;
      prev.lfs = Number(r.lfs) === 1;
      prev.submodules = Number(r.sub) === 1;
      if (Number(r.verified) === 1 && r.sha) {
        prev.lastSha = r.sha;
        prev.lastAt = parseDbDate(r.at);
      }
      out.set(r.branch, prev);
    }
    return out;
  }

  /** Retention (docs/05 §5.4): keeps each job's latest successful run regardless of age. Batched. */
  async deleteOldRuns(cutoff: Date, batch = 1000): Promise<number> {
    let total = 0;
    for (;;) {
      // MySQL can't DELETE from a table it subqueries directly: select the ids first.
      const ids = (await this.db.select<{ id: number }>(sql`
        SELECT r.id FROM runs r
        WHERE r.finished_at < ${cutoff} AND r.state NOT IN ('queued', 'running')
          AND r.id NOT IN (
            SELECT keep_id FROM (
              SELECT (SELECT r2.id FROM runs r2 WHERE r2.job_id = j.id AND r2.state IN ('succeeded', 'succeeded_with_warnings')
                      ORDER BY r2.finished_at DESC, r2.id DESC LIMIT 1) AS keep_id
              FROM jobs j) k
            WHERE keep_id IS NOT NULL)
        ORDER BY r.id LIMIT ${batch}`)).map((r) => r.id);
      if (ids.length === 0) return total;
      total += affectedRows(await this.db.q.delete(runs).where(inArray(runs.id, ids)));
      if (ids.length < batch) return total;
    }
  }

  async deleteOldSteps(cutoff: Date, batch = 5000): Promise<number> {
    let total = 0;
    for (;;) {
      const ids = (await this.db.select<{ id: number }>(sql`
        SELECT s.id FROM run_steps s JOIN runs r ON r.id = s.run_id WHERE r.finished_at < ${cutoff} ORDER BY s.id LIMIT ${batch}`)).map((r) => r.id);
      if (ids.length === 0) return total;
      total += affectedRows(await this.db.q.delete(runSteps).where(inArray(runSteps.id, ids)));
      if (ids.length < batch) return total;
    }
  }
}
