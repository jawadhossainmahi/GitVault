import type { JobRecord, JobStore } from '../adapters/db/stores/job-store';
import { repoDisplayName, type RepositoryRow, type RepositoryStore } from '../adapters/db/stores/repository-store';
import { parseRefPrefix } from '../domain/git-location';
import type { BranchResultRow, RunRow, RunStore } from '../adapters/db/stores/run-store';
import type { SystemStore } from '../adapters/db/stores/system-store';
import { deriveJobHealth, type JobHealth } from '../domain/job-health';
import type { RunState } from '../domain/run-state';
import type { RunProgress } from '../domain/run-progress';
import type { Ownership, Schedule } from '../domain/types';
import { GitVaultError } from '../errors/gitvault-error';
import type { IdCodec } from '../adapters/crypto/id-codec';
import type { Clock, GitProvider } from '../ports';
import type { CredentialService } from './credential-service';

export type JobWarning = 'LFS_DETECTED' | 'SUBMODULES_DETECTED' | 'CREDENTIAL_EXPIRING' | 'CREDENTIAL_EXPIRED';

/** kind github: owner/name via a token; local: a folder (fullName = path); git: a URL used with your git login. */
export interface RepoView { kind: RepositoryRow['provider']; githubId: number | null; fullName: string; visibility: RepositoryRow['visibility'] }

export interface JobSummaryView {
  id: number;
  name: string;
  enabled: boolean;
  archived: boolean;
  health: JobHealth;
  source: RepoView;
  destination: RepoView & { ownership: Ownership };
  branchCount: number;
  branches: string[];
  schedule: Schedule;
  nextRunAt: Date | null;
  lastSuccessAt: Date | null;
  lastRun: { id: number; ref: string; state: RunState; finishedAt: Date | null; startedAt: Date | null; progress: RunProgress | null } | null;
  warnings: JobWarning[];
  /** Encrypted id for URLs. */
  ref: string;
}

export interface JobDetailView extends JobSummaryView {
  /** null: the owner's git login is used instead of a token. */
  sourceCredential: { id: number; label: string } | null;
  destinationCredential: { id: number; label: string } | null;
  /** Local sources only. */
  localSource: { refMode: 'remote' | 'local'; remote: string | null; fetchFirst: boolean; watchChanges: boolean } | null;
  mappings: { source: string; destination: string; lastBackedUpSha: string | null; lastBackedUpAt: Date | null; status: 'ok' | 'needs_attention' | 'error' | 'never_run' }[];
  allowPublicDestination: boolean;
  authorizedBy: string;
  authorizationNote: string | null;
  archivedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface BranchResultView {
  sourceBranch: string;
  destinationBranch: string;
  action: BranchResultRow['action'];
  attentionReason: BranchResultRow['attentionReason'];
  srcTip: string | null;
  oldDstTip: string | null;
  newDstTip: string | null;
  commitsAdded: number | null;
  verified: boolean;
  warnings: ('LFS_DETECTED' | 'SUBMODULES_DETECTED')[];
  error: { code: string; message: string } | null;
  explanation: string | null;
}

export interface RunSummaryView {
  id: number; ref: string; jobId: number; jobRef: string; jobName: string; attempt: number; trigger: RunRow['trigger']; state: RunState;
  queuedAt: Date; startedAt: Date | null; finishedAt: Date | null; durationMs: number | null;
  branchesTotal: number | null; branchesChanged: number | null; commitsAdded: number | null;
  error: { code: string; message: string } | null; nextAttemptRunId: number | null; nextAttemptRunRef: string | null;
  /** Live progress while running, else null. */
  progress: RunProgress | null;
}

export interface RunDetailView extends RunSummaryView {
  previousRunId: number | null;
  previousRunRef: string | null;
  workerId: string | null;
  branches: BranchResultView[];
  suggestedAction: string | null;
}

export type BannerKind = 'WORKER_DOWN' | 'CREDENTIAL_EXPIRING' | 'CREDENTIAL_EXPIRED' | 'JOBS_NEED_ATTENTION' | 'DISK_LOW';

const WORKER_HEALTHY_MS = 2 * 60_000;

/** Builds the read models returned by the API. */
export class QueryService {
  constructor(private readonly deps: {
    jobs: JobStore; runs: RunStore; repos: RepositoryStore; system: SystemStore;
    credentials: CredentialService; provider: GitProvider; clock: Clock; appVersion: string; ids: IdCodec;
  }) {}

  async listJobs(includeArchived = false): Promise<JobSummaryView[]> {
    const jobs = await this.deps.jobs.list(includeArchived);
    return Promise.all(jobs.map((j) => this.summary(j)));
  }

  async jobDetail(id: number): Promise<JobDetailView> {
    const job = await this.deps.jobs.get(id);
    if (!job) throw new GitVaultError('NOT_FOUND', 'Job not found.');
    const status = await this.deps.runs.branchStatus(id);
    const cred = async (cid: number | null) => {
      if (cid === null) return null;
      try { return { id: cid, label: (await this.deps.credentials.get(cid)).label }; } catch { return { id: cid, label: '(deleted)' }; }
    };
    const src = (await this.deps.repos.get(job.sourceRepositoryId))!;
    const ref = parseRefPrefix(job.sourceRefPrefix);
    return {
      ...(await this.summary(job)),
      sourceCredential: await cred(job.sourceCredentialId),
      destinationCredential: await cred(job.destinationCredentialId),
      localSource: src.provider === 'local' ? { refMode: ref.mode, remote: ref.remote, fetchFirst: job.sourceFetchFirst, watchChanges: job.watchChanges } : null,
      mappings: job.mappings.map((m) => {
        const s = status.get(m.destination);
        const st: JobDetailView['mappings'][number]['status'] = !s ? 'never_run'
          : s.lastAction === 'needs-attention' ? 'needs_attention' : s.lastAction === 'error' ? 'error' : 'ok';
        return { ...m, lastBackedUpSha: s?.lastSha ?? null, lastBackedUpAt: s?.lastAt ?? null, status: st };
      }),
      allowPublicDestination: job.allowPublicDestination,
      authorizedBy: job.authorizedBy,
      authorizationNote: job.authorizationNote,
      archivedAt: job.archivedAt,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
    };
  }

  async listRuns(f: { jobId?: number; states?: RunState[]; limit: number; before?: number; search?: string }): Promise<{ items: RunSummaryView[]; nextBefore: number | null }> {
    const rows = await this.deps.runs.list(f);
    return { items: await Promise.all(rows.map((r) => this.runSummary(r, r.jobName))), nextBefore: rows.length === f.limit ? rows[rows.length - 1]!.id : null };
  }

  async runDetail(id: number): Promise<RunDetailView> {
    const run = await this.deps.runs.get(id);
    if (!run) throw new GitVaultError('NOT_FOUND', 'Run not found.');
    const job = await this.deps.jobs.get(run.jobId);
    const src = job ? await this.deps.repos.get(job.sourceRepositoryId) : undefined;
    const dst = job ? await this.deps.repos.get(job.destinationRepositoryId) : undefined;
    const ctx = { src: src ? repoDisplayName(src) : 'the source', dst: dst ? repoDisplayName(dst) : 'the destination' };
    const branches = (await this.deps.runs.branchResults(id)).map((b) => this.branchView(b, ctx));
    return {
      ...(await this.runSummary(run, job?.name ?? '(deleted job)')),
      previousRunId: run.previousRunId,
      previousRunRef: run.previousRunId ? this.deps.ids.encode('run', run.previousRunId) : null,
      workerId: run.workerId,
      branches,
      suggestedAction: suggestAction(run, branches, job ? await this.credentialLabels(job) : null),
    };
  }

  async runSteps(id: number, afterSeq: number) {
    const run = await this.deps.runs.get(id);
    if (!run) throw new GitVaultError('NOT_FOUND', 'Run not found.');
    const items = (await this.deps.runs.steps(id, afterSeq)).map((s) => ({ seq: s.seq, at: s.at, level: s.level, message: s.message }));
    const complete = run.state !== 'queued' && run.state !== 'running';
    return { items, lastSeq: items.length > 0 ? items[items.length - 1]!.seq : afterSeq, complete };
  }

  async workerStatus(): Promise<{ lastBeatAt: Date | null; healthy: boolean; version: string | null }> {
    const hb = await this.deps.system.lastHeartbeat();
    const now = this.deps.clock.now().getTime();
    return { lastBeatAt: hb?.lastBeatAt ?? null, healthy: !!hb && now - hb.lastBeatAt.getTime() < WORKER_HEALTHY_MS, version: hb?.version ?? null };
  }

  async dashboard() {
    const jobs = await this.listJobs();
    const worker = await this.workerStatus();
    const counts = {
      jobs: jobs.length,
      healthy: jobs.filter((j) => j.health === 'healthy' || j.health === 'warning').length,
      needsAttention: jobs.filter((j) => j.health === 'needs_attention').length,
      failing: jobs.filter((j) => j.health === 'failing').length,
      stale: jobs.filter((j) => j.health === 'stale').length,
      running: jobs.filter((j) => j.lastRun && (j.lastRun.state === 'running' || j.lastRun.state === 'queued')).length,
    };
    const banners: { kind: BannerKind; message: string; link: string | null }[] = [];
    if (!worker.healthy) {
      banners.push({ kind: 'WORKER_DOWN', link: null, message: worker.lastBeatAt
        ? 'The backup worker has stopped responding. Scheduled backups are not running.'
        : 'The backup worker has not started yet. Scheduled backups are not running.' });
    }
    for (const c of await this.deps.credentials.list()) {
      if (c.expired) banners.push({ kind: 'CREDENTIAL_EXPIRED', link: '/credentials', message: `Token "${c.label}" has expired. Backups using it will fail.` });
      else if (c.expiringSoon) banners.push({ kind: 'CREDENTIAL_EXPIRING', link: '/credentials', message: `Token "${c.label}" expires on ${c.expiresAt!.toISOString().slice(0, 10)}.` });
    }
    if (counts.needsAttention > 0) banners.push({ kind: 'JOBS_NEED_ATTENTION', link: '/', message: `${counts.needsAttention} job(s) need your attention.` });
    const archivedJobs = (await this.deps.jobs.list(true)).filter((j) => j.archivedAt !== null).length;
    return { worker, counts, jobs, banners, anyRunActive: await this.deps.runs.anyActive(), stats: { archivedJobs, ...(await this.stats(undefined, 14)) } };
  }

  /** Run totals and the finished runs of the last `days` days (one job, or all jobs), for charts. */
  async stats(jobId: number | undefined, days: number) {
    if (jobId !== undefined && !(await this.deps.jobs.get(jobId))) throw new GitVaultError('NOT_FOUND', 'Job not found.');
    const since = new Date(this.deps.clock.now().getTime() - days * 86_400_000);
    const [totals, rows] = await Promise.all([this.deps.runs.totals(jobId), this.deps.runs.finishedSince(since, jobId)]);
    return {
      days,
      totals,
      recent: rows.map((r) => ({
        jobId: r.jobId, state: r.state, finishedAt: r.finishedAt, commitsAdded: r.commitsAdded,
        durationMs: r.startedAt ? r.finishedAt.getTime() - r.startedAt.getTime() : null,
      })),
    };
  }

  /** FR-REC-1/2: copyable commands to restore from the backup. */
  async restore(id: number) {
    const detail = await this.jobDetail(id);
    const job = (await this.deps.jobs.get(id))!;
    const dst = (await this.deps.repos.get(job.destinationRepositoryId))!;
    const cloneUrl = dst.provider === 'github'
      ? this.deps.provider.cloneUrl({ provider: 'github', githubId: dst.githubId!, owner: dst.ownerLogin, name: dst.name })
      : dst.location!;
    const status = await this.deps.runs.branchStatus(id);
    const notes: string[] = [];
    const branches = detail.mappings.map((m) => {
      const s = status.get(m.destination);
      if (s?.lfs) notes.push(`Git LFS was detected in ${m.source}: large files stored in LFS are not included in this backup.`);
      if (s?.submodules) notes.push(`${m.source} has submodules: linked repositories are not included.`);
      // One folder per branch so the commands for several branches don't collide (gitvault/main → api-gitvault-main).
      const dirName = `${dst.name}-${m.destination.replace(/[^A-Za-z0-9._-]+/g, '-')}`;
      const commands = [`git clone --branch ${shellQuote(m.destination)} ${shellQuote(cloneUrl)} ${shellQuote(dirName)}`, `cd ${shellQuote(dirName)}`];
      if (m.lastBackedUpSha) commands.push(`git log -1 --format=%H   # should print ${m.lastBackedUpSha}`);
      return { destination: m.destination, lastBackedUpSha: m.lastBackedUpSha, lastBackedUpAt: m.lastBackedUpAt, commands };
    });
    return { cloneUrl, branches, notes: [...new Set(notes)] };
  }

  // ---------------------------------------------------------------- helpers

  private async summary(job: JobRecord): Promise<JobSummaryView> {
    const src = (await this.deps.repos.get(job.sourceRepositoryId))!;
    const dst = (await this.deps.repos.get(job.destinationRepositoryId))!;
    const latest = await this.deps.runs.latestRun(job.id);
    const lastSuccessAt = await this.deps.runs.lastSuccessAt(job.id);
    const warnings = new Set<JobWarning>();
    for (const s of (await this.deps.runs.branchStatus(job.id)).values()) {
      if (s.lfs) warnings.add('LFS_DETECTED');
      if (s.submodules) warnings.add('SUBMODULES_DETECTED');
    }
    for (const cid of new Set([job.sourceCredentialId, job.destinationCredentialId])) {
      if (cid === null) continue;
      try {
        const c = await this.deps.credentials.get(cid);
        if (c.expired) warnings.add('CREDENTIAL_EXPIRED');
        else if (c.expiringSoon) warnings.add('CREDENTIAL_EXPIRING');
      } catch { /* credential gone */ }
    }
    const now = this.deps.clock.now();
    return {
      id: job.id, ref: this.deps.ids.encode('job', job.id), name: job.name, enabled: job.enabled, archived: job.archivedAt !== null,
      health: job.archivedAt ? 'disabled' : deriveJobHealth({ enabled: job.enabled, lastRunState: latest?.state ?? null, lastSuccessAt, createdAt: job.createdAt, schedule: job.schedule, now }),
      source: { kind: src.provider, githubId: src.githubId, fullName: repoDisplayName(src), visibility: src.visibility },
      destination: { kind: dst.provider, githubId: dst.githubId, fullName: repoDisplayName(dst), visibility: dst.visibility, ownership: job.destinationOwnership },
      branchCount: job.mappings.length,
      branches: job.mappings.map((m) => m.source),
      schedule: job.schedule,
      nextRunAt: job.enabled && !job.archivedAt ? job.nextRunAt : null,
      lastSuccessAt,
      lastRun: latest ? { id: latest.id, ref: this.deps.ids.encode('run', latest.id), state: latest.state, finishedAt: latest.finishedAt, startedAt: latest.startedAt, progress: progressOf(latest) } : null,
      warnings: [...warnings],
    };
  }

  private async runSummary(r: RunRow, jobName: string): Promise<RunSummaryView> {
    const next = r.state === 'retrying' || r.state === 'interrupted' ? await this.deps.runs.nextAttempt(r.id) : undefined;
    return {
      id: r.id, ref: this.deps.ids.encode('run', r.id), jobId: r.jobId, jobRef: this.deps.ids.encode('job', r.jobId), jobName, attempt: r.attempt, trigger: r.trigger, state: r.state,
      queuedAt: r.queuedAt, startedAt: r.startedAt, finishedAt: r.finishedAt,
      durationMs: r.startedAt && r.finishedAt ? r.finishedAt.getTime() - r.startedAt.getTime() : null,
      branchesTotal: r.branchesTotal, branchesChanged: r.branchesChanged, commitsAdded: r.commitsAdded,
      error: r.errorCategory ? { code: r.errorCategory, message: r.errorMessage ?? '' } : null,
      nextAttemptRunId: next?.id ?? null,
      nextAttemptRunRef: next ? this.deps.ids.encode('run', next.id) : null,
      progress: progressOf(r),
    };
  }

  private branchView(b: BranchResultRow, ctx: { src: string; dst: string }): BranchResultView {
    const warnings: BranchResultView['warnings'] = [];
    if (b.lfsDetected) warnings.push('LFS_DETECTED');
    if (b.submodulesDetected) warnings.push('SUBMODULES_DETECTED');
    return {
      sourceBranch: b.sourceBranch, destinationBranch: b.destinationBranch, action: b.action, attentionReason: b.attentionReason,
      srcTip: b.srcTip, oldDstTip: b.oldDstTip, newDstTip: b.newDstTip, commitsAdded: b.commitsAdded, verified: b.verified,
      warnings,
      error: b.errorCategory ? { code: b.errorCategory, message: b.errorMessage ?? '' } : null,
      explanation: explainBranch(b, ctx),
    };
  }

  private async credentialLabels(job: JobRecord): Promise<Labels> {
    const label = async (id: number | null) => {
      if (id === null) return 'your git login';
      try { return (await this.deps.credentials.get(id)).label; } catch { return 'the token'; }
    };
    return { source: await label(job.sourceCredentialId), destination: await label(job.destinationCredentialId), gitLogin: job.sourceCredentialId === null || job.destinationCredentialId === null };
  }
}

/** Plain-language explanations (API contract §9.5); wording lives here only. */
export function explainBranch(b: Pick<BranchResultRow, 'action' | 'attentionReason' | 'sourceBranch' | 'destinationBranch' | 'errorMessage'>, ctx: { src: string; dst: string }): string | null {
  if (b.action === 'needs-attention') {
    switch (b.attentionReason) {
      case 'diverged': return `The history of ${b.sourceBranch} in ${ctx.src} was rewritten (for example by a force-push), or someone changed ${b.destinationBranch} in ${ctx.dst}. Your backup was NOT changed and still contains the previous history.`;
      case 'dst-ahead': return `${b.destinationBranch} in ${ctx.dst} has commits that are not in ${ctx.src}. GitVault did NOT overwrite them.`;
      case 'source-missing': return `Branch ${b.sourceBranch} no longer exists in ${ctx.src}. Your backup of it is safe and unchanged.`;
      default: return null;
    }
  }
  if (b.action === 'error') return b.errorMessage;
  return null;
}

type Labels = { source: string; destination: string; gitLogin: boolean };
const GIT_LOGIN_HELP = 'Check that your own git login works: run `ssh -T git@github.com` for SSH URLs, or `git ls-remote <url>` in a terminal for HTTPS (your credential manager may need you to sign in again).';

const ACTIONS: Record<string, (labels: Labels | null) => string> = {
  AUTH_INVALID: (l) => l?.gitLogin && l.source === 'your git login' && l.destination === 'your git login' ? GIT_LOGIN_HELP
    : `${l?.gitLogin ? `${GIT_LOGIN_HELP} Otherwise: ` : ''}GitHub rejected a token${l ? ` ("${l.source}" or "${l.destination}")` : ''}. Create a new token on GitHub and rotate it in Credentials.`,
  AUTH_EXPIRED: () => 'A token has expired. Create a new token on GitHub and rotate it in Credentials.',
  ORG_APPROVAL_REQUIRED: () => "Authorize the token for the organization's SSO (GitHub → Settings → Developer settings → token → Configure SSO), or ask an admin to approve it.",
  PERMISSION_DENIED: (l) => l?.gitLogin
    ? 'Check that your git login (or token) can still write to the backup repository and read the source.'
    : 'Check that the token still has access to both repositories (read for the source, write for the destination).',
  REPO_NOT_FOUND: (l) => l?.gitLogin
    ? 'Check that the folder still exists at the same path and the backup URL is still correct. Your backup is unaffected.'
    : 'Check that the repository still exists and the token can access it. Your backup is unaffected.',
  PROTECTED_BRANCH: () => 'Map to a different destination branch, or relax the branch protection on the destination.',
  FILE_TOO_LARGE: () => 'The source contains a file over 100 MB, which GitHub refuses. This branch cannot be backed up to GitHub as-is.',
  PUSH_TOO_LARGE: () => 'A single commit is larger than GitHub accepts. This branch cannot be pushed to GitHub as-is.',
  VERIFICATION_FAILED: () => 'Run the job again. If it repeats, check the destination branch on GitHub.',
  DISK_FULL: () => 'Free up disk space on the machine running GitVault.',
  VALIDATION: () => 'Open the job and review its settings.',
};

function suggestAction(run: RunRow, branches: BranchResultView[], labels: Labels | null): string | null {
  if (run.state === 'retrying') return 'GitVault will retry automatically.';
  if (run.state === 'interrupted') return 'GitVault was stopped during this backup; it has been restarted automatically.';
  const code = run.errorCategory ?? branches.find((b) => b.error)?.error?.code;
  if (code && ACTIONS[code]) return ACTIONS[code]!(labels);
  const att = branches.find((b) => b.action === 'needs-attention');
  if (att?.attentionReason === 'diverged') return 'Review the commits. To keep both versions, back up the new history to a different destination branch (edit the mapping).';
  if (att?.attentionReason === 'dst-ahead') return 'Check who pushed to the backup branch.';
  if (att?.attentionReason === 'source-missing') return 'Remove this mapping if the branch was deleted on purpose.';
  return null;
}

/** Quotes a value for POSIX shells when it contains anything beyond safe characters. */
export function shellQuote(s: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

/** Progress is shown only while the run is running; a malformed value is ignored (display only). */
function progressOf(r: RunRow): RunProgress | null {
  if (r.state !== 'running' || !r.progressJson) return null;
  try { return JSON.parse(r.progressJson) as RunProgress; } catch { return null; }
}
