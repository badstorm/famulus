import { Pool } from 'pg';
import { and, desc, eq, inArray, lt, sql } from 'drizzle-orm';
import { acquirePool, describeDb, releasePool } from '../db/pool';
import { affected, Db, drizzleFor } from '../db/drizzle';
import { agentTasks, consultations } from '../db/schema';
import { CORE_MIGRATIONS, runMigrations } from '../db/migrate';
import { BaseModule, TaskRegistry } from '../types/module';
import { logger } from '../utils/logger';
import { ACTIVITY_REGISTRY, KIND_LLM, STATUS_DONE, STATUS_ERROR } from '../activity';
import { WorkspaceRef } from '../types/workspace';

/** What a trigger enqueues besides kind and reference. */
export interface EnqueueOptions {
  /** What the task needs, as the module's task reads it back (usually JSON). */
  payload?: string;
  workspace?: WorkspaceRef;
}

// Tables of a 0.1 database, created before migrations existed.
const LEGACY_TABLES = ['agent_tasks', 'consultations', 'processing_log'];
const LEGACY_SCHEMA = 'legacy_v01';

export class ProcessingStats {
  constructor(
    public total: number = 0,
    public pending: number = 0,
    public processing: number = 0,
    public completed: number = 0,
    public failed: number = 0
  ) {}

  toString(): string {
    return `Tasks: total=${this.total}, pending=${this.pending}, running=${this.processing}, done=${this.completed}, error=${this.failed}`;
  }
}

export class DatabaseModule extends BaseModule {
  name = 'database';
  description = 'Task queue, activity log and Web UI users (PostgreSQL, or embedded PGlite)';
  // Always loaded: without processing.db_host the data goes to the embedded database.
  requiredConfig: string[] = [];

  private pool: Pool = null as any;
  /** The Drizzle instance on the core's pool; modules get it as ctx.db. */
  db: Db = null as any;
  MAX_RETRIES = 5;
  PROCESSING_TIMEOUT_MINUTES = 10;
  TASK_MAX_RETRIES = 5;
  ACTIVITY_ROW_CAP = 5000;

  /** Migrations folders of the other modules, by module name: applied at setup, before those modules start. */
  moduleMigrations = new Map<string, string>();

  async setup(config: any): Promise<void> {
    const pconf = config.processing;
    logger.info(`Connecting to ${describeDb(pconf)}`);
    this.pool = await acquirePool(pconf, 20);
    const { db, migrate } = await drizzleFor(this.pool);
    this.db = db;

    // Awaited: the first tick must not run before the tables exist.
    await this.setAsideLegacyTables();
    await runMigrations(this.db, migrate, CORE_MIGRATIONS, 'core');
    for (const [owner, folder] of this.moduleMigrations) {
      await runMigrations(this.db, migrate, folder, owner);
      logger.info(`Database: migrations of [${owner}] applied`);
    }
    await this.recoverOrphanedRuns();
    ACTIVITY_REGISTRY.setDb(this);
    logger.info('Database ready');
  }

  // A 0.1 database has the core's tables but no migrations table: its tables move to a schema of their own, untouched.
  private async setAsideLegacyTables(): Promise<void> {
    const migrated = await this.db.execute(sql`SELECT to_regclass('public.__migrations_core') AS t`);
    if ((migrated as any).rows[0]?.t) return;
    const found: string[] = [];
    for (const table of LEGACY_TABLES) {
      const r = await this.db.execute(sql`SELECT to_regclass(${'public.' + table}) AS t`);
      if ((r as any).rows[0]?.t) found.push(table);
    }
    if (!found.length) return;
    await this.db.execute(sql.raw(`CREATE SCHEMA IF NOT EXISTS ${LEGACY_SCHEMA}`));
    for (const table of found) await this.db.execute(sql.raw(`ALTER TABLE public.${table} SET SCHEMA ${LEGACY_SCHEMA}`));
    logger.warning(`Database: tables of a Famulus 0.1 database moved to schema ${LEGACY_SCHEMA} (${found.join(', ')}); the agent starts with an empty queue`);
  }

  // At start no 'running' task can really be running: a previous process died halfway.
  private async recoverOrphanedRuns(): Promise<void> {
    const res = await this.db.update(agentTasks)
      .set({ status: 'error', errorMessage: 'interrupted by a restart', finishedAt: sql`NOW()` })
      .where(eq(agentTasks.status, 'running'));
    if (affected(res)) logger.warning(`Database: ${affected(res)} task(s) left running by a previous process marked as failed`);
  }

  teardown(): void {
    releasePool(this.pool).catch((err) => logger.warning(`Database: close failed: ${err}`));
    this.pool = null as any;
    this.db = null as any;
  }

  async enqueueTask(kind: string, reference: string, opts: EnqueueOptions = {}): Promise<number> {
    const ws = opts.workspace;
    const [row] = await this.db.insert(agentTasks).values({
      kind,
      reference,
      payload: opts.payload ?? null,
      workspaceProvider: ws?.provider ?? null,
      workspaceProjectId: ws?.projectId == null ? null : String(ws.projectId),
      workspaceId: ws?.workspaceId == null ? null : String(ws.workspaceId),
      workspacePath: ws?.path ?? null,
    }).returning({ id: agentTasks.id });
    return row.id;
  }

  /** Marks one task as running (see ActivityRegistry.startRunning). */
  async dequeueTaskById(taskId: number): Promise<void> {
    await this.db.update(agentTasks).set({ status: 'running', startedAt: sql`NOW()` }).where(eq(agentTasks.id, taskId));
  }

  async dequeueTask(): Promise<Record<string, any> | null> {
    await this.db.update(agentTasks)
      .set({ status: 'error', errorMessage: 'timeout: stuck in running', finishedAt: sql`NOW()` })
      .where(and(eq(agentTasks.status, 'running'), lt(agentTasks.startedAt, sql`NOW() - INTERVAL '30 minutes'`)));

    const next = this.db.select({ id: agentTasks.id }).from(agentTasks)
      .where(eq(agentTasks.status, 'pending')).orderBy(agentTasks.id).limit(1);
    const [row] = await this.db.update(agentTasks)
      .set({ status: 'running', startedAt: sql`NOW()` })
      .where(eq(agentTasks.id, sql`(${next})`))
      .returning();
    if (!row) return null;
    return {
      id: row.id,
      kind: row.kind,
      reference: row.reference,
      payload: row.payload,
      workspace: row.workspacePath ? {
        provider: row.workspaceProvider || undefined,
        projectId: row.workspaceProjectId,
        workspaceId: row.workspaceId,
        path: row.workspacePath,
      } : undefined,
    };
  }

  async setTaskWorkspace(taskId: number, workspace: WorkspaceRef): Promise<void> {
    await this.db.update(agentTasks).set({
      workspaceProvider: workspace.provider ?? null,
      workspaceProjectId: workspace.projectId == null ? null : String(workspace.projectId),
      workspaceId: workspace.workspaceId == null ? null : String(workspace.workspaceId),
      workspacePath: workspace.path,
    }).where(eq(agentTasks.id, taskId));
  }

  async finishTask(taskId: number, status: string, error?: string): Promise<void> {
    await this.db.update(agentTasks).set(status === 'error'
      ? { status, errorMessage: error ?? null, retryCount: sql`${agentTasks.retryCount} + 1`, finishedAt: sql`NOW()` }
      : { status, errorMessage: null, finishedAt: sql`NOW()` },
    ).where(eq(agentTasks.id, taskId));
  }

  async requeueFailedTasks(): Promise<number> {
    const res = await this.db.update(agentTasks).set({ status: 'pending', startedAt: null, finishedAt: null })
      .where(and(eq(agentTasks.status, 'error'), lt(agentTasks.retryCount, this.TASK_MAX_RETRIES)));
    return affected(res);
  }

  async pauseTask(taskId: number): Promise<boolean> {
    const res = await this.db.update(agentTasks).set({ status: 'paused' })
      .where(and(eq(agentTasks.id, taskId), inArray(agentTasks.status, ['pending', 'running'])));
    return affected(res) > 0;
  }

  async resumeTask(taskId: number): Promise<boolean> {
    const res = await this.db.update(agentTasks).set({ status: 'pending', startedAt: null, finishedAt: null, errorMessage: null })
      .where(and(eq(agentTasks.id, taskId), eq(agentTasks.status, 'paused')));
    return affected(res) > 0;
  }

  async isTaskPaused(taskId: number): Promise<boolean> {
    const [row] = await this.db.select({ status: agentTasks.status }).from(agentTasks).where(eq(agentTasks.id, taskId));
    return row?.status === 'paused';
  }

  async retryTask(taskId: number): Promise<boolean> {
    const res = await this.db.update(agentTasks)
      .set({ status: 'pending', startedAt: null, finishedAt: null, errorMessage: null, retryCount: 0 })
      .where(and(eq(agentTasks.id, taskId), eq(agentTasks.status, 'error')));
    return affected(res) > 0;
  }

  async requeueTask(taskId: number): Promise<void> {
    await this.db.update(agentTasks).set({ status: 'pending', startedAt: null, finishedAt: null, errorMessage: null })
      .where(eq(agentTasks.id, taskId));
  }

  async loadRecentTasks(limit?: number): Promise<Record<string, any>[]> {
    return this.db.select({
      id: agentTasks.id,
      kind: agentTasks.kind,
      reference: agentTasks.reference,
      status: agentTasks.status,
      startedAt: agentTasks.startedAt,
      finishedAt: agentTasks.finishedAt,
      progress: agentTasks.progress,
      payload: agentTasks.payload,
    }).from(agentTasks)
      .orderBy(desc(sql`COALESCE(${agentTasks.startedAt}, ${agentTasks.createdAt})`))
      .limit(limit || this.ACTIVITY_ROW_CAP);
  }

  async hasRunningTasks(): Promise<boolean> {
    const rows = await this.db.select({ id: agentTasks.id }).from(agentTasks).where(eq(agentTasks.status, 'running')).limit(1);
    return rows.length > 0;
  }

  async setTaskProgress(taskId: number, progress: string): Promise<void> {
    await this.db.update(agentTasks).set({ progress }).where(eq(agentTasks.id, taskId));
  }

  // Task queue counters (pending / running / done / error).
  async getStats(): Promise<ProcessingStats> {
    const rows = await this.db.select({ status: agentTasks.status, n: sql<number>`COUNT(*)::int` })
      .from(agentTasks).groupBy(agentTasks.status);
    const counts: Record<string, number> = {};
    for (const row of rows) counts[row.status] = row.n;
    const total = Object.values(counts).reduce((sum, c) => sum + c, 0);
    return new ProcessingStats(total, counts['pending'] || 0, counts['running'] || 0, counts['done'] || 0, counts['error'] || 0);
  }

  // Deletes finished tasks older than `days`.
  async cleanupOldRecords(days: number): Promise<number> {
    const res = await this.db.delete(agentTasks).where(and(
      inArray(agentTasks.status, ['done', 'error']),
      lt(agentTasks.finishedAt, sql`NOW() - (${days} * INTERVAL '1 day')`),
    ));
    return affected(res);
  }

  /** A cloud consultation, for the log of consultations. */
  async recordConsultation(row: typeof consultations.$inferInsert): Promise<void> {
    await this.db.insert(consultations).values(row);
  }

  async recentConsultations(limit = 50): Promise<(typeof consultations.$inferSelect)[]> {
    return this.db.select().from(consultations).orderBy(desc(consultations.id)).limit(limit);
  }
}

export const MODULE = new DatabaseModule();
