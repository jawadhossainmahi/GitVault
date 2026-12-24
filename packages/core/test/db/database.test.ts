import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appliedMigrationCount, expectedMigrationCount } from '../../src/adapters/db/connection';
import { MIGRATIONS_DIR, testContainer, type TestContainer } from '../helpers/test-container';

let c: TestContainer;
beforeEach(async () => { c = await testContainer(); });
afterEach(() => c.cleanup());

const now = () => c.clock.now();
const sql = (q: string, ...p: unknown[]) => c.db.$client.prepare(q).run(...p);

function seedJob(): { jobId: number; repoId: number; credId: number } {
  const t = now();
  const cred = c.stores.credentials.insert({ publicId: 'p1', label: 'L', provider: 'github', githubLogin: 'me', githubUserId: 1, tokenType: 'fine-grained', tokenCiphertext: 'v1.x', keyId: 'k', tokenLast4: 'abcd', lastValidatedAt: t, createdAt: t, updatedAt: t });
  const repo = c.stores.repos.upsert({ ref: { provider: 'github', githubId: 11, owner: 'me', name: 'a' }, visibility: 'private', ownerType: 'User', permissions: { pull: true, push: true, admin: false }, defaultBranch: 'main', archived: false }, t);
  const job = c.stores.jobs.insert({ name: 'J', sourceRepositoryId: repo.id, sourceCredentialId: cred.id, destinationRepositoryId: repo.id, destinationCredentialId: cred.id, destinationOwnership: 'owned', allowPublicDestination: false, sourceRefPrefix: 'refs/heads/', sourceFetchFirst: false, watchChanges: false, schedule: { kind: 'interval', minutes: 60 }, scheduleAnchorAt: t, nextRunAt: t, authorizedBy: 'me', authorizationNote: null, enabled: true, mappings: [{ source: 'main', destination: 'backup' }] }, t);
  return { jobId: job.id, repoId: repo.id, credId: cred.id };
}

describe('database constraints (docs/05 §12)', () => {
  it('applies all migrations; foreign keys are ON', () => {
    expect(appliedMigrationCount(c.db)).toBe(expectedMigrationCount(MIGRATIONS_DIR));
    expect(c.db.$client.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(c.db.$client.pragma('journal_mode', { simple: true })).toBe('wal');
  });

  it('allows only one owner', () => {
    c.stores.auth.createOwner('me', 'h', now());
    expect(() => sql("INSERT INTO owner (id, username, password_hash, password_changed_at, created_at, updated_at) VALUES (2, 'x', 'h', 0, 0, 0)")).toThrow(/CHECK/);
  });

  it('refuses to delete a credential used by a job (RESTRICT)', () => {
    const { credId } = seedJob();
    expect(() => c.stores.credentials.delete(credId)).toThrow(/FOREIGN KEY/);
  });

  it('one active run per job (partial unique index)', () => {
    const { jobId, repoId } = seedJob();
    expect(c.stores.runs.enqueue({ jobId, sourceRepositoryId: repoId, trigger: 'manual', notBefore: now(), now: now() })).not.toBeNull();
    expect(c.stores.runs.enqueue({ jobId, sourceRepositoryId: repoId, trigger: 'manual', notBefore: now(), now: now() })).toBeNull();
  });

  it('claims atomically and never runs two jobs on one source mirror at once', () => {
    const a = seedJob();
    const t = now();
    // a second job on the SAME source repository
    const job2 = c.stores.jobs.insert({ ...c.stores.jobs.get(a.jobId)!, name: 'J2', mappings: [{ source: 'main', destination: 'backup2' }] }, t);
    c.stores.runs.enqueue({ jobId: a.jobId, sourceRepositoryId: a.repoId, trigger: 'manual', notBefore: t, now: t });
    c.stores.runs.enqueue({ jobId: job2.id, sourceRepositoryId: a.repoId, trigger: 'manual', notBefore: t, now: t });
    const first = c.stores.runs.claimNext(t, 'w1');
    const second = c.stores.runs.claimNext(t, 'w2');
    expect(first?.state).toBe('running');
    expect(second).toBeUndefined(); // same source repo is busy
    expect(() => sql("UPDATE runs SET state='running', started_at=1 WHERE state='queued'")).toThrow(/UNIQUE/);
  });

  it('rejects impossible schedules and dangerous branch names at the database level', () => {
    const { jobId } = seedJob();
    expect(() => sql('UPDATE jobs SET schedule_interval_minutes = 5 WHERE id = ?', jobId)).toThrow(/CHECK/);
    expect(() => sql("UPDATE branch_mappings SET source_branch = '--upload-pack=x'")).toThrow(/CHECK/);
  });

  it('retention keeps each job\'s latest successful run', () => {
    const { jobId, repoId } = seedJob();
    const old = new Date('2025-01-01T00:00:00Z');
    const mk = (state: string, finished: Date) => {
      const r = c.stores.runs.enqueue({ jobId, sourceRepositoryId: repoId, trigger: 'manual', notBefore: old, now: old })!;
      sql("UPDATE runs SET state = ?, started_at = ?, finished_at = ? WHERE id = ?", state, finished.getTime(), finished.getTime(), r.id);
      return r.id;
    };
    const s1 = mk('succeeded', new Date('2025-01-02'));
    const s2 = mk('succeeded', new Date('2025-01-03'));
    const f1 = mk('failed', new Date('2025-01-04'));
    const deleted = c.stores.runs.deleteOldRuns(new Date('2026-01-01'));
    expect(deleted).toBe(2);
    expect(c.stores.runs.get(s2)).toBeDefined();
    expect(c.stores.runs.get(s1)).toBeUndefined();
    expect(c.stores.runs.get(f1)).toBeUndefined();
  });

  it('VACUUM INTO backup works while the database is open', () => {
    seedJob();
    const target = c.sb.path('backup.sqlite');
    c.db.$client.prepare('VACUUM INTO ?').run(target);
    expect(readFileSync(target).subarray(0, 15).toString()).toBe('SQLite format 3');
  });
});
