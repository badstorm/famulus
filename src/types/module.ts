import { EventEmitter } from 'events';
import type { FastifyInstance } from 'fastify';
import { BaseAiClient } from './ai';
import type { AgentHarness } from './harness';
import type { Db } from '../db/sqlite';
import type { RunService } from '../runs/service';

/** A JSON Schema (draft 2020-12). Secrets are marked `writeOnly: true`: the API masks them. */
export type JsonSchema = Record<string, any>;

/** The YAML section a module reads, described for the CLI and the app (which validate and edit it from the schema). */
export interface ModuleConfigSection {
  /** The top-level key, e.g. "mail". */
  section: string;
  title: string;
  description?: string;
  /** The section's JSON Schema: an object with titles, descriptions and defaults; secrets with `writeOnly: true`. */
  schema: JsonSchema;
}

/** Something the owner can do with a module besides config (test the mailbox, send a test message). */
export interface ModuleAction {
  title: string;
  description?: string;
  /** The input's JSON Schema; omitted = no input. */
  input?: JsonSchema;
  /** Runs the action; the result goes back as JSON. A thrown error is shown to the owner. */
  run(input: any, ctx: ModuleActionContext): any | Promise<any>;
}

/** What an action receives besides its input. */
export interface ModuleActionContext {
  /** The section of the module as in the config file (null when missing). */
  config: any;
  modules: Map<string, BaseModule>;
}

/** What a module's public routes (webhooks) receive. */
export interface PublicRoutesContext {
  /** The parsed config. */
  config: any;
  /** The agent in this process. */
  agent: any;
  modules: Map<string, BaseModule>;
}

/** A named pipeline run by a module (e.g. `email.received`): handlers run in order until one sets `handled` or `deferred`. */
export interface PipelineContext {
  handled: boolean;
  deferred?: boolean;
  handlerName?: string;
  note?: string;
  [key: string]: any;
}

export type HookFn = (ctx: any, module: ModuleContext) => void | Promise<void>;
/** A hook, optionally with a priority: lower runs first (default 100). */
export type HookHandler = HookFn | { priority?: number; handler: HookFn };

/** What a module receives in setup(): the agent, the other modules, the event bus, the database and the runs. */
export interface ModuleContext {
  config: any;
  modules: Map<string, BaseModule>;
  /**
   * Agent events: `run.queued`, `run.started`, `run.finished` ({ run }),
   * `run.text` ({ runId, delta }), `run.tool` ({ runId, phase, name, ... }), `run.request` ({ request }),
   * `request.answered` ({ requestId, runId, status, answers }); plus any a module emits.
   */
  events: EventEmitter;
  /** Runs the `hooks[name]` of every loaded module; returns the last error a handler threw. */
  runPipeline<T extends PipelineContext>(name: string, ctx: T): Promise<{ error?: any }>;
  agent: any;
  /** Drizzle on the agent's database, once the database module is set up (declare dependsOn: ['database']). */
  readonly db: Db | null;
  /** Runs: request work for the agent, wait for it, get it once finished (null without the database). */
  runs: RunService | null;
  /** One folder per subject: `workspaces.get(key, { name })`. */
  workspaces: RunService['workspaces'] | null;
  /** Runs that follow each other in a workspace: `conversations.get(workspace, key)`, `find(workspace, keys)`. */
  conversations: RunService['conversations'] | null;
  /** The agent's questions: `owner.answer(requestId, answers)`, `owner.open()`. */
  owner: RunService['owner'] | null;
  /** A short update for the owner, saved and sent to the app and any channel that forwards notifications. */
  notify(text: string, options?: { runId?: number }): Promise<void>;
}

// Optional members, declared here so a module may implement them as a property or an accessor.
export interface BaseModule {
  /** A short name for status lists, e.g. "Email". */
  readonly statusLabel?: string;
  /** The module's config section, described with a JSON Schema. */
  readonly configSection?: ModuleConfigSection;
  /** What the owner can do with the module besides config, by name. */
  readonly actions?: Record<string, ModuleAction>;
  /** Variables for the agent's sessions and tools (e.g. a service URL), set in the agent's environment at start. */
  sessionEnv?(config: any): Record<string, string | undefined>;
  /** Routes without a device token on the agent's server (webhooks): check the caller yourself. */
  publicRoutes?(app: FastifyInstance, ctx: PublicRoutesContext): void | Promise<void>;
  /** The agent harness this module provides (see AgentHarness); the core runs every session through one. */
  readonly harness?: AgentHarness;
}

export abstract class BaseModule {
  abstract name: string;
  abstract description: string;
  requiredConfig: string[] = [];
  /** Modules that must be loaded (and set up) before this one; missing = this module is skipped. */
  dependsOn: string[] = [];
  /** Handlers for named pipelines run by other modules (see PipelineContext). */
  hooks: Record<string, HookHandler> = {};

  // A section counts if present at the top level or among the extra sections.
  isAvailable(config: any): boolean {
    return this.requiredConfig.every(section =>
      (config?.[section] ?? config?.extra?.[section]) !== undefined &&
      (config?.[section] ?? config?.extra?.[section]) !== null
    );
  }

  /** Setup (may be async, e.g. DDL); runs after the setup of the modules in dependsOn. */
  abstract setup(config: any, ctx?: ModuleContext): void | Promise<void>;

  teardown(): void {
    // Optional cleanup
  }

  /** The module's health, shown by GET /api/v1/status and /modules; "unknown" unless the module says otherwise. */
  getHealthStatus(): { state: 'ok' | 'error' | 'unknown'; message?: string } {
    return { state: 'unknown' };
  }

  /** Called at every tick of the agent loop (processing.poll_interval_seconds): e.g. read a mailbox. */
  async poll(modules: Map<string, BaseModule>, ai: BaseAiClient): Promise<void> {
    // Trigger modules override this
  }

  toString(): string {
    return `<Module ${this.name}>`;
  }
}
