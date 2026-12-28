import { join } from 'node:path';
import type { JobRecord, JobStore } from '../adapters/db/stores/job-store';
import type { RepositoryRow, RepositoryStore } from '../adapters/db/stores/repository-store';
import { parseRefPrefix } from '../domain/git-location';
import type { RunRow, RunStore } from '../adapters/db/stores/run-store';
import { validateMappings, toBranchMappings } from '../domain/mapping';
import { GitVaultError, toGitVaultError } from '../errors/gitvault-error';
import { redact } from '../logging/redact';
import { SYSTEM_AUTH, type Clock, type GitOps, type GitProvider, type Logger } from '../ports';
import type { CredentialService } from './credential-service';
import { ownershipOf } from './discovery-service';
import type { RunQueue } from './run-queue';
import type { StepSink, SyncEndpoint, SyncEngine, SyncOutcome } from './sync-engine';
import type { ProgressSink } from '../domain/run-progress';
import { ProgressWriter } from './progress-writer';

export const GITHUB_GIT_USERNAME = 'x-access-token';

/**
 * Turns a claimed run into a SyncTask, runs the engine and records the outcome.
 * Re-checks safety conditions that may have changed since the job was saved:
 * renamed/transferred/archived repositories, destinations that became public or shared.
 */
export class RunExecutor {
  constructor(private readonly deps: {
    jobs: JobStore; runs: RunStore; repos: RepositoryStore; credentials: CredentialService;
    provider: GitProvider; engine: SyncEngine; queue: RunQueue; clock: Clock; logger: Logger; git: GitOps;
    mirrorsDir: string;
  }) {}

  async execute(run: RunRow): Promise<void> {
    const log = this.deps.logger.child({ runId: run.id, jobId: run.jobId });
    // The engine reports steps synchronously; writes are chained so they're stored in order,
    // and awaited before the run is completed.
    let pending: Promise<void> = Promise.resolve();
    const step: StepSink = (level, message) => {
      const at = this.deps.clock.now();
      pending = pending
        .then(() => this.deps.runs.appendStep(run.id, level, redact(message), at))
        .catch((e: unknown) => log.warn('could not record run step', { error: String(e) }));
    };
    const writer = new ProgressWriter((p) => this.deps.runs.setProgress(run.id, p), {
      onError: (e) => log.warn('could not record run progress', { error: String(e) }),
    });
    const progress: ProgressSink = (p) => writer.push(p);
    let outcome: SyncOutcome;
    try {
      outcome = await this.prepareAndRun(run, step, progress);
    } catch (e) {
      const error = toGitVaultError(e);
      if (error.category === 'INTERNAL') {
        // Unexpected bug: keep the real cause in the logs (redacted), the user sees a generic message.
        log.error('unexpected error during run', { error: redact(e instanceof Error ? `${e.name}: ${e.message}\n${e.stack ?? ''}` : String(e)) });
      }
      step('error', error.userMessage);
      outcome = { state: 'failed', branches: [], error };
    }
    await writer.close();
    await pending;
    await this.deps.queue.complete(run, outcome);
  }

  private async prepareAndRun(run: RunRow, step: StepSink, progress: ProgressSink): Promise<SyncOutcome> {
    const { jobs, repos } = this.deps;
    const job = await jobs.get(run.jobId);
    if (!job) throw new GitVaultError('NOT_FOUND', 'The job for this run no longer exists.');
    const srcRow = (await repos.get(job.sourceRepositoryId))!;
    const dstRow = (await repos.get(job.destinationRepositoryId))!;

    progress({ phase: 'preparing', branch: null, branchIndex: null, branchTotal: null, transfer: null });
    step('info', 'Checking source and destination');
    const source = await this.sourceEndpoint(job, srcRow, run, step, progress);
    const destination = await this.destinationEndpoint(job, dstRow);

    const mirrorName = srcRow.provider === 'github' ? `${srcRow.githubId}.git` : `${srcRow.provider}-${srcRow.id}.git`;
    const mirrorPath = join(this.deps.mirrorsDir, mirrorName);
    await repos.ensureMirror(srcRow.id, mirrorPath, this.deps.clock.now());
    const outcome = await this.deps.engine.execute({
      runId: run.id, jobId: job.id, mirrorPath, mirrorsRoot: this.deps.mirrorsDir,
      source, destination, mappings: toBranchMappings(job.mappings),
    }, step, progress);
    if (outcome.branches.length > 0) await repos.markFetched(srcRow.id, this.deps.clock.now());
    return outcome;
  }

  private async sourceEndpoint(job: JobRecord, row: RepositoryRow, run: RunRow, step: StepSink, progress: ProgressSink): Promise<SyncEndpoint> {
    if (row.provider === 'github') {
      const token = await this.deps.credentials.reveal(job.sourceCredentialId!);
      const info = await this.deps.provider.getRepositoryById(token, row.githubId!);
      await this.deps.repos.upsert(info, this.deps.clock.now()); // picks up renames/transfers
      return { url: this.deps.provider.cloneUrl(info.ref), auth: { username: GITHUB_GIT_USERNAME, password: token }, displayName: `${info.ref.owner}/${info.ref.name}` };
    }
    // Local folder, read with the owner's git login.
    const path = row.location!;
    try {
      await this.deps.git.inspectRepository(path);
    } catch {
      throw new GitVaultError('REPO_NOT_FOUND', `The folder ${path} is missing or is no longer a git repository. Was it moved or deleted?`);
    }
    const { remote } = parseRefPrefix(job.sourceRefPrefix);
    // A run started by the folder watcher backs up a change that is already on disk: no network needed.
    if (job.sourceFetchFirst && remote && run.trigger !== 'change') {
      progress({ phase: 'fetching', branch: null, branchIndex: null, branchTotal: null, transfer: null });
      step('info', `Fetching "${remote}" in ${path} with your git login`);
      await this.deps.git.fetchInRepository(path, remote);
    }
    return { url: path, auth: SYSTEM_AUTH, displayName: path, refPrefix: job.sourceRefPrefix };
  }

  private async destinationEndpoint(job: JobRecord, row: RepositoryRow): Promise<SyncEndpoint> {
    if (row.provider === 'git') {
      return { url: row.location!, auth: SYSTEM_AUTH, displayName: row.location! };
    }
    const { jobs, repos, credentials, provider } = this.deps;
    const token = await credentials.reveal(job.destinationCredentialId!);
    const login = (await credentials.get(job.destinationCredentialId!)).githubLogin;
    const info = await provider.getRepositoryById(token, row.githubId!);
    const now = this.deps.clock.now();
    await repos.upsert(info, now);

    if (info.archived) throw new GitVaultError('PERMISSION_DENIED', 'The destination repository is archived and cannot receive pushes.');
    if (!info.permissions.push) throw new GitVaultError('PERMISSION_DENIED', 'The destination token can no longer push to this repository.');
    if (info.visibility === 'public' && !job.allowPublicDestination) {
      throw new GitVaultError('VALIDATION', 'The destination repository became PUBLIC. Backups are paused to protect the source code. Make it private or explicitly allow a public destination.');
    }
    const ownership = ownershipOf(info, login);
    if (ownership !== job.destinationOwnership) {
      const violations = validateMappings(job.mappings, ownership);
      if (violations.length > 0) {
        throw new GitVaultError('VALIDATION', 'The destination repository is no longer owned by you (it may have been transferred). Shared repositories only accept "gitvault/" branches; update the job mappings.');
      }
      await jobs.update(job.id, { destinationOwnership: ownership }, now);
    }
    return { url: provider.cloneUrl(info.ref), auth: { username: GITHUB_GIT_USERNAME, password: token }, displayName: `${info.ref.owner}/${info.ref.name}` };
  }
}
