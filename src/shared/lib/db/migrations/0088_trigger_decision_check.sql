CREATE TABLE `webhook_trigger_skips` (
	`id` text PRIMARY KEY NOT NULL,
	`trigger_id` text NOT NULL,
	`skipped_at` integer NOT NULL,
	`events` text NOT NULL,
	FOREIGN KEY (`trigger_id`) REFERENCES `webhook_triggers`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `webhook_trigger_skips_trigger_skipped_at_idx` ON `webhook_trigger_skips` (`trigger_id`,`skipped_at`);--> statement-breakpoint
ALTER TABLE `webhook_triggers` ADD `decision_check` integer DEFAULT true NOT NULL;