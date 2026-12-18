// Consult: the local model (Malleus) asks a cloud model how to reason about a problem. No data leaves: the
// question is generic, checked by a deterministic filter and by the local model before it is sent.
import * as path from 'path';
import { pathToFileURL } from 'url';
import { getDynamicImport, resolveEsmEntry } from '../utils/esm';
import { ACTIVITY_REGISTRY } from '../activity';
import { logger } from '../utils/logger';
import { checkQuestion } from './guard';

export interface CloudConfig {
  /** A pi-ai provider id (anthropic, openai, google, openrouter...), or any id with base_url for an OpenAI-compatible server. */
  provider: string;
  modelId: string;
  baseUrl: string;
  apiKey: string;
  maxPerHour: number;
  maxPerSession: number;
  maxQuestionChars: number;
  autoEscalate: boolean;
  timeoutMs: number;
}

export interface LocalModelConfig {
  baseUrl: string;
  modelId: string;
  apiKey: string;
}

export interface ConsultRequest {
  question: string;
  /** The task the local model works on: stays local, only used to spot words copied from it. */
  context?: string;
  source: 'tool' | 'escalation';
  /** Session or task label, for the per-session limit and the log. */
  session?: string;
}

export type ConsultStatus = 'answered' | 'blocked' | 'paused' | 'limited' | 'error';

export interface ConsultResult {
  status: ConsultStatus;
  answer?: string;
  reasons?: string[];
}

export interface ConsultEvent {
  at: Date;
  source: ConsultRequest['source'];
  session?: string;
  question: string;
  result: ConsultResult;
}

export type ConsultObserver = (event: ConsultEvent) => void | Promise<void>;

const CLOUD_SYSTEM_PROMPT = `You advise a local AI agent that works inside a company. You never see the company's data,
and you must not ask for it: the agent can only send you generic questions. Explain how to reason about the problem:
the approach, the steps, the checks, the pitfalls. Be concise and concrete. Answer in the language of the question.`;

const QUESTION_PROMPT = `You are stuck on a task. Write ONE generic question for an external advisor about how to
reason on the problem. The advisor must not learn anything about the company or the people involved, so the question
must not contain names of people or companies, addresses, emails, phone numbers, amounts, dates, codes, ids, file
names or text copied from the task. Describe the kind of problem in abstract terms. Write only the question.`;

const CHECK_PROMPT = `Does the following text contain any personal or business data: names of people or companies,
addresses, emails, phone numbers, amounts, dates, codes, ids, file names, or text copied from a document? Answer only
YES or NO.`;

/** Normalises the `ai.cloud` section; undefined when the feature is off. */
export function parseCloudConfig(raw: any): CloudConfig | undefined {
  if (!raw || typeof raw !== 'object' || !String(raw.model_id || '').trim()) return undefined;
  const num = (value: any, fallback: number) => (Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : fallback);
  return {
    provider: String(raw.provider || 'openai').trim(),
    modelId: String(raw.model_id).trim(),
    baseUrl: String(raw.base_url || '').trim(),
    apiKey: String(process.env.CLOUD_API_KEY || raw.api_key || '').trim(),
    maxPerHour: num(raw.max_per_hour, 10),
    maxPerSession: num(raw.max_per_session, 3),
    maxQuestionChars: num(raw.max_question_chars, 1500),
    autoEscalate: raw.auto_escalate !== false,
    timeoutMs: num(raw.timeout_seconds, 120) * 1000,
  };
}

function textOf(message: any): string {
  if (message?.stopReason === 'error' || message?.errorMessage) throw new Error(message.errorMessage || 'model error');
  return (message?.content || []).filter((b: any) => b?.type === 'text').map((b: any) => b.text).join('').trim();
}

export class ConsultService {
  private cloud?: CloudConfig;
  private local?: LocalModelConfig;
  private piAi: any = null;
  private models: any = null;
  private sentAt: number[] = [];
  private perSession = new Map<string, number>();
  private observers = new Set<ConsultObserver>();
  private tableReady = false;
  /** Set by the owner (e.g. from a chat module): consultations are refused while paused. */
  paused = false;

  configure(cloud: CloudConfig | undefined, local: LocalModelConfig | undefined): void {
    this.cloud = cloud;
    this.local = local?.baseUrl && local.modelId ? local : undefined;
    this.models = null;
    if (this.cloud && !this.local) logger.warning('consult: ai.cloud is set but the local model is not: consultations are refused');
    if (this.cloud) logger.info(`consult: on (${this.cloud.provider}/${this.cloud.modelId})`);
  }

  get enabled(): boolean {
    return Boolean(this.cloud && this.local);
  }

  get autoEscalate(): boolean {
    return this.enabled && Boolean(this.cloud?.autoEscalate);
  }

  get cloudModel(): string | null {
    return this.cloud ? `${this.cloud.provider}/${this.cloud.modelId}` : null;
  }

  /** Modules observe consultations (e.g. to mirror them in a chat); returns the unsubscribe function. */
  onConsult(observer: ConsultObserver): () => void {
    this.observers.add(observer);
    return () => this.observers.delete(observer);
  }

  async consult(request: ConsultRequest): Promise<ConsultResult> {
    const result = await this.run(request).catch((exc: any): ConsultResult => {
      logger.warning(`consult: ${exc?.message || exc}`);
      return { status: 'error', reasons: [String(exc?.message || exc)] };
    });
    const event: ConsultEvent = { at: new Date(), source: request.source, session: request.session, question: request.question, result };
    logger.info(`consult [${request.source}]: ${result.status}${result.reasons?.length ? ` (${result.reasons.join('; ')})` : ''}`);
    await this.record(event);
    for (const observer of this.observers) {
      try {
        await observer(event);
      } catch (exc: any) {
        logger.warning(`consult: observer failed: ${exc?.message || exc}`);
      }
    }
    return result;
  }

  private async run(request: ConsultRequest): Promise<ConsultResult> {
    const cloud = this.cloud;
    if (!cloud || !this.local) return { status: 'error', reasons: ['consultation is not configured'] };
    if (this.paused) return { status: 'paused', reasons: ['consultations are paused by the owner'] };

    const question = request.question.trim();
    const guard = checkQuestion(question, request.context || '', cloud.maxQuestionChars);
    if (!guard.ok) return { status: 'blocked', reasons: guard.reasons };
    const now = Date.now();
    this.sentAt = this.sentAt.filter((t) => now - t < 3600_000);
    if (cloud.maxPerHour && this.sentAt.length >= cloud.maxPerHour) {
      return { status: 'limited', reasons: [`limit of ${cloud.maxPerHour} consultations per hour reached`] };
    }
    const sessionKey = request.session || '';
    const used = this.perSession.get(sessionKey) || 0;
    if (sessionKey && cloud.maxPerSession && used >= cloud.maxPerSession) {
      return { status: 'limited', reasons: [`limit of ${cloud.maxPerSession} consultations for this session reached`] };
    }
    // Fail closed: if the local model cannot confirm the text is generic, nothing is sent.
    // Room for a reasoning model's thinking before its YES/NO.
    const verdict = await this.askLocal(CHECK_PROMPT, question, 1024);
    if (!/^\s*no\b/i.test(verdict)) {
      return { status: 'blocked', reasons: ['the local model found data in the question, or could not check it'] };
    }

    this.sentAt.push(now);
    if (this.perSession.size > 1000) this.perSession.clear(); // old sessions, not a leak
    if (sessionKey) this.perSession.set(sessionKey, used + 1);

    const models = await this.loadModels();
    const model = models.getModel(this.cloudProviderId(), cloud.modelId);
    if (!model) throw new Error(`cloud model ${cloud.provider}/${cloud.modelId} not found in the pi-ai catalog`);
    const reply = await models.completeSimple(
      model,
      { systemPrompt: CLOUD_SYSTEM_PROMPT, messages: [{ role: 'user', content: question, timestamp: Date.now() }] },
      { ...(cloud.apiKey || cloud.baseUrl ? { apiKey: cloud.apiKey || 'none' } : {}), signal: AbortSignal.timeout(cloud.timeoutMs), maxTokens: 2000 },
    );
    const answer = textOf(reply);
    if (!answer) return { status: 'error', reasons: ['the cloud model gave an empty answer'] };
    return { status: 'answered', answer };
  }

  /** The local model turns what it was doing into one generic question (used by the automatic escalation). */
  async writeQuestion(transcript: string): Promise<string> {
    return this.askLocal(QUESTION_PROMPT, transcript.slice(-12000), 400);
  }

  private async askLocal(instructions: string, text: string, maxTokens: number): Promise<string> {
    const models = await this.loadModels();
    const model = models.getModel('famulus-local', this.local!.modelId);
    const reply = await models.completeSimple(
      model,
      { systemPrompt: instructions, messages: [{ role: 'user', content: text, timestamp: Date.now() }] },
      { apiKey: this.local!.apiKey || 'none', signal: AbortSignal.timeout(this.cloud!.timeoutMs * 5), maxTokens },
    );
    return textOf(reply);
  }

  private cloudProviderId(): string {
    return this.cloud!.baseUrl ? 'famulus-cloud' : this.cloud!.provider;
  }

  // pi-ai is ESM-only: resolved from the core's node_modules.
  private async loadModels(): Promise<any> {
    if (this.models) return this.models;
    const dynamicImport = getDynamicImport();
    const entry = resolveEsmEntry('@earendil-works/pi-ai');
    const load = (rel: string) => dynamicImport(pathToFileURL(path.join(path.dirname(entry), rel)).href);
    this.piAi = this.piAi || await dynamicImport(pathToFileURL(entry).href);
    const { openAICompletionsApi } = await load('api/openai-completions.lazy.js');
    const { createProvider } = this.piAi;
    const cloud = this.cloud!;
    const local = this.local!;

    // Built-in providers only when the cloud is one of them; an OpenAI-compatible endpoint needs none.
    const models = cloud.baseUrl ? this.piAi.createModels() : (await load('providers/all.js')).builtinModels();
    const custom = (id: string, baseUrl: string, modelId: string) => createProvider({
      id,
      name: id,
      baseUrl,
      auth: { apiKey: { name: id, resolve: async () => ({ auth: {} }) } },
      models: [{
        id: modelId, name: modelId, api: 'openai-completions', provider: id, baseUrl, reasoning: false, input: ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 8000,
      }],
      api: openAICompletionsApi(),
    });
    models.setProvider(custom('famulus-local', local.baseUrl, local.modelId));
    if (cloud.baseUrl) models.setProvider(custom('famulus-cloud', cloud.baseUrl, cloud.modelId));
    this.models = models;
    return models;
  }

  private async record(event: ConsultEvent): Promise<void> {
    const db = ACTIVITY_REGISTRY.getDb();
    if (!db) return;
    try {
      await this.ensureTable(db);
      await db.queryRaw(
        'INSERT INTO consultations (source, session, status, question, reasons, answer, model) VALUES ($1,$2,$3,$4,$5,$6,$7)',
        [event.source, event.session || null, event.result.status, event.question,
          event.result.reasons?.join('; ') || null, event.result.answer || null, this.cloudModel],
      );
    } catch (exc: any) {
      logger.warning(`consult: log not saved: ${exc?.message || exc}`);
    }
  }

  private async ensureTable(db: any): Promise<void> {
    if (this.tableReady) return;
    await db.migrate(`CREATE TABLE IF NOT EXISTS consultations (
      id SERIAL PRIMARY KEY,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      source TEXT NOT NULL,
      session TEXT,
      status TEXT NOT NULL,
      question TEXT NOT NULL,
      reasons TEXT,
      answer TEXT,
      model TEXT
    )`);
    this.tableReady = true;
  }

  /** Last consultations, newest first (Web UI). */
  async recent(limit = 50): Promise<any[]> {
    const db = ACTIVITY_REGISTRY.getDb();
    if (!db) return [];
    await this.ensureTable(db);
    const res = await db.queryRaw('SELECT * FROM consultations ORDER BY id DESC LIMIT $1', [limit]);
    return res.rows || [];
  }
}

/** The process-wide service: the Web UI endpoint, the session client and the modules share it. */
export const CONSULT = new ConsultService();
