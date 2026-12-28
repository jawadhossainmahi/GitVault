/**
 * GitVault database schema for MySQL 8 (docs/05-database-design.md, docs/12-mysql.md).
 *
 * - Every enum column has a matching CHECK, so MySQL enforces it, not just TypeScript (MySQL ≥ 8.0.16).
 * - Times are DATETIME(3) in UTC (the connection uses timezone 'Z'), readable in phpMyAdmin.
 * - Tables use utf8mb4_bin (set in the migration): git branch names are case-sensitive.
 * - MySQL has no partial indexes. "At most one active run per job" and "one running run per source"
 *   use VIRTUAL generated columns that are NULL unless the condition holds, plus a UNIQUE index
 *   (NULLs never collide). VIRTUAL, because MySQL forbids CASCADE foreign keys on the base
 *   columns of STORED generated columns.
 */
import { sql } from 'drizzle-orm';
import {
  mysqlTable, int, varchar, text, boolean, datetime, char, index, uniqueIndex, check, type AnyMySqlColumn,
} from 'drizzle-orm/mysql-core';
import { RUN_STATES, RUN_TRIGGERS, BRANCH_ACTIONS } from '../../domain/run-state';
export { RUN_STATES, RUN_TRIGGERS, BRANCH_ACTIONS };

// ---------- helpers ----------
const ts = (name: string) => datetime(name, { mode: 'date', fsp: 3 });
const id = () => int('id').autoincrement().primaryKey();
const timestamps = {
  createdAt: ts('created_at').notNull(),
  updatedAt: ts('updated_at').notNull(),
};

const inList = (col: AnyMySqlColumn, values: readonly string[]) =>
  sql`${col} IN (${sql.raw(values.map((v) => `'${v}'`).join(', '))})`; // constants only, never user input

// ---------- owner / auth ----------
export const owner = mysqlTable('owner', {
  id: int('id').primaryKey(), // always 1 (a CHECK can't reference an AUTO_INCREMENT column)
  username: varchar('username', { length: 64 }).notNull(),
  passwordHash: varchar('password_hash', { length: 255 }).notNull(),
  passwordChangedAt: ts('password_changed_at').notNull(),
  ...timestamps,
}, (t) => [
  check('owner_single_row', sql`${t.id} = 1`),
  check('owner_username_len', sql`CHAR_LENGTH(${t.username}) BETWEEN 1 AND 64`),
]);

export const sessions = mysqlTable('sessions', {
  id: id(),
  tokenHash: char('token_hash', { length: 64 }).notNull().unique(),
  createdAt: ts('created_at').notNull(),
  lastSeenAt: ts('last_seen_at').notNull(),
  idleExpiresAt: ts('idle_expires_at').notNull(),
  absoluteExpiresAt: ts('absolute_expires_at').notNull(),
  ip: varchar('ip', { length: 64 }),
  userAgent: varchar('user_agent', { length: 512 }),
}, (t) => [
  index('sessions_absolute_expires_idx').on(t.absoluteExpiresAt),
  check('sessions_token_hash_len', sql`CHAR_LENGTH(${t.tokenHash}) = 64`),
]);

export const loginAttempts = mysqlTable('login_attempts', {
  id: id(),
  ip: varchar('ip', { length: 64 }).notNull(),
  username: varchar('username', { length: 64 }),
  success: boolean('success').notNull(),
  attemptedAt: ts('attempted_at').notNull(),
}, (t) => [index('login_attempts_ip_time_idx').on(t.ip, t.attemptedAt)]);

// ---------- credentials & repositories ----------
export const credentials = mysqlTable('credentials', {
  id: id(),
  publicId: varchar('public_id', { length: 64 }).notNull().unique(),
  label: varchar('label', { length: 100 }).notNull().unique(),
  provider: varchar('provider', { length: 16, enum: ['github'] }).notNull().default('github'),
  githubLogin: varchar('github_login', { length: 100 }).notNull(),
  githubUserId: int('github_user_id').notNull(),
  tokenType: varchar('token_type', { length: 16, enum: ['fine-grained', 'classic', 'unknown'] }).notNull(),
  tokenCiphertext: text('token_ciphertext').notNull(),
  keyId: varchar('key_id', { length: 64 }).notNull(),
  tokenLast4: char('token_last4', { length: 4 }).notNull(),
  scopes: text('scopes'),
  expiresAt: ts('expires_at'),
  lastValidatedAt: ts('last_validated_at').notNull(),
  ...timestamps,
}, (t) => [
  index('credentials_expires_idx').on(t.expiresAt),
  check('credentials_provider', inList(t.provider, ['github'])),
  check('credentials_token_type', inList(t.tokenType, ['fine-grained', 'classic', 'unknown'])),
  check('credentials_envelope', sql`${t.tokenCiphertext} LIKE 'v1.%'`),
  check('credentials_last4', sql`CHAR_LENGTH(${t.tokenLast4}) = 4`),
  check('credentials_label_len', sql`CHAR_LENGTH(${t.label}) BETWEEN 1 AND 100`),
]);

/**
 * A place GitVault reads from or writes to:
 *  - github: a GitHub repository reached with a stored token (REST API + HTTPS git);
 *  - local:  a git repository on this computer (location = absolute path);
 *  - git:    any git remote URL reached with the owner's own git login (location = URL without credentials).
 */
export const REPO_PROVIDERS = ['github', 'local', 'git'] as const;
export const repositories = mysqlTable('repositories', {
  id: id(),
  provider: varchar('provider', { length: 16, enum: REPO_PROVIDERS }).notNull().default('github'),
  githubId: int('github_id'),
  location: varchar('location', { length: 4096 }),
  /** SHA-256 of location: MySQL can't put a unique index on a 4096-character column. */
  locationHash: char('location_hash', { length: 64 }).generatedAlwaysAs(sql`SHA2(location, 256)`, { mode: 'stored' }),
  ownerLogin: varchar('owner_login', { length: 100 }).notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  ownerType: varchar('owner_type', { length: 16, enum: ['User', 'Organization'] }),
  visibility: varchar('visibility', { length: 16, enum: ['public', 'private', 'internal'] }),
  defaultBranch: varchar('default_branch', { length: 255 }),
  archived: boolean('archived').notNull().default(false),
  lastRefreshedAt: ts('last_refreshed_at').notNull(),
  createdAt: ts('created_at').notNull(),
}, (t) => [
  uniqueIndex('repositories_provider_github_id_uq').on(t.provider, t.githubId),
  uniqueIndex('repositories_provider_location_uq').on(t.provider, t.locationHash),
  check('repositories_provider', inList(t.provider, REPO_PROVIDERS)),
  check('repositories_shape', sql`
    (${t.provider} = 'github' AND ${t.githubId} IS NOT NULL AND ${t.ownerType} IS NOT NULL
       AND ${t.visibility} IS NOT NULL AND ${t.location} IS NULL)
    OR (${t.provider} IN ('local', 'git') AND ${t.location} IS NOT NULL AND ${t.githubId} IS NULL)`),
  check('repositories_owner_type', sql`${t.ownerType} IS NULL OR ${inList(t.ownerType, ['User', 'Organization'])}`),
  check('repositories_visibility', sql`${t.visibility} IS NULL OR ${inList(t.visibility, ['public', 'private', 'internal'])}`),
]);

export const mirrors = mysqlTable('mirrors', {
  id: id(),
  repositoryId: int('repository_id').notNull().unique()
    .references(() => repositories.id, { onDelete: 'cascade' }),
  path: varchar('path', { length: 255 }).notNull().unique(),
  status: varchar('status', { length: 16, enum: ['ok', 'corrupt'] }).notNull().default('ok'),
  lastFetchAt: ts('last_fetch_at'),
  lastFsckAt: ts('last_fsck_at'),
  lastUsedAt: ts('last_used_at').notNull(),
  createdAt: ts('created_at').notNull(),
}, (t) => [check('mirrors_status', inList(t.status, ['ok', 'corrupt']))]);

// ---------- jobs ----------
export const jobs = mysqlTable('jobs', {
  id: id(),
  name: varchar('name', { length: 100 }).notNull(),
  sourceRepositoryId: int('source_repository_id').notNull()
    .references(() => repositories.id, { onDelete: 'restrict' }),
  // NULL = no token: local sources and git-URL destinations use the owner's own git login.
  sourceCredentialId: int('source_credential_id')
    .references(() => credentials.id, { onDelete: 'restrict' }),
  destinationRepositoryId: int('destination_repository_id').notNull()
    .references(() => repositories.id, { onDelete: 'restrict' }),
  destinationCredentialId: int('destination_credential_id')
    .references(() => credentials.id, { onDelete: 'restrict' }),
  /** Source namespace: "refs/heads/" (branches) or "refs/remotes/<remote>/" (a local clone's view of the server). */
  sourceRefPrefix: varchar('source_ref_prefix', { length: 150 }).notNull().default('refs/heads/'),
  /** Local sources: run `git fetch <remote>` in the clone before each backup (picks up teammates' commits). */
  sourceFetchFirst: boolean('source_fetch_first').notNull().default(false),
  /** Local sources: back up as soon as a selected branch moves (checked every minute, no network). */
  watchChanges: boolean('watch_changes').notNull().default(false),
  destinationOwnership: varchar('destination_ownership', { length: 16, enum: ['owned', 'shared'] }).notNull(),
  allowPublicDestination: boolean('allow_public_destination').notNull().default(false),
  scheduleKind: varchar('schedule_kind', { length: 16, enum: ['interval', 'daily', 'cron'] }).notNull(),
  scheduleIntervalMinutes: int('schedule_interval_minutes'),
  scheduleTime: varchar('schedule_time', { length: 5 }),
  scheduleCron: varchar('schedule_cron', { length: 100 }),
  scheduleTz: varchar('schedule_tz', { length: 64 }),
  scheduleAnchorAt: ts('schedule_anchor_at').notNull(),
  nextRunAt: ts('next_run_at').notNull(),
  authorizedBy: varchar('authorized_by', { length: 200 }).notNull(),
  authorizationNote: text('authorization_note'),
  enabled: boolean('enabled').notNull().default(true),
  archivedAt: ts('archived_at'),
  ...timestamps,
}, (t) => [
  index('jobs_due_idx').on(t.enabled, t.nextRunAt),
  index('jobs_source_repo_idx').on(t.sourceRepositoryId),
  index('jobs_destination_repo_idx').on(t.destinationRepositoryId),
  index('jobs_source_cred_idx').on(t.sourceCredentialId),
  index('jobs_destination_cred_idx').on(t.destinationCredentialId),
  check('jobs_name_len', sql`CHAR_LENGTH(${t.name}) BETWEEN 1 AND 100`),
  check('jobs_source_ref_prefix', sql`${t.sourceRefPrefix} = 'refs/heads/' OR ${t.sourceRefPrefix} REGEXP '^refs/remotes/[A-Za-z0-9._-]+/$'`),
  check('jobs_ownership', inList(t.destinationOwnership, ['owned', 'shared'])),
  check('jobs_authorized_by', sql`CHAR_LENGTH(TRIM(${t.authorizedBy})) > 0`),
  check('jobs_schedule_shape', sql`
    (${t.scheduleKind} = 'interval' AND ${t.scheduleIntervalMinutes} >= 15
       AND ${t.scheduleTime} IS NULL AND ${t.scheduleCron} IS NULL)
    OR (${t.scheduleKind} = 'daily' AND ${t.scheduleTime} REGEXP '^[0-2][0-9]:[0-5][0-9]$'
       AND ${t.scheduleTz} IS NOT NULL AND ${t.scheduleIntervalMinutes} IS NULL AND ${t.scheduleCron} IS NULL)
    OR (${t.scheduleKind} = 'cron' AND ${t.scheduleCron} IS NOT NULL
       AND ${t.scheduleTz} IS NOT NULL AND ${t.scheduleIntervalMinutes} IS NULL AND ${t.scheduleTime} IS NULL)`),
]);

export const branchMappings = mysqlTable('branch_mappings', {
  id: id(),
  jobId: int('job_id').notNull().references(() => jobs.id, { onDelete: 'cascade' }),
  sourceBranch: varchar('source_branch', { length: 255 }).notNull(),
  destinationBranch: varchar('destination_branch', { length: 255 }).notNull(),
  position: int('position').notNull(),
  createdAt: ts('created_at').notNull(),
}, (t) => [
  uniqueIndex('branch_mappings_job_source_uq').on(t.jobId, t.sourceBranch),
  uniqueIndex('branch_mappings_job_destination_uq').on(t.jobId, t.destinationBranch),
  check('branch_mappings_src_safe',
    sql`CHAR_LENGTH(${t.sourceBranch}) BETWEEN 1 AND 255 AND ${t.sourceBranch} NOT LIKE '-%'`),
  check('branch_mappings_dst_safe',
    sql`CHAR_LENGTH(${t.destinationBranch}) BETWEEN 1 AND 255 AND ${t.destinationBranch} NOT LIKE '-%'`),
]);

// ---------- runs ----------
export const runs = mysqlTable('runs', {
  id: id(),
  jobId: int('job_id').notNull().references(() => jobs.id, { onDelete: 'cascade' }),
  sourceRepositoryId: int('source_repository_id').notNull().references(() => repositories.id),
  attempt: int('attempt').notNull().default(1),
  // (No "attempt > 1 needs previous_run_id" CHECK: MySQL forbids CHECKs on columns with ON DELETE SET NULL.)
  previousRunId: int('previous_run_id')
    .references((): AnyMySqlColumn => runs.id, { onDelete: 'set null' }),
  trigger: varchar('trigger', { length: 16, enum: RUN_TRIGGERS }).notNull(),
  state: varchar('state', { length: 32, enum: RUN_STATES }).notNull(),
  notBefore: ts('not_before').notNull(),
  queuedAt: ts('queued_at').notNull(),
  startedAt: ts('started_at'),
  finishedAt: ts('finished_at'),
  workerId: varchar('worker_id', { length: 100 }),
  errorCategory: varchar('error_category', { length: 32 }),
  errorMessage: text('error_message'),
  branchesTotal: int('branches_total'),
  branchesChanged: int('branches_changed'),
  commitsAdded: int('commits_added'),
  /** Live progress while running (RunProgress as JSON, throttled by the worker); NULL otherwise. Display only. */
  progressJson: text('progress_json'),
  /** job_id while queued/running, else NULL: the unique index allows one active run per job. */
  activeJobId: int('active_job_id').generatedAlwaysAs(sql`(IF(state IN ('queued', 'running'), job_id, NULL))`, { mode: 'virtual' }),
  /** source_repository_id while running, else NULL: one running backup per source mirror. */
  runningSourceId: int('running_source_id').generatedAlwaysAs(sql`(IF(state = 'running', source_repository_id, NULL))`, { mode: 'virtual' }),
}, (t) => [
  uniqueIndex('runs_one_active_per_job_uq').on(t.activeJobId),
  uniqueIndex('runs_one_running_per_source_uq').on(t.runningSourceId),
  index('runs_claimable_idx').on(t.state, t.notBefore, t.id),
  index('runs_job_history_idx').on(t.jobId, t.queuedAt),
  index('runs_job_success_idx').on(t.jobId, t.state, t.finishedAt),
  index('runs_finished_idx').on(t.finishedAt),
  check('runs_state', inList(t.state, RUN_STATES)),
  check('runs_trigger', inList(t.trigger, RUN_TRIGGERS)),
  check('runs_attempt_range', sql`${t.attempt} BETWEEN 1 AND 10`),
  check('runs_progress_json', sql`${t.progressJson} IS NULL OR JSON_VALID(${t.progressJson})`),
  check('runs_queued_shape',
    sql`${t.state} <> 'queued' OR (${t.startedAt} IS NULL AND ${t.finishedAt} IS NULL)`),
  check('runs_running_shape',
    sql`${t.state} <> 'running' OR (${t.startedAt} IS NOT NULL AND ${t.finishedAt} IS NULL)`),
  check('runs_finished_shape',
    sql`${t.state} IN ('queued', 'running', 'cancelled') OR ${t.finishedAt} IS NOT NULL`),
]);

const shaCheck = (col: AnyMySqlColumn) => sql`${col} IS NULL OR CHAR_LENGTH(${col}) IN (40, 64)`;

export const runBranchResults = mysqlTable('run_branch_results', {
  id: id(),
  runId: int('run_id').notNull().references(() => runs.id, { onDelete: 'cascade' }),
  sourceBranch: varchar('source_branch', { length: 255 }).notNull(),
  destinationBranch: varchar('destination_branch', { length: 255 }).notNull(),
  action: varchar('action', { length: 32, enum: BRANCH_ACTIONS }).notNull(),
  attentionReason: varchar('attention_reason', { length: 32, enum: ['dst-ahead', 'diverged', 'source-missing'] }),
  srcTip: varchar('src_tip', { length: 64 }),
  oldDstTip: varchar('old_dst_tip', { length: 64 }),
  newDstTip: varchar('new_dst_tip', { length: 64 }),
  commitsAdded: int('commits_added'),
  verified: boolean('verified').notNull().default(false),
  lfsDetected: boolean('lfs_detected').notNull().default(false),
  submodulesDetected: boolean('submodules_detected').notNull().default(false),
  errorCategory: varchar('error_category', { length: 32 }),
  errorMessage: text('error_message'),
}, (t) => [
  uniqueIndex('run_branch_results_run_dst_uq').on(t.runId, t.destinationBranch),
  check('rbr_action', inList(t.action, BRANCH_ACTIONS)),
  check('rbr_attention_reason',
    sql`(${t.action} = 'needs-attention') = (${t.attentionReason} IS NOT NULL)`),
  check('rbr_src_tip', shaCheck(t.srcTip)),
  check('rbr_old_dst_tip', shaCheck(t.oldDstTip)),
  check('rbr_new_dst_tip', shaCheck(t.newDstTip)),
  check('rbr_commits_added', sql`${t.commitsAdded} IS NULL OR ${t.commitsAdded} >= 0`),
]);

export const runSteps = mysqlTable('run_steps', {
  id: id(),
  runId: int('run_id').notNull().references(() => runs.id, { onDelete: 'cascade' }),
  seq: int('seq').notNull(),
  at: ts('at').notNull(),
  level: varchar('level', { length: 8, enum: ['info', 'warn', 'error'] }).notNull(),
  message: text('message').notNull(),
}, (t) => [
  uniqueIndex('run_steps_run_seq_uq').on(t.runId, t.seq),
  check('run_steps_level', inList(t.level, ['info', 'warn', 'error'])),
  check('run_steps_message_len', sql`CHAR_LENGTH(${t.message}) <= 4000`),
]);

// ---------- system ----------
export const auditLog = mysqlTable('audit_log', {
  id: id(),
  at: ts('at').notNull(),
  action: varchar('action', { length: 64 }).notNull(),
  targetType: varchar('target_type', { length: 32 }),
  targetId: int('target_id'),
  ip: varchar('ip', { length: 64 }),
  detailsJson: text('details_json'),
}, (t) => [
  index('audit_log_at_idx').on(t.at),
  check('audit_log_details_json', sql`${t.detailsJson} IS NULL OR JSON_VALID(${t.detailsJson})`),
]);

export const settings = mysqlTable('settings', {
  key: varchar('key', { length: 64 }).primaryKey(),
  valueJson: text('value_json').notNull(),
  updatedAt: ts('updated_at').notNull(),
}, (t) => [check('settings_value_json', sql`JSON_VALID(${t.valueJson})`)]);

export const workerHeartbeats = mysqlTable('worker_heartbeats', {
  workerId: varchar('worker_id', { length: 100 }).primaryKey(),
  startedAt: ts('started_at').notNull(),
  lastBeatAt: ts('last_beat_at').notNull(),
  version: varchar('version', { length: 32 }).notNull(),
});
