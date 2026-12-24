CREATE TABLE `audit_log` (
	`id` integer PRIMARY KEY NOT NULL,
	`at` integer NOT NULL,
	`action` text NOT NULL,
	`target_type` text,
	`target_id` integer,
	`ip` text,
	`details_json` text,
	CONSTRAINT "audit_log_details_json" CHECK("audit_log"."details_json" IS NULL OR json_valid("audit_log"."details_json"))
);
--> statement-breakpoint
CREATE INDEX `audit_log_at_idx` ON `audit_log` (`at`);--> statement-breakpoint
CREATE TABLE `branch_mappings` (
	`id` integer PRIMARY KEY NOT NULL,
	`job_id` integer NOT NULL,
	`source_branch` text NOT NULL,
	`destination_branch` text NOT NULL,
	`position` integer NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`job_id`) REFERENCES `jobs`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "branch_mappings_src_safe" CHECK(length("branch_mappings"."source_branch") BETWEEN 1 AND 255 AND "branch_mappings"."source_branch" NOT GLOB '-*'),
	CONSTRAINT "branch_mappings_dst_safe" CHECK(length("branch_mappings"."destination_branch") BETWEEN 1 AND 255 AND "branch_mappings"."destination_branch" NOT GLOB '-*')
);
--> statement-breakpoint
CREATE UNIQUE INDEX `branch_mappings_job_source_uq` ON `branch_mappings` (`job_id`,`source_branch`);--> statement-breakpoint
CREATE UNIQUE INDEX `branch_mappings_job_destination_uq` ON `branch_mappings` (`job_id`,`destination_branch`);--> statement-breakpoint
CREATE TABLE `credentials` (
	`id` integer PRIMARY KEY NOT NULL,
	`public_id` text NOT NULL,
	`label` text NOT NULL,
	`provider` text DEFAULT 'github' NOT NULL,
	`github_login` text NOT NULL,
	`github_user_id` integer NOT NULL,
	`token_type` text NOT NULL,
	`token_ciphertext` text NOT NULL,
	`key_id` text NOT NULL,
	`token_last4` text NOT NULL,
	`scopes` text,
	`expires_at` integer,
	`last_validated_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT "credentials_provider" CHECK("credentials"."provider" IN ('github')),
	CONSTRAINT "credentials_token_type" CHECK("credentials"."token_type" IN ('fine-grained', 'classic', 'unknown')),
	CONSTRAINT "credentials_envelope" CHECK("credentials"."token_ciphertext" LIKE 'v1.%'),
	CONSTRAINT "credentials_last4" CHECK(length("credentials"."token_last4") = 4),
	CONSTRAINT "credentials_label_len" CHECK(length("credentials"."label") BETWEEN 1 AND 100)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `credentials_public_id_unique` ON `credentials` (`public_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `credentials_label_unique` ON `credentials` (`label`);--> statement-breakpoint
CREATE INDEX `credentials_expires_idx` ON `credentials` (`expires_at`);--> statement-breakpoint
CREATE TABLE `jobs` (
	`id` integer PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`source_repository_id` integer NOT NULL,
	`source_credential_id` integer NOT NULL,
	`destination_repository_id` integer NOT NULL,
	`destination_credential_id` integer NOT NULL,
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
	CONSTRAINT "jobs_name_len" CHECK(length("jobs"."name") BETWEEN 1 AND 100),
	CONSTRAINT "jobs_ownership" CHECK("jobs"."destination_ownership" IN ('owned', 'shared')),
	CONSTRAINT "jobs_authorized_by" CHECK(length(trim("jobs"."authorized_by")) > 0),
	CONSTRAINT "jobs_schedule_shape" CHECK(
    ("jobs"."schedule_kind" = 'interval' AND "jobs"."schedule_interval_minutes" >= 15
       AND "jobs"."schedule_time" IS NULL AND "jobs"."schedule_cron" IS NULL)
    OR ("jobs"."schedule_kind" = 'daily' AND "jobs"."schedule_time" GLOB '[0-2][0-9]:[0-5][0-9]'
       AND "jobs"."schedule_tz" IS NOT NULL AND "jobs"."schedule_interval_minutes" IS NULL AND "jobs"."schedule_cron" IS NULL)
    OR ("jobs"."schedule_kind" = 'cron' AND "jobs"."schedule_cron" IS NOT NULL
       AND "jobs"."schedule_tz" IS NOT NULL AND "jobs"."schedule_interval_minutes" IS NULL AND "jobs"."schedule_time" IS NULL))
);
--> statement-breakpoint
CREATE INDEX `jobs_due_idx` ON `jobs` (`next_run_at`) WHERE "jobs"."enabled" = 1 AND "jobs"."archived_at" IS NULL;--> statement-breakpoint
CREATE INDEX `jobs_source_repo_idx` ON `jobs` (`source_repository_id`);--> statement-breakpoint
CREATE INDEX `jobs_destination_repo_idx` ON `jobs` (`destination_repository_id`);--> statement-breakpoint
CREATE INDEX `jobs_source_cred_idx` ON `jobs` (`source_credential_id`);--> statement-breakpoint
CREATE INDEX `jobs_destination_cred_idx` ON `jobs` (`destination_credential_id`);--> statement-breakpoint
CREATE TABLE `login_attempts` (
	`id` integer PRIMARY KEY NOT NULL,
	`ip` text NOT NULL,
	`username` text,
	`success` integer NOT NULL,
	`attempted_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `login_attempts_ip_time_idx` ON `login_attempts` (`ip`,`attempted_at`);--> statement-breakpoint
CREATE TABLE `mirrors` (
	`id` integer PRIMARY KEY NOT NULL,
	`repository_id` integer NOT NULL,
	`path` text NOT NULL,
	`status` text DEFAULT 'ok' NOT NULL,
	`last_fetch_at` integer,
	`last_fsck_at` integer,
	`last_used_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`repository_id`) REFERENCES `repositories`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "mirrors_status" CHECK("mirrors"."status" IN ('ok', 'corrupt'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `mirrors_repository_id_unique` ON `mirrors` (`repository_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `mirrors_path_unique` ON `mirrors` (`path`);--> statement-breakpoint
CREATE TABLE `owner` (
	`id` integer PRIMARY KEY NOT NULL,
	`username` text NOT NULL,
	`password_hash` text NOT NULL,
	`password_changed_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT "owner_single_row" CHECK("owner"."id" = 1),
	CONSTRAINT "owner_username_len" CHECK(length("owner"."username") BETWEEN 1 AND 64)
);
--> statement-breakpoint
CREATE TABLE `repositories` (
	`id` integer PRIMARY KEY NOT NULL,
	`provider` text DEFAULT 'github' NOT NULL,
	`github_id` integer NOT NULL,
	`owner_login` text NOT NULL,
	`name` text NOT NULL,
	`owner_type` text NOT NULL,
	`visibility` text NOT NULL,
	`default_branch` text,
	`archived` integer DEFAULT false NOT NULL,
	`last_refreshed_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	CONSTRAINT "repositories_owner_type" CHECK("repositories"."owner_type" IN ('User', 'Organization')),
	CONSTRAINT "repositories_visibility" CHECK("repositories"."visibility" IN ('public', 'private', 'internal'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `repositories_provider_github_id_uq` ON `repositories` (`provider`,`github_id`);--> statement-breakpoint
CREATE TABLE `run_branch_results` (
	`id` integer PRIMARY KEY NOT NULL,
	`run_id` integer NOT NULL,
	`source_branch` text NOT NULL,
	`destination_branch` text NOT NULL,
	`action` text NOT NULL,
	`attention_reason` text,
	`src_tip` text,
	`old_dst_tip` text,
	`new_dst_tip` text,
	`commits_added` integer,
	`verified` integer DEFAULT false NOT NULL,
	`lfs_detected` integer DEFAULT false NOT NULL,
	`submodules_detected` integer DEFAULT false NOT NULL,
	`error_category` text,
	`error_message` text,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "rbr_action" CHECK("run_branch_results"."action" IN ('create', 'noop', 'fast-forward', 'needs-attention', 'error')),
	CONSTRAINT "rbr_attention_reason" CHECK(("run_branch_results"."action" = 'needs-attention') = ("run_branch_results"."attention_reason" IS NOT NULL)),
	CONSTRAINT "rbr_src_tip" CHECK("run_branch_results"."src_tip" IS NULL OR length("run_branch_results"."src_tip") IN (40, 64)),
	CONSTRAINT "rbr_old_dst_tip" CHECK("run_branch_results"."old_dst_tip" IS NULL OR length("run_branch_results"."old_dst_tip") IN (40, 64)),
	CONSTRAINT "rbr_new_dst_tip" CHECK("run_branch_results"."new_dst_tip" IS NULL OR length("run_branch_results"."new_dst_tip") IN (40, 64)),
	CONSTRAINT "rbr_commits_added" CHECK("run_branch_results"."commits_added" IS NULL OR "run_branch_results"."commits_added" >= 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `run_branch_results_run_dst_uq` ON `run_branch_results` (`run_id`,`destination_branch`);--> statement-breakpoint
CREATE TABLE `run_steps` (
	`id` integer PRIMARY KEY NOT NULL,
	`run_id` integer NOT NULL,
	`seq` integer NOT NULL,
	`at` integer NOT NULL,
	`level` text NOT NULL,
	`message` text NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "run_steps_level" CHECK("run_steps"."level" IN ('info', 'warn', 'error')),
	CONSTRAINT "run_steps_message_len" CHECK(length("run_steps"."message") <= 4000)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `run_steps_run_seq_uq` ON `run_steps` (`run_id`,`seq`);--> statement-breakpoint
CREATE TABLE `runs` (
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
	CONSTRAINT "runs_state" CHECK("runs"."state" IN ('queued', 'running', 'succeeded', 'succeeded_with_warnings', 'needs_attention', 'failed', 'retrying', 'interrupted', 'cancelled')),
	CONSTRAINT "runs_trigger" CHECK("runs"."trigger" IN ('scheduled', 'catch_up', 'manual', 'retry', 'recovery')),
	CONSTRAINT "runs_attempt_range" CHECK("runs"."attempt" BETWEEN 1 AND 10),
	CONSTRAINT "runs_attempt_link" CHECK("runs"."attempt" = 1 OR "runs"."previous_run_id" IS NOT NULL),
	CONSTRAINT "runs_queued_shape" CHECK("runs"."state" <> 'queued' OR ("runs"."started_at" IS NULL AND "runs"."finished_at" IS NULL)),
	CONSTRAINT "runs_running_shape" CHECK("runs"."state" <> 'running' OR ("runs"."started_at" IS NOT NULL AND "runs"."finished_at" IS NULL)),
	CONSTRAINT "runs_finished_shape" CHECK("runs"."state" IN ('queued', 'running', 'cancelled') OR "runs"."finished_at" IS NOT NULL)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `runs_one_active_per_job_uq` ON `runs` (`job_id`) WHERE "runs"."state" IN ('queued', 'running');--> statement-breakpoint
CREATE UNIQUE INDEX `runs_one_running_per_source_uq` ON `runs` (`source_repository_id`) WHERE "runs"."state" = 'running';--> statement-breakpoint
CREATE INDEX `runs_claimable_idx` ON `runs` (`not_before`,`id`) WHERE "runs"."state" = 'queued';--> statement-breakpoint
CREATE INDEX `runs_job_history_idx` ON `runs` (`job_id`,`queued_at`);--> statement-breakpoint
CREATE INDEX `runs_job_success_idx` ON `runs` (`job_id`,`finished_at`) WHERE "runs"."state" IN ('succeeded', 'succeeded_with_warnings');--> statement-breakpoint
CREATE INDEX `runs_finished_idx` ON `runs` (`finished_at`);--> statement-breakpoint
CREATE TABLE `sessions` (
	`id` integer PRIMARY KEY NOT NULL,
	`token_hash` text NOT NULL,
	`created_at` integer NOT NULL,
	`last_seen_at` integer NOT NULL,
	`idle_expires_at` integer NOT NULL,
	`absolute_expires_at` integer NOT NULL,
	`ip` text,
	`user_agent` text,
	CONSTRAINT "sessions_token_hash_len" CHECK(length("sessions"."token_hash") = 64)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sessions_token_hash_unique` ON `sessions` (`token_hash`);--> statement-breakpoint
CREATE INDEX `sessions_absolute_expires_idx` ON `sessions` (`absolute_expires_at`);--> statement-breakpoint
CREATE TABLE `settings` (
	`key` text PRIMARY KEY NOT NULL,
	`value_json` text NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT "settings_value_json" CHECK(json_valid("settings"."value_json"))
);
--> statement-breakpoint
CREATE TABLE `worker_heartbeats` (
	`worker_id` text PRIMARY KEY NOT NULL,
	`started_at` integer NOT NULL,
	`last_beat_at` integer NOT NULL,
	`version` text NOT NULL
);
