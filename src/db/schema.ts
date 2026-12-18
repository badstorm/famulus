// The core's tables. A change here is followed by `npm run db:generate <name>`, which writes the migration into drizzle/.
import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

// Milliseconds since the epoch, read back as a Date.
const time = (name: string) => integer(name, { mode: 'timestamp_ms' });
const now = () => new Date();

/** The task queue: work a trigger enqueued, run by the agent loop one at a time. */
export const agentTasks = sqliteTable('agent_tasks', {
  id: integer('id').primaryKey({ autoIncrement: true }),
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
  createdAt: time('created_at').notNull().$defaultFn(now),
  startedAt: time('started_at'),
  finishedAt: time('finished_at'),
}, (t) => [index('idx_tasks_status').on(t.status)]);

/** Every cloud consultation, allowed or refused. */
export const consultations = sqliteTable('consultations', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  createdAt: time('created_at').notNull().$defaultFn(now),
  source: text('source').notNull(),
  session: text('session'),
  status: text('status').notNull(),
  question: text('question').notNull(),
  reasons: text('reasons'),
  answer: text('answer'),
  model: text('model'),
});
