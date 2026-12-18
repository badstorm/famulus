ALTER TABLE `owner_requests` ADD `key` text;--> statement-breakpoint
ALTER TABLE `runs` ADD `requester` text;--> statement-breakpoint
ALTER TABLE `runs` ADD `principal` text DEFAULT 'owner' NOT NULL;--> statement-breakpoint
ALTER TABLE `runs` ADD `answer_file` text;