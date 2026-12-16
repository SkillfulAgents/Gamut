CREATE TABLE `session_thread_reads` (
	`agent_slug` text NOT NULL,
	`session_id` text NOT NULL,
	`discussion_id` text NOT NULL,
	`user_id` text NOT NULL,
	`through_position` integer NOT NULL,
	PRIMARY KEY(`agent_slug`, `session_id`, `discussion_id`, `user_id`),
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `session_thread_replies` (
	`position` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`id` text NOT NULL,
	`agent_slug` text NOT NULL,
	`session_id` text NOT NULL,
	`discussion_id` text NOT NULL,
	`user_id` text,
	`imported_author` text,
	`text` text NOT NULL,
	`invocation_status` text,
	`delivery_uuid` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `session_thread_replies_id_unique` ON `session_thread_replies` (`agent_slug`,`id`);--> statement-breakpoint
CREATE UNIQUE INDEX `session_thread_replies_delivery_uuid_unique` ON `session_thread_replies` (`agent_slug`,`delivery_uuid`);--> statement-breakpoint
CREATE INDEX `session_thread_replies_thread_idx` ON `session_thread_replies` (`agent_slug`,`session_id`,`discussion_id`,`position`,`user_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `session_threads` (
	`agent_slug` text NOT NULL,
	`session_id` text NOT NULL,
	`discussion_id` text NOT NULL,
	`anchor_message_uuid` text NOT NULL,
	`child_id` text,
	`llm_provider_id` text,
	`model` text,
	`effort` text,
	`speed` text,
	`tagged_user_ids` text DEFAULT '[]' NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`agent_slug`, `session_id`, `discussion_id`),
	FOREIGN KEY (`llm_provider_id`) REFERENCES `llm_connections`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `session_threads_child_idx` ON `session_threads` (`agent_slug`,`child_id`);--> statement-breakpoint
ALTER TABLE `notifications` ADD `thread_target` text;