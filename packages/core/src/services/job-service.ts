import type { JobRecord, JobStore } from '../adapters/db/stores/job-store';
import type { RepositoryStore } from '../adapters/db/stores/repository-store';
import type { RunRow, RunStore } from '../adapters/db/stores/run-store';
import type { SystemStore } from '../adapters/db/stores/system-store';
import { findCycle, type SyncEdge, type SyncNode } from '../domain/loop-detection';
import { defaultDestination, validateMappings, type RawMapping } from '../domain/mapping';
import { nextRunAfter, upcomingRuns, validateSchedule } from '../domain/schedule';
import type { BranchName, Ownership, Schedule, ValidationIssue } from '../domain/types';
import { GitVaultError } from '../errors/gitvault-error';
import type { Clock } from '../ports';
import { assertFresh, type CredentialService } from './credential-service';
import { ownershipOf, type DiscoveredRepo, type DiscoveryService } from './discovery-service';

export interface RepoSelection { credentialId: number; githubId: number }

export interface JobDraft {
  name?: string;
  source?: RepoSelection;
  destination?: RepoSelection;
  mappings?: RawMapping[];
  schedule?: Schedule;
  allowPublicDestination?: boolean;
  authorizedBy?: string;
}

export interface CreateJobInput extends Required<Omit<JobDraft, 'allowPublicDestination'>> {
  allowPublicDestination: boolean;
  authorizationNote: string | null;
  enabled: boolean;
  runImmediately: boolean;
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
}

export interface DraftWarning { path: string; code: string; message: string }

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
  resolved: { source: DiscoveredRepo | null; destination: DiscoveredRepo | null };
}

/** Job lifecycle and the validation pipeline (module design §6.4). */
export class JobService {
  constructor(private readonly deps: {
    jobs: JobStore; runs: RunStore; repos: RepositoryStore; system: SystemStore;
    credentials: CredentialService; discovery: DiscoveryService; clock: Clock;
  }) {}

  // ---------------------------------------------------------------- validation

  async validateDraft(draft: JobDraft, opts: { forSave: boolean; excludeJobId?: number } = { forSave: false }): Promise<DraftValidation> {
    const issues: ValidationIssue[] = [];
    const warnings: DraftWarning[] = [];
    const now = this.deps.clock.now();
    let source: DiscoveredRepo | null = null;
    let destination: DiscoveredRepo | null = null;
    let ownership: Ownership | null = null;

    if (opts.forSave && !draft.name?.trim()) issues.push({ path: 'name', message: 'Give the job a name.' });
    if (opts.forSave && !draft.authorizedBy?.trim()) issues.push({ path: 'authorizedBy', message: 'Record who authorized this backup.' });
    if (opts.forSave && !draft.source) issues.push({ path: 'source', message: 'Choose a source repository.' });
    if (opts.forSave && !draft.destination) issues.push({ path: 'destination', message: 'Choose a destination repository.' });
    if (opts.forSave && !draft.schedule) issues.push({ path: 'schedule', message: 'Choose a schedule.' });
    if (draft.schedule) issues.push(...validateSchedule(draft.schedule));

    // Source: readable?
    if (draft.source) {
      source = await this.inspect(draft.source, 'source', issues);
      if (source && !source.permissions.pull) issues.push({ path: 'source', message: 'This token cannot read the source repository.' });
      if (source?.visibility === 'public') warnings.push({ path: 'source', code: 'SOURCE_IS_PUBLIC', message: 'The source repository is public.' });
    }
    // Destination: writable, not archived, visibility, ownership
    if (draft.destination) {
      destination = await this.inspect(draft.destination, 'destination', issues);
      if (destination) {
        ownership = destination.ownership;
        if (destination.archived) issues.push({ path: 'destination', message: 'The destination repository is archived and cannot receive pushes.' });
        else if (!destination.permissions.push) issues.push({ path: 'destination', message: 'This token cannot push to the destination repository.' });
        if (destination.visibility === 'public') {
          if (draft.allowPublicDestination) warnings.push({ path: 'allowPublicDestination', code: 'PUBLIC_DESTINATION_OVERRIDDEN', message: 'Backups will be pushed to a PUBLIC repository.' });
          else issues.push({ path: 'destination', message: 'The destination repository is public. Choose a private repository, or explicitly allow a public destination.' });
        }
      }
    }
    for (const sel of [draft.source, draft.destination]) {
      if (!sel) continue;
      try {
        const c = this.deps.credentials.get(sel.credentialId);
        if (c.expiringSoon) warnings.push({ path: sel === draft.source ? 'source' : 'destination', code: 'CREDENTIAL_EXPIRING', message: `Token "${c.label}" expires soon.` });
      } catch { /* reported by inspect */ }
    }

    // Mappings
    const mappings = draft.mappings ?? null;
    if (opts.forSave && (!mappings || mappings.length === 0)) issues.push({ path: 'mappings', message: 'Select at least one branch.' });
    if (mappings && mappings.length > 0) {
      issues.push(...validateMappings(mappings, ownership));
      if (source && draft.source) {
        const srcBranches = await this.branchNames(draft.source);
        mappings.forEach((m, i) => {
          if (srcBranches && !srcBranches.has(m.source)) warnings.push({ path: `mappings.${i}.source`, code: 'SOURCE_BRANCH_MISSING', message: `Branch "${m.source}" does not exist in the source yet.` });
        });
      }
      if (destination && draft.destination) {
        const dstBranches = await this.branchNames(draft.destination);
        mappings.forEach((m, i) => {
          if (dstBranches?.has(m.destination)) warnings.push({
            path: `mappings.${i}.destination`, code: 'DESTINATION_BRANCH_EXISTS',
            message: `"${m.destination}" already exists in the destination. GitVault will only add commits if its history is part of the source; otherwise the first run stops with "Needs attention".`,
          });
        });
      }
    }

    // Loops and conflicts (need both repositories)
    let cycle: SyncNode[] | null = null;
    if (draft.source && draft.destination && mappings && mappings.length > 0) {
      const srcId = this.repoKey(draft.source.githubId);
      const dstId = this.repoKey(draft.destination.githubId);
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
      derived: { ownership, suggestedMappings, destinationVisibility: destination?.visibility ?? null, nextRuns },
      resolved: { source, destination },
    };
  }

  // ---------------------------------------------------------------- lifecycle

  async create(input: CreateJobInput, ip: string | null): Promise<{ job: JobRecord; firstRun: RunRow | null }> {
    const v = await this.validateDraft(input, { forSave: true });
    this.throwIfInvalid(v);
    const now = this.deps.clock.now();
    const { source, destination } = v.resolved as { source: DiscoveredRepo; destination: DiscoveredRepo };

    const result = this.deps.jobs.transaction(() => {
      const srcRow = this.deps.repos.upsert(source, now);
      const dstRow = this.deps.repos.upsert(destination, now);
      this.recheckInsideTransaction(srcRow.id, dstRow.id, input.mappings);
      const job = this.deps.jobs.insert({
        name: input.name.trim(),
        sourceRepositoryId: srcRow.id, sourceCredentialId: input.source.credentialId,
        destinationRepositoryId: dstRow.id, destinationCredentialId: input.destination.credentialId,
        destinationOwnership: destination.ownership,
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
    this.deps.system.audit({ at: now, action: 'job.create', targetType: 'job', targetId: result.job.id, ip, details: { name: result.job.name, source: `${source.ref.owner}/${source.ref.name}`, destination: `${destination.ref.owner}/${destination.ref.name}` } });
    if (input.allowPublicDestination && destination.visibility === 'public') {
      this.deps.system.audit({ at: now, action: 'job.public_override', targetType: 'job', targetId: result.job.id, ip });
    }
    return result;
  }

  async update(id: number, patch: JobUpdate, ip: string | null): Promise<JobRecord> {
    const job = this.require(id);
    if (job.archivedAt) throw new GitVaultError('CONFLICT', 'Archived jobs cannot be edited.');
    assertFresh(job.updatedAt, patch.expectedUpdatedAt);
    const draft = this.draftFrom(job, patch);
    const needsRemoteCheck = patch.mappings !== undefined || patch.sourceCredentialId !== undefined
      || patch.destinationCredentialId !== undefined || patch.allowPublicDestination !== undefined;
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
    return {
      name: patch.name ?? job.name,
      source: { credentialId: patch.sourceCredentialId ?? job.sourceCredentialId, githubId: src.githubId },
      destination: { credentialId: patch.destinationCredentialId ?? job.destinationCredentialId, githubId: dst.githubId },
      mappings: patch.mappings ?? job.mappings,
      schedule: patch.schedule ?? job.schedule,
      allowPublicDestination: patch.allowPublicDestination ?? job.allowPublicDestination,
      authorizedBy: patch.authorizedBy ?? job.authorizedBy,
    };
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
  private repoKey(githubId: number): number {
    return this.deps.repos.getByGithubId(githubId)?.id ?? -githubId;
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
    if (repoId < 0) return `repository #${-repoId}`;
    const r = this.deps.repos.get(repoId);
    return r ? `${r.ownerLogin}/${r.name}` : `repository ${repoId}`;
  }

  private describeCycle(cycle: SyncNode[]): string {
    return cycle.map((n) => `${this.repoLabel(n.repoId)}:${n.branch}`).join(' → ');
  }

  private cycleDetails(cycle: SyncNode[]) {
    return cycle.map((n) => ({ repo: this.repoLabel(n.repoId), branch: n.branch }));
  }
}
