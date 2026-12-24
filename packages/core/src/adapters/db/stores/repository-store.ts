import { and, eq, lt, sql } from 'drizzle-orm';
import type { RepoInfo } from '../../../ports';
import type { Db } from '../connection';
import { mirrors, repositories } from '../schema';

export type RepositoryRow = typeof repositories.$inferSelect;
export type MirrorRow = typeof mirrors.$inferSelect;

export class RepositoryStore {
  constructor(private readonly db: Db) {}

  /** Inserts or refreshes a repository row from GitHub data (keyed by GitHub's stable repo id). */
  upsert(info: RepoInfo, now: Date): RepositoryRow {
    const values = {
      provider: 'github' as const,
      githubId: info.ref.githubId,
      ownerLogin: info.ref.owner,
      name: info.ref.name,
      ownerType: info.ownerType,
      visibility: info.visibility,
      defaultBranch: info.defaultBranch,
      archived: info.archived,
      lastRefreshedAt: now,
    };
    return this.db
      .insert(repositories)
      .values({ ...values, createdAt: now })
      // The unique index is partial (github_id IS NOT NULL): SQLite needs the same WHERE in the conflict target.
      .onConflictDoUpdate({ target: [repositories.provider, repositories.githubId], targetWhere: sql`${repositories.githubId} IS NOT NULL`, set: values })
      .returning()
      .get();
  }

  /** A local folder (absolute path) or a git remote URL (credentials already stripped), keyed by location. */
  upsertLocation(provider: 'local' | 'git', location: string, name: string, now: Date): RepositoryRow {
    return this.db
      .insert(repositories)
      .values({ provider, location, ownerLogin: '', name, lastRefreshedAt: now, createdAt: now })
      .onConflictDoUpdate({ target: [repositories.provider, repositories.location], targetWhere: sql`${repositories.location} IS NOT NULL`, set: { name, lastRefreshedAt: now } })
      .returning()
      .get();
  }

  get(id: number): RepositoryRow | undefined {
    return this.db.select().from(repositories).where(eq(repositories.id, id)).get();
  }

  getByGithubId(githubId: number): RepositoryRow | undefined {
    return this.db.select().from(repositories).where(and(eq(repositories.provider, 'github'), eq(repositories.githubId, githubId))).get();
  }

  getByLocation(provider: 'local' | 'git', location: string): RepositoryRow | undefined {
    return this.db.select().from(repositories).where(and(eq(repositories.provider, provider), eq(repositories.location, location))).get();
  }

  // ---------- mirrors ----------
  getMirror(repositoryId: number): MirrorRow | undefined {
    return this.db.select().from(mirrors).where(eq(mirrors.repositoryId, repositoryId)).get();
  }

  ensureMirror(repositoryId: number, path: string, now: Date): MirrorRow {
    return this.db
      .insert(mirrors)
      .values({ repositoryId, path, status: 'ok', lastUsedAt: now, createdAt: now })
      .onConflictDoUpdate({ target: mirrors.repositoryId, set: { lastUsedAt: now } })
      .returning()
      .get();
  }

  markFetched(repositoryId: number, now: Date): void {
    this.db.update(mirrors).set({ lastFetchAt: now, lastUsedAt: now, status: 'ok' }).where(eq(mirrors.repositoryId, repositoryId)).run();
  }

  markChecked(repositoryId: number, ok: boolean, now: Date): void {
    this.db.update(mirrors).set({ lastFsckAt: now, status: ok ? 'ok' : 'corrupt' }).where(eq(mirrors.repositoryId, repositoryId)).run();
  }

  listMirrors(): MirrorRow[] {
    return this.db.select().from(mirrors).all();
  }

  unusedMirrors(before: Date): MirrorRow[] {
    return this.db.select().from(mirrors).where(and(lt(mirrors.lastUsedAt, before))).all();
  }

  deleteMirror(id: number): void {
    this.db.delete(mirrors).where(eq(mirrors.id, id)).run();
  }
}

/** How a repository is shown to the owner: "owner/name" for GitHub, the path or URL otherwise. */
export function repoDisplayName(r: Pick<RepositoryRow, 'provider' | 'ownerLogin' | 'name' | 'location'>): string {
  return r.provider === 'github' ? `${r.ownerLogin}/${r.name}` : (r.location ?? r.name);
}
