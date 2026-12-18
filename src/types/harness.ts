// The agent harness contract: the core runs sessions through it and knows no coding agent by name.

/** What the core hands a harness before its first session. */
export interface HarnessContext {
  /** The `ai` section: model server, model, key, thinking level, the harness's own settings. */
  ai: {
    provider: string;
    modelName: string;
    apiKey: string;
    thinkingLevel?: string;
    openaiBaseUrl: string;
    openaiModelId: string;
    [key: string]: any;
  };
  /** The system prompt the core built from the config and the loaded modules. */
  systemPrompt: string;
  /** Where the harness may keep its own state (profile, caches): inside the agent's data directory. */
  dataDir: string;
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
  | { type: 'tool_start'; toolCallId: string; name: string; args?: any }
  | { type: 'tool_end'; toolCallId: string; name: string; isError: boolean }
  | { type: 'end'; text: string }
  | { type: 'error'; message: string };

export type HarnessListener = (event: HarnessEvent) => void;

export interface HarnessSessionOptions {
  /** Working directory of the session: the agent reads and writes files here. */
  cwd: string;
  /** Overrides the context's system prompt for this session. */
  systemPrompt?: string;
}

/** A conversation with the agent in one working directory. */
export interface HarnessSession {
  readonly id: string;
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
