CREATE TABLE `instance_settings` (
	`id` integer PRIMARY KEY NOT NULL,
	`public_origin` text NOT NULL,
	`pinned_at` integer NOT NULL,
	CONSTRAINT "instance_settings_singleton" CHECK("instance_settings"."id" = 1)
);
