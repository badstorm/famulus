import * as fs from 'fs';
import * as path from 'path';
import { and, desc, eq, inArray, lt, lte, sql } from 'drizzle-orm';
import { affected, Db, dbFile, openDb } from '../db/sqlite';
import { agentTasks, consultations } from '../db/schema';
import { CORE_MIGRATIONS, runMigrations } from '../db/migrate';
import { BaseModule } from '../types/module';
import { logger } from '../utils/logger';
import { dataDir } from '../utils/data-path';
import { ACTIVITY_REGISTRY } from '../activity';
import { WorkspaceRef } from '../types/workspace';

/** What a trigger enqueues besides kind and reference. */
export interface EnqueueOptions {
  /** What the task needs, as the module's task reads it back (usually JSON). */
  payload?: string;
  workspace?: WorkspaceRef;
}

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);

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
  description = 'Task queue and activity log, in the SQLite database of the data directory';
  // Always loaded: every agent has its database.
  requiredConfig: string[] = [];

  private close: (() => void) | null = null;
  /** Drizzle on the agent's database; modules get it as ctx.db. */
  db: Db = null as any;
  MAX_RETRIES = 5;
  PROCESSING_TIMEOUT_MINUTES = 10;
  TASK_MAX_RETRIES = 5;
  ACTIVITY_ROW_CAP = 5000;

  /** Migrations folders of the other modules, by module name: applied at setup, before those modules start. */
  moduleMigrations = new Map<string, string>();

  async setup(): Promise<void> {
    const file = dbFile();
    const opened = openDb(file);
    this.db = opened.db;
    this.close = opened.close;
    logger.info(`Database: ${file}`);
    const legacy = path.join(dataDir(), 'db');
    if (fs.existsSync(path.join(legacy, 'PG_VERSION'))) {
      logger.warning(`Database: ${legacy} holds a Famulus 0.1 database (PGlite); it is not read, the agent starts with an empty queue`);
    }

    // Before anything reads the database: the first tick must not run before the tables exist.
    runMigrations(this.db, CORE_MIGRATIONS, 'core');
    for (const [owner, folder] of this.moduleMigrations) {
      runMigrations(this.db, folder, owner);
      logger.info(`Database: migrations of [${owner}] applied`);
    }
    await this.recoverOrphanedRuns();
    ACTIVITY_REGISTRY.setDb(this);
    logger.info('Database ready');
  }

  // At start no 'running' task can really be running: a previous process died halfway.
  private async recoverOrphanedRuns(): Promise<void> {
    const res = await this.db.update(agentTasks)
      .set({ status: 'error', errorMessage: 'interrupted by a restart', finishedAt: new Date() })
      .where(eq(agentTasks.status, 'running'));
    if (affected(res)) logger.warning(`Database: ${affected(res)} task(s) left running by a previous process marked as failed`);
  }

  teardown(): void {
    try {
      this.close?.();
    } catch (err) {
      logger.warning(`Database: close failed: ${err}`);
    }
    this.close = null;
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
    await this.db.update(agentTasks).set({ status: 'running', startedAt: new Date() }).where(eq(agentTasks.id, taskId));
  }

  async dequeueTask(): Promise<Record<string, any> | null> {
    await this.db.update(agentTasks)
      .set({ status: 'error', errorMessage: 'timeout: stuck in running', finishedAt: new Date() })
      .where(and(eq(agentTasks.status, 'running'), lt(agentTasks.startedAt, minutesAgo(30))));

    const next = this.db.select({ id: agentTasks.id }).from(agentTasks)
      .where(eq(agentTasks.status, 'pending')).orderBy(agentTasks.id).limit(1);
    const [row] = await this.db.update(agentTasks)
      .set({ status: 'running', startedAt: new Date() })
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
      ? { status, errorMessage: error ?? null, retryCount: sql`${agentTasks.retryCount} + 1`, finishedAt: new Date() }
      : { status, errorMessage: null, finishedAt: new Date() },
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
    const rows = await this.db.select({ status: agentTasks.status, n: sql<number>`COUNT(*)` })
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
      lte(agentTasks.finishedAt, minutesAgo(days * 24 * 60)),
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
