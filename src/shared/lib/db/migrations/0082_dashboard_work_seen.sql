CREATE TABLE `dashboard_work_seen` (
	`user_id` text NOT NULL,
	`agent_slug` text NOT NULL,
	`dashboard_slug` text NOT NULL,
	`seen_through` integer NOT NULL,
	PRIMARY KEY(`agent_slug`, `dashboard_slug`, `user_id`)
);
