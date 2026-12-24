import { and, asc, eq, isNull, ne, sql } from 'drizzle-orm';
import type { SyncEdge } from '../../../domain/loop-detection';
import type { Ownership, Schedule } from '../../../domain/types';
import type { Db } from '../connection';
import { branchMappings, jobs } from '../schema';

type JobRow = typeof jobs.$inferSelect;

export interface JobRecord {
  id: number;
  name: string;
  sourceRepositoryId: number;
  /** null: the owner's own git login is used (local sources, git-URL destinations). */
  sourceCredentialId: number | null;
  destinationRepositoryId: number;
  destinationCredentialId: number | null;
  destinationOwnership: Ownership;
  sourceRefPrefix: string;
  sourceFetchFirst: boolean;
  watchChanges: boolean;
  allowPublicDestination: boolean;
  schedule: Schedule;
  scheduleAnchorAt: Date;
  nextRunAt: Date;
  authorizedBy: string;
  authorizationNote: string | null;
  enabled: boolean;
  archivedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  mappings: { source: string; destination: string }[];
}

export type NewJob = Omit<JobRecord, 'id' | 'archivedAt' | 'createdAt' | 'updatedAt'>;

export function scheduleToColumns(s: Schedule) {
  return {
    scheduleKind: s.kind,
    scheduleIntervalMinutes: s.kind === 'interval' ? s.minutes : null,
    scheduleTime: s.kind === 'daily' ? s.time : null,
    scheduleCron: s.kind === 'cron' ? s.expression : null,
    scheduleTz: s.kind === 'interval' ? null : s.tz,
  };
}

function rowToSchedule(r: JobRow): Schedule {
  switch (r.scheduleKind) {
    case 'interval': return { kind: 'interval', minutes: r.scheduleIntervalMinutes! };
    case 'daily': return { kind: 'daily', time: r.scheduleTime!, tz: r.scheduleTz! };
    case 'cron': return { kind: 'cron', expression: r.scheduleCron!, tz: r.scheduleTz! };
  }
}

export class JobStore {
  constructor(private readonly db: Db) {}

  /** Runs fn in a BEGIN IMMEDIATE transaction (takes the write lock up front). */
  transaction<T>(fn: () => T): T {
    return this.db.$client.transaction(fn).immediate();
  }

  private hydrate(r: JobRow): JobRecord {
    const mappings = this.db
      .select({ source: branchMappings.sourceBranch, destination: branchMappings.destinationBranch })
      .from(branchMappings).where(eq(branchMappings.jobId, r.id)).orderBy(asc(branchMappings.position)).all();
    return {
      id: r.id, name: r.name,
      sourceRepositoryId: r.sourceRepositoryId, sourceCredentialId: r.sourceCredentialId,
      destinationRepositoryId: r.destinationRepositoryId, destinationCredentialId: r.destinationCredentialId,
      destinationOwnership: r.destinationOwnership, allowPublicDestination: r.allowPublicDestination,
      sourceRefPrefix: r.sourceRefPrefix, sourceFetchFirst: r.sourceFetchFirst, watchChanges: r.watchChanges,
      schedule: rowToSchedule(r), scheduleAnchorAt: r.scheduleAnchorAt, nextRunAt: r.nextRunAt,
      authorizedBy: r.authorizedBy, authorizationNote: r.authorizationNote,
      enabled: r.enabled, archivedAt: r.archivedAt, createdAt: r.createdAt, updatedAt: r.updatedAt,
      mappings,
    };
  }

  insert(job: NewJob, now: Date): JobRecord {
    // Copy columns explicitly: callers can't smuggle in id/createdAt/archivedAt.
    const row = this.db.insert(jobs).values({
      name: job.name,
      sourceRepositoryId: job.sourceRepositoryId, sourceCredentialId: job.sourceCredentialId,
      destinationRepositoryId: job.destinationRepositoryId, destinationCredentialId: job.destinationCredentialId,
      destinationOwnership: job.destinationOwnership, allowPublicDestination: job.allowPublicDestination,
      sourceRefPrefix: job.sourceRefPrefix, sourceFetchFirst: job.sourceFetchFirst, watchChanges: job.watchChanges,
      ...scheduleToColumns(job.schedule),
      scheduleAnchorAt: job.scheduleAnchorAt, nextRunAt: job.nextRunAt,
      authorizedBy: job.authorizedBy, authorizationNote: job.authorizationNote, enabled: job.enabled,
      createdAt: now, updatedAt: now,
    }).returning().get();
    const { mappings } = job;
    this.replaceMappings(row.id, mappings, now);
    return this.hydrate(row);
  }

  get(id: number): JobRecord | undefined {
    const row = this.db.select().from(jobs).where(eq(jobs.id, id)).get();
    return row ? this.hydrate(row) : undefined;
  }

  list(includeArchived = false): JobRecord[] {
    const q = this.db.select().from(jobs);
    return (includeArchived ? q : q.where(isNull(jobs.archivedAt))).orderBy(asc(jobs.name), asc(jobs.id)).all().map((r) => this.hydrate(r));
  }

  update(id: number, patch: Partial<Omit<NewJob, 'mappings'>> & { mappings?: NewJob['mappings'] }, now: Date): JobRecord {
    const { mappings, schedule, ...rest } = patch;
    const set: Partial<typeof jobs.$inferInsert> = { ...rest, updatedAt: now };
    if (schedule) Object.assign(set, scheduleToColumns(schedule));
    this.db.update(jobs).set(set).where(eq(jobs.id, id)).run();
    if (mappings) this.replaceMappings(id, mappings, now);
    return this.get(id)!;
  }

  private replaceMappings(jobId: number, mappings: NewJob['mappings'], now: Date): void {
    this.db.delete(branchMappings).where(eq(branchMappings.jobId, jobId)).run();
    if (mappings.length === 0) return;
    this.db.insert(branchMappings).values(mappings.map((m, i) => ({
      jobId, sourceBranch: m.source, destinationBranch: m.destination, position: i, createdAt: now,
    }))).run();
  }

  archive(id: number, now: Date): void {
    this.db.update(jobs).set({ archivedAt: now, enabled: false, updatedAt: now }).where(eq(jobs.id, id)).run();
  }

  setNextRunAt(id: number, at: Date): void {
    this.db.update(jobs).set({ nextRunAt: at }).where(eq(jobs.id, id)).run();
  }

  /** Jobs due to run (uses the partial index jobs_due_idx). */
  dueJobs(now: Date): JobRecord[] {
    return this.db.select().from(jobs)
      .where(and(eq(jobs.enabled, true), isNull(jobs.archivedAt), sql`${jobs.nextRunAt} <= ${now.getTime()}`))
      .all().map((r) => this.hydrate(r));
  }

  /** Every mapping of every enabled, active job as a graph edge (for loop detection). */
  enabledEdges(excludeJobId?: number): SyncEdge[] {
    const rows = this.db
      .select({ jobId: jobs.id, src: jobs.sourceRepositoryId, dst: jobs.destinationRepositoryId, s: branchMappings.sourceBranch, d: branchMappings.destinationBranch })
      .from(branchMappings).innerJoin(jobs, eq(jobs.id, branchMappings.jobId))
      .where(and(eq(jobs.enabled, true), isNull(jobs.archivedAt), excludeJobId ? ne(jobs.id, excludeJobId) : undefined))
      .all();
    return rows.map((r) => ({ from: { repoId: r.src, branch: r.s }, to: { repoId: r.dst, branch: r.d } }));
  }

  /** Destination branches already claimed by other active jobs (FR-JOB-5). */
  destinationConflicts(destinationRepositoryId: number, branches: string[], excludeJobId?: number): { jobId: number; jobName: string; branch: string }[] {
    if (branches.length === 0) return [];
    return this.db
      .select({ jobId: jobs.id, jobName: jobs.name, branch: branchMappings.destinationBranch })
      .from(branchMappings).innerJoin(jobs, eq(jobs.id, branchMappings.jobId))
      .where(and(
        eq(jobs.destinationRepositoryId, destinationRepositoryId),
        isNull(jobs.archivedAt),
        sql`${branchMappings.destinationBranch} IN (${sql.join(branches.map((b) => sql`${b}`), sql`, `)})`,
        excludeJobId ? ne(jobs.id, excludeJobId) : undefined,
      ))
      .all();
  }
}
