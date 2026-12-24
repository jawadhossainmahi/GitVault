import { homedir } from 'node:os';
import type { Db } from './adapters/db/connection';
import { AuthStore, CredentialStore, JobStore, RepositoryStore, RunStore, SystemStore } from './adapters/db/stores';
import type { Clock, DiskSpace, GitOps, GitProvider, Logger, PasswordHasher, SecretCipher } from './ports';
import { AuthService, DEFAULT_AUTH_CONFIG, type AuthConfig } from './services/auth-service';
import { CredentialService } from './services/credential-service';
import { DiscoveryService } from './services/discovery-service';
import { JobService } from './services/job-service';
import { LocalWatcher } from './services/local-watcher';
import { Housekeeping, Recovery } from './services/maintenance';
import { QueryService } from './services/query-service';
import { RunExecutor } from './services/run-executor';
import { RunQueue } from './services/run-queue';
import { Scheduler } from './services/scheduler';
import { SettingsService } from './services/settings-service';
import { SyncEngine } from './services/sync-engine';

export interface ContainerDeps {
  db: Db;
  cipher: SecretCipher;
  hasher: PasswordHasher;
  provider: GitProvider;
  git: GitOps;
  clock: Clock;
  logger: Logger;
  disk?: DiskSpace;
  mirrorsDir: string;
  appVersion: string;
  auth?: Partial<AuthConfig>;
  minFreeBytes?: number;
  defaults?: { runRetentionDays: number; stepRetentionDays: number; credentialExpiryWarningDays: number };
  /** Folders local sources may live in (GITVAULT_LOCAL_ROOTS). Default: the home folder. */
  localRoots?: string[];
}

/** Wires every store and service by hand (no DI framework). Shared by server, worker and tests. */
export function createContainer(d: ContainerDeps) {
  const stores = {
    auth: new AuthStore(d.db),
    credentials: new CredentialStore(d.db),
    repos: new RepositoryStore(d.db),
    jobs: new JobStore(d.db),
    runs: new RunStore(d.db),
    system: new SystemStore(d.db),
  };
  const settings = new SettingsService({ system: stores.system, clock: d.clock },
    d.defaults ?? { runRetentionDays: 180, stepRetentionDays: 30, credentialExpiryWarningDays: 14 });
  const auth = new AuthService({ store: stores.auth, system: stores.system, hasher: d.hasher, clock: d.clock }, { ...DEFAULT_AUTH_CONFIG, ...d.auth });
  const credentials = new CredentialService(
    { store: stores.credentials, system: stores.system, cipher: d.cipher, provider: d.provider, clock: d.clock },
    () => settings.get().credentialExpiryWarningDays,
  );
  const discovery = new DiscoveryService({ provider: d.provider, credentials, clock: d.clock });
  const jobs = new JobService({ jobs: stores.jobs, runs: stores.runs, repos: stores.repos, system: stores.system, credentials, discovery, clock: d.clock, git: d.git, localRoots: d.localRoots ?? [homedir()] });
  const queries = new QueryService({ jobs: stores.jobs, runs: stores.runs, repos: stores.repos, system: stores.system, credentials, provider: d.provider, clock: d.clock, appVersion: d.appVersion });
  const engine = new SyncEngine({ git: d.git, logger: d.logger, ...(d.disk ? { disk: d.disk } : {}) }, { minFreeBytes: d.minFreeBytes ?? 1024 * 1024 * 1024 });
  const queue = new RunQueue({ runs: stores.runs, clock: d.clock, logger: d.logger });
  const executor = new RunExecutor({ jobs: stores.jobs, runs: stores.runs, repos: stores.repos, credentials, provider: d.provider, engine, queue, clock: d.clock, logger: d.logger, mirrorsDir: d.mirrorsDir, git: d.git });
  const scheduler = new Scheduler({ jobs: stores.jobs, runs: stores.runs, clock: d.clock, logger: d.logger });
  const watcher = new LocalWatcher({ jobs: stores.jobs, runs: stores.runs, repos: stores.repos, git: d.git, clock: d.clock, logger: d.logger });
  const recovery = new Recovery({ runs: stores.runs, repos: stores.repos, git: d.git, clock: d.clock, logger: d.logger });
  const housekeeping = new Housekeeping(
    { runs: stores.runs, jobs: stores.jobs, repos: stores.repos, auth: stores.auth, system: stores.system, git: d.git, clock: d.clock, logger: d.logger },
    () => {
      const s = settings.get();
      return { runRetentionDays: s.runRetentionDays, stepRetentionDays: s.stepRetentionDays, unusedMirrorDays: 30, auditRetentionDays: 730 };
    },
  );
  return { stores, settings, auth, credentials, discovery, jobs, queries, engine, queue, executor, scheduler, watcher, recovery, housekeeping, deps: d };
}

export type Container = ReturnType<typeof createContainer>;
