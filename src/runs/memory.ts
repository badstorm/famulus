// The agent's memory of earlier work: history.md and NOTES.md in the workspace, the conversation's summary and
// earlier runs at the top of a new session, and the search over past runs.
import * as fs from 'fs';
import * as path from 'path';

export const HISTORY_FILE = 'history.md';
export const NOTES_FILE = 'NOTES.md';

/** What the system prompt says about memory, for a run in `workspacePath`. */
export function memoryInstructions(workspacePath: string): string {
  return [
    '## Memory',
    `You work in the folder of one subject: ${workspacePath}.`,
    `- ${HISTORY_FILE} there lists the earlier work in this folder, one line each, written by Famulus: read it to know what happened before. Do not edit it.`,
    `- ${NOTES_FILE} there is yours: read it first. Before you finish, add the facts and decisions worth knowing next time (people, preferences, agreements, open points) and fix what is outdated. Keep it short.`,
    '- The search_history tool finds earlier work by words, with its requests and answers.',
  ].join('\n');
}

const firstLine = (text: string | null | undefined, max: number) => {
  const line = String(text || '').split('\n').map((l) => l.trim()).find(Boolean) || '';
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

// The start of a text on one line: a reply's greeting ("Ciao,") alone says nothing, so the lines run together.
export const opening = (text: string | null | undefined, max: number) => {
  const flat = String(text || '').replace(/[*_#>`]+/g, '').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

const stamp = (date: Date) => date.toISOString().slice(0, 16).replace('T', ' ');

export interface HistoryEntry {
  id: number;
  at: Date;
  title: string | null;
  prompt: string;
  status: string;
  answer: string | null;
  error: string | null;
  files: string | null;
}

/** One line of history.md: when, what arrived, what the agent did, where the files are. */
export function historyLine(e: HistoryEntry): string {
  const what = e.title?.trim() || firstLine(e.prompt, 120);
  const outcome = e.status === 'done' ? opening(e.answer, 200) : `${e.status}: ${firstLine(e.error, 160)}`;
  return `- ${stamp(e.at)} · run ${e.id} · ${what} → ${outcome}${e.files ? ` · files: ${e.files}` : ''}`;
}

/** Appends the run's line to the workspace's history.md, creating it with its header. */
export function appendHistory(workspacePath: string, entry: HistoryEntry): void {
  const file = path.join(workspacePath, HISTORY_FILE);
  const header = fs.existsSync(file) ? '' : '# History\n\nOne line per piece of work in this folder, written by Famulus.\n\n';
  fs.appendFileSync(file, `${header}${historyLine(entry)}\n`, 'utf8');
}

/** The top of a new session's prompt in a conversation: its summary and its earlier runs. */
export function conversationContext(summary: string | null, earlier: HistoryEntry[], prompt: string): string {
  if (!summary?.trim() && !earlier.length) return prompt;
  const parts = ['## This conversation so far', ''];
  if (summary?.trim()) parts.push(summary.trim(), '');
  if (earlier.length) {
    parts.push('Earlier requests in this conversation, oldest first:');
    for (const e of earlier) {
      parts.push(`- ${stamp(e.at)} · ${e.title?.trim() || firstLine(e.prompt, 160)}${e.files ? ` · files: ${e.files}` : ''}`);
      if (e.answer) parts.push(`  your answer: ${firstLine(e.answer, 400)}`);
    }
    parts.push('');
  }
  parts.push('## Now', '', prompt);
  return parts.join('\n');
}

/** An FTS5 query from free text: its words, any of them, so punctuation never breaks the syntax. */
export function ftsQuery(text: string): string {
  const words = String(text || '').match(/[\p{L}\p{N}]+/gu) || [];
  return Array.from(new Set(words.map((w) => w.toLowerCase()))).slice(0, 20).map((w) => `"${w}"`).join(' OR ');
}

export const SUMMARY_PROMPT = `You keep the memory of a conversation for an AI agent that works for a company. From the
previous summary and the latest exchange, write the new summary: who is involved, what was asked, what was done and
decided, what is still open. At most 15 lines. Write only the summary, in the language of the conversation.`;

/** The text the summarizer gets. */
export function summaryInput(previous: string | null, prompt: string, answer: string, title?: string | null): string {
  return [
    `Previous summary:\n${previous?.trim() || '(none)'}`,
    `Latest request${title?.trim() ? ` (${title.trim()})` : ''}:\n${prompt.slice(-6000)}`,
    `The agent's answer:\n${answer.slice(-4000)}`,
  ].join('\n\n');
}

/**
 * The request fields that turn the model's reasoning off for a short internal completion (a summary), as the `ai`
 * section says the server takes them: the chat template's enable_thinking flag. Nothing for other servers.
 */
export function noReasoningFields(ai: { openaiReasoning?: boolean; openaiThinkingFormat?: string }): Record<string, any> {
  if (!ai.openaiReasoning) return {};
  if (ai.openaiThinkingFormat === 'qwen-chat-template' || ai.openaiThinkingFormat === 'chat-template') {
    return { chat_template_kwargs: { enable_thinking: false } };
  }
  return {};
}

export interface LocalModel {
  openaiBaseUrl: string;
  openaiModelId: string;
  apiKey?: string;
}

/** One completion from the local OpenAI-compatible server, without the model's reasoning. */
export async function completeLocal(
  model: LocalModel, system: string, text: string, maxTokens: number, timeoutMs: number, extra: Record<string, any> = {},
): Promise<string> {
  const res = await fetch(`${model.openaiBaseUrl.replace(/\/+$/, '')}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(model.apiKey ? { authorization: `Bearer ${model.apiKey}` } : {}) },
    body: JSON.stringify({
      model: model.openaiModelId,
      messages: [{ role: 'system', content: system }, { role: 'user', content: text }],
      max_tokens: maxTokens,
      stream: false,
      ...extra,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`model server: HTTP ${res.status}`);
  const data: any = await res.json();
  return String(data?.choices?.[0]?.message?.content || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
}
