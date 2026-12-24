import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appliedMigrationCount, openDatabase, runMigrations, type Db } from '../../src/adapters/db/connection';
import { MIGRATIONS_DIR } from '../helpers/test-container';

/**
 * 0001_local_sources rebuilds runs, repositories and jobs (SQLite can't alter a column).
 * An existing install must keep every row and every reference through that rebuild.
 */
let dir: string;
let db: Db;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'gv-mig-')); });
afterEach(() => { db?.$client.close(); rmSync(dir, { recursive: true, force: true }); });

function migrationsUpTo(count: number): string {
  const out = join(dir, `migrations-${count}`);
  cpSync(MIGRATIONS_DIR, out, { recursive: true });
  const journalPath = join(out, 'meta', '_journal.json');
  const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as { entries: unknown[] };
  journal.entries = journal.entries.slice(0, count);
  writeFileSync(journalPath, JSON.stringify(journal));
  return out;
}

const SHA = 'a'.repeat(40);

function seedV0(d: Db): void {
  const run = (q: string) => d.$client.prepare(q).run();
  run("INSERT INTO credentials VALUES (1,'p1','Token','github','me',7,'fine-grained','v1.x','k','abcd',NULL,NULL,1,1,1)");
  run("INSERT INTO repositories VALUES (1,'github',11,'me','src','User','private','main',0,1,1)");
  run("INSERT INTO repositories VALUES (2,'github',22,'me','dst','User','private','main',0,1,1)");
  run(`INSERT INTO jobs (id,name,source_repository_id,source_credential_id,destination_repository_id,destination_credential_id,
        destination_ownership,schedule_kind,schedule_interval_minutes,schedule_anchor_at,next_run_at,authorized_by,created_at,updated_at)
       VALUES (1,'Job',1,1,2,1,'owned','interval',60,1,2,'me',1,1)`);
  run("INSERT INTO branch_mappings VALUES (1,1,'main','backup',0,1)");
  run("INSERT INTO mirrors VALUES (1,1,'11.git','ok',1,NULL,1,1)");
  run("INSERT INTO runs (id,job_id,source_repository_id,trigger,state,not_before,queued_at,started_at,finished_at) VALUES (1,1,1,'scheduled','failed',1,1,1,2)");
  run("INSERT INTO runs (id,job_id,source_repository_id,attempt,previous_run_id,trigger,state,not_before,queued_at,started_at,finished_at) VALUES (2,1,1,2,1,'retry','succeeded',3,3,3,4)");
  run(`INSERT INTO run_branch_results (id,run_id,source_branch,destination_branch,action,src_tip,new_dst_tip,verified)
       VALUES (1,2,'main','backup','create','${SHA}','${SHA}',1)`);
  run("INSERT INTO run_steps VALUES (1,2,1,3,'info','hello')");
}

describe('migration 0000 → 0001 (local sources)', () => {
  it('keeps every row and reference, and fills the new columns with defaults', () => {
    const dbPath = join(dir, 'gitvault.sqlite');
    db = openDatabase(dbPath);
    runMigrations(db, migrationsUpTo(1), dbPath);
    seedV0(db);

    const result = runMigrations(db, MIGRATIONS_DIR, dbPath);
    expect(result.applied).toBe(1);
    expect(result.backup && existsSync(result.backup)).toBe(true);
    expect(appliedMigrationCount(db)).toBe(2);
    expect(db.$client.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(db.$client.pragma('foreign_key_check')).toEqual([]);

    const q = (s: string) => db.$client.prepare(s).all();
    expect(q('SELECT id, provider, github_id, location, owner_login, name FROM repositories ORDER BY id')).toEqual([
      { id: 1, provider: 'github', github_id: 11, location: null, owner_login: 'me', name: 'src' },
      { id: 2, provider: 'github', github_id: 22, location: null, owner_login: 'me', name: 'dst' },
    ]);
    expect(q('SELECT source_credential_id, destination_credential_id, source_ref_prefix, source_fetch_first, watch_changes FROM jobs')).toEqual([
      { source_credential_id: 1, destination_credential_id: 1, source_ref_prefix: 'refs/heads/', source_fetch_first: 0, watch_changes: 0 },
    ]);
    // child rows of rebuilt tables survive (no cascade-delete during the rebuild)
    expect(q('SELECT COUNT(*) AS n FROM branch_mappings')).toEqual([{ n: 1 }]);
    expect(q('SELECT COUNT(*) AS n FROM mirrors')).toEqual([{ n: 1 }]);
    expect(q('SELECT id, previous_run_id, trigger FROM runs ORDER BY id')).toEqual([
      { id: 1, previous_run_id: null, trigger: 'scheduled' },
      { id: 2, previous_run_id: 1, trigger: 'retry' },
    ]);
    expect(q('SELECT COUNT(*) AS n FROM run_branch_results')).toEqual([{ n: 1 }]);
    expect(q('SELECT COUNT(*) AS n FROM run_steps')).toEqual([{ n: 1 }]);

    // the new shapes are now accepted
    db.$client.prepare("INSERT INTO runs (job_id,source_repository_id,trigger,state,not_before,queued_at) VALUES (1,1,'change','queued',5,5)").run();
    db.$client.prepare("INSERT INTO repositories (provider,location,owner_login,name,archived,last_refreshed_at,created_at) VALUES ('local','/home/me/src','','src',0,1,1)").run();
  });
});
