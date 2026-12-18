CREATE TABLE `agent_tasks` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`kind` text NOT NULL,
	`reference` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`payload` text,
	`error_message` text,
	`retry_count` integer DEFAULT 0 NOT NULL,
	`progress` text,
	`workspace_provider` text,
	`workspace_project_id` text,
	`workspace_id` text,
	`workspace_path` text,
	`created_at` integer NOT NULL,
	`started_at` integer,
	`finished_at` integer
);
--> statement-breakpoint
CREATE INDEX `idx_tasks_status` ON `agent_tasks` (`status`);--> statement-breakpoint
CREATE TABLE `consultations` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`created_at` integer NOT NULL,
	`source` text NOT NULL,
	`session` text,
	`status` text NOT NULL,
	`question` text NOT NULL,
	`reasons` text,
	`answer` text,
	`model` text
);
