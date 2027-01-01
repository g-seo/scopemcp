CREATE TABLE `setup_code_failures` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`failed_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `sign_in_states` (
	`state_hash` text PRIMARY KEY NOT NULL,
	`browser_hash` text NOT NULL,
	`key_id` text NOT NULL,
	`encrypted_blob` text NOT NULL,
	`expires_at` integer NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_sign_in_states_expires` ON `sign_in_states` (`expires_at`);
--> statement-breakpoint
-- Keep users in place so SQLite cannot cascade-delete its child rows.
ALTER TABLE `users` ADD COLUMN `email_nullable` text;
--> statement-breakpoint
UPDATE `users` SET `email_nullable` = `email`;
--> statement-breakpoint
DROP INDEX `users_email_unique`;
--> statement-breakpoint
ALTER TABLE `users` DROP COLUMN `email`;
--> statement-breakpoint
ALTER TABLE `users` RENAME COLUMN `email_nullable` TO `email`;
--> statement-breakpoint
CREATE UNIQUE INDEX `users_email_unique` ON `users` (`email`);
--> statement-breakpoint
ALTER TABLE `users` ADD COLUMN `password_hash_nullable` text;
--> statement-breakpoint
UPDATE `users` SET `password_hash_nullable` = `password_hash`;
--> statement-breakpoint
ALTER TABLE `users` DROP COLUMN `password_hash`;
--> statement-breakpoint
ALTER TABLE `users` RENAME COLUMN `password_hash_nullable` TO `password_hash`;
--> statement-breakpoint
ALTER TABLE `users` ADD COLUMN `notion_user_id_hash` text;
--> statement-breakpoint
CREATE UNIQUE INDEX `users_notion_user_id_hash_unique` ON `users` (`notion_user_id_hash`);
