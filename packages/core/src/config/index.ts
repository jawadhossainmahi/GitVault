import { z } from 'zod';

const intFromEnv = (def: number, min: number, max: number) =>
  z.coerce.number().int().min(min).max(max).default(def);

const schema = z.object({
  GITVAULT_PORT: intFromEnv(8080, 1, 65535),
  GITVAULT_BIND_HOST: z.string().default('0.0.0.0'),
  GITVAULT_ALLOWED_HOSTS: z.string().default('localhost:8080,127.0.0.1:8080'),
  GITVAULT_DB_PATH: z.string().default('/data/db/gitvault.sqlite'),
  GITVAULT_MIRRORS_DIR: z.string().default('/data/mirrors'),
  GITVAULT_MASTER_KEY_FILE: z.string().default('/run/secrets/master_key'),
  GITVAULT_MIGRATIONS_DIR: z.string().optional(),
  GITVAULT_ASKPASS_PATH: z.string().optional(),
  GITVAULT_WEB_DIST: z.string().optional(),
  GITVAULT_WORKER_CONCURRENCY: intFromEnv(2, 1, 8),
  GITVAULT_MIN_FREE_DISK_MB: intFromEnv(1024, 0, 1_000_000),
  GITVAULT_SESSION_IDLE_HOURS: intFromEnv(12, 1, 24 * 7),
  GITVAULT_RUN_RETENTION_DAYS: intFromEnv(180, 30, 3650),
  GITVAULT_STEP_RETENTION_DAYS: intFromEnv(30, 7, 365),
  /** Comma-separated absolute folders local sources may live in. Default: the home folder. */
  GITVAULT_LOCAL_ROOTS: z.string().optional(),
  GITVAULT_LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  /** Only for tests/development against local bare repos. Never set in production. */
  GITVAULT_GIT_ALLOWED_PROTOCOLS: z.string().default('https'),
  GITVAULT_GITHUB_API_URL: z.string().url().default('https://api.github.com'),
  GITVAULT_GITHUB_WEB_URL: z.string().url().default('https://github.com'),
});

export interface AppConfig {
  port: number;
  bindHost: string;
  allowedHosts: string[];
  dbPath: string;
  mirrorsDir: string;
  masterKeyFile: string;
  migrationsDir: string | undefined;
  askpassPath: string | undefined;
  webDist: string | undefined;
  workerConcurrency: number;
  minFreeDiskBytes: number;
  sessionIdleMs: number;
  runRetentionDays: number;
  stepRetentionDays: number;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  localRoots: string[] | undefined;
  gitAllowedProtocols: string;
  githubApiUrl: string;
  githubWebUrl: string;
}

/** Parses and validates environment variables. Throws one readable error listing every problem. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid GitVault configuration:\n${problems}`);
  }
  const e = parsed.data;
  return {
    port: e.GITVAULT_PORT,
    bindHost: e.GITVAULT_BIND_HOST,
    allowedHosts: e.GITVAULT_ALLOWED_HOSTS.split(',').map((h) => h.trim().toLowerCase()).filter(Boolean),
    dbPath: e.GITVAULT_DB_PATH,
    mirrorsDir: e.GITVAULT_MIRRORS_DIR,
    masterKeyFile: e.GITVAULT_MASTER_KEY_FILE,
    migrationsDir: e.GITVAULT_MIGRATIONS_DIR,
    askpassPath: e.GITVAULT_ASKPASS_PATH,
    webDist: e.GITVAULT_WEB_DIST,
    workerConcurrency: e.GITVAULT_WORKER_CONCURRENCY,
    minFreeDiskBytes: e.GITVAULT_MIN_FREE_DISK_MB * 1024 * 1024,
    sessionIdleMs: e.GITVAULT_SESSION_IDLE_HOURS * 3_600_000,
    runRetentionDays: e.GITVAULT_RUN_RETENTION_DAYS,
    stepRetentionDays: e.GITVAULT_STEP_RETENTION_DAYS,
    logLevel: e.GITVAULT_LOG_LEVEL,
    localRoots: e.GITVAULT_LOCAL_ROOTS?.split(',').map((r) => r.trim()).filter(Boolean),
    gitAllowedProtocols: e.GITVAULT_GIT_ALLOWED_PROTOCOLS,
    githubApiUrl: e.GITVAULT_GITHUB_API_URL.replace(/\/$/, ''),
    githubWebUrl: e.GITVAULT_GITHUB_WEB_URL.replace(/\/$/, ''),
  };
}
