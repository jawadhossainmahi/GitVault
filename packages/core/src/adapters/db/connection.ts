import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import * as schema from './schema';

export type Db = BetterSQLite3Database<typeof schema> & { $client: Database.Database };

/**
 * Opens the database and applies the per-connection pragmas (docs/05 §7).
 * foreign_keys is OFF by default in SQLite. Without it every FK is decoration.
 */
export function openDatabase(path: string): Db {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const sqlite = new Database(path);
  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('synchronous = FULL');
  sqlite.pragma('foreign_keys = ON');
  sqlite.pragma('busy_timeout = 5000');
  sqlite.pragma('trusted_schema = OFF');
  if (sqlite.pragma('foreign_keys', { simple: true }) !== 1) throw new Error('SQLite foreign keys could not be enabled.');
  return drizzle(sqlite, { schema }) as Db;
}

/** Number of migrations shipped with this build (from drizzle's journal). */
export function expectedMigrationCount(migrationsDir: string): number {
  const journal = JSON.parse(readFileSync(join(migrationsDir, 'meta', '_journal.json'), 'utf8')) as { entries: unknown[] };
  return journal.entries.length;
}

export function appliedMigrationCount(db: Db): number {
  const exists = db.$client.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='__drizzle_migrations'").get();
  if (!exists) return 0;
  return (db.$client.prepare('SELECT COUNT(*) AS n FROM __drizzle_migrations').get() as { n: number }).n;
}

/**
 * Applies pending migrations (web process only, decision A6).
 * Before migrating an existing database, a consistent copy is taken with VACUUM INTO.
 */
export function runMigrations(db: Db, migrationsDir: string, dbPath: string, now = new Date()): { applied: number; backup: string | null } {
  const before = appliedMigrationCount(db);
  const expected = expectedMigrationCount(migrationsDir);
  let backup: string | null = null;
  if (before > 0 && before < expected && dbPath !== ':memory:') {
    const dir = join(dirname(dbPath), 'backups');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    backup = join(dir, `gitvault-${now.toISOString().replace(/[:.]/g, '-')}-pre-migration-${expected}.sqlite`);
    db.$client.prepare('VACUUM INTO ?').run(backup);
    pruneBackups(dir, 5);
  }
  // Some migrations rebuild tables (SQLite can't alter a column). With foreign keys ON, dropping the old
  // table would cascade-delete child rows, so migrate with them OFF (they can't change inside the
  // migration transaction) and verify integrity before turning them back on.
  db.$client.pragma('foreign_keys = OFF');
  try {
    migrate(db, { migrationsFolder: migrationsDir });
    const broken = db.$client.pragma('foreign_key_check') as unknown[];
    if (broken.length > 0) {
      throw new Error(`Database migration left ${broken.length} broken reference(s). Restore the pre-migration copy${backup ? ` at ${backup}` : ''}.`);
    }
  } finally {
    db.$client.pragma('foreign_keys = ON');
  }
  return { applied: appliedMigrationCount(db) - before, backup };
}

function pruneBackups(dir: string, keep: number): void {
  const files = readdirSync(dir).filter((f) => f.endsWith('.sqlite')).sort();
  for (const f of files.slice(0, Math.max(0, files.length - keep))) rmSync(join(dir, f), { force: true });
}

/** Worker: wait until the web process has migrated the schema to the version this build expects. */
export async function waitForSchema(db: Db, migrationsDir: string, timeoutMs = 60_000): Promise<void> {
  const expected = expectedMigrationCount(migrationsDir);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const applied = appliedMigrationCount(db);
    if (applied === expected) return;
    if (applied > expected) throw new Error(`Database schema (${applied} migrations) is newer than this worker (${expected}). Update the worker image.`);
    if (Date.now() > deadline) throw new Error(`Timed out waiting for database migrations (${applied}/${expected}). Is the web service running?`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

/** Resolves the migrations folder: explicit config, else common locations. */
export function resolveMigrationsDir(configured: string | undefined, candidates: string[]): string {
  for (const dir of configured ? [configured] : candidates) {
    if (existsSync(join(dir, 'meta', '_journal.json'))) return dir;
  }
  throw new Error(`Database migrations not found (looked in: ${(configured ? [configured] : candidates).join(', ')}).`);
}
