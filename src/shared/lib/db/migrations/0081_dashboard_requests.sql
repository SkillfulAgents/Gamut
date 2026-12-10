CREATE TABLE `dashboard_requests` (
	`id` text PRIMARY KEY NOT NULL,
	`agent_slug` text NOT NULL,
	`dashboard_slug` text NOT NULL,
	`kind` text NOT NULL,
	`requester_user_id` text,
	`body` text DEFAULT '' NOT NULL,
	`anchor` text,
	`status` text NOT NULL,
	`decided_by_user_id` text,
	`decided_at` integer,
	`decline_reason` text,
	`session_id` text,
	`changed` text,
	`created_at` integer NOT NULL,
	`closed_at` integer
);
--> statement-breakpoint
CREATE INDEX `dashboard_requests_dashboard_idx` ON `dashboard_requests` (`agent_slug`,`dashboard_slug`,`closed_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `dashboard_requests_session_idx` ON `dashboard_requests` (`agent_slug`,`session_id`);--> statement-breakpoint
CREATE TABLE `dashboard_work_seen` (
	`user_id` text NOT NULL,
	`agent_slug` text NOT NULL,
	`dashboard_slug` text NOT NULL,
	`seen_through` integer NOT NULL,
	PRIMARY KEY(`agent_slug`, `dashboard_slug`, `user_id`)
);
--> statement-breakpoint
ALTER TABLE `notifications` ADD `dashboard_slug` text;--> statement-breakpoint
ALTER TABLE `notifications` ADD `dashboard_request_id` text;