-- Live progress of a running backup (display only). Column names in the CHECK are unqualified so
-- the statement is portable between MySQL and MariaDB.
ALTER TABLE `runs` ADD `progress_json` text;--> statement-breakpoint
ALTER TABLE `runs` ADD CONSTRAINT `runs_progress_json` CHECK (`progress_json` IS NULL OR JSON_VALID(`progress_json`));
