CREATE TABLE `agent_spend` (
	`id` text PRIMARY KEY NOT NULL,
	`agent_slug` text NOT NULL,
	`session_id` text NOT NULL,
	`ended_at` integer NOT NULL,
	`cost_usd` real NOT NULL,
	`session_cost_usd` real NOT NULL,
	FOREIGN KEY (`agent_slug`) REFERENCES `agents`(`slug`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `agent_spend_agent_slug_ended_at_idx` ON `agent_spend` (`agent_slug`,`ended_at`);--> statement-breakpoint
CREATE INDEX `agent_spend_session_id_ended_at_idx` ON `agent_spend` (`session_id`,`ended_at`);