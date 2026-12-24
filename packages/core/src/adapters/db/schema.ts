/**
 * GitVault database schema (docs/05-database-design.md §3 and §11).
 * Every enum column has a matching CHECK so SQLite enforces it, not just TypeScript.
 */
import { sql } from 'drizzle-orm';
import {
  sqliteTable, integer, text, index, uniqueIndex, check, type AnySQLiteColumn,
} from 'drizzle-orm/sqlite-core';
import { RUN_STATES, RUN_TRIGGERS, BRANCH_ACTIONS } from '../../domain/run-state';
export { RUN_STATES, RUN_TRIGGERS, BRANCH_ACTIONS };

// ---------- helpers ----------
const ts = (name: string) => integer(name, { mode: 'timestamp_ms' });
const bool = (name: string) => integer(name, { mode: 'boolean' });
const timestamps = {
  createdAt: ts('created_at').notNull(),
  updatedAt: ts('updated_at').notNull(),
};


const inList = (col: AnySQLiteColumn, values: readonly string[]) =>
  sql`${col} IN (${sql.raw(values.map((v) => `'${v}'`).join(', '))})`; // constants only, never user input

// ---------- owner / auth ----------
export const owner = sqliteTable('owner', {
  id: integer('id').primaryKey(),
  username: text('username').notNull(),
  passwordHash: text('password_hash').notNull(),
  passwordChangedAt: ts('password_changed_at').notNull(),
  ...timestamps,
}, (t) => [
  check('owner_single_row', sql`${t.id} = 1`),
  check('owner_username_len', sql`length(${t.username}) BETWEEN 1 AND 64`),
]);

export const sessions = sqliteTable('sessions', {
  id: integer('id').primaryKey(),
  tokenHash: text('token_hash').notNull().unique(),
  createdAt: ts('created_at').notNull(),
  lastSeenAt: ts('last_seen_at').notNull(),
  idleExpiresAt: ts('idle_expires_at').notNull(),
  absoluteExpiresAt: ts('absolute_expires_at').notNull(),
  ip: text('ip'),
  userAgent: text('user_agent'),
}, (t) => [
  index('sessions_absolute_expires_idx').on(t.absoluteExpiresAt),
  check('sessions_token_hash_len', sql`length(${t.tokenHash}) = 64`),
]);

export const loginAttempts = sqliteTable('login_attempts', {
  id: integer('id').primaryKey(),
  ip: text('ip').notNull(),
  username: text('username'),
  success: bool('success').notNull(),
  attemptedAt: ts('attempted_at').notNull(),
}, (t) => [index('login_attempts_ip_time_idx').on(t.ip, t.attemptedAt)]);

// ---------- credentials & repositories ----------
export const credentials = sqliteTable('credentials', {
  id: integer('id').primaryKey(),
  publicId: text('public_id').notNull().unique(),
  label: text('label').notNull().unique(),
  provider: text('provider', { enum: ['github'] }).notNull().default('github'),
  githubLogin: text('github_login').notNull(),
  githubUserId: integer('github_user_id').notNull(),
  tokenType: text('token_type', { enum: ['fine-grained', 'classic', 'unknown'] }).notNull(),
  tokenCiphertext: text('token_ciphertext').notNull(),
  keyId: text('key_id').notNull(),
  tokenLast4: text('token_last4').notNull(),
  scopes: text('scopes'),
  expiresAt: ts('expires_at'),
  lastValidatedAt: ts('last_validated_at').notNull(),
  ...timestamps,
}, (t) => [
  index('credentials_expires_idx').on(t.expiresAt),
  check('credentials_provider', inList(t.provider, ['github'])),
  check('credentials_token_type', inList(t.tokenType, ['fine-grained', 'classic', 'unknown'])),
  check('credentials_envelope', sql`${t.tokenCiphertext} LIKE 'v1.%'`),
  check('credentials_last4', sql`length(${t.tokenLast4}) = 4`),
  check('credentials_label_len', sql`length(${t.label}) BETWEEN 1 AND 100`),
]);

/**
 * A place GitVault reads from or writes to:
 *  - github: a GitHub repository reached with a stored token (REST API + HTTPS git);
 *  - local:  a git repository on this computer (location = absolute path);
 *  - git:    any git remote URL reached with the owner's own git login (location = URL without credentials).
 */
export const REPO_PROVIDERS = ['github', 'local', 'git'] as const;
export const repositories = sqliteTable('repositories', {
  id: integer('id').primaryKey(),
  provider: text('provider', { enum: REPO_PROVIDERS }).notNull().default('github'),
  githubId: integer('github_id'),
  location: text('location'),
  ownerLogin: text('owner_login').notNull(),
  name: text('name').notNull(),
  ownerType: text('owner_type', { enum: ['User', 'Organization'] }),
  visibility: text('visibility', { enum: ['public', 'private', 'internal'] }),
  defaultBranch: text('default_branch'),
  archived: bool('archived').notNull().default(false),
  lastRefreshedAt: ts('last_refreshed_at').notNull(),
  createdAt: ts('created_at').notNull(),
}, (t) => [
  uniqueIndex('repositories_provider_github_id_uq').on(t.provider, t.githubId).where(sql`${t.githubId} IS NOT NULL`),
  uniqueIndex('repositories_provider_location_uq').on(t.provider, t.location).where(sql`${t.location} IS NOT NULL`),
  check('repositories_provider', inList(t.provider, REPO_PROVIDERS)),
  check('repositories_shape', sql`
    (${t.provider} = 'github' AND ${t.githubId} IS NOT NULL AND ${t.ownerType} IS NOT NULL
       AND ${t.visibility} IS NOT NULL AND ${t.location} IS NULL)
    OR (${t.provider} IN ('local', 'git') AND ${t.location} IS NOT NULL AND ${t.githubId} IS NULL)`),
  check('repositories_owner_type', inList(t.ownerType, ['User', 'Organization'])),
  check('repositories_visibility', inList(t.visibility, ['public', 'private', 'internal'])),
]);

export const mirrors = sqliteTable('mirrors', {
  id: integer('id').primaryKey(),
  repositoryId: integer('repository_id').notNull().unique()
    .references(() => repositories.id, { onDelete: 'cascade' }),
  path: text('path').notNull().unique(),
  status: text('status', { enum: ['ok', 'corrupt'] }).notNull().default('ok'),
  lastFetchAt: ts('last_fetch_at'),
  lastFsckAt: ts('last_fsck_at'),
  lastUsedAt: ts('last_used_at').notNull(),
  createdAt: ts('created_at').notNull(),
}, (t) => [check('mirrors_status', inList(t.status, ['ok', 'corrupt']))]);

// ---------- jobs ----------
export const jobs = sqliteTable('jobs', {
  id: integer('id').primaryKey(),
  name: text('name').notNull(),
  sourceRepositoryId: integer('source_repository_id').notNull()
    .references(() => repositories.id, { onDelete: 'restrict' }),
  // NULL = no token: local sources and git-URL destinations use the owner's own git login.
  sourceCredentialId: integer('source_credential_id')
    .references(() => credentials.id, { onDelete: 'restrict' }),
  destinationRepositoryId: integer('destination_repository_id').notNull()
    .references(() => repositories.id, { onDelete: 'restrict' }),
  destinationCredentialId: integer('destination_credential_id')
    .references(() => credentials.id, { onDelete: 'restrict' }),
  /** Source namespace: "refs/heads/" (branches) or "refs/remotes/<remote>/" (a local clone's view of the server). */
  sourceRefPrefix: text('source_ref_prefix').notNull().default('refs/heads/'),
  /** Local sources: run `git fetch <remote>` in the clone before each backup (picks up teammates' commits). */
  sourceFetchFirst: bool('source_fetch_first').notNull().default(false),
  /** Local sources: back up as soon as a selected branch moves (checked every minute, no network). */
  watchChanges: bool('watch_changes').notNull().default(false),
  destinationOwnership: text('destination_ownership', { enum: ['owned', 'shared'] }).notNull(),
  allowPublicDestination: bool('allow_public_destination').notNull().default(false),
  scheduleKind: text('schedule_kind', { enum: ['interval', 'daily', 'cron'] }).notNull(),
  scheduleIntervalMinutes: integer('schedule_interval_minutes'),
  scheduleTime: text('schedule_time'),
  scheduleCron: text('schedule_cron'),
  scheduleTz: text('schedule_tz'),
  scheduleAnchorAt: ts('schedule_anchor_at').notNull(),
  nextRunAt: ts('next_run_at').notNull(),
  authorizedBy: text('authorized_by').notNull(),
  authorizationNote: text('authorization_note'),
  enabled: bool('enabled').notNull().default(true),
  archivedAt: ts('archived_at'),
  ...timestamps,
}, (t) => [
  index('jobs_due_idx').on(t.nextRunAt).where(sql`${t.enabled} = 1 AND ${t.archivedAt} IS NULL`),
  index('jobs_source_repo_idx').on(t.sourceRepositoryId),
  index('jobs_destination_repo_idx').on(t.destinationRepositoryId),
  index('jobs_source_cred_idx').on(t.sourceCredentialId),
  index('jobs_destination_cred_idx').on(t.destinationCredentialId),
  check('jobs_name_len', sql`length(${t.name}) BETWEEN 1 AND 100`),
  check('jobs_source_ref_prefix', sql`${t.sourceRefPrefix} = 'refs/heads/' OR ${t.sourceRefPrefix} GLOB 'refs/remotes/[A-Za-z0-9._-]*/'`),
  check('jobs_ownership', inList(t.destinationOwnership, ['owned', 'shared'])),
  check('jobs_authorized_by', sql`length(trim(${t.authorizedBy})) > 0`),
  check('jobs_schedule_shape', sql`
    (${t.scheduleKind} = 'interval' AND ${t.scheduleIntervalMinutes} >= 15
       AND ${t.scheduleTime} IS NULL AND ${t.scheduleCron} IS NULL)
    OR (${t.scheduleKind} = 'daily' AND ${t.scheduleTime} GLOB '[0-2][0-9]:[0-5][0-9]'
       AND ${t.scheduleTz} IS NOT NULL AND ${t.scheduleIntervalMinutes} IS NULL AND ${t.scheduleCron} IS NULL)
    OR (${t.scheduleKind} = 'cron' AND ${t.scheduleCron} IS NOT NULL
       AND ${t.scheduleTz} IS NOT NULL AND ${t.scheduleIntervalMinutes} IS NULL AND ${t.scheduleTime} IS NULL)`),
]);

export const branchMappings = sqliteTable('branch_mappings', {
  id: integer('id').primaryKey(),
  jobId: integer('job_id').notNull().references(() => jobs.id, { onDelete: 'cascade' }),
  sourceBranch: text('source_branch').notNull(),
  destinationBranch: text('destination_branch').notNull(),
  position: integer('position').notNull(),
  createdAt: ts('created_at').notNull(),
}, (t) => [
  uniqueIndex('branch_mappings_job_source_uq').on(t.jobId, t.sourceBranch),
  uniqueIndex('branch_mappings_job_destination_uq').on(t.jobId, t.destinationBranch),
  check('branch_mappings_src_safe',
    sql`length(${t.sourceBranch}) BETWEEN 1 AND 255 AND ${t.sourceBranch} NOT GLOB '-*'`),
  check('branch_mappings_dst_safe',
    sql`length(${t.destinationBranch}) BETWEEN 1 AND 255 AND ${t.destinationBranch} NOT GLOB '-*'`),
]);

// ---------- runs ----------
export const runs = sqliteTable('runs', {
  id: integer('id').primaryKey(),
  jobId: integer('job_id').notNull().references(() => jobs.id, { onDelete: 'cascade' }),
  sourceRepositoryId: integer('source_repository_id').notNull().references(() => repositories.id),
  attempt: integer('attempt').notNull().default(1),
  previousRunId: integer('previous_run_id')
    .references((): AnySQLiteColumn => runs.id, { onDelete: 'set null' }),
  trigger: text('trigger', { enum: RUN_TRIGGERS }).notNull(),
  state: text('state', { enum: RUN_STATES }).notNull(),
  notBefore: ts('not_before').notNull(),
  queuedAt: ts('queued_at').notNull(),
  startedAt: ts('started_at'),
  finishedAt: ts('finished_at'),
  workerId: text('worker_id'),
  errorCategory: text('error_category'),
  errorMessage: text('error_message'),
  branchesTotal: integer('branches_total'),
  branchesChanged: integer('branches_changed'),
  commitsAdded: integer('commits_added'),
}, (t) => [
  uniqueIndex('runs_one_active_per_job_uq').on(t.jobId)
    .where(sql`${t.state} IN ('queued', 'running')`),
  uniqueIndex('runs_one_running_per_source_uq').on(t.sourceRepositoryId)
    .where(sql`${t.state} = 'running'`),
  index('runs_claimable_idx').on(t.notBefore, t.id).where(sql`${t.state} = 'queued'`),
  index('runs_job_history_idx').on(t.jobId, t.queuedAt),
  index('runs_job_success_idx').on(t.jobId, t.finishedAt)
    .where(sql`${t.state} IN ('succeeded', 'succeeded_with_warnings')`),
  index('runs_finished_idx').on(t.finishedAt),
  check('runs_state', inList(t.state, RUN_STATES)),
  check('runs_trigger', inList(t.trigger, RUN_TRIGGERS)),
  check('runs_attempt_range', sql`${t.attempt} BETWEEN 1 AND 10`),
  check('runs_attempt_link', sql`${t.attempt} = 1 OR ${t.previousRunId} IS NOT NULL`),
  check('runs_queued_shape',
    sql`${t.state} <> 'queued' OR (${t.startedAt} IS NULL AND ${t.finishedAt} IS NULL)`),
  check('runs_running_shape',
    sql`${t.state} <> 'running' OR (${t.startedAt} IS NOT NULL AND ${t.finishedAt} IS NULL)`),
  check('runs_finished_shape',
    sql`${t.state} IN ('queued', 'running', 'cancelled') OR ${t.finishedAt} IS NOT NULL`),
]);

const shaCheck = (col: AnySQLiteColumn) => sql`${col} IS NULL OR length(${col}) IN (40, 64)`;

export const runBranchResults = sqliteTable('run_branch_results', {
  id: integer('id').primaryKey(),
  runId: integer('run_id').notNull().references(() => runs.id, { onDelete: 'cascade' }),
  sourceBranch: text('source_branch').notNull(),
  destinationBranch: text('destination_branch').notNull(),
  action: text('action', { enum: BRANCH_ACTIONS }).notNull(),
  attentionReason: text('attention_reason', { enum: ['dst-ahead', 'diverged', 'source-missing'] }),
  srcTip: text('src_tip'),
  oldDstTip: text('old_dst_tip'),
  newDstTip: text('new_dst_tip'),
  commitsAdded: integer('commits_added'),
  verified: bool('verified').notNull().default(false),
  lfsDetected: bool('lfs_detected').notNull().default(false),
  submodulesDetected: bool('submodules_detected').notNull().default(false),
  errorCategory: text('error_category'),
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

export const runSteps = sqliteTable('run_steps', {
  id: integer('id').primaryKey(),
  runId: integer('run_id').notNull().references(() => runs.id, { onDelete: 'cascade' }),
  seq: integer('seq').notNull(),
  at: ts('at').notNull(),
  level: text('level', { enum: ['info', 'warn', 'error'] }).notNull(),
  message: text('message').notNull(),
}, (t) => [
  uniqueIndex('run_steps_run_seq_uq').on(t.runId, t.seq),
  check('run_steps_level', inList(t.level, ['info', 'warn', 'error'])),
  check('run_steps_message_len', sql`length(${t.message}) <= 4000`),
]);

// ---------- system ----------
export const auditLog = sqliteTable('audit_log', {
  id: integer('id').primaryKey(),
  at: ts('at').notNull(),
  action: text('action').notNull(),
  targetType: text('target_type'),
  targetId: integer('target_id'),
  ip: text('ip'),
  detailsJson: text('details_json'),
}, (t) => [
  index('audit_log_at_idx').on(t.at),
  check('audit_log_details_json', sql`${t.detailsJson} IS NULL OR json_valid(${t.detailsJson})`),
]);

export const settings = sqliteTable('settings', {
  key: text('key').primaryKey(),
  valueJson: text('value_json').notNull(),
  updatedAt: ts('updated_at').notNull(),
}, (t) => [check('settings_value_json', sql`json_valid(${t.valueJson})`)]);

export const workerHeartbeats = sqliteTable('worker_heartbeats', {
  workerId: text('worker_id').primaryKey(),
  startedAt: ts('started_at').notNull(),
  lastBeatAt: ts('last_beat_at').notNull(),
  version: text('version').notNull(),
});
