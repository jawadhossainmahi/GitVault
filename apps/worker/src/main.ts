import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  AesGcmCipher, Argon2Hasher, createContainer, createLogger, GitCliOps, GitHubRestProvider, loadConfig,
  nodeDiskSpace, openDatabase, resolveMigrationsDir, systemClock, waitForSchema, writeAskpassScript,
} from '@gitvault/core';
import { Worker } from './loops';

const VERSION = process.env.GITVAULT_VERSION ?? '0.1.0';

/** Composition root of the worker process. It never migrates (A6): it waits for web to do it. */
async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger({ level: config.logLevel, name: 'gitvault-worker' });
  const here = import.meta.dirname;
  const migrationsDir = resolveMigrationsDir(config.migrationsDir, [resolve(here, '../drizzle'), resolve(here, '../../../packages/core/drizzle')]);

  const db = openDatabase(config.dbPath);
  logger.info('waiting for database schema');
  await waitForSchema(db, migrationsDir);

  await mkdir(config.mirrorsDir, { recursive: true, mode: 0o700 }); // mirrors contain source code: owner-only

  const cipher = AesGcmCipher.fromFile(config.masterKeyFile);
  const provider = new GitHubRestProvider({ apiUrl: config.githubApiUrl, webUrl: config.githubWebUrl, logger });
  const git = new GitCliOps({ askpassPath: config.askpassPath ?? (await writeAskpassScript(join(tmpdir(), `gitvault-askpass-${process.pid}`))), allowedProtocols: config.gitAllowedProtocols, logger });
  const container = createContainer({
    db, cipher, hasher: new Argon2Hasher(), provider, git, clock: systemClock, logger, disk: nodeDiskSpace,
    mirrorsDir: config.mirrorsDir, ...(config.localRoots ? { localRoots: config.localRoots } : {}), appVersion: VERSION, minFreeBytes: config.minFreeDiskBytes,
    defaults: { runRetentionDays: config.runRetentionDays, stepRetentionDays: config.stepRetentionDays, credentialExpiryWarningDays: 14 },
  });

  const worker = new Worker(container, logger, { concurrency: config.workerConcurrency, version: VERSION });
  await worker.start();

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('worker stopping: no new backups will start');
    const clean = await worker.stop(50_000); // compose stop_grace_period is 60 s
    if (!clean) logger.warn('backups still running at shutdown; they will be marked interrupted and retried');
    db.$client.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown());
  process.on('SIGINT', () => void shutdown());
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
