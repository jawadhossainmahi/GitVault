import { rm } from 'node:fs/promises';
import type { AuthStore } from '../adapters/db/stores/auth-store';
import type { JobStore } from '../adapters/db/stores/job-store';
import type { RepositoryStore } from '../adapters/db/stores/repository-store';
import type { RunStore } from '../adapters/db/stores/run-store';
import type { SystemStore } from '../adapters/db/stores/system-store';
import type { Clock, GitOps, Logger } from '../ports';
import { MAX_ATTEMPTS } from './run-queue';

const DAY = 86_400_000;

/** Worker startup recovery (module design §6.8). */
export class Recovery {
  constructor(private readonly deps: { runs: RunStore; repos: RepositoryStore; git: GitOps; clock: Clock; logger: Logger }) {}

  async run(): Promise<{ interrupted: number; requeued: number; locksRemoved: number }> {
    const now = this.deps.clock.now();
    let requeued = 0;
    const interrupted = this.deps.runs.transaction(() => {
      const rows = this.deps.runs.interruptRunning(now);
      for (const r of rows) {
        if (r.attempt >= MAX_ATTEMPTS) continue;
        const next = this.deps.runs.enqueue({
          jobId: r.jobId, sourceRepositoryId: r.sourceRepositoryId, trigger: 'recovery',
          attempt: r.attempt + 1, previousRunId: r.id, notBefore: now, now,
        });
        if (next) requeued++;
      }
      return rows.length;
    });
    // Safe: no git process is running yet (the worker pool starts after recovery).
    let locksRemoved = 0;
    for (const m of this.deps.repos.listMirrors()) locksRemoved += await this.deps.git.removeStaleLocks(m.path);
    if (interrupted > 0 || locksRemoved > 0) this.deps.logger.warn('recovered after unclean stop', { interrupted, requeued, locksRemoved });
    return { interrupted, requeued, locksRemoved };
  }
}

export interface HousekeepingConfig {
  runRetentionDays: number;
  stepRetentionDays: number;
  unusedMirrorDays: number;
  auditRetentionDays: number;
}

/** Retention, cleanup and mirror integrity checks (module design §6.9). */
export class Housekeeping {
  private lastDaily = 0;

  constructor(
    private readonly deps: { runs: RunStore; jobs: JobStore; repos: RepositoryStore; auth: AuthStore; system: SystemStore; git: GitOps; clock: Clock; logger: Logger },
    private readonly config: () => HousekeepingConfig,
  ) {}

  /** Called hourly: one mirror integrity check per call; the daily cleanup once per day. */
  async tick(): Promise<void> {
    const now = this.deps.clock.now();
    if (now.getTime() - this.lastDaily >= DAY) {
      this.lastDaily = now.getTime();
      await this.daily(now);
    }
    await this.checkOneMirror(now);
  }

  async daily(now: Date): Promise<Record<string, number>> {
    const { runs, auth, system } = this.deps;
    const result = {
      runs: runs.deleteOldRuns(new Date(now.getTime() - this.config().runRetentionDays * DAY)),
      steps: runs.deleteOldSteps(new Date(now.getTime() - this.config().stepRetentionDays * DAY)),
      sessions: auth.deleteExpiredSessions(now),
      loginAttempts: auth.deleteLoginAttemptsBefore(new Date(now.getTime() - 30 * DAY)),
      audit: system.deleteAuditBefore(new Date(now.getTime() - this.config().auditRetentionDays * DAY)),
      mirrors: await this.removeUnusedMirrors(now),
    };
    system.pruneHeartbeats(new Date(now.getTime() - 7 * DAY));
    this.deps.logger.info('housekeeping done', result);
    return result;
  }

  private async removeUnusedMirrors(now: Date): Promise<number> {
    const referenced = new Set(this.deps.jobs.list(false).filter((j) => j.enabled).map((j) => j.sourceRepositoryId));
    let removed = 0;
    for (const m of this.deps.repos.unusedMirrors(new Date(now.getTime() - this.config().unusedMirrorDays * DAY))) {
      if (referenced.has(m.repositoryId)) continue;
      await rm(m.path, { recursive: true, force: true });
      this.deps.repos.deleteMirror(m.id);
      removed++;
    }
    return removed;
  }

  private async checkOneMirror(now: Date): Promise<void> {
    const mirrors = this.deps.repos.listMirrors().filter((m) => m.lastFetchAt !== null);
    const due = mirrors.sort((a, b) => (a.lastFsckAt?.getTime() ?? 0) - (b.lastFsckAt?.getTime() ?? 0))[0];
    if (!due || (due.lastFsckAt && now.getTime() - due.lastFsckAt.getTime() < DAY)) return;
    const { ok, output } = await this.deps.git.fsck(due.path);
    this.deps.repos.markChecked(due.repositoryId, ok, now);
    if (!ok) {
      // The mirror is a disposable cache: delete it; the next run fetches it again.
      this.deps.logger.warn('mirror failed integrity check; it will be re-fetched', { path: due.path, output });
      await rm(due.path, { recursive: true, force: true });
    }
  }
}
