CREATE TABLE "agent_tasks" (
	"id" serial PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"reference" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"payload" text,
	"error_message" text,
	"retry_count" integer DEFAULT 0 NOT NULL,
	"progress" text,
	"workspace_provider" text,
	"workspace_project_id" text,
	"workspace_id" text,
	"workspace_path" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "consultations" (
	"id" serial PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"source" text NOT NULL,
	"session" text,
	"status" text NOT NULL,
	"question" text NOT NULL,
	"reasons" text,
	"answer" text,
	"model" text
);
--> statement-breakpoint
CREATE INDEX "idx_tasks_status" ON "agent_tasks" USING btree ("status");