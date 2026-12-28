import { sql } from 'drizzle-orm';
import mysql from 'mysql2/promise';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appliedMigrationCount, ensureDatabase, exportData, expectedMigrationCount, mysqlCode, openDatabase, runMigrations } from '../../src/adapters/db/connection';
import { newTestDbName, testServerConfig } from '../helpers/test-db';
import { MIGRATIONS_DIR, testContainer, type TestContainer } from '../helpers/test-container';

let c: TestContainer;
beforeEach(async () => { c = await testContainer(); });
afterEach(() => c.cleanup());

const now = () => c.clock.now();
/** Raw SQL with ? placeholders, straight to MySQL. */
const exec = (q: string, ...p: unknown[]) => c.db.pool.query(q, p);
/** The MySQL error code a failing promise rejects with (null if it succeeds). */
async function errorCode(p: Promise<unknown>): Promise<string | null> {
  try { await p; return null; } catch (e) { return mysqlCode(e) ?? String(e); }
}

async function seedJob(name = 'J', githubId = 11): Promise<{ jobId: number; repoId: number; credId: number }> {
  const t = now();
  const cred = await c.stores.credentials.insert({ publicId: `p${githubId}`, label: `L${githubId}`, provider: 'github', githubLogin: 'me', githubUserId: 1, tokenType: 'fine-grained', tokenCiphertext: 'v1.x', keyId: 'k', tokenLast4: 'abcd', lastValidatedAt: t, createdAt: t, updatedAt: t });
  const repo = await c.stores.repos.upsert({ ref: { provider: 'github', githubId, owner: 'me', name: `a${githubId}` }, visibility: 'private', ownerType: 'User', permissions: { pull: true, push: true, admin: false }, defaultBranch: 'main', archived: false }, t);
  const job = await c.stores.jobs.insert({ name, sourceRepositoryId: repo.id, sourceCredentialId: cred.id, destinationRepositoryId: repo.id, destinationCredentialId: cred.id, destinationOwnership: 'owned', allowPublicDestination: false, sourceRefPrefix: 'refs/heads/', sourceFetchFirst: false, watchChanges: false, schedule: { kind: 'interval', minutes: 60 }, scheduleAnchorAt: t, nextRunAt: t, authorizedBy: 'me', authorizationNote: null, enabled: true, mappings: [{ source: 'main', destination: 'backup' }] }, t);
  return { jobId: job.id, repoId: repo.id, credId: cred.id };
}

describe('schema (docs/12-mysql.md)', () => {
  it('applies all migrations, and running them again changes nothing', async () => {
    expect(await appliedMigrationCount(c.db)).toBe(expectedMigrationCount(MIGRATIONS_DIR));
    expect(await runMigrations(c.db, MIGRATIONS_DIR)).toEqual({ applied: 0 });
  });

  it('a first setup that stopped halfway is explained, never dropped automatically', async () => {
    const cfg = { ...testServerConfig(), database: newTestDbName() };
    await ensureDatabase(cfg);
    const db = await openDatabase(cfg);
    try {
      await db.pool.query('CREATE TABLE audit_log (id int PRIMARY KEY)'); // left over from the failed attempt
      await expect(runMigrations(db, MIGRATIONS_DIR)).rejects.toThrow(/already has tables \(audit_log\).*never set up.*DROP DATABASE/s);
      expect(await appliedMigrationCount(db)).toBe(0);
      await db.pool.query('DROP TABLE audit_log'); // what the owner does after reading the message
      expect((await runMigrations(db, MIGRATIONS_DIR)).applied).toBe(expectedMigrationCount(MIGRATIONS_DIR));
    } finally {
      await db.pool.query('DROP DATABASE IF EXISTS ??', [cfg.database]).catch(() => {});
      await db.close();
    }
  });

  it('every table is InnoDB with a case-sensitive utf8mb4 collation (git refs are case-sensitive)', async () => {
    const rows = await c.db.select<{ t: string; engine: string; coll: string }>(sql`
      SELECT TABLE_NAME AS t, ENGINE AS engine, TABLE_COLLATION AS coll FROM information_schema.TABLES
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME <> '__drizzle_migrations'`);
    expect(rows.length).toBeGreaterThanOrEqual(14);
    for (const r of rows) expect({ t: r.t, engine: r.engine, coll: r.coll }).toEqual({ t: r.t, engine: 'InnoDB', coll: 'utf8mb4_bin' });
  });

  it('stores times in UTC with millisecond precision', async () => {
    const { jobId } = await seedJob();
    const at = new Date('2026-06-15T23:59:58.123Z');
    await exec('UPDATE jobs SET next_run_at = ? WHERE id = ?', at, jobId);
    expect((await c.stores.jobs.get(jobId))!.nextRunAt.toISOString()).toBe(at.toISOString());
  });
});

describe('database constraints (docs/05 §12)', () => {
  it('allows only one owner', async () => {
    await c.stores.auth.createOwner('me', 'h', now());
    expect(await errorCode(exec("INSERT INTO owner (id, username, password_hash, password_changed_at, created_at, updated_at) VALUES (2, 'x', 'h', NOW(), NOW(), NOW())"))).toBe('ER_CHECK_CONSTRAINT_VIOLATED');
  });

  it('live progress is kept only while a run is running, and shown only then', async () => {
    const { jobId, repoId } = await seedJob();
    const t = now();
    const queued = (await c.stores.runs.enqueue({ jobId, sourceRepositoryId: repoId, trigger: 'manual', notBefore: t, now: t }))!;
    const progress = { phase: 'fetching' as const, branch: null, branchIndex: null, branchTotal: null,
      transfer: { label: 'Downloading', percent: 45, done: 450, total: 1000, bytes: '1.20 MiB', rate: '600.00 KiB/s' } };
    await c.stores.runs.setProgress(queued.id, progress); // not running yet: ignored
    expect((await c.stores.runs.get(queued.id))!.progressJson).toBeNull();

    const run = (await c.stores.runs.claimNext(t, 'w1'))!;
    await c.stores.runs.setProgress(run.id, progress);
    expect((await c.queries.runDetail(run.id)).progress).toEqual(progress);
    expect((await c.queries.listJobs())[0]!.lastRun!.progress).toEqual(progress);

    await c.stores.runs.finish(run.id, { state: 'succeeded', finishedAt: now(), errorCategory: null, errorMessage: null, branches: [] });
    await c.stores.runs.setProgress(run.id, progress); // a late write after finishing: ignored
    expect((await c.stores.runs.get(run.id))!.progressJson).toBeNull();
    expect((await c.queries.runDetail(run.id)).progress).toBeNull();
    expect(await errorCode(exec("UPDATE runs SET progress_json = 'not json' WHERE id = ?", run.id))).toBe('ER_CHECK_CONSTRAINT_VIOLATED');
  });

    it('refuses to delete a credential used by a job (RESTRICT)', async () => {
    const { credId } = await seedJob();
    expect(await errorCode(c.stores.credentials.delete(credId))).toBe('ER_ROW_IS_REFERENCED_2');
  });

  it('one active run per job (generated column + unique index)', async () => {
    const { jobId, repoId } = await seedJob();
    expect(await c.stores.runs.enqueue({ jobId, sourceRepositoryId: repoId, trigger: 'manual', notBefore: now(), now: now() })).not.toBeNull();
    expect(await c.stores.runs.enqueue({ jobId, sourceRepositoryId: repoId, trigger: 'manual', notBefore: now(), now: now() })).toBeNull();
  });

  it('claims atomically and never runs two jobs on one source mirror at once', async () => {
    const a = await seedJob();
    const t = now();
    const job2 = await c.stores.jobs.insert({ ...(await c.stores.jobs.get(a.jobId))!, name: 'J2', mappings: [{ source: 'main', destination: 'backup2' }] }, t);
    await c.stores.runs.enqueue({ jobId: a.jobId, sourceRepositoryId: a.repoId, trigger: 'manual', notBefore: t, now: t });
    await c.stores.runs.enqueue({ jobId: job2.id, sourceRepositoryId: a.repoId, trigger: 'manual', notBefore: t, now: t });
    const [first, second] = await Promise.all([c.stores.runs.claimNext(t, 'w1'), c.stores.runs.claimNext(t, 'w2')]);
    expect([first?.state, second?.state].filter(Boolean)).toEqual(['running']); // same source repo is busy
    expect(await errorCode(exec("UPDATE runs SET state='running', started_at=NOW() WHERE state='queued'"))).toBe('ER_DUP_ENTRY');
  });

  it('rejects impossible schedules and dangerous branch names at the database level', async () => {
    const { jobId } = await seedJob();
    expect(await errorCode(exec('UPDATE jobs SET schedule_interval_minutes = 5 WHERE id = ?', jobId))).toBe('ER_CHECK_CONSTRAINT_VIOLATED');
    expect(await errorCode(exec("UPDATE branch_mappings SET source_branch = '--upload-pack=x'"))).toBe('ER_CHECK_CONSTRAINT_VIOLATED');
  });

  it('branch names differing only by case are different branches', async () => {
    const { jobId } = await seedJob();
    await expect(exec("INSERT INTO branch_mappings (job_id, source_branch, destination_branch, position, created_at) VALUES (?, 'Main', 'Backup', 1, NOW())", jobId)).resolves.toBeDefined();
  });

  it('the same source location cannot be registered twice', async () => {
    await exec("INSERT INTO repositories (provider, location, owner_login, name, last_refreshed_at, created_at) VALUES ('git', 'https://example.com/a.git', 'example.com', 'a', NOW(), NOW())");
    expect(await errorCode(exec("INSERT INTO repositories (provider, location, owner_login, name, last_refreshed_at, created_at) VALUES ('git', 'https://example.com/a.git', 'example.com', 'a', NOW(), NOW())"))).toBe('ER_DUP_ENTRY');
  });

  it('deleting a job removes its mappings and run history, nothing else', async () => {
    const { jobId, repoId, credId } = await seedJob();
    await c.stores.runs.enqueue({ jobId, sourceRepositoryId: repoId, trigger: 'manual', notBefore: now(), now: now() });
    await c.stores.jobs.delete(jobId);
    const count = async (t: string) => Number((await c.db.select<{ n: number }>(sql`SELECT COUNT(*) AS n FROM ${sql.identifier(t)}`))[0]!.n);
    expect(await count('jobs')).toBe(0);
    expect(await count('branch_mappings')).toBe(0);
    expect(await count('runs')).toBe(0);
    expect(await c.stores.credentials.get(credId)).toBeDefined();
    expect(await count('repositories')).toBe(1);
  });

  it('retention keeps each job\'s latest successful run', async () => {
    const { jobId, repoId } = await seedJob();
    const old = new Date('2025-01-01T00:00:00Z');
    const mk = async (state: string, finished: Date) => {
      const r = (await c.stores.runs.enqueue({ jobId, sourceRepositoryId: repoId, trigger: 'manual', notBefore: old, now: old }))!;
      await exec('UPDATE runs SET state = ?, started_at = ?, finished_at = ? WHERE id = ?', state, finished, finished, r.id);
      return r.id;
    };
    const s1 = await mk('succeeded', new Date('2025-01-02'));
    const s2 = await mk('succeeded', new Date('2025-01-03'));
    const f1 = await mk('failed', new Date('2025-01-04'));
    expect(await c.stores.runs.deleteOldRuns(new Date('2026-01-01'))).toBe(2);
    expect(await c.stores.runs.get(s2)).toBeDefined();
    expect(await c.stores.runs.get(s1)).toBeUndefined();
    expect(await c.stores.runs.get(f1)).toBeUndefined();
  });

  it('the data export is SQL that can be imported back', async () => {
    await seedJob();
    const dump = await exportData(c.db);
    expect(dump).toContain('INSERT INTO `jobs`');
    expect(dump).not.toContain('location_hash'); // generated columns are recomputed by MySQL
    await exec('DELETE FROM jobs');
    const conn = await mysql.createConnection({ ...c.dbConfig, multipleStatements: true });
    try { await conn.query(dump); } finally { await conn.end(); }
    expect((await c.stores.jobs.list()).map((j) => j.name)).toEqual(['J']);
  });
});
