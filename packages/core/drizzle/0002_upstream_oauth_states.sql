CREATE TABLE `upstream_oauth_states` (
	`state_hash` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`adapter_id` text NOT NULL,
	`key_id` text NOT NULL,
	`encrypted_blob` text NOT NULL,
	`expires_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_upstream_oauth_states_user` ON `upstream_oauth_states` (`user_id`,`adapter_id`);