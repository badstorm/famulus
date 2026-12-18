// What modules see of workspaces, conversations, runs and owner requests.
import * as path from 'path';
import type { HarnessAttachment, ThinkingLevel } from '../types/harness';
import { dataDir } from '../utils/data-path';

/** queued → running → (waiting_owner →) done | error | interrupted */
export type RunStatus = 'queued' | 'running' | 'waiting_owner' | 'done' | 'error' | 'interrupted';
export const FINISHED_STATUSES: RunStatus[] = ['done', 'error', 'interrupted'];

/** The folder for one subject (a customer, a chat, an order). */
export interface Workspace {
  id: number;
  /** Chosen by the module, e.g. `email:<address>` or `chat:<chat id>`. */
  key: string;
  name: string;
  path: string;
}

/** Runs that follow each other in one workspace (an email thread, a chat). */
export interface Conversation {
  id: number;
  workspaceId: number;
  key: string;
  title: string | null;
  summary: string | null;
  /** The harness session of its last run. */
  harnessRef: string | null;
}

export interface RunRequest {
  /** The workspace, or its key (created on first use, named after the key). */
  workspace: Workspace | string;
  conversation?: Conversation | number;
  prompt: string;
  attachments?: HarnessAttachment[];
  /** The module that requests the run: its onFinished handler gets the result. */
  origin: string;
  /** The module's own reference (an email UID, a chat message). */
  ref?: string;
  /** Continue the conversation's harness session (chat), instead of a new session (email). */
  continueSession?: boolean;
  /** Overrides the instance's thinking level for this run's session; missing = the `ai` setting. */
  thinkingLevel?: ThinkingLevel;
  /** What arrived, in a few words (e.g. "Email from Rossi: order 42"): for history.md and the search. */
  title?: string;
  /** Where the run's files are, relative to the workspace (e.g. the email's folder). */
  files?: string;
  /** false: no history.md line, no memory instructions, no conversation context (default true). */
  memory?: boolean;
  /** Who asked for the work: `owner`, `email:<address>`, `device:<id>`... (default: none recorded). */
  requester?: string;
  /** On whose behalf the agent works (default `owner`, the one principal of a personal instance). */
  principal?: string;
  /**
   * The file, relative to the workspace, where the agent writes its real answer (an email's reply): when the run ends
   * its text becomes the run's answer, for history.md, the summary and the module. The agent's last words stay in
   * the run's events.
   */
  answerFile?: string;
}

export interface Run {
  id: number;
  status: RunStatus;
  origin: string;
  ref: string | null;
  workspace: Workspace;
  conversationId: number | null;
  prompt: string;
  title: string | null;
  files: string | null;
  requester: string | null;
  principal: string;
  /** The agent's final answer ('' until done). */
  answer: string;
  error: string | null;
  /** The run this one continues (an owner's answer after a restart). */
  parentRunId: number | null;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
}

/** A run on one line, for lists (an app's home and activity): what came in, how it ended, what waits. */
export interface RunSummary {
  id: number;
  status: RunStatus;
  origin: string;
  /** A readable name for the origin (the module's section title, "App" for the API); set by the API. */
  originLabel?: string;
  title: string | null;
  /** The start of the request and of the answer, on one line (200 characters). */
  request: string;
  answer: string;
  error: string | null;
  requester: string | null;
  workspace: { id: number; key: string; name: string };
  parentRunId: number | null;
  /** The owner's requests of this run still open. */
  openRequests: number;
  /** How many files the run wrote (see `written` in GET /runs/:id); 0 until it starts. */
  written: number;
  /** The run's latest approval that was decided. */
  decision: { action: string; approved: boolean; status: string; note: string | null; at: Date } | null;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
}

export type RunFinishedHandler = (run: Run) => void | Promise<void>;

export interface OwnerQuestionOption {
  value: string;
  label: string;
  detail?: string;
}

export interface OwnerQuestion {
  id: string;
  question: string;
  detail?: string;
  /** Empty: free text only. */
  options: OwnerQuestionOption[];
  multiple?: boolean;
}

export type OwnerRequestStatus = 'open' | 'answered' | 'skipped' | 'expired' | 'cancelled';

/** A question the agent asks the owner during a run. */
export interface OwnerRequest {
  id: number;
  /** question: the agent asks (ask_owner); approval: a module asks before acting (ctx.owner.approve). */
  kind: 'question' | 'approval';
  /** An approval's key in its run. */
  key: string | null;
  status: OwnerRequestStatus;
  /** The agent's words before the questions: context for the owner. */
  message: string;
  questions: OwnerQuestion[];
  createdAt: Date;
  expiresAt: Date | null;
  /** The run that asked: its origin and reference tell a module where the question comes from. */
  run: { id: number; origin: string; ref: string | null; workspace: Workspace; conversationId: number | null };
}

export interface OwnerAnswer {
  /** The question's id. */
  id: string;
  /** Chosen option values. */
  values: string[];
  /** Free text, also allowed next to options. */
  text?: string;
}

/** What a module asks the owner to approve before acting. */
export interface ApprovalRequest {
  /** Names the approval in its run: asking again with the same key (after a restart) finds the same request. */
  key: string;
  /** What the agent is about to do, in one line: "Send the reply to rossi@example.com". */
  action: string;
  /** What the owner needs to see to decide: the text to send, the file to delete. */
  detail?: string;
}

export interface ApprovalDecision {
  approved: boolean;
  /** answered, skipped (counts as rejected), expired (rejected after runs.approval_timeout_minutes), cancelled. */
  status: OwnerRequestStatus;
  /** The owner's note, if any. */
  note?: string;
  requestId: number;
}

/** The two options of an approval, as a question every client already answers. */
export const APPROVE = 'approve';
export const REJECT = 'reject';

/** The `runs:` section and `workspaces_dir`. */
export interface RunsConfig {
  maxParallel: number;
  /** No event for this long aborts the run; 0 = never. */
  idleTimeoutMinutes: number;
  /** How long a question waits for the owner; 0 = no limit. */
  askTimeoutMinutes: number;
  /** Minutes an approval waits before it counts as rejected (0 = it waits until answered). */
  approvalTimeoutMinutes: number;
  /** search_history looks in every workspace, not only the run's. */
  searchAllWorkspaces: boolean;
  /** Keep a summary per conversation, written by the local model after each run. */
  summaries: boolean;
  workspacesDir: string;
}

export function parseRunsConfig(raw: any, workspacesDir?: string): RunsConfig {
  const num = (value: any, fallback: number) => (Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : fallback);
  return {
    maxParallel: Math.max(1, Math.floor(num(raw?.max_parallel, 1))),
    idleTimeoutMinutes: num(raw?.idle_timeout_minutes, 90),
    askTimeoutMinutes: num(raw?.ask_timeout_minutes, 60),
    approvalTimeoutMinutes: num(raw?.approval_timeout_minutes, 0),
    searchAllWorkspaces: raw?.search_all_workspaces === true,
    summaries: raw?.conversation_summaries !== false,
    workspacesDir: path.resolve(String(workspacesDir || '').trim() || path.join(dataDir(), 'workspaces')),
  };
}

/** The text the agent gets back for its questions. */
export function formatAnswers(questions: OwnerQuestion[], answers: OwnerAnswer[] | null, expired = false): string {
  if (!answers?.length) {
    return `${expired ? 'The owner did not answer in time.' : 'The owner did not answer.'} `
      + 'Go on with your best judgement and say what you assumed.';
  }
  const lines = ['The owner answers:'];
  for (const q of questions) {
    const a = answers.find((x) => x.id === q.id);
    const chosen = (a?.values || []).map((v) => q.options.find((o) => o.value === v)?.label || v);
    const parts = [...chosen, a?.text?.trim() || ''].filter(Boolean);
    lines.push(`- ${q.question}: ${parts.length ? parts.join('; ') : '(no answer)'}`);
  }
  return lines.join('\n');
}
