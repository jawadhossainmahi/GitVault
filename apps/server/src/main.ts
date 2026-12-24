import { tmpdir } from 'node:os';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  AesGcmCipher, Argon2Hasher, createContainer, createLogger, GitCliOps, GitHubRestProvider, loadConfig,
  nodeDiskSpace, openDatabase, resolveMigrationsDir, runMigrations, systemClock, writeAskpassScript,
} from '@gitvault/core';
import { createApp } from './app';
import { APP_VERSION } from './version';

/** Composition root of the web process (module design §8.3). */
async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger({ level: config.logLevel, name: 'gitvault-web' });
  const here = import.meta.dirname;
  const migrationsDir = resolveMigrationsDir(config.migrationsDir, [resolve(here, '../drizzle'), resolve(here, '../../../packages/core/drizzle')]);

  const db = openDatabase(config.dbPath);
  const { applied, backup } = runMigrations(db, migrationsDir, config.dbPath); // A6: only web migrates
  if (applied > 0) logger.info('database migrated', { applied, backup });

  const cipher = AesGcmCipher.fromFile(config.masterKeyFile);
  const provider = new GitHubRestProvider({ apiUrl: config.githubApiUrl, webUrl: config.githubWebUrl, logger });
  const git = new GitCliOps({ askpassPath: config.askpassPath ?? (await writeAskpassScript(join(tmpdir(), `gitvault-askpass-${process.pid}`))), allowedProtocols: config.gitAllowedProtocols, logger });
  const container = createContainer({
    db, cipher, hasher: new Argon2Hasher(), provider, git, clock: systemClock, logger, disk: nodeDiskSpace,
    mirrorsDir: config.mirrorsDir, ...(config.localRoots ? { localRoots: config.localRoots } : {}), appVersion: APP_VERSION, auth: { sessionIdleMs: config.sessionIdleMs },
    minFreeBytes: config.minFreeDiskBytes,
    defaults: { runRetentionDays: config.runRetentionDays, stepRetentionDays: config.stepRetentionDays, credentialExpiryWarningDays: 14 },
  });

  // dist/server/main.mjs → dist/web; dev (tsx) → apps/web/dist
  const webDist = config.webDist ?? [resolve(here, '../web'), resolve(here, '../../web/dist')].find((p) => existsSync(join(p, 'index.html')));
  if (!webDist) logger.warn('web UI not built: only the API is served');
  const app = createApp(container, { allowedHosts: config.allowedHosts, appVersion: APP_VERSION, webDist, logger });
  const server = app.listen(config.port, config.bindHost, () => {
    logger.info('GitVault web started', { port: config.port, version: APP_VERSION, allowedHosts: config.allowedHosts });
  });

  const shutdown = () => {
    logger.info('shutting down web');
    server.close(() => {
      db.$client.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 10_000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
