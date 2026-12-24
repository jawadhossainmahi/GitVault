-- NOTE: hand-edited. drizzle-kit 0.31 copied the new columns (repositories.location,
-- jobs.source_ref_prefix/source_fetch_first/watch_changes) from the old tables; they were removed from
-- the INSERT … SELECT lists so the new columns take their defaults. Runs with foreign_keys OFF (connection.ts).
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_runs` (
	`id` integer PRIMARY KEY NOT NULL,
	`job_id` integer NOT NULL,
	`source_repository_id` integer NOT NULL,
	`attempt` integer DEFAULT 1 NOT NULL,
	`previous_run_id` integer,
	`trigger` text NOT NULL,
	`state` text NOT NULL,
	`not_before` integer NOT NULL,
	`queued_at` integer NOT NULL,
	`started_at` integer,
	`finished_at` integer,
	`worker_id` text,
	`error_category` text,
	`error_message` text,
	`branches_total` integer,
	`branches_changed` integer,
	`commits_added` integer,
	FOREIGN KEY (`job_id`) REFERENCES `jobs`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`source_repository_id`) REFERENCES `repositories`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`previous_run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "runs_state" CHECK("__new_runs"."state" IN ('queued', 'running', 'succeeded', 'succeeded_with_warnings', 'needs_attention', 'failed', 'retrying', 'interrupted', 'cancelled')),
	CONSTRAINT "runs_trigger" CHECK("__new_runs"."trigger" IN ('scheduled', 'catch_up', 'manual', 'retry', 'recovery', 'change')),
	CONSTRAINT "runs_attempt_range" CHECK("__new_runs"."attempt" BETWEEN 1 AND 10),
	CONSTRAINT "runs_attempt_link" CHECK("__new_runs"."attempt" = 1 OR "__new_runs"."previous_run_id" IS NOT NULL),
	CONSTRAINT "runs_queued_shape" CHECK("__new_runs"."state" <> 'queued' OR ("__new_runs"."started_at" IS NULL AND "__new_runs"."finished_at" IS NULL)),
	CONSTRAINT "runs_running_shape" CHECK("__new_runs"."state" <> 'running' OR ("__new_runs"."started_at" IS NOT NULL AND "__new_runs"."finished_at" IS NULL)),
	CONSTRAINT "runs_finished_shape" CHECK("__new_runs"."state" IN ('queued', 'running', 'cancelled') OR "__new_runs"."finished_at" IS NOT NULL)
);
--> statement-breakpoint
INSERT INTO `__new_runs`("id", "job_id", "source_repository_id", "attempt", "previous_run_id", "trigger", "state", "not_before", "queued_at", "started_at", "finished_at", "worker_id", "error_category", "error_message", "branches_total", "branches_changed", "commits_added") SELECT "id", "job_id", "source_repository_id", "attempt", "previous_run_id", "trigger", "state", "not_before", "queued_at", "started_at", "finished_at", "worker_id", "error_category", "error_message", "branches_total", "branches_changed", "commits_added" FROM `runs`;--> statement-breakpoint
DROP TABLE `runs`;--> statement-breakpoint
ALTER TABLE `__new_runs` RENAME TO `runs`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `runs_one_active_per_job_uq` ON `runs` (`job_id`) WHERE "runs"."state" IN ('queued', 'running');--> statement-breakpoint
CREATE UNIQUE INDEX `runs_one_running_per_source_uq` ON `runs` (`source_repository_id`) WHERE "runs"."state" = 'running';--> statement-breakpoint
CREATE INDEX `runs_claimable_idx` ON `runs` (`not_before`,`id`) WHERE "runs"."state" = 'queued';--> statement-breakpoint
CREATE INDEX `runs_job_history_idx` ON `runs` (`job_id`,`queued_at`);--> statement-breakpoint
CREATE INDEX `runs_job_success_idx` ON `runs` (`job_id`,`finished_at`) WHERE "runs"."state" IN ('succeeded', 'succeeded_with_warnings');--> statement-breakpoint
CREATE INDEX `runs_finished_idx` ON `runs` (`finished_at`);--> statement-breakpoint
CREATE TABLE `__new_repositories` (
	`id` integer PRIMARY KEY NOT NULL,
	`provider` text DEFAULT 'github' NOT NULL,
	`github_id` integer,
	`location` text,
	`owner_login` text NOT NULL,
	`name` text NOT NULL,
	`owner_type` text,
	`visibility` text,
	`default_branch` text,
	`archived` integer DEFAULT false NOT NULL,
	`last_refreshed_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	CONSTRAINT "repositories_provider" CHECK("__new_repositories"."provider" IN ('github', 'local', 'git')),
	CONSTRAINT "repositories_shape" CHECK(
    ("__new_repositories"."provider" = 'github' AND "__new_repositories"."github_id" IS NOT NULL AND "__new_repositories"."owner_type" IS NOT NULL
       AND "__new_repositories"."visibility" IS NOT NULL AND "__new_repositories"."location" IS NULL)
    OR ("__new_repositories"."provider" IN ('local', 'git') AND "__new_repositories"."location" IS NOT NULL AND "__new_repositories"."github_id" IS NULL)),
	CONSTRAINT "repositories_owner_type" CHECK("__new_repositories"."owner_type" IN ('User', 'Organization')),
	CONSTRAINT "repositories_visibility" CHECK("__new_repositories"."visibility" IN ('public', 'private', 'internal'))
);
--> statement-breakpoint
INSERT INTO `__new_repositories`("id", "provider", "github_id", "owner_login", "name", "owner_type", "visibility", "default_branch", "archived", "last_refreshed_at", "created_at") SELECT "id", "provider", "github_id", "owner_login", "name", "owner_type", "visibility", "default_branch", "archived", "last_refreshed_at", "created_at" FROM `repositories`;--> statement-breakpoint
DROP TABLE `repositories`;--> statement-breakpoint
ALTER TABLE `__new_repositories` RENAME TO `repositories`;--> statement-breakpoint
CREATE UNIQUE INDEX `repositories_provider_github_id_uq` ON `repositories` (`provider`,`github_id`) WHERE "repositories"."github_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `repositories_provider_location_uq` ON `repositories` (`provider`,`location`) WHERE "repositories"."location" IS NOT NULL;--> statement-breakpoint
CREATE TABLE `__new_jobs` (
	`id` integer PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`source_repository_id` integer NOT NULL,
	`source_credential_id` integer,
	`destination_repository_id` integer NOT NULL,
	`destination_credential_id` integer,
	`source_ref_prefix` text DEFAULT 'refs/heads/' NOT NULL,
	`source_fetch_first` integer DEFAULT false NOT NULL,
	`watch_changes` integer DEFAULT false NOT NULL,
	`destination_ownership` text NOT NULL,
	`allow_public_destination` integer DEFAULT false NOT NULL,
	`schedule_kind` text NOT NULL,
	`schedule_interval_minutes` integer,
	`schedule_time` text,
	`schedule_cron` text,
	`schedule_tz` text,
	`schedule_anchor_at` integer NOT NULL,
	`next_run_at` integer NOT NULL,
	`authorized_by` text NOT NULL,
	`authorization_note` text,
	`enabled` integer DEFAULT true NOT NULL,
	`archived_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`source_repository_id`) REFERENCES `repositories`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`source_credential_id`) REFERENCES `credentials`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`destination_repository_id`) REFERENCES `repositories`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`destination_credential_id`) REFERENCES `credentials`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "jobs_name_len" CHECK(length("__new_jobs"."name") BETWEEN 1 AND 100),
	CONSTRAINT "jobs_source_ref_prefix" CHECK("__new_jobs"."source_ref_prefix" = 'refs/heads/' OR "__new_jobs"."source_ref_prefix" GLOB 'refs/remotes/[A-Za-z0-9._-]*/'),
	CONSTRAINT "jobs_ownership" CHECK("__new_jobs"."destination_ownership" IN ('owned', 'shared')),
	CONSTRAINT "jobs_authorized_by" CHECK(length(trim("__new_jobs"."authorized_by")) > 0),
	CONSTRAINT "jobs_schedule_shape" CHECK(
    ("__new_jobs"."schedule_kind" = 'interval' AND "__new_jobs"."schedule_interval_minutes" >= 15
       AND "__new_jobs"."schedule_time" IS NULL AND "__new_jobs"."schedule_cron" IS NULL)
    OR ("__new_jobs"."schedule_kind" = 'daily' AND "__new_jobs"."schedule_time" GLOB '[0-2][0-9]:[0-5][0-9]'
       AND "__new_jobs"."schedule_tz" IS NOT NULL AND "__new_jobs"."schedule_interval_minutes" IS NULL AND "__new_jobs"."schedule_cron" IS NULL)
    OR ("__new_jobs"."schedule_kind" = 'cron' AND "__new_jobs"."schedule_cron" IS NOT NULL
       AND "__new_jobs"."schedule_tz" IS NOT NULL AND "__new_jobs"."schedule_interval_minutes" IS NULL AND "__new_jobs"."schedule_time" IS NULL))
);
--> statement-breakpoint
INSERT INTO `__new_jobs`("id", "name", "source_repository_id", "source_credential_id", "destination_repository_id", "destination_credential_id", "destination_ownership", "allow_public_destination", "schedule_kind", "schedule_interval_minutes", "schedule_time", "schedule_cron", "schedule_tz", "schedule_anchor_at", "next_run_at", "authorized_by", "authorization_note", "enabled", "archived_at", "created_at", "updated_at") SELECT "id", "name", "source_repository_id", "source_credential_id", "destination_repository_id", "destination_credential_id", "destination_ownership", "allow_public_destination", "schedule_kind", "schedule_interval_minutes", "schedule_time", "schedule_cron", "schedule_tz", "schedule_anchor_at", "next_run_at", "authorized_by", "authorization_note", "enabled", "archived_at", "created_at", "updated_at" FROM `jobs`;--> statement-breakpoint
DROP TABLE `jobs`;--> statement-breakpoint
ALTER TABLE `__new_jobs` RENAME TO `jobs`;--> statement-breakpoint
CREATE INDEX `jobs_due_idx` ON `jobs` (`next_run_at`) WHERE "jobs"."enabled" = 1 AND "jobs"."archived_at" IS NULL;--> statement-breakpoint
CREATE INDEX `jobs_source_repo_idx` ON `jobs` (`source_repository_id`);--> statement-breakpoint
CREATE INDEX `jobs_destination_repo_idx` ON `jobs` (`destination_repository_id`);--> statement-breakpoint
CREATE INDEX `jobs_source_cred_idx` ON `jobs` (`source_credential_id`);--> statement-breakpoint
CREATE INDEX `jobs_destination_cred_idx` ON `jobs` (`destination_credential_id`);