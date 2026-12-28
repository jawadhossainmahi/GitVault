import { parseBranchName } from '../domain/branch-name';
import { aggregateRunState, type BranchResultAction, type BranchWarning, type RunState } from '../domain/run-state';
import { ancestryFrom, decideBranchAction, type AttentionReason } from '../domain/sync-decision';
import type { BranchMapping, Sha } from '../domain/types';
import { classifyGitFailure } from '../errors/classify-git';
import { GitVaultError, isGitVaultError, toGitVaultError, type FailureCategory } from '../errors/gitvault-error';
import { redact } from '../logging/redact';
import type { DiskSpace, GitAuth, GitOps, Logger } from '../ports';
import type { GitTransfer, ProgressSink, RunPhase, RunProgress } from '../domain/run-progress';

export interface SyncEndpoint {
  url: string;
  auth: GitAuth | null;
  displayName: string; // e.g. "acme/api", used in step messages
  /**
   * Where the source's branches live. Default "refs/heads/". A local clone backed up "as on the server"
   * uses "refs/remotes/origin/", so the owner's own rebases of local branches don't raise alarms.
   */
  refPrefix?: string;
}

export interface SyncTask {
  runId: number;
  jobId: number;
  mirrorPath: string;
  mirrorsRoot: string;
  source: SyncEndpoint;
  destination: SyncEndpoint;
  mappings: BranchMapping[];
}

export type StepLevel = 'info' | 'warn' | 'error';
export type StepSink = (level: StepLevel, message: string) => void;

export interface BranchResult {
  sourceBranch: string;
  destinationBranch: string;
  action: BranchResultAction;
  attentionReason: AttentionReason | null;
  srcTip: Sha | null;
  oldDstTip: Sha | null;
  newDstTip: Sha | null;
  commitsAdded: number | null;
  verified: boolean;
  warnings: BranchWarning[];
  error: { category: FailureCategory; message: string; retryable: boolean } | null;
}

export interface SyncOutcome {
  state: RunState;
  branches: BranchResult[];
  /** Run-level error (or the first branch error when the run failed). */
  error: GitVaultError | null;
}

export interface SyncEngineConfig {
  minFreeBytes: number;
  /** Max commits per push when a push is too large for GitHub (halved on each rejection). */
  initialChunkCommits: number;
}

/** Per-run progress state (the engine itself is shared by concurrent runs). */
class ProgressTracker {
  private p: RunProgress = { phase: 'preparing', branch: null, branchIndex: null, branchTotal: null, transfer: null };
  constructor(private readonly sink: ProgressSink) {}
  phase(phase: RunPhase): void { this.emit({ phase, branch: null, branchIndex: null, branchTotal: null, transfer: null }); }
  branch(name: string, index: number, total: number): void { this.emit({ phase: 'pushing', branch: name, branchIndex: index, branchTotal: total, transfer: null }); }
  /** For git's --progress callback. */
  readonly transfer = (t: GitTransfer): void => { this.emit({ ...this.p, transfer: t }); };
  private emit(p: RunProgress): void {
    this.p = p;
    try { this.sink(p); } catch { /* display only: never breaks a backup */ }
  }
}

const DEFAULT_CONFIG: SyncEngineConfig = { minFreeBytes: 1024 * 1024 * 1024, initialChunkCommits: 2000 };

/**
 * Executes one backup run (module design §6.7). Never throws: every error becomes an outcome.
 *
 * Protection against destroying history is layered:
 *  1. decideBranchAction only allows create / fast-forward;
 *  2. pushes never use "+" or --force, so GitHub itself rejects non-fast-forward updates;
 *  3. a race with another pusher is reported as "diverged", never overwritten.
 */
export class SyncEngine {
  private readonly config: SyncEngineConfig;

  constructor(
    private readonly deps: { git: GitOps; logger: Logger; disk?: DiskSpace },
    config: Partial<SyncEngineConfig> = {},
  ) {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  async execute(task: SyncTask, step: StepSink = () => {}, progress: ProgressSink = () => {}): Promise<SyncOutcome> {
    const log = this.deps.logger.child({ runId: task.runId, jobId: task.jobId });
    const say: StepSink = (level, message) => step(level, redact(message));
    try {
      return await this.run(task, say, new ProgressTracker(progress));
    } catch (e) {
      const error = toGitVaultError(e);
      const cause = error.category === 'INTERNAL' && !isGitVaultError(e)
        ? redact(e instanceof Error ? `${e.name}: ${e.message}\n${e.stack ?? ''}` : String(e)) : undefined;
      log.error('sync run failed', { category: error.category, message: error.message, ...(cause ? { cause } : {}) });
      say('error', error.userMessage);
      return { state: 'failed', branches: [], error };
    }
  }

  private async run(task: SyncTask, say: StepSink, prog: ProgressTracker): Promise<SyncOutcome> {
    const { git } = this.deps;
    const { source, destination, mirrorPath } = task;

    // ---------------------------------------------------------------- PREPARE
    prog.phase('preparing');
    if (this.deps.disk) {
      const free = await this.deps.disk.freeBytes(task.mirrorsRoot);
      if (free < this.config.minFreeBytes) {
        throw new GitVaultError('DISK_FULL', `Only ${Math.round(free / 1024 / 1024)} MB of disk space is free; GitVault needs at least ${Math.round(this.config.minFreeBytes / 1024 / 1024)} MB to fetch safely.`);
      }
    }
    await git.ensureMirror(mirrorPath);

    // ---------------------------------------------------------------- READ STATE
    prog.phase('reading');
    say('info', `Reading branches of ${source.displayName}`);
    const srcPrefix = source.refPrefix ?? 'refs/heads/';
    const srcHeads = await git.lsRemoteHeads(source.url, source.auth, srcPrefix);
    say('info', `Reading branches of ${destination.displayName}`);
    const dstHeads = await git.lsRemoteHeads(destination.url, destination.auth);

    const results: BranchResult[] = task.mappings.map((m) => ({
      sourceBranch: m.source,
      destinationBranch: m.destination,
      action: 'noop',
      attentionReason: null,
      srcTip: srcHeads.get(m.source) ?? null,
      oldDstTip: dstHeads.get(m.destination) ?? null,
      newDstTip: null,
      commitsAdded: null,
      verified: false,
      warnings: [],
      error: null,
    }));

    // Defence in depth: re-validate names before they reach any git command.
    for (const r of results) {
      const bad = [r.sourceBranch, r.destinationBranch].find((b) => !parseBranchName(b).ok);
      if (bad !== undefined) setError(r, new GitVaultError('VALIDATION', `"${bad}" is not a valid branch name.`));
    }
    const active = results.filter((r) => r.error === null);

    // ---------------------------------------------------------------- FETCH
    const toFetch = active.filter((r) => r.srcTip !== null).map((r) => `+${srcPrefix}${r.sourceBranch}:refs/vault/src/${r.sourceBranch}`);
    if (toFetch.length > 0) {
      prog.phase('fetching');
      say('info', `Fetching ${toFetch.length} branch(es) from ${source.displayName}`);
      await git.fetch(mirrorPath, source.url, source.auth, toFetch, prog.transfer);
    }
    const dstMissing: string[] = [];
    for (const r of active) {
      if (r.oldDstTip && !(await git.hasCommit(mirrorPath, r.oldDstTip))) {
        dstMissing.push(`+refs/heads/${r.destinationBranch}:refs/vault/dst/${task.jobId}/${r.destinationBranch}`);
      }
    }
    if (dstMissing.length > 0) {
      prog.phase('fetching');
      say('info', `Fetching current backup state from ${destination.displayName}`);
      await git.fetch(mirrorPath, destination.url, destination.auth, dstMissing, prog.transfer);
    }

    // ---------------------------------------------------------------- DECIDE + APPLY
    const pushed: BranchResult[] = [];
    for (const [i, r] of active.entries()) {
      prog.branch(r.destinationBranch, i + 1, active.length);
      try {
        let ancestry = null;
        if (r.srcTip && r.oldDstTip && r.srcTip !== r.oldDstTip) {
          const dstBehind = await git.isAncestor(mirrorPath, r.oldDstTip, r.srcTip);
          const srcBehind = dstBehind ? false : await git.isAncestor(mirrorPath, r.srcTip, r.oldDstTip);
          ancestry = ancestryFrom(dstBehind, srcBehind);
        }
        const action = decideBranchAction({ srcTip: r.srcTip, dstTip: r.oldDstTip, ancestry });

        switch (action.kind) {
          case 'noop':
            r.action = 'noop';
            r.newDstTip = r.oldDstTip;
            r.verified = true; // tips already equal, confirmed by ls-remote
            say('info', `${r.destinationBranch}: already up to date`);
            break;
          case 'needs-attention':
            r.action = 'needs-attention';
            r.attentionReason = action.reason;
            r.newDstTip = r.oldDstTip;
            say('warn', attentionMessage(r, source.displayName, destination.displayName));
            break;
          case 'create':
          case 'fast-forward': {
            const target = action.kind === 'create' ? action.sha : action.to;
            say('info', `${r.destinationBranch}: ${action.kind === 'create' ? 'creating backup branch' : 'adding new commits'}`);
            const outcome = await this.pushBranch(task, r, target, say, prog);
            if (outcome === 'pushed') {
              r.action = action.kind;
              pushed.push(r);
            }
            break;
          }
        }
      } catch (e) {
        setError(r, toGitVaultError(e));
        say('error', `${r.destinationBranch}: ${r.error!.message}`);
      }
    }

    // ---------------------------------------------------------------- VERIFY
    if (pushed.length > 0) {
      prog.phase('verifying');
      say('info', 'Verifying backup');
      const after = await git.lsRemoteHeads(destination.url, destination.auth);
      for (const r of pushed) {
        const actual = after.get(r.destinationBranch) ?? null;
        if (actual === r.srcTip) {
          r.verified = true;
          r.newDstTip = actual;
        } else {
          setError(r, new GitVaultError('VERIFICATION_FAILED', `After pushing, ${r.destinationBranch} points to ${actual ?? 'nothing'} instead of ${r.srcTip}.`));
          say('error', `${r.destinationBranch}: verification failed`);
        }
      }
    }

    // ---------------------------------------------------------------- INSPECT (never fails the run)
    prog.phase('inspecting');
    for (const r of active) {
      if (!r.srcTip) continue;
      try {
        if (await git.grepAt(mirrorPath, r.srcTip, 'filter=lfs', ['.gitattributes', ':(glob)**/.gitattributes'])) {
          r.warnings.push('LFS_DETECTED');
          say('warn', `${r.sourceBranch}: uses Git LFS. Large files stored in LFS are NOT included in this backup.`);
        }
        if (await git.pathExistsAt(mirrorPath, r.srcTip, '.gitmodules')) {
          r.warnings.push('SUBMODULES_DETECTED');
          say('warn', `${r.sourceBranch}: has submodules. The linked repositories are NOT included; back them up with separate jobs.`);
        }
        if ((r.action === 'create' || r.action === 'fast-forward') && r.verified) {
          r.commitsAdded = await git.countCommits(mirrorPath, r.action === 'create' ? null : r.oldDstTip, r.srcTip);
        } else if (r.action === 'noop') {
          r.commitsAdded = 0;
        }
      } catch (e) {
        this.deps.logger.warn('inspection failed', { branch: r.sourceBranch, error: String(e) });
      }
    }

    // ---------------------------------------------------------------- FINISH
    const state = aggregateRunState(results.map((r) => ({
      action: r.action, attentionReason: r.attentionReason, warnings: r.warnings,
    })));
    const firstError = results.find((r) => r.error)?.error;
    const error = state === 'failed' && firstError
      ? new GitVaultError(firstError.category, firstError.message)
      : null;
    const changed = results.filter((r) => r.action === 'create' || r.action === 'fast-forward').length;
    say(state === 'failed' ? 'error' : state === 'needs_attention' ? 'warn' : 'info',
      `Finished: ${changed} branch(es) updated, state ${state}`);
    return { state, branches: results, error };
  }

  /**
   * Pushes one branch. Handles three special cases:
   *  - rejected as non-fast-forward (someone pushed meanwhile) → needs-attention, nothing overwritten
   *  - push too large for GitHub → retried in fast-forward chunks along the first-parent chain
   *  - other rejections (protected branch, ...) → branch error
   */
  private async pushBranch(task: SyncTask, r: BranchResult, target: Sha, say: StepSink, prog: ProgressTracker): Promise<'pushed' | 'not-pushed'> {
    const dstRef = `refs/heads/${r.destinationBranch}`;
    try {
      const [res] = await this.deps.git.push(task.mirrorPath, task.destination.url, task.destination.auth, [{ sha: target, dstRef }], prog.transfer);
      return this.interpretPush(r, res!.status, res!.message, say);
    } catch (e) {
      const err = toGitVaultError(e);
      if (err.category !== 'PUSH_TOO_LARGE') throw err;
      say('warn', `${r.destinationBranch}: push too large for one request, sending history in chunks`);
      return this.pushInChunks(task, r, target, say, prog);
    }
  }

  private interpretPush(r: BranchResult, status: string, message: string | null, say: StepSink): 'pushed' | 'not-pushed' {
    if (status === 'created' || status === 'fast-forwarded' || status === 'up-to-date') return 'pushed';
    const text = message ?? '';
    if (status === 'rejected' && /non-fast-forward|fetch first|stale info/i.test(text)) {
      r.action = 'needs-attention';
      r.attentionReason = 'diverged';
      r.newDstTip = r.oldDstTip;
      say('warn', `${r.destinationBranch}: someone else updated the backup branch while GitVault was running. Nothing was overwritten.`);
      return 'not-pushed';
    }
    const classified = classifyGitFailure({ exitCode: 1, stderr: text, timedOut: false, operation: 'push' });
    throw classified.category === 'INTERNAL'
      ? new GitVaultError('INTERNAL', `GitHub rejected the push: ${text || 'no reason given'}`)
      : classified;
  }

  private async pushInChunks(task: SyncTask, r: BranchResult, target: Sha, say: StepSink, prog: ProgressTracker): Promise<'pushed' | 'not-pushed'> {
    const { git } = this.deps;
    const chain = await git.firstParentChain(task.mirrorPath, r.oldDstTip, target);
    const dstRef = `refs/heads/${r.destinationBranch}`;
    let done = 0; // index into chain of commits already on the destination
    let chunk = Math.min(this.config.initialChunkCommits, Math.max(1, Math.ceil(chain.length / 2)));

    while (done < chain.length) {
      const nextIdx = Math.min(done + chunk, chain.length) - 1;
      const sha = chain[nextIdx]!;
      try {
        const [res] = await git.push(task.mirrorPath, task.destination.url, task.destination.auth, [{ sha, dstRef }]);
        if (this.interpretPush(r, res!.status, res!.message, say) === 'not-pushed') return 'not-pushed';
        done = nextIdx + 1;
        prog.transfer({ label: 'Uploading in parts', percent: Math.round((done / chain.length) * 100), done, total: chain.length, bytes: null, rate: null });
        say('info', `${r.destinationBranch}: pushed ${done}/${chain.length} commits`);
      } catch (e) {
        const err = toGitVaultError(e);
        if (err.category !== 'PUSH_TOO_LARGE') throw err;
        if (chunk === 1) {
          throw new GitVaultError('PUSH_TOO_LARGE', 'A single commit is larger than GitHub accepts in one push.');
        }
        chunk = Math.max(1, Math.floor(chunk / 2));
      }
    }
    return 'pushed';
  }
}

function setError(r: BranchResult, e: GitVaultError): void {
  r.action = 'error';
  r.error = { category: e.category, message: e.userMessage, retryable: e.retryable };
}

function attentionMessage(r: BranchResult, src: string, dst: string): string {
  switch (r.attentionReason) {
    case 'source-missing':
      return `${r.sourceBranch}: branch no longer exists in ${src}. The backup in ${dst} was left unchanged.`;
    case 'dst-ahead':
      return `${r.destinationBranch}: ${dst} has commits that are not in ${src}. Nothing was overwritten.`;
    default:
      return `${r.sourceBranch}: history in ${src} was rewritten (e.g. force-push). The backup was left unchanged and still holds the old history.`;
  }
}
