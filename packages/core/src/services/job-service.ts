import type { JobRecord, JobStore } from '../adapters/db/stores/job-store';
import { repoDisplayName, type RepositoryStore } from '../adapters/db/stores/repository-store';
import type { RunRow, RunStore } from '../adapters/db/stores/run-store';
import type { SystemStore } from '../adapters/db/stores/system-store';
import { findCycle, type SyncEdge, type SyncNode } from '../domain/loop-detection';
import { defaultDestination, validateMappings, type RawMapping } from '../domain/mapping';
import { nextRunAfter, upcomingRuns, validateSchedule } from '../domain/schedule';
import type { BranchName, Ownership, Schedule, ValidationIssue } from '../domain/types';
import { GitVaultError } from '../errors/gitvault-error';
import { SYSTEM_AUTH, type Clock, type GitOps, type LocalRepositoryInfo } from '../ports';
import { checkGitUrl, checkLocalPath, parseRefPrefix, REMOTE_NAME, refPrefixFor, sameRemote } from '../domain/git-location';
import { assertFresh, type CredentialService } from './credential-service';
import { ownershipOf, type DiscoveredRepo, type DiscoveryService } from './discovery-service';

/** A GitHub repository reached with a stored token. `kind` may be omitted (the original API shape). */
export interface RepoSelection { kind?: 'github'; credentialId: number; githubId: number }
/** A git clone on this computer, read with the owner's own git login. */
export interface LocalSourceSelection {
  kind: 'local';
  path: string;
  /** remote: back up the clone's view of the server (refs/remotes/<remote>/*); local: its own branches. */
  refMode: 'remote' | 'local';
  remote?: string;
  /** remote mode: `git fetch <remote>` in the clone before each backup, so teammates' commits are included. */
  fetchFirst?: boolean;
}
/** Any git remote URL, written with the owner's own git login. GitVault can't look up ownership, so the owner states it. */
export interface GitDestinationSelection { kind: 'git'; url: string; ownership: Ownership }
export type SourceSelection = RepoSelection | LocalSourceSelection;
export type DestinationSelection = RepoSelection | GitDestinationSelection;

const isGithub = (s: SourceSelection | DestinationSelection): s is RepoSelection => !s.kind || s.kind === 'github';

export interface JobDraft {
  name?: string;
  source?: SourceSelection;
  destination?: DestinationSelection;
  mappings?: RawMapping[];
  schedule?: Schedule;
  allowPublicDestination?: boolean;
  authorizedBy?: string;
  /** Local sources only: back up as soon as a selected branch moves. */
  watchChanges?: boolean;
}

export interface CreateJobInput extends Required<Omit<JobDraft, 'allowPublicDestination' | 'watchChanges'>> {
  allowPublicDestination: boolean;
  authorizationNote: string | null;
  enabled: boolean;
  runImmediately: boolean;
  watchChanges?: boolean;
}

export interface JobUpdate {
  expectedUpdatedAt: Date;
  name?: string;
  mappings?: RawMapping[];
  schedule?: Schedule;
  sourceCredentialId?: number;
  destinationCredentialId?: number;
  allowPublicDestination?: boolean;
  authorizedBy?: string;
  authorizationNote?: string | null;
  sourceFetchFirst?: boolean;
  watchChanges?: boolean;
}

export interface DraftWarning { path: string; code: string; message: string }

export type ResolvedEndpoint =
  | { kind: 'github'; repo: DiscoveredRepo; credentialId: number; branches: Set<string> | null }
  | { kind: 'local'; path: string; name: string; refPrefix: string; fetchFirst: boolean; remotes: { name: string; url: string }[]; branches: Set<string> }
  | { kind: 'git'; url: string; name: string; ownership: Ownership; branches: Set<string> };

export interface DraftValidation {
  valid: boolean;
  issues: ValidationIssue[];
  warnings: DraftWarning[];
  cycle: SyncNode[] | null;
  derived: {
    ownership: Ownership | null;
    suggestedMappings: RawMapping[] | null;
    destinationVisibility: DiscoveredRepo['visibility'] | null;
    nextRuns: Date[] | null;
  };
  resolved: { source: ResolvedEndpoint | null; destination: ResolvedEndpoint | null };
}

/** Job lifecycle and the validation pipeline (module design §6.4). */
export class JobService {
  constructor(private readonly deps: {
    jobs: JobStore; runs: RunStore; repos: RepositoryStore; system: SystemStore;
    credentials: CredentialService; discovery: DiscoveryService; clock: Clock;
    git: GitOps; localRoots: string[];
  }) {}

  // ---------------------------------------------------------------- validation

  async validateDraft(draft: JobDraft, opts: { forSave: boolean; excludeJobId?: number } = { forSave: false }): Promise<DraftValidation> {
    const issues: ValidationIssue[] = [];
    const warnings: DraftWarning[] = [];
    const now = this.deps.clock.now();
    let source: ResolvedEndpoint | null = null;
    let destination: ResolvedEndpoint | null = null;
    let ownership: Ownership | null = null;

    if (opts.forSave && !draft.name?.trim()) issues.push({ path: 'name', message: 'Give the job a name.' });
    if (opts.forSave && !draft.authorizedBy?.trim()) issues.push({ path: 'authorizedBy', message: 'Record who authorized this backup.' });
    if (opts.forSave && !draft.source) issues.push({ path: 'source', message: 'Choose a source repository.' });
    if (opts.forSave && !draft.destination) issues.push({ path: 'destination', message: 'Choose a destination repository.' });
    if (opts.forSave && !draft.schedule) issues.push({ path: 'schedule', message: 'Choose a schedule.' });
    if (draft.schedule) issues.push(...validateSchedule(draft.schedule));

    if (draft.source) source = await this.resolveSource(draft.source, issues, warnings);
    if (draft.destination) destination = await this.resolveDestination(draft.destination, draft.allowPublicDestination ?? false, issues, warnings);
    if (destination?.kind === 'github') ownership = destination.repo.ownership;
    if (destination?.kind === 'git') ownership = destination.ownership;

    for (const sel of [draft.source, draft.destination]) {
      if (!sel || !isGithub(sel)) continue;
      try {
        const c = this.deps.credentials.get(sel.credentialId);
        if (c.expiringSoon) warnings.push({ path: sel === draft.source ? 'source' : 'destination', code: 'CREDENTIAL_EXPIRING', message: `Token "${c.label}" expires soon.` });
      } catch { /* reported by resolve */ }
    }
    if (draft.watchChanges && draft.source && draft.source.kind !== 'local') {
      issues.push({ path: 'watchChanges', message: 'Automatic backup on new commits is only available for local folders.' });
    }
    // A folder whose remote IS the backup repository would just copy the backup into itself.
    if (source?.kind === 'local' && destination?.kind === 'git') {
      for (const r of source.remotes) {
        if (!sameRemote(r.url, destination.url)) continue;
        if (source.refPrefix === `refs/remotes/${r.name}/`) {
          issues.push({ path: 'destination', message: `The folder's remote "${r.name}" is this backup repository, so the job would copy the backup into itself. Choose another backup repository or remote.` });
        } else {
          warnings.push({ path: 'destination', code: 'DESTINATION_IS_A_REMOTE', message: `The folder's remote "${r.name}" points at this backup repository. Make sure you don't also push there by hand.` });
        }
      }
    }

    // Mappings
    const mappings = draft.mappings ?? null;
    if (opts.forSave && (!mappings || mappings.length === 0)) issues.push({ path: 'mappings', message: 'Select at least one branch.' });
    if (mappings && mappings.length > 0) {
      issues.push(...validateMappings(mappings, ownership));
      if (source?.branches) {
        mappings.forEach((m, i) => {
          if (!source!.branches!.has(m.source)) warnings.push({ path: `mappings.${i}.source`, code: 'SOURCE_BRANCH_MISSING', message: `Branch "${m.source}" does not exist in the source yet.` });
        });
      }
      if (destination?.branches) {
        mappings.forEach((m, i) => {
          if (destination!.branches!.has(m.destination)) warnings.push({
            path: `mappings.${i}.destination`, code: 'DESTINATION_BRANCH_EXISTS',
            message: `"${m.destination}" already exists in the destination. GitVault will only add commits if its history is part of the source; otherwise the first run stops with "Needs attention".`,
          });
        });
      }
    }

    // Loops and conflicts (need both sides)
    let cycle: SyncNode[] | null = null;
    if (source && destination && mappings && mappings.length > 0) {
      const srcId = this.repoKey(source, 0);
      const dstId = this.repoKey(destination, 1);
      const proposed: SyncEdge[] = mappings.map((m) => ({ from: { repoId: srcId, branch: m.source }, to: { repoId: dstId, branch: m.destination } }));
      cycle = findCycle(this.deps.jobs.enabledEdges(opts.excludeJobId), proposed);
      if (cycle) issues.push({ path: 'mappings', message: `This job would create a sync loop: ${this.describeCycle(cycle)}` });
      if (dstId > 0) {
        for (const c of this.deps.jobs.destinationConflicts(dstId, mappings.map((m) => m.destination), opts.excludeJobId)) {
          const i = mappings.findIndex((m) => m.destination === c.branch);
          issues.push({ path: `mappings.${i}.destination`, message: `"${c.branch}" is already the destination of job "${c.jobName}".` });
        }
      }
    }

    const suggestedMappings = ownership && mappings ? mappings.map((m) => ({ source: m.source, destination: defaultDestination(m.source as BranchName, ownership!) })) : null;
    const nextRuns = draft.schedule && validateSchedule(draft.schedule).length === 0 ? upcomingRuns(draft.schedule, now, now, 3) : null;
    const complete = !!(draft.name?.trim() && draft.source && draft.destination && mappings?.length && draft.schedule && draft.authorizedBy?.trim());

    return {
      valid: issues.length === 0 && complete,
      issues, warnings, cycle,
      derived: { ownership, suggestedMappings, destinationVisibility: destination?.kind === 'github' ? destination.repo.visibility : null, nextRuns },
      resolved: { source, destination },
    };
  }

  private async resolveSource(sel: SourceSelection, issues: ValidationIssue[], warnings: DraftWarning[]): Promise<ResolvedEndpoint | null> {
    if (isGithub(sel)) {
      const repo = await this.inspect(sel, 'source', issues);
      if (!repo) return null;
      if (!repo.permissions.pull) issues.push({ path: 'source', message: 'This token cannot read the source repository.' });
      if (repo.visibility === 'public') warnings.push({ path: 'source', code: 'SOURCE_IS_PUBLIC', message: 'The source repository is public.' });
      return { kind: 'github', repo, credentialId: sel.credentialId, branches: await this.branchNames(sel) };
    }
    const local = await this.inspectLocal(sel.path, issues);
    if (!local) return null;
    const remote = sel.remote ?? 'origin';
    let branches: Set<string>;
    if (sel.refMode === 'remote') {
      if (!REMOTE_NAME.test(remote)) { issues.push({ path: 'source.remote', message: 'Invalid remote name.' }); return null; }
      if (!local.info.remotes.some((r) => r.name === remote)) {
        issues.push({ path: 'source.remote', message: `This folder has no remote named "${remote}". Choose "my local branches" or add the remote.` });
        return null;
      }
      branches = new Set([...local.info.remoteBranches.keys()].filter((k) => k.startsWith(`${remote}/`)).map((k) => k.slice(remote.length + 1)));
      if (!sel.fetchFirst) warnings.push({ path: 'source.fetchFirst', code: 'NO_FETCH', message: `Without "fetch first", teammates' new commits are only backed up after you run git fetch or git pull yourself.` });
    } else {
      branches = new Set(local.info.localBranches.keys());
      if (sel.fetchFirst) issues.push({ path: 'source.fetchFirst', message: '"Fetch first" only applies when backing up the server\'s branches (remote mode).' });
    }
    return {
      kind: 'local', path: local.info.path, name: local.name, refPrefix: refPrefixFor(sel.refMode, remote),
      fetchFirst: sel.refMode === 'remote' && !!sel.fetchFirst, remotes: local.info.remotes, branches,
    };
  }

  private async resolveDestination(sel: DestinationSelection, allowPublic: boolean, issues: ValidationIssue[], warnings: DraftWarning[]): Promise<ResolvedEndpoint | null> {
    if (isGithub(sel)) {
      const repo = await this.inspect(sel, 'destination', issues);
      if (!repo) return null;
      if (repo.archived) issues.push({ path: 'destination', message: 'The destination repository is archived and cannot receive pushes.' });
      else if (!repo.permissions.push) issues.push({ path: 'destination', message: 'This token cannot push to the destination repository.' });
      if (repo.visibility === 'public') {
        if (allowPublic) warnings.push({ path: 'allowPublicDestination', code: 'PUBLIC_DESTINATION_OVERRIDDEN', message: 'Backups will be pushed to a PUBLIC repository.' });
        else issues.push({ path: 'destination', message: 'The destination repository is public. Choose a private repository, or explicitly allow a public destination.' });
      }
      return { kind: 'github', repo, credentialId: sel.credentialId, branches: await this.branchNames(sel) };
    }
    const checked = checkGitUrl(sel.url);
    if (!checked.ok) { issues.push({ path: 'destination.url', message: checked.message }); return null; }
    if (sel.ownership !== 'owned' && sel.ownership !== 'shared') { issues.push({ path: 'destination.ownership', message: 'Say whether this repository is yours.' }); return null; }
    let branches: Map<string, unknown>;
    try {
      branches = await this.deps.git.lsRemoteHeads(checked.url, SYSTEM_AUTH);
    } catch (e) {
      issues.push({ path: 'destination.url', message: `Your git login could not reach this repository: ${e instanceof GitVaultError ? e.userMessage : 'unknown error'}` });
      return null;
    }
    warnings.push({ path: 'destination', code: 'VISIBILITY_UNKNOWN', message: 'GitVault cannot check whether this repository is private. Make sure it is before backing up company or client code.' });
    return { kind: 'git', url: checked.url, name: checked.name, ownership: sel.ownership, branches: new Set(branches.keys()) };
  }

  /** Wizard "Check" for a folder: its branches and remotes. Throws VALIDATION with a readable reason. */
  async inspectLocalFolder(path: string): Promise<{ info: LocalRepositoryInfo; name: string }> {
    const issues: ValidationIssue[] = [];
    const local = await this.inspectLocal(path, issues);
    if (!local) throw GitVaultError.validation(issues[0]?.message ?? 'This folder cannot be read.', issues);
    return local;
  }

  /** Wizard "Check" for a git URL: can the owner's git login reach it, and which branches it has. */
  async checkGitDestination(url: string): Promise<{ url: string; name: string; branches: Map<string, string> }> {
    const checked = checkGitUrl(url);
    if (!checked.ok) throw GitVaultError.validation(checked.message, [{ path: 'url', message: checked.message }]);
    try {
      return { url: checked.url, name: checked.name, branches: await this.deps.git.lsRemoteHeads(checked.url, SYSTEM_AUTH) };
    } catch (e) {
      const message = `Your git login could not reach this repository: ${e instanceof GitVaultError ? e.userMessage : 'unknown error'}`;
      throw GitVaultError.validation(message, [{ path: 'url', message }]);
    }
  }

  private async inspectLocal(path: string, issues: ValidationIssue[]): Promise<{ info: LocalRepositoryInfo; name: string } | null> {
    const checked = checkLocalPath(path, this.deps.localRoots);
    if (!checked.ok) { issues.push({ path: 'source.path', message: checked.message }); return null; }
    try {
      const info = await this.deps.git.inspectRepository(checked.path);
      const again = checkLocalPath(info.path, this.deps.localRoots); // the repo root may be a parent folder
      if (!again.ok) { issues.push({ path: 'source.path', message: again.message }); return null; }
      return { info, name: again.name };
    } catch (e) {
      issues.push({ path: 'source.path', message: e instanceof GitVaultError ? e.userMessage : 'This folder cannot be read.' });
      return null;
    }
  }

  // ---------------------------------------------------------------- lifecycle

  async create(input: CreateJobInput, ip: string | null): Promise<{ job: JobRecord; firstRun: RunRow | null }> {
    const v = await this.validateDraft(input, { forSave: true });
    this.throwIfInvalid(v);
    const now = this.deps.clock.now();
    const { source, destination } = v.resolved as { source: ResolvedEndpoint; destination: ResolvedEndpoint };

    const result = this.deps.jobs.transaction(() => {
      const srcRow = this.upsertEndpoint(source, now);
      const dstRow = this.upsertEndpoint(destination, now);
      this.recheckInsideTransaction(srcRow.id, dstRow.id, input.mappings);
      const job = this.deps.jobs.insert({
        name: input.name.trim(),
        sourceRepositoryId: srcRow.id, sourceCredentialId: source.kind === 'github' ? source.credentialId : null,
        destinationRepositoryId: dstRow.id, destinationCredentialId: destination.kind === 'github' ? destination.credentialId : null,
        destinationOwnership: v.derived.ownership!,
        sourceRefPrefix: source.kind === 'local' ? source.refPrefix : 'refs/heads/',
        sourceFetchFirst: source.kind === 'local' && source.fetchFirst,
        watchChanges: source.kind === 'local' && !!input.watchChanges,
        allowPublicDestination: input.allowPublicDestination,
        schedule: input.schedule, scheduleAnchorAt: now, nextRunAt: nextRunAfter(input.schedule, now, now),
        authorizedBy: input.authorizedBy.trim(), authorizationNote: input.authorizationNote?.trim() || null,
        enabled: input.enabled,
        mappings: input.mappings,
      }, now);
      const firstRun = input.enabled && input.runImmediately
        ? this.deps.runs.enqueue({ jobId: job.id, sourceRepositoryId: srcRow.id, trigger: 'manual', notBefore: now, now })
        : null;
      return { job, firstRun };
    });
    this.deps.system.audit({ at: now, action: 'job.create', targetType: 'job', targetId: result.job.id, ip, details: { name: result.job.name, source: endpointLabel(source), destination: endpointLabel(destination) } });
    if (input.allowPublicDestination && destination.kind === 'github' && destination.repo.visibility === 'public') {
      this.deps.system.audit({ at: now, action: 'job.public_override', targetType: 'job', targetId: result.job.id, ip });
    }
    return result;
  }

  async update(id: number, patch: JobUpdate, ip: string | null): Promise<JobRecord> {
    const job = this.require(id);
    if (job.archivedAt) throw new GitVaultError('CONFLICT', 'Archived jobs cannot be edited.');
    assertFresh(job.updatedAt, patch.expectedUpdatedAt);
    const draft = this.draftFrom(job, patch);
    if (patch.sourceCredentialId !== undefined && draft.source && !isGithub(draft.source)) {
      throw GitVaultError.validation('This job reads a local folder with your git login; it has no source token.', [{ path: 'sourceCredentialId', message: 'Not applicable.' }]);
    }
    if (patch.destinationCredentialId !== undefined && draft.destination && !isGithub(draft.destination)) {
      throw GitVaultError.validation('This job pushes with your git login; it has no destination token.', [{ path: 'destinationCredentialId', message: 'Not applicable.' }]);
    }
    const needsRemoteCheck = patch.mappings !== undefined || patch.sourceCredentialId !== undefined
      || patch.destinationCredentialId !== undefined || patch.allowPublicDestination !== undefined
      || patch.sourceFetchFirst !== undefined || patch.watchChanges !== undefined;
    let ownership = job.destinationOwnership;
    if (needsRemoteCheck || patch.schedule || patch.name !== undefined || patch.authorizedBy !== undefined) {
      const v = await this.validateDraft(draft, { forSave: true, excludeJobId: id });
      this.throwIfInvalid(v);
      ownership = v.derived.ownership ?? ownership;
    }
    const now = this.deps.clock.now();
    const updated = this.deps.jobs.transaction(() => {
      if (patch.mappings) this.recheckInsideTransaction(job.sourceRepositoryId, job.destinationRepositoryId, patch.mappings, id);
      return this.deps.jobs.update(id, {
        ...(patch.name !== undefined ? { name: patch.name.trim() } : {}),
        ...(patch.mappings ? { mappings: patch.mappings } : {}),
        ...(patch.schedule ? { schedule: patch.schedule, scheduleAnchorAt: now, nextRunAt: nextRunAfter(patch.schedule, now, now) } : {}),
        ...(patch.sourceCredentialId !== undefined ? { sourceCredentialId: patch.sourceCredentialId } : {}),
        ...(patch.destinationCredentialId !== undefined ? { destinationCredentialId: patch.destinationCredentialId } : {}),
        ...(patch.allowPublicDestination !== undefined ? { allowPublicDestination: patch.allowPublicDestination } : {}),
        ...(patch.authorizedBy !== undefined ? { authorizedBy: patch.authorizedBy.trim() } : {}),
        ...(patch.authorizationNote !== undefined ? { authorizationNote: patch.authorizationNote?.trim() || null } : {}),
        ...(patch.sourceFetchFirst !== undefined ? { sourceFetchFirst: patch.sourceFetchFirst } : {}),
        ...(patch.watchChanges !== undefined ? { watchChanges: patch.watchChanges } : {}),
        destinationOwnership: ownership,
      }, now);
    });
    this.deps.system.audit({ at: now, action: 'job.update', targetType: 'job', targetId: id, ip, details: { fields: Object.keys(patch).filter((k) => k !== 'expectedUpdatedAt') } });
    return updated;
  }

  async enable(id: number, ip: string | null): Promise<JobRecord> {
    const job = this.require(id);
    if (job.archivedAt) throw new GitVaultError('CONFLICT', 'Archived jobs cannot be enabled.');
    if (job.enabled) return job;
    const v = await this.validateDraft(this.draftFrom(job, {}), { forSave: true, excludeJobId: id });
    this.throwIfInvalid(v);
    const now = this.deps.clock.now();
    const updated = this.deps.jobs.update(id, {
      enabled: true, destinationOwnership: v.derived.ownership ?? job.destinationOwnership,
      nextRunAt: nextRunAfter(job.schedule, job.scheduleAnchorAt, now), // no backlog of missed runs
    }, now);
    this.deps.system.audit({ at: now, action: 'job.enable', targetType: 'job', targetId: id, ip });
    return updated;
  }

  disable(id: number, ip: string | null): JobRecord {
    const job = this.require(id);
    const now = this.deps.clock.now();
    const updated = this.deps.jobs.transaction(() => {
      this.deps.runs.cancelQueuedForJob(id, now);
      return this.deps.jobs.update(id, { enabled: false }, now);
    });
    if (job.enabled) this.deps.system.audit({ at: now, action: 'job.disable', targetType: 'job', targetId: id, ip });
    return updated;
  }

  /** Soft delete (FR-JOB-9): nothing on GitHub is touched, history is kept. */
  archive(id: number, ip: string | null): void {
    this.require(id);
    const now = this.deps.clock.now();
    this.deps.jobs.transaction(() => {
      this.deps.runs.cancelQueuedForJob(id, now);
      this.deps.jobs.archive(id, now);
    });
    this.deps.system.audit({ at: now, action: 'job.archive', targetType: 'job', targetId: id, ip });
  }

  /** "Run now": idempotent; returns the active run if there already is one. */
  requestRun(id: number): { run: RunRow; created: boolean } {
    const job = this.require(id);
    if (job.archivedAt || !job.enabled) throw new GitVaultError('CONFLICT', 'Enable the job before running it.');
    const now = this.deps.clock.now();
    return this.deps.runs.transaction(() => {
      const active = this.deps.runs.activeRunForJob(id);
      if (active) return { run: active, created: false };
      const run = this.deps.runs.enqueue({ jobId: id, sourceRepositoryId: job.sourceRepositoryId, trigger: 'manual', notBefore: now, now });
      if (!run) return { run: this.deps.runs.activeRunForJob(id)!, created: false };
      return { run, created: true };
    });
  }

  /**
   * After a credential's GitHub identity changes, ownership of destinations may change.
   * Jobs whose mappings no longer satisfy the shared-prefix rule are disabled (API contract §6).
   */
  afterCredentialIdentityChange(credentialId: number, newLogin: string): { id: number; name: string; reason: string }[] {
    const disabled: { id: number; name: string; reason: string }[] = [];
    const now = this.deps.clock.now();
    for (const job of this.deps.jobs.list()) {
      if (job.destinationCredentialId !== credentialId) continue;
      const repo = this.deps.repos.get(job.destinationRepositoryId)!;
      const ownership: Ownership = repo.ownerLogin.toLowerCase() === newLogin.toLowerCase() ? 'owned' : 'shared';
      if (ownership === job.destinationOwnership) continue;
      const violations = validateMappings(job.mappings, ownership);
      this.deps.jobs.update(job.id, { destinationOwnership: ownership, ...(violations.length > 0 ? { enabled: false } : {}) }, now);
      if (violations.length > 0 && job.enabled) {
        this.deps.runs.cancelQueuedForJob(job.id, now);
        disabled.push({ id: job.id, name: job.name, reason: 'Destination is now shared; branch names must start with gitvault/.' });
      }
    }
    return disabled;
  }

  get(id: number): JobRecord {
    return this.require(id);
  }

  // ---------------------------------------------------------------- helpers

  private require(id: number): JobRecord {
    const job = this.deps.jobs.get(id);
    if (!job) throw new GitVaultError('NOT_FOUND', 'Job not found.');
    return job;
  }

  private draftFrom(job: JobRecord, patch: Partial<JobUpdate>): JobDraft {
    const src = this.deps.repos.get(job.sourceRepositoryId)!;
    const dst = this.deps.repos.get(job.destinationRepositoryId)!;
    let source: SourceSelection;
    if (src.provider === 'local') {
      const { mode, remote } = parseRefPrefix(job.sourceRefPrefix);
      source = { kind: 'local', path: src.location!, refMode: mode, ...(remote ? { remote } : {}), fetchFirst: patch.sourceFetchFirst ?? job.sourceFetchFirst };
    } else {
      source = { credentialId: patch.sourceCredentialId ?? job.sourceCredentialId!, githubId: src.githubId! };
    }
    const destination: DestinationSelection = dst.provider === 'git'
      ? { kind: 'git', url: dst.location!, ownership: job.destinationOwnership }
      : { credentialId: patch.destinationCredentialId ?? job.destinationCredentialId!, githubId: dst.githubId! };
    return {
      name: patch.name ?? job.name,
      source, destination,
      mappings: patch.mappings ?? job.mappings,
      schedule: patch.schedule ?? job.schedule,
      allowPublicDestination: patch.allowPublicDestination ?? job.allowPublicDestination,
      authorizedBy: patch.authorizedBy ?? job.authorizedBy,
      watchChanges: patch.watchChanges ?? job.watchChanges,
    };
  }

  private upsertEndpoint(e: ResolvedEndpoint, now: Date) {
    if (e.kind === 'github') return this.deps.repos.upsert(e.repo, now);
    return this.deps.repos.upsertLocation(e.kind, e.kind === 'local' ? e.path : e.url, e.name, now);
  }

  private async inspect(sel: RepoSelection, path: 'source' | 'destination', issues: ValidationIssue[]): Promise<DiscoveredRepo | null> {
    let login: string;
    try {
      login = this.deps.credentials.get(sel.credentialId).githubLogin;
    } catch {
      issues.push({ path: `${path}.credentialId`, message: 'Credential not found.' });
      return null;
    }
    try {
      const repo = await this.deps.discovery.getRepository(sel.credentialId, sel.githubId);
      return { ...repo, ownership: ownershipOf(repo, login) };
    } catch (e) {
      if (e instanceof GitVaultError && e.category === 'REPO_NOT_FOUND') {
        issues.push({ path, message: 'Repository not found, or this token has no access to it.' });
        return null;
      }
      throw e; // upstream problems (auth, network, rate limit) surface as API errors
    }
  }

  private async branchNames(sel: RepoSelection): Promise<Set<string> | null> {
    try {
      return new Set((await this.deps.discovery.listBranches(sel.credentialId, sel.githubId)).items.map((b) => b.name));
    } catch {
      return null;
    }
  }

  /** Internal repo id if known; otherwise a negative stand-in so a new repo can still form a self-loop. */
  private repoKey(e: ResolvedEndpoint, side: 0 | 1): number {
    if (e.kind === 'github') return this.deps.repos.getByGithubId(e.repo.ref.githubId)?.id ?? -e.repo.ref.githubId;
    const row = this.deps.repos.getByLocation(e.kind, e.kind === 'local' ? e.path : e.url);
    return row?.id ?? Number.MIN_SAFE_INTEGER + side;
  }

  private recheckInsideTransaction(srcId: number, dstId: number, mappings: RawMapping[], excludeJobId?: number): void {
    const proposed: SyncEdge[] = mappings.map((m) => ({ from: { repoId: srcId, branch: m.source }, to: { repoId: dstId, branch: m.destination } }));
    const cycle = findCycle(this.deps.jobs.enabledEdges(excludeJobId), proposed);
    if (cycle) throw GitVaultError.validation('This job would create a sync loop.', [{ path: 'mappings', message: this.describeCycle(cycle) }], { cycle: this.cycleDetails(cycle) });
    const conflicts = this.deps.jobs.destinationConflicts(dstId, mappings.map((m) => m.destination), excludeJobId);
    if (conflicts.length > 0) {
      throw GitVaultError.validation('A destination branch is already used by another job.',
        conflicts.map((c) => ({ path: `mappings.${mappings.findIndex((m) => m.destination === c.branch)}.destination`, message: `Already used by job "${c.jobName}".` })));
    }
  }

  private throwIfInvalid(v: DraftValidation): void {
    if (v.issues.length === 0) return;
    const message = v.cycle ? 'This job would create a sync loop.' : 'Some fields are invalid.';
    throw GitVaultError.validation(message, v.issues, v.cycle ? { cycle: this.cycleDetails(v.cycle) } : undefined);
  }

  private repoLabel(repoId: number): string {
    if (repoId < 0) return repoId < -1e15 ? 'the new location' : `repository #${-repoId}`;
    const r = this.deps.repos.get(repoId);
    return r ? repoDisplayName(r) : `repository ${repoId}`;
  }

  private describeCycle(cycle: SyncNode[]): string {
    return cycle.map((n) => `${this.repoLabel(n.repoId)}:${n.branch}`).join(' → ');
  }

  private cycleDetails(cycle: SyncNode[]) {
    return cycle.map((n) => ({ repo: this.repoLabel(n.repoId), branch: n.branch }));
  }
}

function endpointLabel(e: ResolvedEndpoint): string {
  if (e.kind === 'github') return `${e.repo.ref.owner}/${e.repo.ref.name}`;
  return e.kind === 'local' ? e.path : e.url;
}
