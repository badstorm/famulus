import { Config } from '../config';
import { BaseAiClient } from '../types/ai';
import { EventEmitter } from 'events';
import { BaseModule, ModuleContext, PipelineContext } from '../types/module';
import { loadModuleSources, moduleInstances, orderByDependencies } from './module-loader';
import { HarnessAiClient, NO_HARNESS } from '../ai/harness-client';
import { AgentHarness } from '../types/harness';
import { logger } from '../utils/logger';
import { CONSULT } from '../consult/consult';
import { RunService } from '../runs/service';
import { NotificationService } from '../notifications/service';
import { parseRunsConfig } from '../runs/types';
import { completeLocal, noReasoningFields } from '../runs/memory';

export class FamulusAgent {
  modules: Map<string, BaseModule> = new Map();
  ai: BaseAiClient;
  config: Config;
  /** Agent events: `run.*` and `request.answered` (see RunService), plus any a module emits. */
  events = new EventEmitter();
  /** Promesse di setup dei moduli asincroni: run() le attende prima del primo tick. */
  private _setupPromises: Promise<void>[] = [];
  private _databaseReady: Promise<void> | null = null;
  /** Workspaces, conversations, runs and owner requests; null without the database module. */
  runs: RunService | null = null;
  /** Updates for the owner from modules and the agent; null without the database module. */
  notifications: NotificationService | null = null;

  constructor(config: Config) {
    this.config = config;
    this.discoverModules();
    this.notifications = this.createNotificationService();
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
        .then(() => module.setup(this.config, this.moduleContextFor(module.name)))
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

  /** What one module receives in setup() and in the pipelines: notify() records the module as the source. */
  private moduleContextFor(name: string): ModuleContext {
    const modules = this.modules;
    return {
      config: this.config,
      modules: this.modules,
      events: this.events,
      runPipeline: (pipeline, ctx) => this.runPipeline(pipeline, ctx),
      agent: this,
      get db() {
        return (modules.get('database') as any)?.db ?? null;
      },
      runs: this.runs,
      workspaces: this.runs?.workspaces ?? null,
      conversations: this.runs?.conversations ?? null,
      owner: this.runs?.owner ?? null,
      notify: async (text, options) => {
        if (!this.notifications) {
          logger.warning(`notifications: no database, ${name} could not send: ${text}`);
          return;
        }
        await this.notifications.send({ text, source: name, ...(options?.runId != null ? { runId: options.runId } : {}) });
      },
    };
  }

  private createNotificationService(): NotificationService | null {
    const database: any = this.modules.get('database');
    if (!database || !this._databaseReady) return null;
    return new NotificationService({
      db: () => database.db || null,
      dbReady: () => this._databaseReady!,
      events: this.events,
    });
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
      notify: (input) => this.notifications!.send({ ...input, source: 'agent' }),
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
        await fn.call(module, ctx, this.moduleContextFor(module.name));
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

  /** The core's rules for the agent, after the owner's system prompt. */
  static readonly WORK_RULES = [
    '## How you work',
    '- You work in the folder of the current piece of work (your working directory) and its subfolders. Do not read or change files outside it, except the skills and tools you are given.',
    '- Do not install packages or programs: use the tools and skills you have. If something you need is missing, say so in your answer.',
    '- Do not search or browse the web unless the request or a skill asks for it.',
  ].join('\n');

  /** Who the agent is and for whom it works, from the `identity` section. */
  static identityPrompt(identity: any): string {
    const name = String(identity?.name || '').trim() || 'Famulus';
    const owner = String(identity?.owner || '').trim();
    const email = String(identity?.owner_email || '').trim();
    const forWhom = owner ? `the assistant of ${owner}${email ? ` (${email})` : ''}` : 'an assistant working for its owner';
    return [
      '## Who you are',
      `- You are ${name}, ${forWhom}.`,
      `- When you write to someone (an email, a message), you write as ${name}${owner ? ` on behalf of ${owner}` : ''} and sign as ${name}. `
        + 'Never write or sign as the person you are answering, and do not make up names, roles or contact details.',
    ].join('\n');
  }

  private buildSystemPrompt(): string {
    const parts = [
      this.config.ai.defaultSystemPrompt.trim(), FamulusAgent.identityPrompt(this.config.extra?.identity), FamulusAgent.WORK_RULES,
    ];
    if (this.modules.size) {
      parts.push(`## Active modules\n${Array.from(this.modules.values()).map((m) => `- ${m.name}: ${m.description}`).join('\n')}`);
    }
    return parts.filter(Boolean).join('\n\n');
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

  // Every module polls its source (a mailbox, an API); the work they request runs on the run service.
  private async tick(): Promise<void> {
    for (const module of this.modules.values()) {
      try {
        await module.poll(this.modules, this.ai);
      } catch (exc) {
        logger.error(`[${module.name}] poll failed: ${exc}`);
      }
    }
  }
}

export default FamulusAgent;
