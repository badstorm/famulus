// The core's tables. A change here is followed by `npm run db:generate <name>`, which writes the migration into drizzle/.
import { index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';

// Milliseconds since the epoch, read back as a Date.
const time = (name: string) => integer(name, { mode: 'timestamp_ms' });
const now = () => new Date();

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

/** The folder for one subject (a customer, a chat, an order): its files, history and notes. */
export const workspaces = sqliteTable('workspaces', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  /** Chosen by the module, e.g. `email:<address>`. */
  key: text('key').notNull().unique(),
  name: text('name').notNull(),
  path: text('path').notNull(),
  createdAt: time('created_at').notNull().$defaultFn(now),
  lastRunAt: time('last_run_at'),
});

/** Runs that follow each other (an email thread, a chat), in one workspace. */
export const conversations = sqliteTable('conversations', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  workspaceId: integer('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  /** Chosen by the module, e.g. the Message-ID that started an email thread. */
  key: text('key').notNull(),
  title: text('title'),
  summary: text('summary'),
  /** The harness session of the last run, for runs that continue it. */
  harnessRef: text('harness_ref'),
  createdAt: time('created_at').notNull().$defaultFn(now),
  updatedAt: time('updated_at').notNull().$defaultFn(now),
}, (t) => [uniqueIndex('idx_conversations_key').on(t.workspaceId, t.key)]);

/** One piece of work: a prompt, run by the core through the agent harness. */
export const runs = sqliteTable('runs', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  workspaceId: integer('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  conversationId: integer('conversation_id').references(() => conversations.id, { onDelete: 'set null' }),
  /** The module that requested it, and its own reference (an email UID, a chat message). */
  origin: text('origin').notNull(),
  ref: text('ref'),
  prompt: text('prompt').notNull(),
  /** What arrived, in a few words (e.g. "Email from Rossi: order 42"), for history.md and searches. */
  title: text('title'),
  /** Where the run's files are, relative to the workspace (e.g. the email's folder). */
  files: text('files'),
  /** Whether the workspace memory applies: history.md, NOTES.md, the conversation's context. */
  memory: integer('memory', { mode: 'boolean' }).notNull().default(true),
  /** Images passed with the prompt, as JSON. */
  attachments: text('attachments'),
  /** Continue the conversation's harness session instead of starting one. */
  continueSession: integer('continue_session', { mode: 'boolean' }).notNull().default(false),
  /** Overrides the instance's thinking level for this run's session (null = the `ai` setting). */
  thinkingLevel: text('thinking_level'),
  /** A harness session to continue (the run an owner's answer resumes after a restart). */
  resume: text('resume'),
  parentRunId: integer('parent_run_id'),
  /** Who asked for the work: owner, email:<address>, device:<id>... */
  requester: text('requester'),
  /** On whose behalf the agent works: the owner on a personal instance. */
  principal: text('principal').notNull().default('owner'),
  /** The file, relative to the workspace, that holds the real answer (an email's reply): for history.md and the summary. */
  answerFile: text('answer_file'),
  /** queued, running, waiting_owner, done, error, interrupted. */
  status: text('status').notNull().default('queued'),
  answer: text('answer'),
  error: text('error'),
  harnessRef: text('harness_ref'),
  escalated: integer('escalated', { mode: 'boolean' }).notNull().default(false),
  createdAt: time('created_at').notNull().$defaultFn(now),
  startedAt: time('started_at'),
  finishedAt: time('finished_at'),
  /** When the origin's onFinished handler got it. */
  notifiedAt: time('notified_at'),
}, (t) => [
  index('idx_runs_status').on(t.status),
  index('idx_runs_origin').on(t.origin, t.notifiedAt),
  index('idx_runs_conversation').on(t.conversationId),
]);

/** What happened in a run: prompt, assistant messages, tool calls, requests, errors. */
export const runEvents = sqliteTable('run_events', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  runId: integer('run_id').notNull().references(() => runs.id, { onDelete: 'cascade' }),
  at: time('at').notNull().$defaultFn(now),
  type: text('type').notNull(),
  /** JSON. */
  data: text('data'),
}, (t) => [index('idx_run_events_run').on(t.runId)]);

/** A question the agent asks the owner during a run (approvals later). */
export const ownerRequests = sqliteTable('owner_requests', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  runId: integer('run_id').notNull().references(() => runs.id, { onDelete: 'cascade' }),
  /** question (ask_owner) or approval (ctx.owner.approve). */
  kind: text('kind').notNull().default('question'),
  /** An approval's key in its run, so that asking again (after a restart) finds the same request. */
  key: text('key'),
  /** open, answered, skipped, expired, cancelled. */
  status: text('status').notNull().default('open'),
  /** The agent's words before the questions. */
  message: text('message'),
  /** JSON: [{ id, question, detail, options: [{ value, label, detail }], multiple }]. */
  questions: text('questions').notNull(),
  /** JSON: [{ id, values, text }]. */
  answers: text('answers'),
  createdAt: time('created_at').notNull().$defaultFn(now),
  expiresAt: time('expires_at'),
  answeredAt: time('answered_at'),
}, (t) => [index('idx_owner_requests_status').on(t.status)]);

/** An update for the owner, from a module or the agent, saved so every client can show it. */
export const notifications = sqliteTable('notifications', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  createdAt: time('created_at').notNull().$defaultFn(now),
  text: text('text').notNull(),
  /** Who sent it: a module's name, or "agent" for notify_owner. */
  source: text('source').notNull(),
  /** The run it comes from, when there is one. */
  runId: integer('run_id').references(() => runs.id, { onDelete: 'set null' }),
  readAt: time('read_at'),
}, (t) => [index('idx_notifications_unread').on(t.readAt)]);

/** A client's access to the API (#20): one per device, only the token's hash is kept. */
export const apiTokens = sqliteTable('api_tokens', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  device: text('device').notNull(),
  /** SHA-256 of the token, hex. */
  hash: text('hash').notNull().unique(),
  createdAt: time('created_at').notNull().$defaultFn(now),
  lastUsedAt: time('last_used_at'),
  revokedAt: time('revoked_at'),
});
