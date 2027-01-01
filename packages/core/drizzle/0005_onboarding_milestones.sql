CREATE TABLE `onboarding_milestones` (
	`user_id` text NOT NULL,
	`milestone` text NOT NULL,
	`client_id` text NOT NULL,
	`first_seen_at` integer NOT NULL,
	PRIMARY KEY(`user_id`, `milestone`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
