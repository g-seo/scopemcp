CREATE TABLE `session_cap_generations` (
	`session_id` text PRIMARY KEY NOT NULL,
	`generation` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `session_capabilities` (
	`session_id` text NOT NULL,
	`generation` integer NOT NULL,
	`ref_hash` text NOT NULL,
	PRIMARY KEY(`session_id`, `ref_hash`)
);
--> statement-breakpoint
CREATE TABLE `transport_sessions` (
	`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` text NOT NULL,
	`client_id` text NOT NULL,
	`transport_hash` text NOT NULL,
	`session_id` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_transport_sessions_key` ON `transport_sessions` (`user_id`,`client_id`,`transport_hash`);--> statement-breakpoint
CREATE INDEX `idx_transport_sessions_user_seq` ON `transport_sessions` (`user_id`,`seq`);