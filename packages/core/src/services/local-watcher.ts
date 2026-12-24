import type { JobStore } from '../adapters/db/stores/job-store';
import type { RepositoryStore } from '../adapters/db/stores/repository-store';
import type { RunStore } from '../adapters/db/stores/run-store';
import type { Clock, GitOps, Logger } from '../ports';

/**
 * Starts a backup soon after a watched local clone gets new commits (trigger "change").
 * Called every minute by the worker. It only reads refs in the owner's folder (`git for-each-ref`):
 * no network and no fetch. New commits show up when the owner commits, pulls or fetches.
 *
 * It remembers the tips it last saw per job in memory. After a worker restart, it starts a run only
 * if a tip differs from the last verified backup, so a restart never causes a burst of no-op runs.
 * A job whose latest run needs attention is left alone: repeating that run would give the same answer.
 */
export class LocalWatcher {
  private readonly seen = new Map<number, string>();

  constructor(private readonly deps: { jobs: JobStore; runs: RunStore; repos: RepositoryStore; git: GitOps; clock: Clock; logger: Logger }) {}

  async tick(): Promise<{ enqueued: number[] }> {
    const enqueued: number[] = [];
    const live = new Set<number>();
    for (const job of this.deps.jobs.list()) {
      if (!job.enabled || !job.watchChanges) continue;
      const repo = this.deps.repos.get(job.sourceRepositoryId);
      if (!repo || repo.provider !== 'local' || !repo.location) continue;
      live.add(job.id);

      let refs: Map<string, string>;
      try {
        refs = await this.deps.git.localRefs(repo.location, job.sourceRefPrefix);
      } catch (e) {
        // The folder may be on an unplugged drive. The scheduled run reports it properly.
        this.deps.logger.debug('watcher could not read refs', { jobId: job.id, error: e instanceof Error ? e.message : String(e) });
        continue;
      }
      const tips = job.mappings.map((m) => ({ ...m, sha: refs.get(m.source) ?? null }));
      const signature = tips.map((t) => `${t.source}=${t.sha ?? '-'}`).join('\n');
      const previous = this.seen.get(job.id);
      if (previous === signature) continue;

      if (this.deps.runs.activeRunForJob(job.id)) continue; // look again next tick, once that run is done

      let changed: boolean;
      if (previous === undefined) {
        if (this.deps.runs.latestRun(job.id)?.state === 'needs_attention') { this.seen.set(job.id, signature); continue; }
        const backedUp = this.deps.runs.branchStatus(job.id);
        changed = tips.some((t) => t.sha !== null && backedUp.get(t.destination)?.lastSha !== t.sha);
      } else {
        changed = true;
      }
      this.seen.set(job.id, signature);
      if (!changed) continue;

      const now = this.deps.clock.now();
      const run = this.deps.runs.enqueue({ jobId: job.id, sourceRepositoryId: job.sourceRepositoryId, trigger: 'change', notBefore: now, now });
      if (run) enqueued.push(run.id);
    }
    for (const id of this.seen.keys()) if (!live.has(id)) this.seen.delete(id);
    if (enqueued.length > 0) this.deps.logger.info('local changes detected', { count: enqueued.length });
    return { enqueued };
  }
}
