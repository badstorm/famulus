// The agent harness contract: the core runs sessions through it and knows no coding agent by name.

/** The reasoning levels a harness understands; `off` turns thinking off. */
export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

/** What the core hands a harness before its first session. */
export interface HarnessContext {
  /** The `ai` section: model server, model, key, thinking level. */
  ai: {
    provider: string;
    modelName: string;
    apiKey: string;
    thinkingLevel?: string;
    openaiBaseUrl: string;
    openaiModelId: string;
    [key: string]: any;
  };
  /** The harness's own config section, named after its id (e.g. `pi:`), as written in the YAML; empty if absent. */
  settings: Record<string, any>;
  /** The system prompt the core built from the config and the loaded modules. */
  systemPrompt: string;
  /** Where the harness may keep its own state (profile, caches): inside the agent's data directory. */
  dataDir: string;
  /** Skills directories (`<dir>/<name>/SKILL.md`) for every session: the modules' first, the owner's last (wins on a name clash). */
  skillsDirs: string[];
}

/** An image passed with a prompt. */
export interface HarnessAttachment {
  mimeType: string;
  /** Base64, without the data: prefix. */
  data: string;
  name?: string;
}

/** One step of a session, in the order the harness produced it. */
export type HarnessEvent =
  | { type: 'text'; delta: string }
  /** A whole assistant message, once complete: the text between tool calls, and the final answer. */
  | { type: 'message'; text: string }
  | { type: 'tool_start'; toolCallId: string; name: string; args?: any }
  | { type: 'tool_end'; toolCallId: string; name: string; isError: boolean }
  | { type: 'end'; text: string }
  | { type: 'error'; message: string };

export type HarnessListener = (event: HarnessEvent) => void;

/** A tool the core gives the agent for one session (e.g. ask_owner, consult_cloud). */
export interface HarnessTool {
  name: string;
  /** What the model reads to decide when to call it. */
  description: string;
  /** The arguments, as a JSON schema object. */
  parameters: Record<string, any>;
  /** Runs the tool; the text goes back to the model. Must stop when the signal aborts. */
  execute(args: any, signal: AbortSignal): Promise<string>;
}

export interface HarnessSessionOptions {
  /** Working directory of the session: the agent reads and writes files here. */
  cwd: string;
  /** Overrides the context's system prompt for this session. */
  systemPrompt?: string;
  /** Tools the core adds to the harness's own ones for this session. */
  tools?: HarnessTool[];
  /** Continue an earlier session: the `resumeRef` it had. Missing or unknown: a new session. */
  resume?: string;
  /** Overrides the instance's thinking level for this session (e.g. `off` for a translation). */
  thinkingLevel?: ThinkingLevel;
}

/** A conversation with the agent in one working directory. */
export interface HarnessSession {
  readonly id: string;
  /** What to pass as `resume` to continue this session later, also after a restart. */
  readonly resumeRef: string;
  /** Sends a prompt and resolves with the final answer once the agent is idle; rejects on a harness error. */
  prompt(text: string, attachments?: HarnessAttachment[]): Promise<string>;
  /** Every event of the session from now on; returns the unsubscribe function. */
  subscribe(listener: HarnessListener): () => void;
  /** Stops the running prompt; the pending prompt() rejects or resolves with what was produced. */
  abort(): Promise<void>;
  /** Frees the session's resources. */
  dispose(): Promise<void>;
}

/** A model the harness can use, as the harness's catalog names it. */
export interface HarnessModel {
  provider: string;
  id: string;
  name?: string;
  [key: string]: any;
}

/** An agent harness, provided by a module through its `harness` member (e.g. @duckpage/famulus-pi). */
export interface AgentHarness {
  /** Matched against `ai.provider` when several harnesses are loaded. */
  readonly id: string;
  /** Called once, before the first session. */
  initialize(ctx: HarnessContext): Promise<void>;
  openSession(opts: HarnessSessionOptions): Promise<HarnessSession>;
  /** Whether the configured model answers, and a short detail for the logs. */
  testConnection(): Promise<[boolean, string]>;
  listModels(): Promise<HarnessModel[]>;
}
