import { join } from 'node:path';
import type { JobStore } from '../adapters/db/stores/job-store';
import type { RepositoryStore } from '../adapters/db/stores/repository-store';
import type { RunRow, RunStore } from '../adapters/db/stores/run-store';
import { validateMappings, toBranchMappings } from '../domain/mapping';
import { GitVaultError, toGitVaultError } from '../errors/gitvault-error';
import { redact } from '../logging/redact';
import type { Clock, GitProvider, Logger } from '../ports';
import type { CredentialService } from './credential-service';
import { ownershipOf } from './discovery-service';
import type { RunQueue } from './run-queue';
import type { StepSink, SyncEngine, SyncOutcome } from './sync-engine';

export const GITHUB_GIT_USERNAME = 'x-access-token';

/**
 * Turns a claimed run into a SyncTask, runs the engine and records the outcome.
 * Re-checks safety conditions that may have changed since the job was saved:
 * renamed/transferred/archived repositories, destinations that became public or shared.
 */
export class RunExecutor {
  constructor(private readonly deps: {
    jobs: JobStore; runs: RunStore; repos: RepositoryStore; credentials: CredentialService;
    provider: GitProvider; engine: SyncEngine; queue: RunQueue; clock: Clock; logger: Logger;
    mirrorsDir: string;
  }) {}

  async execute(run: RunRow): Promise<void> {
    const log = this.deps.logger.child({ runId: run.id, jobId: run.jobId });
    const step: StepSink = (level, message) => {
      try {
        this.deps.runs.appendStep(run.id, level, redact(message), this.deps.clock.now());
      } catch (e) {
        log.warn('could not record run step', { error: String(e) });
      }
    };
    let outcome: SyncOutcome;
    try {
      outcome = await this.prepareAndRun(run, step);
    } catch (e) {
      const error = toGitVaultError(e);
      if (error.category === 'INTERNAL') {
        // Unexpected bug: keep the real cause in the logs (redacted), the user sees a generic message.
        log.error('unexpected error during run', { error: redact(e instanceof Error ? `${e.name}: ${e.message}\n${e.stack ?? ''}` : String(e)) });
      }
      step('error', error.userMessage);
      outcome = { state: 'failed', branches: [], error };
    }
    this.deps.queue.complete(run, outcome);
  }

  private async prepareAndRun(run: RunRow, step: StepSink): Promise<SyncOutcome> {
    const { jobs, repos, credentials, provider } = this.deps;
    const job = jobs.get(run.jobId);
    if (!job) throw new GitVaultError('NOT_FOUND', 'The job for this run no longer exists.');
    const srcRow = repos.get(job.sourceRepositoryId)!;
    const dstRow = repos.get(job.destinationRepositoryId)!;
    const srcToken = credentials.reveal(job.sourceCredentialId);
    const dstToken = credentials.reveal(job.destinationCredentialId);
    const dstLogin = credentials.get(job.destinationCredentialId).githubLogin;
    const now = this.deps.clock.now();

    step('info', 'Checking repositories on GitHub');
    const srcInfo = await provider.getRepositoryById(srcToken, srcRow.githubId);
    const dstInfo = await provider.getRepositoryById(dstToken, dstRow.githubId);
    repos.upsert(srcInfo, now); // picks up renames/transfers
    repos.upsert(dstInfo, now);

    if (dstInfo.archived) throw new GitVaultError('PERMISSION_DENIED', 'The destination repository is archived and cannot receive pushes.');
    if (!dstInfo.permissions.push) throw new GitVaultError('PERMISSION_DENIED', 'The destination token can no longer push to this repository.');
    if (dstInfo.visibility === 'public' && !job.allowPublicDestination) {
      throw new GitVaultError('VALIDATION', 'The destination repository became PUBLIC. Backups are paused to protect the source code. Make it private or explicitly allow a public destination.');
    }
    const ownership = ownershipOf(dstInfo, dstLogin);
    if (ownership !== job.destinationOwnership) {
      const violations = validateMappings(job.mappings, ownership);
      if (violations.length > 0) {
        throw new GitVaultError('VALIDATION', 'The destination repository is no longer owned by you (it may have been transferred). Shared repositories only accept "gitvault/" branches; update the job mappings.');
      }
      jobs.update(job.id, { destinationOwnership: ownership }, now);
    }

    const mirrorPath = join(this.deps.mirrorsDir, `${srcRow.githubId}.git`);
    repos.ensureMirror(srcRow.id, mirrorPath, now);
    const outcome = await this.deps.engine.execute({
      runId: run.id, jobId: job.id, mirrorPath, mirrorsRoot: this.deps.mirrorsDir,
      source: { url: provider.cloneUrl(srcInfo.ref), auth: { username: GITHUB_GIT_USERNAME, password: srcToken }, displayName: `${srcInfo.ref.owner}/${srcInfo.ref.name}` },
      destination: { url: provider.cloneUrl(dstInfo.ref), auth: { username: GITHUB_GIT_USERNAME, password: dstToken }, displayName: `${dstInfo.ref.owner}/${dstInfo.ref.name}` },
      mappings: toBranchMappings(job.mappings),
    }, step);
    if (outcome.branches.length > 0) repos.markFetched(srcRow.id, this.deps.clock.now());
    return outcome;
  }
}
