import { EventEmitter } from 'events';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { BaseAiClient } from './ai';
import type { AgentHarness } from './harness';
import type { Db } from '../db/sqlite';
import type { RunService } from '../runs/service';

/** A field of a module's config tab: its key in the YAML section (dots for nested keys, e.g. "telegram.chat_id") and its widget on /config. */
export interface ConfigTabField {
  key: string;
  label: string;
  type?: 'text' | 'password' | 'number' | 'checkbox' | 'textarea' | 'select' | 'list';
  placeholder?: string;
  helpText?: string;
  default?: string | number | boolean;
  /** For type "select". */
  options?: { value: string; label: string }[];
}

/** Tab di configurazione dichiarato da un modulo (es. GiteaModule): la webui lo renderizza in /config senza bisogno di codice per-tab nella libreria. */
export interface ConfigTab {
  id: string;
  label: string;
  /** Chiave YAML top-level letta/scritta (es. "gitea"): i campi non elencati qui restano intatti al salvataggio. */
  section: string;
  /** true = mostra il checkbox "Abilita ..." che rimuove l'intera sezione se disattivato (like a module's own section). */
  optional?: boolean;
  fields: ConfigTabField[];
  /** A template of the module (in its views) rendered in the tab instead of the fields; it gets `tab`, `form`, `section`. Form names: `<section>_<key>`. */
  view?: string;
  /** Builds the section from the submitted form (with `view`); default: the declared fields. */
  save?(section: any, form: Record<string, string>): any;
}

/** An entry of the Web UI menu. */
export interface NavItem {
  /** Highlighted when a page renders with `active` equal to it. */
  id: string;
  label: string;
  href: string;
  /** A Bootstrap Icons name, e.g. "envelope". */
  icon?: string;
}

/** What a module's Web UI routes receive. */
export interface WebUiContext {
  /** The parsed config (null when the Web UI runs without one). */
  config: any;
  /** The agent in the same process (command "run"); null for "webui" alone, where modules are not set up. */
  agent: any | null;
  /** Loaded modules (with the agent) or all module instances. */
  modules: Map<string, BaseModule>;
  /** The login check, for routes registered with publicRoutes that need it after all. */
  requireAuth: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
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
}

// Optional members, declared here so a module may implement them as a property or an accessor.
export interface BaseModule {
  /** Label in the Web UI status bar; with it the module's getHealthStatus() is shown. */
  readonly statusLabel?: string;
  /** Variables for the agent's sessions and tools (e.g. a service URL), set in the agent's environment at start. */
  sessionEnv?(config: any): Record<string, string | undefined>;
  /** Web UI routes, behind login. Render with reply.view('<template>', { active: '<nav id>', ... }). */
  webui?(app: FastifyInstance, ctx: WebUiContext): void | Promise<void>;
  /** Web UI routes without login (webhooks): check the caller yourself. */
  publicRoutes?(app: FastifyInstance, ctx: WebUiContext): void | Promise<void>;
  /** Entries for the Web UI menu. */
  readonly navItems?: NavItem[];
  /** The agent harness this module provides (see AgentHarness); the core runs every session through one. */
  readonly harness?: AgentHarness;
}

export abstract class BaseModule {
  abstract name: string;
  abstract description: string;
  requiredConfig: string[] = [];
  configTabs: ConfigTab[] = [];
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

  /** Stato runtime per la status bar della webui (GET /status/services); default "unknown" per i moduli che non lo implementano. */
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
