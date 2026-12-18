import { Config } from '../config';
import { BaseAiClient } from '../types/ai';
import { EventEmitter } from 'events';
import { BaseModule, TaskRegistry, AiTask, ModuleContext, PipelineContext } from '../types/module';
import { loadModuleSources, moduleInstances, orderByDependencies } from './module-loader';
import { HarnessAiClient, NO_HARNESS } from '../ai/harness-client';
import { AgentHarness } from '../types/harness';
import { logger } from '../utils/logger';
import { CONSULT } from '../consult/consult';
import { RunService } from '../runs/service';
import { parseRunsConfig } from '../runs/types';
import { completeLocal, noReasoningFields } from '../runs/memory';

export class PauseRequested extends Error {
  constructor() {
    super('Pause requested by web UI');
    this.name = 'PauseRequested';
  }
}

export class FamulusAgent {
  modules: Map<string, BaseModule> = new Map();
  tasks: TaskRegistry;
  ai: BaseAiClient;
  config: Config;
  /** Agent events: `task.finished` ({ task, status, error }) after each queued task; `run.*` and `request.answered` (see RunService). */
  events = new EventEmitter();
  /** Promesse di setup dei moduli asincroni: run() le attende prima del primo tick. */
  private _setupPromises: Promise<void>[] = [];
  private _databaseReady: Promise<void> | null = null;
  /** Workspaces, conversations, runs and owner requests; null without the database module. */
  runs: RunService | null = null;

  constructor(config: Config) {
    this.config = config;
    this.tasks = new TaskRegistry();
    this.discoverModules();
    this.tasks.discover(config, Array.from(this.modules.values()).flatMap((m) => m.tasks || []));
    this.runs = this.createRunService(config);
    this.ai = this.createAiClient(config);
    CONSULT.configure(config.ai.cloud, {
      baseUrl: config.ai.openaiBaseUrl, modelId: config.ai.openaiModelId, apiKey: config.ai.apiKey,
    });
  }

  private discoverModules(): void {
    const ordered = orderByDependencies(moduleInstances(this.config));
    const setups = new Map<string, Promise<void>>();
    // Module tables are migrated by the database module's setup, which every module using ctx.db depends on.
    const database: any = ordered.find((m) => m.name === 'database');
    if (database?.moduleMigrations) {
      for (const source of loadModuleSources(this.config)) {
        if (source.migrationsDir && source.packageName) database.moduleMigrations.set(source.packageName, source.migrationsDir);
      }
    }

    for (const module of ordered) {
      try {
        if (!module.isAvailable(this.config)) {
          logger.info(`Module skipped:  [${module.name}] (config section missing)`);
          continue;
        }
      } catch (exc) {
        logger.warning(`Module skipped:  [${module.name}] isAvailable failed: ${exc}`);
        continue;
      }
      const missing = (module.dependsOn || []).filter((dep) => !this.modules.has(dep));
      if (missing.length) {
        logger.info(`Module skipped:  [${module.name}] (needs ${missing.join(', ')})`);
        continue;
      }

      // Setups run concurrently, but each waits for the setup of the modules it depends on.
      const deps = (module.dependsOn || []).map((dep) => setups.get(dep)).filter(Boolean) as Promise<void>[];
      const setupPromise = Promise.all(deps)
        .then(() => module.setup(this.config, this.moduleContext))
        .catch((exc) => {
          this.modules.delete(module.name);
          logger.warning(`Module disabled: [${module.name}] setup failed: ${exc}`);
          throw exc;
        });
      setupPromise.catch(() => {}); // reported above; run() waits with allSettled
      setups.set(module.name, setupPromise);
      if (module.name === 'database') this._databaseReady = setupPromise;
      this._setupPromises.push(setupPromise);
      this.modules.set(module.name, module);
      logger.info(`Module loaded:   [${module.name}] ${module.description}`);
    }
  }

  /** What modules receive in setup(). */
  get moduleContext(): ModuleContext {
    const modules = this.modules;
    return {
      config: this.config,
      modules: this.modules,
      tasks: this.tasks,
      events: this.events,
      runPipeline: (name, ctx) => this.runPipeline(name, ctx),
      agent: this,
      get db() {
        return (modules.get('database') as any)?.db ?? null;
      },
      runs: this.runs,
      workspaces: this.runs?.workspaces ?? null,
      conversations: this.runs?.conversations ?? null,
      owner: this.runs?.owner ?? null,
    };
  }

  private createRunService(config: Config): RunService | null {
    const database: any = this.modules.get('database');
    if (!database || !this._databaseReady) return null;
    return new RunService({
      db: () => database.db || null,
      dbReady: () => this._databaseReady!,
      allReady: () => Promise.allSettled(this._setupPromises),
      harness: () => (this.ai as HarnessAiClient).loaded(),
      events: this.events,
      config: parseRunsConfig(config.extra?.runs, config.extra?.workspaces_dir),
      systemPrompt: () => this.buildSystemPrompt(),
      complete: config.ai.openaiBaseUrl && config.ai.openaiModelId
        ? (system, text) => completeLocal(config.ai, system, text, 2000, 300_000, noReasoningFields(config.ai))
        : undefined,
    });
  }

  /** Runs `hooks[name]` of every loaded module in order, until one sets ctx.handled or ctx.deferred. */
  async runPipeline<T extends PipelineContext>(name: string, ctx: T): Promise<{ error?: any }> {
    let error: any;
    const handlers = Array.from(this.modules.values())
      .filter((m) => m.hooks?.[name])
      .map((m) => {
        const h = m.hooks[name];
        return typeof h === 'function' ? { module: m, priority: 100, fn: h } : { module: m, priority: h.priority ?? 100, fn: h.handler };
      })
      .sort((a, b) => a.priority - b.priority); // stable: same priority keeps load order
    for (const { module, fn } of handlers) {
      if (ctx.handled || ctx.deferred) break;
      try {
        await fn.call(module, ctx, this.moduleContext);
      } catch (exc: any) {
        logger.error(`${name}: module ${module.name} failed: ${exc?.message || exc}`);
        error = exc;
      }
    }
    return { error };
  }

  private createAiClient(config: Config): BaseAiClient {
    return new HarnessAiClient(config, () => this.harness, this.buildSystemPrompt(), () => this.runs);
  }

  /** The harness of a loaded module: the one whose id is `ai.provider`, else the only one. */
  get harness(): AgentHarness | null {
    const harnesses = Array.from(this.modules.values()).map((m) => m.harness).filter(Boolean) as AgentHarness[];
    return harnesses.find((e) => e.id === this.config.ai.provider) || (harnesses.length === 1 ? harnesses[0] : null);
  }

  private buildSystemPrompt(): string {
    const base = this.config.ai.defaultSystemPrompt;
    
    if (this.modules.size === 0) return base;
    
    const modulesList = Array.from(this.modules.values())
      .map(m => `- ${m.name}: ${m.description}`)
      .join('\n');
    
    return `${base}\n\nModuli attivi (capacità disponibili):\n${modulesList}\n\nSe devi installare librerie aggiuntive usa:\nnpx install <pacchetto>\nI file generati vanno salvati nella directory di output dell'agente.`;
  }

  async run(): Promise<void> {
    // Attesa setup asincroni (es. creazione tabelle): senza questo il primo tick crasha su una tabella non ancora esistente.
    await Promise.allSettled(this._setupPromises); // a failed setup already disabled its module

    logger.info(`Famulus running — active modules: ${Array.from(this.modules.keys())}`);
    const harness = this.harness;
    if (harness) logger.info(`Agent harness: ${harness.id} (model: ${this.config.ai.modelName || 'default'})`);
    else logger.warning(NO_HARNESS);
    // Runs left running by a previous process become interrupted, then the queued ones start.
    await this.runs?.start().catch((exc) => logger.error(`runs: not started: ${exc?.message || exc}`));
    
    await this.tick();
    
    const interval = this.config.processing?.pollIntervalSeconds || 300;
    
    while (true) {
      await new Promise(resolve => setTimeout(resolve, interval * 1000));
      await this.tick();
    }
  }

  private async tick(): Promise<void> {
    // Poll modules
    for (const module of this.modules.values()) {
      try {
        await module.poll(this.modules, this.ai, this.tasks);
      } catch (exc) {
        logger.error(`[${module.name}] poll failed: ${exc}`);
      }
    }

    // Process task queue
    await this.processTaskQueue();

    // Print stats
    const db = this.modules.get('database');
    if (db) {
      const stats = await (db as any).getStats();
      logger.info(`${stats.toString()}`);
    }
  }

  private async processTaskQueue(): Promise<void> {
    const db = this.modules.get('database');
    if (!db) return;
    
    await (db as any).requeueFailedTasks();
    const task = await (db as any).dequeueTask();
    
    if (!task) return;
    
    logger.info(`Task [${task.id}] in lavorazione: ${task.reference}`);
    
    try {
      await this.executeTask(task);
      await (db as any).finishTask(task.id, 'done');
      this.emitTaskFinished(task, 'done');
      logger.info(`Task [${task.id}] completato`);
    } catch (exc: any) {
      if (exc instanceof PauseRequested) {
        logger.info(`Task [${task.id}] interrotto: pausa richiesta durante l'esecuzione`);
      } else if (exc.name === 'RetryableTaskError' || exc.retryable === true) {
        logger.info(`Task [${task.id}] rinviato: ${exc.message}`);
        await (db as any).requeueTask(task.id);
      } else {
        logger.error(`Task [${task.id}] fallito: ${exc.message}`, exc.stack);
        await (db as any).finishTask(task.id, 'error', exc.message);
        this.emitTaskFinished(task, 'error', exc);
      }
    }
  }

  private emitTaskFinished(task: Record<string, any>, status: 'done' | 'error', error?: any): void {
    try {
      this.events.emit('task.finished', { task, status, error });
    } catch (exc: any) {
      logger.warning(`task.finished listener failed: ${exc?.message || exc}`);
    }
  }

  private async executeTask(task: Record<string, any>): Promise<void> {
    const kind = task.kind;
    const handler = this.tasks.getTaskByKind(kind);
    
    if (handler) {
      await handler.execute(task, this);
    } else {
      logger.warning(`Task [${task.id}] kind='${kind}' non gestito, scartato`);
    }
  }

  // Task pause/resume
  async isTaskPaused(taskId: number): Promise<boolean> {
    const db = this.modules.get('database');
    return db ? await (db as any).isTaskPaused(taskId) : false;
  }

  async checkAbort(taskId: number): Promise<void> {
    if (await this.isTaskPaused(taskId)) {
      throw new PauseRequested();
    }
  }
}

export default FamulusAgent;
