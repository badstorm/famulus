import { Pool } from 'pg';
import { acquirePool, describeDb, releasePool } from '../db/pool';
import { BaseModule, TaskRegistry } from '../types/module';
import { logger } from '../utils/logger';
import { ACTIVITY_REGISTRY, KIND_LLM, STATUS_DONE, STATUS_ERROR } from '../activity';
import { WorkspaceRef } from '../types/workspace';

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
  
  private pool: Pool;
  MAX_RETRIES = 5;
  PROCESSING_TIMEOUT_MINUTES = 10;
  TASK_MAX_RETRIES = 5;
  ACTIVITY_ROW_CAP = 5000;

  constructor() {
    super();
    this.pool = null as any;
  }

  async setup(config: any): Promise<void> {
    const pconf = config.processing;
    logger.info(`Connecting to ${describeDb(pconf)}`);
    this.pool = await acquirePool(pconf, 20);

    // ATTENZIONE: deve essere atteso, altrimenti il primo tick parte prima che le tabelle esistano e l'agente crasha a freddo.
    await this.createTables();
    await this.recoverOrphanedRuns();
    ACTIVITY_REGISTRY.setDb(this);
    logger.info('Database ready');
  }

  // At start no 'running' task can really be running: a previous process died halfway.
  private async recoverOrphanedRuns(): Promise<void> {
    const tasks = await this.query(
      `UPDATE agent_tasks SET status='error', error_message='interrotto da un riavvio precedente', finished_at=NOW() WHERE status='running'`,
    );
    if (tasks.rowCount) logger.warning(`Database: ${tasks.rowCount} task 'running' orfani segnati come falliti dopo il riavvio`);
  }

  teardown(): void {
    releasePool(this.pool).catch((err) => logger.warning(`Database: close failed: ${err}`));
    this.pool = null as any;
  }

  private async query(sql: string, params: any[] = []): Promise<any> {
    const client = await this.pool.connect();
    try {
      return await client.query(sql, params);
    } finally {
      client.release();
    }
  }

  /** Esegui una query SQL arbitraria (placeholder Postgres $1, $2, ...), esposto per i moduli fork che gestiscono le proprie tabelle. */
  async queryRaw(sql: string, params: any[] = []): Promise<any> {
    return this.query(sql, params);
  }

  /** Migrazione DDL/DML idempotente per moduli fork. */
  async migrate(sql: string, params: any[] = []): Promise<any> {
    return this.query(sql, params);
  }

  private async createTables(): Promise<void> {
    const sql = `
      CREATE TABLE IF NOT EXISTS processing_log (
        id SERIAL PRIMARY KEY,
        timestamp TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        level TEXT NOT NULL,
        message TEXT NOT NULL,
        details TEXT
      );
      
      
      CREATE TABLE IF NOT EXISTS agent_tasks (
        id SERIAL PRIMARY KEY,
        kind TEXT NOT NULL,
        reference TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        email_uid INTEGER,
        flow_id INTEGER,
        payload TEXT,
        error_message TEXT,
        retry_count INTEGER NOT NULL DEFAULT 0,
        progress TEXT,
        workspace_provider TEXT,
        workspace_project_id TEXT,
        workspace_id TEXT,
        workspace_path TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        started_at TIMESTAMPTZ,
        finished_at TIMESTAMPTZ
      );
      
      CREATE INDEX IF NOT EXISTS idx_tasks_status ON agent_tasks(status);
    `;
    
    await this.query(sql);
    await this.query(`
      ALTER TABLE agent_tasks ADD COLUMN IF NOT EXISTS workspace_provider TEXT;
      ALTER TABLE agent_tasks ADD COLUMN IF NOT EXISTS workspace_project_id TEXT;
      ALTER TABLE agent_tasks ADD COLUMN IF NOT EXISTS workspace_id TEXT;
      ALTER TABLE agent_tasks ADD COLUMN IF NOT EXISTS workspace_path TEXT;
    `);
    logger.info('Database tables created/verified');
  }

  async enqueueTask(
    kind: string, 
    reference: string, 
    emailUid?: number, 
    flowId?: number, 
    payload?: string,
    workspace?: WorkspaceRef
  ): Promise<number> {
    const result = await this.query(`
      INSERT INTO agent_tasks
        (kind, reference, email_uid, flow_id, payload, workspace_provider,
         workspace_project_id, workspace_id, workspace_path)
      VALUES ($1, $2, $3::int, $4::int, $5::text, $6, $7, $8, $9)
      RETURNING id
    `, [
      kind, reference, emailUid, flowId, payload,
      workspace?.provider ?? null,
      workspace?.projectId == null ? null : String(workspace.projectId),
      workspace?.workspaceId == null ? null : String(workspace.workspaceId),
      workspace?.path ?? null,
    ]);
    return result.rows[0].id;
  }

  async dequeueTaskById(taskId: number): Promise<void> {
    // Marca un task specifico come running (vedi ActivityRegistry.startRunning)
    await this.query(`
      UPDATE agent_tasks
      SET status='running', started_at=NOW()
      WHERE id=$1
    `, [taskId]);
  }

  async dequeueTask(): Promise<Record<string, any> | null> {
    // Aggiorna task bloccati in running
    await this.query(`
      UPDATE agent_tasks 
      SET status='error', error_message='timeout: bloccato in running', finished_at=NOW()
      WHERE status='running' AND started_at < NOW() - INTERVAL '30 minutes'
    `);
    
    const result = await this.query(`
      UPDATE agent_tasks 
      SET status='running', started_at=NOW()
      WHERE id = (
        SELECT id FROM agent_tasks 
        WHERE status='pending' 
        ORDER BY id LIMIT 1
      )
      RETURNING id, kind, reference, email_uid, flow_id, payload,
        workspace_provider, workspace_project_id, workspace_id, workspace_path
    `);
    
    if (result.rows.length === 0) return null;
    
    const row = result.rows[0];
    return {
      id: row.id,
      kind: row.kind,
      reference: row.reference,
      emailUid: row.email_uid,
      flowId: row.flow_id,
      payload: row.payload,
      workspace: row.workspace_path ? {
        provider: row.workspace_provider || undefined,
        projectId: row.workspace_project_id,
        workspaceId: row.workspace_id,
        path: row.workspace_path,
      } : undefined,
    };
  }

  async setTaskWorkspace(taskId: number, workspace: WorkspaceRef): Promise<void> {
    await this.query(`
      UPDATE agent_tasks SET workspace_provider=$1, workspace_project_id=$2,
        workspace_id=$3, workspace_path=$4 WHERE id=$5
    `, [
      workspace.provider ?? null,
      workspace.projectId == null ? null : String(workspace.projectId),
      workspace.workspaceId == null ? null : String(workspace.workspaceId),
      workspace.path,
      taskId,
    ]);
  }

  async finishTask(taskId: number, status: string, error?: string): Promise<void> {
    if (status === 'error') {
      await this.query(`
        UPDATE agent_tasks 
        SET status=$1, error_message=$2, retry_count=retry_count+1, finished_at=NOW()
        WHERE id=$3
      `, [status, error, taskId]);
    } else {
      await this.query(`
        UPDATE agent_tasks 
        SET status=$1, error_message=NULL, finished_at=NOW()
        WHERE id=$2
      `, [status, taskId]);
    }
  }

  async requeueFailedTasks(): Promise<number> {
    const result = await this.query(`
      UPDATE agent_tasks 
      SET status='pending', started_at=NULL, finished_at=NULL
      WHERE status='error' AND retry_count < $1
    `, [this.TASK_MAX_RETRIES]);
    return result.rowCount;
  }

  async pauseTask(taskId: number): Promise<boolean> {
    const result = await this.query(`
      UPDATE agent_tasks 
      SET status='paused' 
      WHERE id=$1 AND status IN ('pending','running')
    `, [taskId]);
    return result.rowCount > 0;
  }

  async resumeTask(taskId: number): Promise<boolean> {
    const result = await this.query(`
      UPDATE agent_tasks 
      SET status='pending', started_at=NULL, finished_at=NULL, error_message=NULL
      WHERE id=$1 AND status='paused'
    `, [taskId]);
    return result.rowCount > 0;
  }

  async isTaskPaused(taskId: number): Promise<boolean> {
    const result = await this.query(
      `SELECT status FROM agent_tasks WHERE id=$1`,
      [taskId]
    );
    return result.rows.length > 0 && result.rows[0].status === 'paused';
  }

  async retryTask(taskId: number): Promise<boolean> {
    const result = await this.query(`
      UPDATE agent_tasks 
      SET status='pending', started_at=NULL, finished_at=NULL, error_message=NULL, retry_count=0
      WHERE id=$1 AND status='error'
    `, [taskId]);
    return result.rowCount > 0;
  }

  async requeueTask(taskId: number): Promise<void> {
    await this.query(`
      UPDATE agent_tasks 
      SET status='pending', started_at=NULL, finished_at=NULL, error_message=NULL
      WHERE id=$1
    `, [taskId]);
  }

  async loadRecentTasks(limit?: number): Promise<Record<string, any>[]> {
    const result = await this.query(`
      SELECT id, kind, reference, status, started_at, finished_at, progress, payload
      FROM agent_tasks
      ORDER BY COALESCE(started_at, created_at) DESC
      LIMIT $1
    `, [limit || this.ACTIVITY_ROW_CAP]);
    
    return result.rows.map((r: any) => ({
      id: r.id,
      kind: r.kind,
      reference: r.reference,
      status: r.status,
      startedAt: r.started_at,
      finishedAt: r.finished_at,
      progress: r.progress,
      payload: r.payload
    }));
  }

  async hasRunningTasks(): Promise<boolean> {
    const result = await this.query(
      `SELECT 1 FROM agent_tasks WHERE status='running' LIMIT 1`
    );
    return result.rows.length > 0;
  }

  async setTaskProgress(taskId: number, progress: string): Promise<void> {
    await this.query(
      `UPDATE agent_tasks SET progress=$1 WHERE id=$2`,
      [progress, taskId]
    );
  }

  // Task queue counters (pending / running / done / error).
  async getStats(): Promise<ProcessingStats> {
    const result = await this.query(`SELECT status, COUNT(*)::int AS n FROM agent_tasks GROUP BY status`);
    const counts: Record<string, number> = {};
    for (const row of result.rows) counts[row.status] = row.n;
    const total = Object.values(counts).reduce((sum, c) => sum + c, 0);
    return new ProcessingStats(total, counts['pending'] || 0, counts['running'] || 0, counts['done'] || 0, counts['error'] || 0);
  }

  // Deletes finished tasks older than `days`.
  async cleanupOldRecords(days: number): Promise<number> {
    const result = await this.query(`
      DELETE FROM agent_tasks
      WHERE status IN ('done','error')
      AND finished_at IS NOT NULL
      AND finished_at < NOW() - ($1 * INTERVAL '1 day')
    `, [days]);
    return result.rowCount;
  }

  /** @deprecated The Actions page was removed (it never ran anything): always empty, kept for modules built before. */
  async getActions(_triggerType?: string, _activeOnly: boolean = false): Promise<Record<string, any>[]> {
    return [];
  }
}

export const MODULE = new DatabaseModule();
