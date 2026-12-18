// The core's tables. A change here is followed by `npm run db:generate`, which writes the migration into drizzle/.
import { index, integer, pgTable, serial, text, timestamp } from 'drizzle-orm/pg-core';

/** The task queue: work a trigger enqueued, run by the agent loop one at a time. */
export const agentTasks = pgTable('agent_tasks', {
  id: serial('id').primaryKey(),
  kind: text('kind').notNull(),
  reference: text('reference').notNull(),
  status: text('status').notNull().default('pending'),
  /** What the task needs, as the module that enqueued it wrote it (usually JSON). */
  payload: text('payload'),
  errorMessage: text('error_message'),
  retryCount: integer('retry_count').notNull().default(0),
  progress: text('progress'),
  workspaceProvider: text('workspace_provider'),
  workspaceProjectId: text('workspace_project_id'),
  workspaceId: text('workspace_id'),
  workspacePath: text('workspace_path'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  startedAt: timestamp('started_at', { withTimezone: true }),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
}, (t) => [index('idx_tasks_status').on(t.status)]);

/** Every cloud consultation, allowed or refused. */
export const consultations = pgTable('consultations', {
  id: serial('id').primaryKey(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  source: text('source').notNull(),
  session: text('session'),
  status: text('status').notNull(),
  question: text('question').notNull(),
  reasons: text('reasons'),
  answer: text('answer'),
  model: text('model'),
});
