# GitVault — Database Design (Phase 7)

| Field | Value |
|---|---|
| Version | 1.0 |
| Date | 2026-12-24 |
| Status | Approved by owner (2026-12-24), including §13 retention values |
| Inputs | [SRS v1.0](01-srs.md), [Architecture v1.0](03-high-level-architecture.md), [Module Design v1.0](04-module-design.md) |

---

## 1. Design principles

| Principle | Applied as |
|---|---|
| **Normalize first (3NF)**, denormalize only with a written reason | Repositories, credentials, jobs, mappings and runs are separate tables. Each deliberate denormalization is listed in §6 |
| **Let the database enforce what must never be violated** | CHECK constraints for enums and shapes; foreign keys; **partial unique indexes** enforce "one active run per job" and "one running run per source repo" even if application code has a bug |
| **History is a record of facts** | Run results store branch names and commit IDs *as they were*, not references to mappings that may change later |
| **No secrets in plain text** | Tokens are stored only as AES-GCM ciphertext; session tokens only as SHA-256 hashes |
| **Time is UTC epoch milliseconds** | `INTEGER` columns; sortable, compact, no timezone ambiguity. Time zones exist only in schedules (to compute "daily at 02:00") |
| **Never hold a write transaction during network or Git work** | Read → release → do Git work → open a short transaction to record results. SQLite allows one writer at a time |

---

## 2. Entity-relationship diagram

```mermaid
erDiagram
    owner ||--o{ sessions : "has (implicit, single owner)"
    credentials ||--o{ jobs : "source_credential"
    credentials ||--o{ jobs : "destination_credential"
    repositories ||--o{ jobs : "source_repository"
    repositories ||--o{ jobs : "destination_repository"
    repositories ||--o| mirrors : "cached as"
    jobs ||--|{ branch_mappings : "has 1..n"
    jobs ||--o{ runs : "executes"
    runs ||--o| runs : "previous attempt"
    runs ||--o{ run_branch_results : "per branch"
    runs ||--o{ run_steps : "log lines"

    owner { int id PK "always 1" text username text password_hash }
    sessions { int id PK text token_hash UK int idle_expires_at int absolute_expires_at }
    login_attempts { int id PK text ip int success int attempted_at }
    credentials { int id PK text public_id UK text label UK text github_login text token_ciphertext int expires_at }
    repositories { int id PK int github_id UK text owner_login text name text visibility }
    mirrors { int id PK int repository_id FK,UK text path UK text status }
    jobs { int id PK int source_repository_id FK int destination_repository_id FK int source_credential_id FK int destination_credential_id FK text schedule_kind int next_run_at int enabled }
    branch_mappings { int id PK int job_id FK text source_branch text destination_branch }
    runs { int id PK int job_id FK int attempt int previous_run_id FK text state text trigger int not_before }
    run_branch_results { int id PK int run_id FK text destination_branch text action text src_tip text new_dst_tip }
    run_steps { int id PK int run_id FK int seq text level text message }
    audit_log { int id PK int at text action text target_type int target_id }
    settings { text key PK text value_json }
    worker_heartbeats { text worker_id PK int last_beat_at }
```

`login_attempts`, `audit_log`, `settings` and `worker_heartbeats` are standalone tables with no foreign keys.

---

## 3. Tables

Conventions: `snake_case` names; plural table names; `id INTEGER PRIMARY KEY` (SQLite rowid alias); `created_at` / `updated_at` on mutable tables; booleans are `INTEGER` 0/1 with `CHECK (x IN (0,1))`; enums are `TEXT` with `CHECK (x IN (...))`.

### 3.1 `owner`: the single user

| Column | Type | Constraints | Notes |
|---|---|---|---|
| id | INTEGER | PK, `CHECK (id = 1)` | The database itself guarantees there can only ever be one owner |
| username | TEXT | NOT NULL, `CHECK (length(username) BETWEEN 1 AND 64)` | |
| password_hash | TEXT | NOT NULL | Argon2id encoded string |
| password_changed_at | INTEGER | NOT NULL | |
| created_at, updated_at | INTEGER | NOT NULL | |

### 3.2 `sessions`

| Column | Type | Constraints | Notes |
|---|---|---|---|
| id | INTEGER | PK | |
| token_hash | TEXT | NOT NULL, UNIQUE, `CHECK (length(token_hash) = 64)` | Hex SHA-256 of the cookie value. A stolen DB file can't be used to log in |
| created_at | INTEGER | NOT NULL | |
| last_seen_at | INTEGER | NOT NULL | Updated at most once per minute |
| idle_expires_at | INTEGER | NOT NULL | `last_seen_at + 12 h` |
| absolute_expires_at | INTEGER | NOT NULL | `created_at + 7 d` |
| ip | TEXT | | |
| user_agent | TEXT | | Truncated to 256 chars |

Index: `sessions_absolute_expires_idx (absolute_expires_at)` for cleanup.

### 3.3 `login_attempts`

| Column | Type | Constraints |
|---|---|---|
| id | INTEGER | PK |
| ip | TEXT | NOT NULL |
| username | TEXT | Truncated to 64 chars; **never the password** |
| success | INTEGER | NOT NULL, bool |
| attempted_at | INTEGER | NOT NULL |

Index: `login_attempts_ip_time_idx (ip, attempted_at)`. It serves "failures from this IP in the last 15 min".

### 3.4 `credentials`

| Column | Type | Constraints | Notes |
|---|---|---|---|
| id | INTEGER | PK | |
| public_id | TEXT | NOT NULL, UNIQUE | Random UUID; used as AES-GCM AAD (`credential:<public_id>`) |
| label | TEXT | NOT NULL, UNIQUE, `CHECK (length(label) BETWEEN 1 AND 100)` | e.g. "Company org (read)" |
| provider | TEXT | NOT NULL DEFAULT 'github', `CHECK (provider IN ('github'))` | Extend the CHECK when adding providers |
| github_login | TEXT | NOT NULL | Determines owned vs shared |
| github_user_id | INTEGER | NOT NULL | Stable even if the login is renamed |
| token_type | TEXT | NOT NULL, `CHECK (token_type IN ('fine-grained','classic','unknown'))` | |
| token_ciphertext | TEXT | NOT NULL, `CHECK (token_ciphertext LIKE 'v1.%')` | Envelope `v1.<keyId>.<iv>.<ct>.<tag>` |
| key_id | TEXT | NOT NULL | Duplicated from the envelope for fast "which rows use the old key" queries during rotation |
| token_last4 | TEXT | NOT NULL, `CHECK (length(token_last4) = 4)` | Display only |
| scopes | TEXT | | Classic tokens: comma-separated scopes |
| expires_at | INTEGER | | NULL = no expiry reported |
| last_validated_at | INTEGER | NOT NULL | |
| created_at, updated_at | INTEGER | NOT NULL | |

Index: `credentials_expires_idx (expires_at)` for the expiry banner.

### 3.5 `repositories`: GitHub repos referenced by jobs

| Column | Type | Constraints | Notes |
|---|---|---|---|
| id | INTEGER | PK | |
| provider | TEXT | NOT NULL DEFAULT 'github', CHECK | |
| github_id | INTEGER | NOT NULL | GitHub's numeric repo ID: survives renames and transfers |
| owner_login | TEXT | NOT NULL | Refreshed on each run (renames) |
| name | TEXT | NOT NULL | Refreshed on each run |
| owner_type | TEXT | NOT NULL, `CHECK (owner_type IN ('User','Organization'))` | |
| visibility | TEXT | NOT NULL, `CHECK (visibility IN ('public','private','internal'))` | |
| default_branch | TEXT | | |
| archived | INTEGER | NOT NULL DEFAULT 0, bool | |
| last_refreshed_at | INTEGER | NOT NULL | |
| created_at | INTEGER | NOT NULL | |

Unique: `repositories_provider_github_id_uq (provider, github_id)`.

**Why a separate table:** the same repo can be the source of several jobs, or a source in one job and a destination in another (reverse-direction jobs). Loop detection works on repo IDs, and a rename is fixed in one row instead of in every job.

### 3.6 `mirrors`: worker's local cache (1:0..1 with repositories)

| Column | Type | Constraints | Notes |
|---|---|---|---|
| id | INTEGER | PK | |
| repository_id | INTEGER | NOT NULL, UNIQUE, FK → repositories ON DELETE CASCADE | Only source repos get mirrors |
| path | TEXT | NOT NULL, UNIQUE | `/data/mirrors/<github_id>.git` |
| status | TEXT | NOT NULL DEFAULT 'ok', `CHECK (status IN ('ok','corrupt'))` | |
| last_fetch_at | INTEGER | | |
| last_fsck_at | INTEGER | | |
| last_used_at | INTEGER | NOT NULL | Drives "delete after 30 d unused" |
| created_at | INTEGER | NOT NULL | |

Kept separate from `repositories` because it is worker-only, disposable state about the local disk, not about GitHub.

### 3.7 `jobs`

| Column | Type | Constraints | Notes |
|---|---|---|---|
| id | INTEGER | PK | |
| name | TEXT | NOT NULL, `CHECK (length(name) BETWEEN 1 AND 100)` | |
| source_repository_id | INTEGER | NOT NULL, FK → repositories ON DELETE RESTRICT | |
| source_credential_id | INTEGER | NOT NULL, FK → credentials ON DELETE RESTRICT | The DB refuses to delete a credential a job uses (FR-CRED-6) |
| destination_repository_id | INTEGER | NOT NULL, FK → repositories ON DELETE RESTRICT | |
| destination_credential_id | INTEGER | NOT NULL, FK → credentials ON DELETE RESTRICT | |
| destination_ownership | TEXT | NOT NULL, `CHECK (destination_ownership IN ('owned','shared'))` | Computed at save/enable (see §6) |
| allow_public_destination | INTEGER | NOT NULL DEFAULT 0, bool | FR-JOB-7 override |
| schedule_kind | TEXT | NOT NULL, `CHECK (schedule_kind IN ('interval','daily','cron'))` | |
| schedule_interval_minutes | INTEGER | | |
| schedule_time | TEXT | | `HH:MM` |
| schedule_cron | TEXT | | |
| schedule_tz | TEXT | | IANA zone, e.g. `Asia/Dhaka` |
| schedule_anchor_at | INTEGER | NOT NULL | Interval slots = anchor + k × interval |
| next_run_at | INTEGER | NOT NULL | Owned by the scheduler |
| authorized_by | TEXT | NOT NULL, `CHECK (length(trim(authorized_by)) > 0)` | FR-JOB-8 |
| authorization_note | TEXT | | |
| enabled | INTEGER | NOT NULL DEFAULT 1, bool | |
| archived_at | INTEGER | | Soft delete; NULL = active |
| created_at, updated_at | INTEGER | NOT NULL | |

**Schedule shape** is enforced by one CHECK constraint, so an impossible schedule can't be stored:

```sql
CHECK (
  (schedule_kind = 'interval' AND schedule_interval_minutes >= 15
     AND schedule_time IS NULL AND schedule_cron IS NULL)
  OR (schedule_kind = 'daily' AND schedule_time GLOB '[0-2][0-9]:[0-5][0-9]'
     AND schedule_tz IS NOT NULL AND schedule_interval_minutes IS NULL AND schedule_cron IS NULL)
  OR (schedule_kind = 'cron' AND schedule_cron IS NOT NULL
     AND schedule_tz IS NOT NULL AND schedule_interval_minutes IS NULL AND schedule_time IS NULL)
)
```

Indexes:
- `jobs_due_idx (next_run_at) WHERE enabled = 1 AND archived_at IS NULL`: a **partial index** containing only schedulable jobs. The scheduler query reads it directly.
- `jobs_source_repo_idx (source_repository_id)`, `jobs_destination_repo_idx (destination_repository_id)`.
- `jobs_source_cred_idx (source_credential_id)`, `jobs_destination_cred_idx (destination_credential_id)`. SQLite doesn't index foreign keys automatically, and without these, deleting a credential scans every job.

**Why columns instead of a JSON `schedule` blob:** the CHECK constraint above can't be written against JSON as cleanly, and each column has one clear type. A JSON blob would be simpler but would let invalid schedules into the database.

### 3.8 `branch_mappings`

| Column | Type | Constraints |
|---|---|---|
| id | INTEGER | PK |
| job_id | INTEGER | NOT NULL, FK → jobs ON DELETE CASCADE |
| source_branch | TEXT | NOT NULL, `CHECK (length(source_branch) BETWEEN 1 AND 255 AND source_branch NOT GLOB '-*')` |
| destination_branch | TEXT | NOT NULL, same CHECK |
| position | INTEGER | NOT NULL (display order) |
| created_at | INTEGER | NOT NULL |

Unique: `(job_id, source_branch)`, `(job_id, destination_branch)`.

The `NOT GLOB '-*'` check is a last line of defence against argument injection. The full branch-name rules live in `parseBranchName` (module design §2.2); the DB only blocks the most dangerous case.

**Cross-job rule "a destination branch belongs to only one active job"** (FR-JOB-5) is enforced in `JobService` inside a `BEGIN IMMEDIATE` transaction, not by an index. A DB-level unique index would need the destination repo ID and the archived flag copied into every mapping row. Since only the web process writes jobs and SQLite serializes write transactions, the service-level check can't race. A violation would cause failed runs, never data loss.

### 3.9 `runs`

| Column | Type | Constraints | Notes |
|---|---|---|---|
| id | INTEGER | PK | |
| job_id | INTEGER | NOT NULL, FK → jobs ON DELETE CASCADE | Jobs are soft-deleted, so cascade only fires on a deliberate purge |
| source_repository_id | INTEGER | NOT NULL, FK → repositories | **Copied from the job** at enqueue (see §6) |
| attempt | INTEGER | NOT NULL DEFAULT 1, `CHECK (attempt BETWEEN 1 AND 10)` | |
| previous_run_id | INTEGER | FK → runs ON DELETE SET NULL | Links retries |
| trigger | TEXT | NOT NULL, `CHECK (trigger IN ('scheduled','catch_up','manual','retry','recovery'))` | |
| state | TEXT | NOT NULL, `CHECK (state IN ('queued','running','succeeded','succeeded_with_warnings','needs_attention','failed','retrying','interrupted','cancelled'))` | |
| not_before | INTEGER | NOT NULL | Retry backoff: not claimable before this time |
| queued_at | INTEGER | NOT NULL | |
| started_at | INTEGER | | |
| finished_at | INTEGER | | |
| worker_id | TEXT | | Who claimed it |
| error_category | TEXT | | SRS §7 category (run-level failure) |
| error_message | TEXT | | Redacted, user-safe |
| branches_total | INTEGER | | Summary counters for fast lists |
| branches_changed | INTEGER | | |
| commits_added | INTEGER | | |

Consistency CHECKs:

```sql
CHECK (state <> 'queued' OR (started_at IS NULL AND finished_at IS NULL)),
CHECK (state <> 'running' OR (started_at IS NOT NULL AND finished_at IS NULL)),
CHECK (state IN ('queued','running') OR finished_at IS NOT NULL OR state = 'cancelled'),
CHECK (attempt = 1 OR previous_run_id IS NOT NULL)
```

**Indexes: two of them enforce business rules.**

| Index | Definition | Purpose |
|---|---|---|
| `runs_one_active_per_job_uq` | `UNIQUE (job_id) WHERE state IN ('queued','running')` | **FR-SYNC-10 enforced by the database.** A second queued/running run for the same job is impossible, even with a bug |
| `runs_one_running_per_source_uq` | `UNIQUE (source_repository_id) WHERE state = 'running'` | **Mirror safety enforced by the database.** Two runs can never fetch into the same mirror at once |
| `runs_claimable_idx` | `(not_before, id) WHERE state = 'queued'` | Claim query: tiny index containing only queued runs |
| `runs_job_history_idx` | `(job_id, queued_at DESC)` | Job detail page, run history |
| `runs_job_success_idx` | `(job_id, finished_at DESC) WHERE state IN ('succeeded','succeeded_with_warnings')` | "Last successful backup" per job (dashboard, staleness) |
| `runs_finished_idx` | `(finished_at)` | Retention cleanup |

**How a partial unique index works**, with an example:

```sql
-- job 7 already has a queued run
INSERT INTO runs (job_id, state, ...) VALUES (7, 'queued', ...);
-- → Error: UNIQUE constraint failed: runs.job_id
-- Rows in other states (succeeded, failed, …) are not in the index at all,
-- so job 7 can have thousands of finished runs.
```

### 3.10 `run_branch_results`

| Column | Type | Constraints | Notes |
|---|---|---|---|
| id | INTEGER | PK | |
| run_id | INTEGER | NOT NULL, FK → runs ON DELETE CASCADE | |
| source_branch | TEXT | NOT NULL | Snapshot: the mapping may be edited later |
| destination_branch | TEXT | NOT NULL | Snapshot |
| action | TEXT | NOT NULL, `CHECK (action IN ('create','noop','fast-forward','needs-attention','error'))` | |
| attention_reason | TEXT | `CHECK (attention_reason IN ('dst-ahead','diverged','source-missing'))` | Required when action = needs-attention |
| src_tip | TEXT | `CHECK (src_tip IS NULL OR length(src_tip) IN (40,64))` | |
| old_dst_tip | TEXT | same CHECK | |
| new_dst_tip | TEXT | same CHECK | |
| commits_added | INTEGER | `CHECK (commits_added IS NULL OR commits_added >= 0)` | |
| verified | INTEGER | NOT NULL DEFAULT 0, bool | |
| lfs_detected | INTEGER | NOT NULL DEFAULT 0, bool | |
| submodules_detected | INTEGER | NOT NULL DEFAULT 0, bool | |
| error_category | TEXT | | |
| error_message | TEXT | | Redacted |

Unique: `(run_id, destination_branch)`.
CHECK: `(action = 'needs-attention') = (attention_reason IS NOT NULL)`.

Warnings are fixed boolean columns rather than a separate table, because the set is small and fixed. A new warning type means a migration adding one column, which is acceptable.

**This table powers recovery (FR-REC-2):** every successful row records exactly which commit was backed up, and when.

### 3.11 `run_steps`: progress log

| Column | Type | Constraints |
|---|---|---|
| id | INTEGER | PK |
| run_id | INTEGER | NOT NULL, FK → runs ON DELETE CASCADE |
| seq | INTEGER | NOT NULL |
| at | INTEGER | NOT NULL |
| level | TEXT | NOT NULL, `CHECK (level IN ('info','warn','error'))` |
| message | TEXT | NOT NULL, `CHECK (length(message) <= 4000)` (redacted before insert) |

Unique: `(run_id, seq)`. It doubles as the index for "steps of run X in order".

### 3.12 `audit_log`

| Column | Type | Constraints |
|---|---|---|
| id | INTEGER | PK |
| at | INTEGER | NOT NULL |
| action | TEXT | NOT NULL (e.g. `auth.login_failed`, `credential.add`, `job.public_override`) |
| target_type | TEXT | |
| target_id | INTEGER | |
| ip | TEXT | |
| details_json | TEXT | `CHECK (details_json IS NULL OR json_valid(details_json))`, redacted |

Index: `audit_log_at_idx (at)`. Append-only: the application has no update or delete code path for it except retention (2 years).

### 3.13 `settings`

| Column | Type | Constraints |
|---|---|---|
| key | TEXT | PK |
| value_json | TEXT | NOT NULL, `CHECK (json_valid(value_json))` |
| updated_at | INTEGER | NOT NULL |

Key-value storage for owner-editable settings (retention days, future notification preferences). Values are validated with a zod schema per key in code. Env variables set the *infrastructure*; this table holds *preferences*.

### 3.14 `worker_heartbeats`

| Column | Type | Constraints |
|---|---|---|
| worker_id | TEXT | PK (hostname + process start time) |
| started_at | INTEGER | NOT NULL |
| last_beat_at | INTEGER | NOT NULL |
| version | TEXT | NOT NULL (app version, shown on the dashboard) |

---

## 4. Foreign-key delete behaviour

| Relationship | ON DELETE | Reason |
|---|---|---|
| jobs → credentials | **RESTRICT** | Can't delete a credential in use (FR-CRED-6), enforced by the DB |
| jobs → repositories | **RESTRICT** | Repository rows are only cleaned up when no job references them |
| branch_mappings → jobs | CASCADE | Mappings have no meaning without their job |
| runs → jobs | CASCADE | Only reachable via an explicit purge; normal deletion is archiving |
| runs → runs (previous) | SET NULL | Retention may delete an earlier attempt |
| run_branch_results / run_steps → runs | CASCADE | Retention deletes a run with its details |
| mirrors → repositories | CASCADE | Cache row follows the repo row (the directory is removed by housekeeping) |

---

## 5. Key queries

### 5.1 Scheduler: due jobs (uses `jobs_due_idx`)

```sql
SELECT j.* FROM jobs j
WHERE j.enabled = 1 AND j.archived_at IS NULL AND j.next_run_at <= :now
  AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.job_id = j.id AND r.state IN ('queued','running'));
```

Followed, inside the same transaction, by `INSERT INTO runs …` and `UPDATE jobs SET next_run_at = …` for each job.

### 5.2 Worker: atomic claim

Simpler than the architecture sketch, thanks to the copied `source_repository_id`:

```sql
UPDATE runs
SET state = 'running', started_at = :now, worker_id = :workerId
WHERE id = (
  SELECT q.id FROM runs q
  WHERE q.state = 'queued' AND q.not_before <= :now
    AND NOT EXISTS (
      SELECT 1 FROM runs a
      WHERE a.state = 'running' AND a.source_repository_id = q.source_repository_id
    )
  ORDER BY q.not_before, q.id
  LIMIT 1
)
RETURNING *;
```

If two worker loops race, SQLite serializes the writes. The second one either claims a different run or, in the worst case, hits `runs_one_running_per_source_uq` and simply retries on the next poll. The index is the safety net under the query.

### 5.3 Dashboard: one row per active job

```sql
SELECT j.id, j.name, j.enabled, j.next_run_at,
       (SELECT MAX(r.finished_at) FROM runs r
         WHERE r.job_id = j.id AND r.state IN ('succeeded','succeeded_with_warnings')) AS last_success_at,
       (SELECT r.state FROM runs r WHERE r.job_id = j.id ORDER BY r.queued_at DESC LIMIT 1) AS last_state
FROM jobs j
WHERE j.archived_at IS NULL
ORDER BY j.name;
```

Both subqueries use indexes (`runs_job_success_idx`, `runs_job_history_idx`). With 50 jobs, this takes well under a millisecond. `deriveJobHealth` (module design §2.6) turns the result into health badges.

### 5.4 Housekeeping: retention

```sql
-- runs older than retention, except each job's most recent successful run (kept forever)
DELETE FROM runs
WHERE finished_at < :cutoff
  AND id NOT IN (
    SELECT keep_id FROM (
      SELECT (SELECT r2.id FROM runs r2
               WHERE r2.job_id = j.id AND r2.state IN ('succeeded','succeeded_with_warnings')
               ORDER BY r2.finished_at DESC LIMIT 1) AS keep_id
      FROM jobs j
    ) WHERE keep_id IS NOT NULL   -- essential: one NULL in a NOT IN list makes it match nothing
  );

DELETE FROM run_steps WHERE run_id IN (SELECT id FROM runs WHERE finished_at < :stepsCutoff);
```

Deletes run in batches of 1,000 rows per transaction, so the worker never holds the write lock for long.

---

## 6. Deliberate denormalizations

| Column | Duplicates | Why it's worth it | How consistency is kept |
|---|---|---|---|
| `runs.source_repository_id` | `jobs.source_repository_id` | Enables the "one running run per source repo" partial unique index and a join-free claim query | Set at enqueue; a job's source repo can't change (module design §6.4) |
| `run_branch_results.source_branch` / `destination_branch` | `branch_mappings` | **Historical truth**: shows what was synced *then*, even after mappings are edited | Written once, never updated |
| `jobs.destination_ownership` | Derivable from repo owner + credential login | Needed on every save and every run; deriving it requires a GitHub API call | Recomputed on job save, re-enable and credential rotation |
| `credentials.key_id` | Part of `token_ciphertext` | Fast key-rotation queries | Written together with the ciphertext |
| `runs.branches_*`, `runs.commits_added` | Aggregates of `run_branch_results` | Run lists show counts without joins | Written once when the run finishes |

---

## 7. SQLite configuration

Applied on **every connection** at open time (some pragmas are per connection, not stored in the file):

| Pragma | Value | Why |
|---|---|---|
| `journal_mode` | `WAL` | Readers don't block the writer, so the UI keeps working during worker writes |
| `synchronous` | `FULL` | Every commit is durable even after power loss. Write volume is tiny, so the cost is negligible; correctness wins for a daily-reliance tool |
| `foreign_keys` | `ON` | **Off by default in SQLite!** Without it, every FK above is decoration |
| `busy_timeout` | `5000` | Wait up to 5 s for the write lock instead of failing immediately |
| `trusted_schema` | `OFF` | Hardening: SQL functions in schema objects can't be abused |

**Write transactions use `BEGIN IMMEDIATE`** (better-sqlite3: `db.transaction(fn).immediate()`). The write lock is taken at the start, which avoids "database is locked" upgrade deadlocks between web and worker.

**File permissions:** the DB directory is owned by the container's non-root user with mode `0700`.

---

## 8. Migrations

| Rule | Detail |
|---|---|
| Tool | `drizzle-kit generate` produces SQL migration files from `schema.ts`. They are **committed** in `packages/core/drizzle/` |
| Who applies | Only the web process at startup (A6), using drizzle's `migrate()` |
| Backup first | Before applying pending migrations, web runs `VACUUM INTO '/data/db/backups/gitvault-<timestamp>-pre-<version>.sqlite'`, a consistent copy even while the DB is open. Keep the last 5 |
| Review | Every generated SQL file is read before committing. drizzle-kit sometimes rewrites a SQLite table to change a column (copy → drop → rename). That's correct but must be understood |
| Never edit applied migrations | Fixes go in a new migration |
| Worker compatibility | The worker embeds the expected migration count from drizzle's journal at build time and waits until `__drizzle_migrations` reaches it |
| Hand-written SQL | Partial unique indexes and complex CHECKs are expressed in `schema.ts` where Drizzle supports it. Anything it can't express goes in a custom migration (`drizzle-kit generate --custom`) |

---

## 9. Data volume estimate

Assumptions: 50 jobs, hourly, 2 branches each.

| Table | Rows/day | Retention | Steady-state rows | Approx. size |
|---|---|---|---|---|
| runs | 1,200 | 180 d | ~216,000 | ~40 MB |
| run_branch_results | 2,400 | 180 d | ~432,000 | ~90 MB |
| run_steps | ~12,000 | **30 d** | ~360,000 | ~50 MB |
| everything else | tiny | — | — | < 1 MB |

About **180 MB** at the extreme end; a typical setup (10 jobs) is ~35 MB. Step logs keep a shorter 30-day retention because they're only useful for recent debugging. Results and run summaries keep 180 days.

**Change to the approved defaults:** run steps use 30-day retention (`GITVAULT_STEP_RETENTION_DAYS`); runs and results keep 180 days.

---

## 10. Backing up GitVault's own data

- **What:** `/data/db/gitvault.sqlite` **and** the master key file. Without the key, encrypted tokens are useless. That's fine, since tokens can be recreated, but jobs and history survive either way.
- **How:** `VACUUM INTO` (safe while running), exposed later as a "Download database backup" button (Phase 11) and a documented CLI command (Phase 14).
- **Never** copy the `.sqlite` file alone while GitVault runs: WAL mode keeps recent changes in `-wal`, so a plain copy can be inconsistent.
- Mirrors are not backed up; they rebuild themselves.

---

## 11. Drizzle schema (reference implementation)

This is the schema file you'll type in Phase 10 (`packages/core/src/adapters/db/schema.ts`). Read it alongside §3; it's the same design expressed in Drizzle.

```ts
import { sql } from 'drizzle-orm';
import {
  sqliteTable, integer, text, index, uniqueIndex, check, type AnySQLiteColumn,
} from 'drizzle-orm/sqlite-core';

// ---------- helpers ----------
const ts = (name: string) => integer(name, { mode: 'timestamp_ms' });
const bool = (name: string) => integer(name, { mode: 'boolean' });
const timestamps = {
  createdAt: ts('created_at').notNull(),
  updatedAt: ts('updated_at').notNull(),
};

export const RUN_STATES = ['queued', 'running', 'succeeded', 'succeeded_with_warnings',
  'needs_attention', 'failed', 'retrying', 'interrupted', 'cancelled'] as const;
export const RUN_TRIGGERS = ['scheduled', 'catch_up', 'manual', 'retry', 'recovery'] as const;
export const BRANCH_ACTIONS = ['create', 'noop', 'fast-forward', 'needs-attention', 'error'] as const;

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

export const repositories = sqliteTable('repositories', {
  id: integer('id').primaryKey(),
  provider: text('provider', { enum: ['github'] }).notNull().default('github'),
  githubId: integer('github_id').notNull(),
  ownerLogin: text('owner_login').notNull(),
  name: text('name').notNull(),
  ownerType: text('owner_type', { enum: ['User', 'Organization'] }).notNull(),
  visibility: text('visibility', { enum: ['public', 'private', 'internal'] }).notNull(),
  defaultBranch: text('default_branch'),
  archived: bool('archived').notNull().default(false),
  lastRefreshedAt: ts('last_refreshed_at').notNull(),
  createdAt: ts('created_at').notNull(),
}, (t) => [
  uniqueIndex('repositories_provider_github_id_uq').on(t.provider, t.githubId),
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
  sourceCredentialId: integer('source_credential_id').notNull()
    .references(() => credentials.id, { onDelete: 'restrict' }),
  destinationRepositoryId: integer('destination_repository_id').notNull()
    .references(() => repositories.id, { onDelete: 'restrict' }),
  destinationCredentialId: integer('destination_credential_id').notNull()
    .references(() => credentials.id, { onDelete: 'restrict' }),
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
```

**Notes on the schema code:**
- `text('state', { enum: … })` gives TypeScript types **only**. The matching `check(...)` makes SQLite enforce the same values. You need both.
- `inList` builds SQL from **constant arrays defined in this file**. It must never receive user input (`sql.raw` bypasses parameter escaping).
- The `.where(...)` on `index`/`uniqueIndex` creates partial indexes. After generating the first migration, confirm the SQL contains the `WHERE` clauses. If your drizzle-kit version drops them, move those indexes into a custom migration.

---

## 12. Testing the database layer

| Test | What it proves |
|---|---|
| Migrations apply cleanly to an empty DB and match `schema.ts` (`drizzle-kit check`) | Schema and migrations agree |
| Insert a second `owner` row → fails | Single-owner constraint |
| Delete a credential used by a job → fails | RESTRICT FK + `foreign_keys = ON` actually active |
| Two queued runs for one job → second insert fails | `runs_one_active_per_job_uq` |
| Two running runs for one source repo → fails | `runs_one_running_per_source_uq` |
| Invalid schedule shapes (interval 5 min, daily without tz, …) → fail | `jobs_schedule_shape` |
| Branch name `--upload-pack=x` → fails at DB level | Last-line injection guard |
| Retention query keeps each job's latest success | §5.4 correctness |
| Concurrent claim from 2 connections never returns the same run | §5.2 under contention |
| Grep the DB file for a test token after a full flow → zero matches | Secrets at rest |

All database tests use a real SQLite file in a temp directory, never mocks, because constraints and indexes are exactly what's being tested.

---

## 13. Open questions for the owner

1. **Run steps retention 30 days** (runs and results stay 180 days). This refines the approved 180-day default; see §9.
2. **Audit log retention 2 years.** It's tiny, and useful if anyone ever questions a backup.
