import { join, resolve } from 'node:path';
import { AesGcmCipher } from '../../src/adapters/crypto/aes-gcm-cipher';
import { InsecureTestHasher } from '../../src/adapters/crypto/argon2-hasher';
import { openDatabase, runMigrations } from '../../src/adapters/db/connection';
import { GitCliOps, writeAskpassScript } from '../../src/adapters/git/git-cli-ops';
import { FakeClock } from '../../src/adapters/system';
import { createContainer } from '../../src/container';
import { silentLogger } from '../../src/logging/logger';
import { FakeGitHub } from './fake-github';
import { GitSandbox } from './git-fixtures';

export const MIGRATIONS_DIR = resolve(import.meta.dirname, '../../drizzle');
export const TEST_KEY = Buffer.alloc(32, 7);

/** A fully wired GitVault with a real SQLite file, real git, a fake GitHub and a controllable clock. */
export async function testContainer() {
  const sb = new GitSandbox();
  const dbPath = join(sb.root, 'db', 'gitvault.sqlite');
  const db = openDatabase(dbPath);
  runMigrations(db, MIGRATIONS_DIR, dbPath);
  const clock = new FakeClock(new Date('2026-12-24T10:00:00.000Z'));
  const github = new FakeGitHub();
  const git = new GitCliOps({ askpassPath: await writeAskpassScript(join(sb.root, 'bin')), allowedProtocols: 'file', logger: silentLogger });
  const c = createContainer({
    db, cipher: new AesGcmCipher(TEST_KEY), hasher: new InsecureTestHasher(), provider: github, git, clock,
    logger: silentLogger, mirrorsDir: join(sb.root, 'mirrors'), appVersion: 'test', minFreeBytes: 0, localRoots: [sb.root],
  });
  return { ...c, db, dbPath, clock, github, sb, cleanup: () => { db.$client.close(); sb.cleanup(); } };
}

export type TestContainer = Awaited<ReturnType<typeof testContainer>>;
