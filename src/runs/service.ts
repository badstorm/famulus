// Runs: work queued by modules and executed by the core through the agent harness, with owner requests, the idle
// timeout, the cloud escalation and the events of the bus.
import * as fs from 'fs';
import * as path from 'path';
import { EventEmitter } from 'events';
import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, notInArray, or, sql } from 'drizzle-orm';
import { affected, Db } from '../db/sqlite';
import { conversations, ownerRequests, runEvents, runs, workspaces } from '../db/schema';
import { THINKING_LEVELS, type AgentHarness, type HarnessAttachment, type HarnessEvent, type HarnessSession, type HarnessTool, type ThinkingLevel } from '../types/harness';
import { CONSULT } from '../consult/consult';
import { logger } from '../utils/logger';
import { Conversations, toWorkspace, Workspaces } from './workspaces';
import { runWrittenFiles, workspaceFiles, type WorkspaceFile } from './files';
import {
  appendHistory, conversationContext, ftsQuery, HistoryEntry, memoryInstructions, opening, SUMMARY_PROMPT, summaryInput,
} from './memory';
import {
  APPROVE, ApprovalDecision, ApprovalRequest, FINISHED_STATUSES, formatAnswers, OwnerAnswer, OwnerQuestion, OwnerRequest,
  OwnerRequestStatus, REJECT, Run, RunFinishedHandler, RunRequest, RunsConfig, RunStatus, RunSummary, Workspace,
} from './types';

/** Which runs to list: `origin` takes several (an app's filters). */
export interface RunFilter {
  status?: string;
  origin?: string | string[];
  workspaceId?: number;
  before?: number;
  limit?: number;
}

type RunRow = typeof runs.$inferSelect;

/** A follow-up on a run that has not finished: it waits for it. */
export class RunBusyError extends Error {
  constructor(readonly runId: number, readonly status: string) {
    super(`run ${runId} is ${status}: follow up once it has finished`);
  }
}
type RequestRow = typeof ownerRequests.$inferSelect;

const NOBODY_TO_ASK = 'Nobody can answer questions now. Go on with your best judgement and say what you assumed.';
// Event data longer than this is cut in run_events (a tool's arguments can hold a whole file).
const MAX_EVENT_CHARS = 20_000;

export interface RunServiceOptions {
  /** The agent's database; null until the database module is set up. */
  db: () => Db | null;
  /** Resolves once the database is set up. */
  dbReady: () => Promise<unknown>;
  /** Resolves once every module is set up: runs start after that. */
  allReady: () => Promise<unknown>;
  /** The initialized harness; rejects when there is none. */
  harness: () => Promise<AgentHarness>;
  events: EventEmitter;
  config: RunsConfig;
  /** The agent's system prompt: a run with memory gets it with the memory instructions added. */
  systemPrompt?: () => string;
  /** One completion of the local model (system, text → answer), for the conversations' summaries. */
  complete?: (system: string, text: string) => Promise<string>;
  /** Saves a notification from the agent's notify_owner tool. */
  notify?: (input: { text: string; runId: number }) => Promise<unknown>;
}

/** At most `size` holders; waiters (runs that come back from a question) go before new runs. */
export class Slots {
  private used = 0;
  private waiters: (() => void)[] = [];

  constructor(readonly size: number) {}

  tryAcquire(): boolean {
    if (this.used >= this.size || this.waiters.length) return false;
    this.used++;
    return true;
  }

  acquire(): Promise<void> {
    if (this.tryAcquire()) return Promise.resolve();
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  release(): void {
    const next = this.waiters.shift();
    if (next) next();
    else this.used = Math.max(0, this.used - 1);
  }
}

/** Calls `onIdle` when nothing touched it for `ms` (0 = never); paused while the run waits for the owner. */
class IdleTimer {
  private timer?: NodeJS.Timeout;
  private paused = false;

  constructor(private readonly ms: number, private readonly onIdle: () => void) {}

  touch(): void {
    if (!this.ms || this.paused) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(this.onIdle, this.ms);
  }

  pause(): void {
    this.paused = true;
    clearTimeout(this.timer);
  }

  resume(): void {
    this.paused = false;
    this.touch();
  }
}

/** A run being executed in this process. */
interface Live {
  session?: HarnessSession;
  idle: IdleTimer;
  /** Aborted by cancel(): stops a question's wait too. */
  abort: AbortController;
  stalled: boolean;
  cancelled: boolean;
}

function json(value: any): string {
  const text = JSON.stringify(value ?? null);
  return text.length > MAX_EVENT_CHARS ? JSON.stringify({ truncated: text.slice(0, MAX_EVENT_CHARS) }) : text;
}

function parse<T>(text: string | null | undefined, fallback: T): T {
  try {
    return text ? JSON.parse(text) : fallback;
  } catch {
    return fallback;
  }
}

/** The questions as the model sent them, cleaned: ids, labels and options as strings. */
export function normalizeQuestions(args: any): OwnerQuestion[] {
  const list = Array.isArray(args?.questions) ? args.questions : args?.question ? [{ question: args.question }] : [];
  return list.map((q: any, i: number) => ({
    id: String(q?.id || `q${i + 1}`),
    question: String(q?.question || '').trim(),
    ...(q?.detail ? { detail: String(q.detail) } : {}),
    options: (Array.isArray(q?.options) ? q.options : []).map((o: any) => typeof o === 'string'
      ? { value: o, label: o }
      : { value: String(o?.value ?? o?.label ?? ''), label: String(o?.label ?? o?.value ?? ''), ...(o?.detail ? { detail: String(o.detail) } : {}) })
      .filter((o: any) => o.value),
    ...(q?.multiple === true ? { multiple: true } : {}),
  })).filter((q: OwnerQuestion) => q.question);
}

/** The text of a run's answer file, inside its workspace only; null when missing or empty. */
function readAnswerFile(workspacePath: string, rel: string): string | null {
  const file = path.resolve(workspacePath, rel);
  if (!file.startsWith(path.resolve(workspacePath) + path.sep)) return null;
  try {
    return fs.readFileSync(file, 'utf8').trim() || null;
  } catch {
    return null;
  }
}

export class RunService {
  readonly workspaces: Workspaces;
  readonly conversations: Conversations;
  /** Answers to the agent's questions, and the ones still open. */
  readonly owner: {
    answer(requestId: number, answers: OwnerAnswer[] | null): Promise<boolean>;
    open(): Promise<OwnerRequest[]>;
    /** Requests by status, newest first. */
    list(status?: string, limit?: number): Promise<OwnerRequest[]>;
    get(requestId: number): Promise<OwnerRequest | null>;
    /**
     * Asks the owner to approve an action of run `runId` before the module does it; resolves with the decision.
     * The same key in the same run finds the same request (open or decided): safe to call again after a restart.
     */
    approve(runId: number, request: ApprovalRequest): Promise<ApprovalDecision>;
  };

  private readonly slots: Slots;
  private started: Promise<void> | null = null;
  private pumping = false;
  private pumpAgain = false;
  private readonly live = new Map<number, Live>();
  private readonly waiters = new Map<number, ((run: Run) => void)[]>();
  private readonly handlers = new Map<string, RunFinishedHandler>();
  private readonly delivering = new Set<number>();
  /** Conversation summaries being written, by conversation id. */
  private readonly summaries = new Map<number, Promise<void>>();
  /** Open questions of live runs, by request id. */
  private readonly asks = new Map<number, (answers: OwnerAnswer[] | null) => void>();

  constructor(private readonly opts: RunServiceOptions) {
    this.slots = new Slots(opts.config.maxParallel);
    this.workspaces = new Workspaces(() => this.db, () => opts.config.workspacesDir);
    this.conversations = new Conversations(() => this.db);
    this.owner = {
      answer: (requestId, answers) => this.answer(requestId, answers),
      open: () => this.openRequests(),
      list: (status, limit) => this.listRequests(status, limit),
      get: (requestId) => this.getRequest(requestId),
      approve: (runId, request) => this.approve(runId, request),
    };
  }

  private get db(): Db {
    const db = this.opts.db();
    if (!db) throw new Error('runs: the database is not available');
    return db;
  }

  get config(): RunsConfig {
    return this.opts.config;
  }

  /** Once per process, before the first run: runs a previous process left running become interrupted. */
  start(): Promise<void> {
    this.started = this.started || (async () => {
      await this.opts.dbReady();
      const left = await this.db.select({ id: runs.id }).from(runs).where(inArray(runs.status, ['running', 'waiting_owner']));
      if (left.length) {
        await this.db.update(runs).set({ status: 'interrupted', error: 'interrupted by a restart', finishedAt: new Date() })
          .where(inArray(runs.id, left.map((r) => r.id)));
        for (const { id } of left) await this.event(id, 'interrupted', { reason: 'restart' });
        logger.warning(`runs: ${left.length} run(s) left running by a previous process marked as interrupted`);
      }
      this.pump();
    })();
    return this.started;
  }

  /** Queues a run; returns its id. */
  async request(req: RunRequest): Promise<number> {
    await this.start();
    const workspace = typeof req.workspace === 'string' ? await this.workspaces.get(req.workspace) : req.workspace;
    if (!workspace?.id) throw new Error('a run needs a workspace');
    if (!String(req.prompt || '').trim()) throw new Error('a run needs a prompt');
    if (!String(req.origin || '').trim()) throw new Error('a run needs an origin');
    if (req.thinkingLevel !== undefined && !THINKING_LEVELS.includes(req.thinkingLevel)) {
      throw new Error(`invalid thinkingLevel: ${req.thinkingLevel}`);
    }
    const conversationId = req.conversation == null ? null : typeof req.conversation === 'number' ? req.conversation : req.conversation.id;
    return this.queue({
      workspaceId: workspace.id, conversationId, origin: req.origin, ref: req.ref ?? null, prompt: req.prompt,
      attachments: req.attachments?.length ? JSON.stringify(req.attachments) : null, continueSession: req.continueSession === true,
      thinkingLevel: req.thinkingLevel ?? null,
      title: req.title?.trim() || null, files: req.files?.trim() || null, memory: req.memory !== false,
      requester: req.requester?.trim() || null, principal: req.principal?.trim() || 'owner',
      answerFile: req.answerFile?.trim() || null,
    });
  }

  private async queue(values: typeof runs.$inferInsert): Promise<number> {
    const [row] = await this.db.insert(runs).values(values).returning();
    const attachments = parse<HarnessAttachment[]>(row.attachments, []);
    await this.event(row.id, 'prompt', { text: row.prompt, attachments: attachments.map((a) => a.name || a.mimeType) });
    this.emit('run.queued', { run: await this.toRun(row), summary: await this.runSummary(row.id) });
    this.pump();
    return row.id;
  }

  /** The run once it has finished (done, error or interrupted). */
  async wait(id: number): Promise<Run> {
    await this.start();
    const row = await this.row(id);
    if (!row) throw new Error(`run ${id} not found`);
    if (FINISHED_STATUSES.includes(row.status as RunStatus)) return this.toRun(row);
    return new Promise((resolve) => this.waiters.set(id, [...(this.waiters.get(id) || []), resolve]));
  }

  async get(id: number): Promise<Run | null> {
    const row = await this.row(id);
    return row ? this.toRun(row) : null;
  }

  /** Runs, newest first: by status, origin or workspace, `before` an id for the next page. */
  async list(filter: RunFilter = {}): Promise<Run[]> {
    const out: Run[] = [];
    for (const row of await this.rows(filter)) out.push(await this.toRun(row));
    return out;
  }

  /** The runs as summaries (newest first), with their open requests and latest decision, in a few queries. */
  async listSummaries(filter: RunFilter = {}): Promise<RunSummary[]> {
    return this.toSummaries(await this.rows(filter));
  }

  /** One run's summary, or null. */
  async runSummary(id: number): Promise<RunSummary | null> {
    const row = await this.row(id);
    return row ? (await this.toSummaries([row]))[0] : null;
  }

  private async rows(filter: RunFilter): Promise<RunRow[]> {
    await this.start();
    const origins = ([] as string[]).concat(filter.origin || []).map((o) => o.trim()).filter(Boolean);
    const where = [
      filter.status ? eq(runs.status, filter.status) : undefined,
      origins.length ? inArray(runs.origin, origins) : undefined,
      filter.workspaceId ? eq(runs.workspaceId, filter.workspaceId) : undefined,
      filter.before ? lt(runs.id, filter.before) : undefined,
    ].filter(Boolean) as any[];
    const limit = Math.min(Math.max(1, filter.limit || 50), 500);
    return this.db.select().from(runs).where(where.length ? and(...where) : undefined).orderBy(desc(runs.id)).limit(limit);
  }

  private async toSummaries(rows: RunRow[]): Promise<RunSummary[]> {
    if (!rows.length) return [];
    const ids = rows.map((r) => r.id);
    const open = await this.db.select({ runId: ownerRequests.runId, n: sql<number>`count(*)` }).from(ownerRequests)
      .where(and(inArray(ownerRequests.runId, ids), eq(ownerRequests.status, 'open'))).groupBy(ownerRequests.runId);
    const openBy = new Map(open.map((o) => [o.runId, Number(o.n)]));
    const decisions = new Map<number, RunSummary['decision']>();
    const approvals = await this.db.select().from(runEvents)
      .where(and(inArray(runEvents.runId, ids), eq(runEvents.type, 'approval'))).orderBy(asc(runEvents.id));
    for (const e of approvals) {
      const data = parse<any>(e.data, {});
      if (data.status === 'open') continue;
      decisions.set(e.runId, {
        action: String(data.action || ''), approved: data.approved === true, status: String(data.status || ''),
        note: data.note ? String(data.note) : null, at: e.at,
      });
    }
    const wsIds = [...new Set(rows.map((r) => r.workspaceId))];
    const wsRows = await this.db.select().from(workspaces).where(inArray(workspaces.id, wsIds));
    const wsBy = new Map(wsRows.map((w) => [w.id, w]));
    // Each workspace is walked once, however many of its runs are listed.
    const filesBy = new Map<number, WorkspaceFile[]>();
    const written = (row: RunRow): number => {
      const ws = wsBy.get(row.workspaceId);
      if (!ws || !row.startedAt) return 0;
      if (!filesBy.has(ws.id)) filesBy.set(ws.id, workspaceFiles(ws.path));
      return runWrittenFiles(ws.path, row, filesBy.get(ws.id)).length;
    };
    return rows.map((row) => {
      const ws = wsBy.get(row.workspaceId);
      return {
        id: row.id, status: row.status as RunStatus, origin: row.origin, title: row.title,
        request: opening(row.prompt, 200), answer: opening(row.answer, 200), error: row.error, requester: row.requester,
        workspace: { id: row.workspaceId, key: ws?.key || '', name: ws?.name || '' },
        parentRunId: row.parentRunId, openRequests: openBy.get(row.id) || 0, written: written(row), decision: decisions.get(row.id) || null,
        createdAt: row.createdAt, startedAt: row.startedAt, finishedAt: row.finishedAt,
      };
    });
  }

  /** How many runs are in each status. */
  async counts(): Promise<Record<string, number>> {
    await this.start();
    const rows = await this.db.select({ status: runs.status, n: sql<number>`count(*)` }).from(runs).groupBy(runs.status);
    return Object.fromEntries(rows.map((r) => [r.status, Number(r.n)]));
  }

  /** The events of a run, in order: prompt, message, tool_start, tool_end, request, answer, escalation, error, end. */
  async events(id: number): Promise<{ at: Date; type: string; data: any }[]> {
    const rows = await this.db.select().from(runEvents).where(eq(runEvents.runId, id)).orderBy(asc(runEvents.id));
    return rows.map((r) => ({ at: r.at, type: r.type, data: parse(r.data, null) }));
  }

  /**
   * The handler of `origin` gets every run it requested once finished, also the ones that finished (or were
   * interrupted) while it was not listening, e.g. before a restart. At least once: a crash during the handler
   * delivers the run again.
   */
  onFinished(origin: string, handler: RunFinishedHandler): () => void {
    this.handlers.set(origin, handler);
    void this.opts.allReady().then(() => this.start()).then(() => this.deliverPending(origin))
      .catch((exc) => logger.warning(`runs: finished runs of ${origin} not delivered: ${exc?.message || exc}`));
    return () => {
      if (this.handlers.get(origin) === handler) this.handlers.delete(origin);
    };
  }

  /** Stops a queued or running run: it ends interrupted. */
  async cancel(id: number): Promise<boolean> {
    await this.start();
    const live = this.live.get(id);
    if (live) {
      live.cancelled = true;
      live.abort.abort();
      await live.session?.abort().catch(() => {});
      return true;
    }
    const res = await this.db.update(runs).set({ status: 'interrupted', error: 'cancelled', finishedAt: new Date() })
      .where(and(eq(runs.id, id), eq(runs.status, 'queued')));
    if (!affected(res)) return false;
    await this.afterFinish(id);
    return true;
  }

  /**
   * The owner follows up on a finished run ("make it more formal"): a child run continues it, in the same workspace and
   * conversation, resuming its harness session, with its origin, ref, files and answer file, so the module that owns it
   * delivers the result the same way (an email's reply is asked for approval again). The parent's open requests are
   * cancelled: the new version replaces the one waiting. Null when there is no such run.
   */
  async followUp(
    id: number,
    request: { prompt: string; requester?: string | null; attachments?: HarnessAttachment[] },
  ): Promise<number | null> {
    await this.start();
    const prompt = String(request.prompt || '').trim();
    if (!prompt) throw new Error('a follow-up needs a prompt');
    const parent = await this.row(id);
    if (!parent) return null;
    if (!FINISHED_STATUSES.includes(parent.status as RunStatus)) throw new RunBusyError(id, parent.status);
    const open = await this.db.select().from(ownerRequests).where(and(eq(ownerRequests.runId, id), eq(ownerRequests.status, 'open')));
    for (const req of open) {
      const res = await this.db.update(ownerRequests).set({ status: 'cancelled' })
        .where(and(eq(ownerRequests.id, req.id), eq(ownerRequests.status, 'open')));
      if (!affected(res)) continue;
      this.emit('request.answered', { requestId: req.id, runId: id, status: 'cancelled', answers: [] });
      this.asks.get(req.id)?.(null);
    }
    const file = parent.answerFile ? `\n\nWrite the new version in ${parent.answerFile}: that file is what is delivered.` : '';
    const child = await this.queue({
      workspaceId: parent.workspaceId, conversationId: parent.conversationId, origin: parent.origin, ref: parent.ref,
      prompt: `The owner follows up on this work:\n\n${prompt}${file}`,
      resume: parent.harnessRef, parentRunId: parent.id, title: parent.title, files: parent.files, memory: parent.memory,
      requester: request.requester ?? null, principal: parent.principal, answerFile: parent.answerFile,
      attachments: request.attachments?.length ? JSON.stringify(request.attachments) : null,
    });
    if (open.length) logger.info(`Run [${id}]: ${open.length} open request(s) cancelled by the follow-up run [${child}]`);
    return child;
  }

  /** The runs that continue this one: follow-ups and answers after a restart, oldest first. */
  async children(id: number): Promise<{ id: number; status: RunStatus; createdAt: Date }[]> {
    await this.start();
    const rows = await this.db.select({ id: runs.id, status: runs.status, createdAt: runs.createdAt }).from(runs)
      .where(eq(runs.parentRunId, id)).orderBy(asc(runs.id));
    return rows.map((r) => ({ id: r.id, status: r.status as RunStatus, createdAt: r.createdAt }));
  }

  // Starts queued runs while there are free slots. A second call during a pass makes it look again.
  private pump(): void {
    this.pumpAgain = true;
    if (this.pumping || !this.started) return;
    this.pumping = true;
    void (async () => {
      try {
        await this.opts.allReady();
        while (this.pumpAgain) {
          this.pumpAgain = false;
          while (this.slots.tryAcquire()) {
            const row = await this.claim().catch((exc) => {
              logger.error(`runs: cannot read the queue: ${exc?.message || exc}`);
              return undefined;
            });
            if (!row) {
              this.slots.release();
              break;
            }
            void this.execute(row);
          }
        }
      } finally {
        this.pumping = false;
      }
    })();
  }

  // The oldest queued run whose conversation has no run in progress, marked running.
  private async claim(): Promise<RunRow | undefined> {
    const busy = this.db.select({ id: runs.conversationId }).from(runs)
      .where(and(inArray(runs.status, ['running', 'waiting_owner']), isNotNull(runs.conversationId)));
    const next = this.db.select({ id: runs.id }).from(runs)
      .where(and(eq(runs.status, 'queued'), or(isNull(runs.conversationId), notInArray(runs.conversationId, busy))))
      .orderBy(asc(runs.id)).limit(1);
    const [row] = await this.db.update(runs).set({ status: 'running', startedAt: new Date() })
      .where(and(eq(runs.id, sql`(${next})`), eq(runs.status, 'queued'))).returning();
    return row;
  }

  private async execute(row: RunRow): Promise<void> {
    const idleMs = this.opts.config.idleTimeoutMinutes * 60_000;
    const live: Live = {
      idle: new IdleTimer(idleMs, () => this.stall(row.id)),
      abort: new AbortController(),
      stalled: false,
      cancelled: false,
    };
    this.live.set(row.id, live);
    let status: RunStatus = 'done';
    let answer = '';
    let error: string | null = null;
    let harnessRef = row.harnessRef;
    let workspace: Workspace | null = null;
    try {
      workspace = await this.workspaces.byId(row.workspaceId);
      if (!workspace) throw new Error(`workspace ${row.workspaceId} not found`);
      fs.mkdirSync(workspace.path, { recursive: true });
      this.emit('run.started', { run: await this.toRun(row), summary: await this.runSummary(row.id) });
      logger.info(`Run [${row.id}] started (${row.origin}${row.ref ? ` ${row.ref}` : ''}) in ${workspace.path}`);
      const conversation = row.conversationId ? await this.conversations.byId(row.conversationId) : null;
      const resume = row.resume || (row.continueSession ? conversation?.harnessRef : null) || undefined;
      // The previous run's summary of this conversation, if it is still being written.
      if (conversation && row.memory && !resume) {
        await this.summaries.get(conversation.id);
        conversation.summary = (await this.conversations.byId(conversation.id))?.summary ?? conversation.summary;
      }
      const base = this.opts.systemPrompt?.();
      const systemPrompt = row.memory && base ? `${base}\n\n${memoryInstructions(workspace.path)}` : base;
      // A new session in a conversation starts from its summary and its earlier runs; a resumed one has them.
      const text = row.memory && conversation && !resume
        ? conversationContext(conversation.summary, await this.earlierRuns(row), row.prompt)
        : row.prompt;
      const harness = await this.opts.harness();
      const session = await harness.openSession({
        cwd: workspace.path, tools: this.tools(row, live), resume, ...(systemPrompt ? { systemPrompt } : {}),
        ...(row.thinkingLevel ? { thinkingLevel: row.thinkingLevel as ThinkingLevel } : {}),
      });
      live.session = session;
      harnessRef = session.resumeRef || null;
      await this.db.update(runs).set({ harnessRef }).where(eq(runs.id, row.id));
      const unsubscribe = session.subscribe((event) => this.onHarnessEvent(row.id, live, event));
      try {
        answer = await this.prompt(session, live, text, parse<HarnessAttachment[]>(row.attachments, []));
        if ((live.stalled || !answer.trim()) && !live.cancelled && CONSULT.autoEscalate && !row.escalated) {
          const advice = await this.escalate(row.id);
          if (advice) {
            live.stalled = false;
            answer = await this.prompt(session, live,
              `An external advisor, who does not see your data, suggests how to approach the problem:\n\n${advice}\n\n`
              + 'Check this advice against what you see, then continue and complete the task.');
          }
        }
      } finally {
        unsubscribe();
        live.idle.pause();
        await session.dispose().catch(() => {});
      }
      if (live.cancelled) {
        status = 'interrupted';
        error = 'cancelled';
      } else if (live.stalled) {
        status = 'error';
        error = `no progress for ${this.opts.config.idleTimeoutMinutes} minutes: the run was stopped`;
      } else if (!answer.trim()) {
        status = 'error';
        error = `The agent (${harness.id}) returned an empty answer and no error: check the model server, the model and its key`;
      }
    } catch (exc: any) {
      status = live.cancelled ? 'interrupted' : 'error';
      error = live.cancelled ? 'cancelled' : String(exc?.message || exc);
    } finally {
      live.idle.pause();
      this.live.delete(row.id);
    }
    // The real answer is in a file (an email's reply): it becomes the run's answer; the last words stay in the events.
    if (status === 'done' && row.answerFile && workspace) {
      const written = readAnswerFile(workspace.path, row.answerFile);
      if (written) answer = written;
    }
    try {
      await this.db.update(runs).set({ status, answer: answer || null, error, harnessRef, finishedAt: new Date() })
        .where(eq(runs.id, row.id));
      if (row.conversationId && harnessRef) {
        await this.db.update(conversations).set({ harnessRef, updatedAt: new Date() }).where(eq(conversations.id, row.conversationId));
      }
      await this.db.update(workspaces).set({ lastRunAt: new Date() }).where(eq(workspaces.id, row.workspaceId));
      await this.event(row.id, 'end', { status, error });
    } catch (exc: any) {
      logger.error(`Run [${row.id}] not saved: ${exc?.message || exc}`);
    }
    if (row.memory && workspace) this.writeHistory(row, workspace, status, answer, error);
    if (status === 'done') logger.info(`Run [${row.id}] done`);
    else logger.warning(`Run [${row.id}] ${status}: ${error}`);
    this.slots.release();
    this.pump();
    // The result first (the email's reply): the summary is for the next run of the conversation, which waits for it.
    await this.afterFinish(row.id);
    if (row.memory && status === 'done' && row.conversationId) await this.summarize(row, row.conversationId, answer);
  }

  // One prompt to the session; a stall or a cancel ends it with what was produced.
  private async prompt(session: HarnessSession, live: Live, text: string, attachments?: HarnessAttachment[]): Promise<string> {
    live.idle.touch();
    try {
      return (await session.prompt(text, attachments?.length ? attachments : undefined)) || '';
    } catch (exc) {
      if (live.stalled || live.cancelled) return '';
      throw exc;
    }
  }

  // The conversation's earlier runs with an answer, oldest first (the last 10).
  private async earlierRuns(row: RunRow): Promise<HistoryEntry[]> {
    if (!row.conversationId) return [];
    const rows = await this.db.select().from(runs)
      .where(and(eq(runs.conversationId, row.conversationId), lt(runs.id, row.id), eq(runs.status, 'done')))
      .orderBy(desc(runs.id)).limit(10);
    return rows.reverse().map((r) => this.historyEntry(r));
  }

  private historyEntry(r: RunRow, overrides: Partial<HistoryEntry> = {}): HistoryEntry {
    return {
      id: r.id, at: r.startedAt || r.createdAt, title: r.title, prompt: r.prompt, status: r.status, answer: r.answer,
      error: r.error, files: r.files, ...overrides,
    };
  }

  // history.md gets the run's line.
  private writeHistory(row: RunRow, workspace: Workspace, status: RunStatus, answer: string, error: string | null): void {
    try {
      appendHistory(workspace.path, this.historyEntry(row, { status, answer, error }));
    } catch (exc: any) {
      logger.warning(`Run [${row.id}]: history.md not written: ${exc?.message || exc}`);
    }
  }

  // The conversation's summary takes in the exchange. A run of the same conversation that starts meanwhile waits for it.
  private summarize(row: RunRow, conversationId: number, answer: string): Promise<void> {
    if (!this.opts.complete || !this.opts.config.summaries) return Promise.resolve();
    const complete = this.opts.complete;
    const previous = this.summaries.get(conversationId) || Promise.resolve();
    const job = previous.then(async () => {
      try {
        const conversation = await this.conversations.byId(conversationId);
        const summary = await complete(SUMMARY_PROMPT, summaryInput(conversation?.summary ?? null, row.prompt, answer, row.title));
        if (summary) {
          await this.db.update(conversations).set({ summary, updatedAt: new Date() }).where(eq(conversations.id, conversationId));
        }
        logger.info(`Run [${row.id}]: conversation summary updated`);
      } catch (exc: any) {
        logger.warning(`Run [${row.id}]: conversation summary not updated: ${exc?.message || exc}`);
      }
    });
    this.summaries.set(conversationId, job);
    void job.finally(() => {
      if (this.summaries.get(conversationId) === job) this.summaries.delete(conversationId);
    });
    return job;
  }

  /** Earlier runs matching the words of `query`, best first: in the workspace, or everywhere with `allWorkspaces`. */
  async search(query: string, opts: { workspaceId?: number; excludeRunId?: number; limit?: number } = {}): Promise<Run[]> {
    const match = ftsQuery(query);
    if (!match) return [];
    const limit = Math.min(Math.max(1, opts.limit || 5), 20);
    const rows = this.db.all<{ id: number }>(sql`
      SELECT r.id AS id FROM runs_fts JOIN runs r ON r.id = runs_fts.rowid
      WHERE runs_fts MATCH ${match} AND r.status = 'done'
        ${opts.workspaceId ? sql`AND r.workspace_id = ${opts.workspaceId}` : sql``}
        ${opts.excludeRunId ? sql`AND r.id != ${opts.excludeRunId}` : sql``}
      ORDER BY bm25(runs_fts) LIMIT ${limit}`);
    const out: Run[] = [];
    for (const { id } of rows) {
      const run = await this.get(id);
      if (run) out.push(run);
    }
    return out;
  }

  private stall(id: number): void {
    const live = this.live.get(id);
    if (!live || live.cancelled) return;
    live.stalled = true;
    logger.warning(`Run [${id}]: no progress for ${this.opts.config.idleTimeoutMinutes} minutes, stopping it`);
    void this.event(id, 'stalled', { minutes: this.opts.config.idleTimeoutMinutes });
    void live.session?.abort().catch(() => {});
  }

  // Once per run: the local model writes a generic question from the run's events, the cloud model answers it.
  private async escalate(id: number): Promise<string | null> {
    await this.db.update(runs).set({ escalated: true }).where(eq(runs.id, id));
    try {
      const transcript = (await this.events(id))
        .filter((e) => ['prompt', 'message', 'tool_start', 'error'].includes(e.type))
        .map((e) => `[${e.type}] ${e.data?.text ?? e.data?.message ?? JSON.stringify(e.data)}`)
        .join('\n');
      if (!transcript) return null;
      const question = await CONSULT.writeQuestion(transcript);
      const result = await CONSULT.consult({ question, context: transcript, source: 'escalation', session: `run:${id}` });
      await this.event(id, 'escalation', { status: result.status, question, reasons: result.reasons });
      return result.status === 'answered' ? result.answer || null : null;
    } catch (exc: any) {
      logger.warning(`Run [${id}]: escalation failed: ${exc?.message || exc}`);
      return null;
    }
  }

  private onHarnessEvent(runId: number, live: Live, event: HarnessEvent): void {
    live.idle.touch();
    switch (event.type) {
      case 'text':
        this.emit('run.text', { runId, delta: event.delta });
        break;
      case 'message':
        if (event.text.trim()) void this.event(runId, 'message', { text: event.text });
        break;
      case 'tool_start':
        void this.event(runId, 'tool_start', { toolCallId: event.toolCallId, name: event.name, args: event.args });
        this.emit('run.tool', { runId, phase: 'start', toolCallId: event.toolCallId, name: event.name, args: event.args });
        break;
      case 'tool_end':
        void this.event(runId, 'tool_end', { toolCallId: event.toolCallId, name: event.name, isError: event.isError });
        this.emit('run.tool', { runId, phase: 'end', toolCallId: event.toolCallId, name: event.name, isError: event.isError });
        break;
      case 'error':
        void this.event(runId, 'error', { message: event.message });
        break;
    }
  }

  // The core's tools for a run's session.
  private tools(row: RunRow, live: Live): HarnessTool[] {
    const tools: HarnessTool[] = [{
      name: 'ask_owner',
      description: 'Ask the owner (the person you work for) one or more questions and wait for the answers. Use it '
        + 'when you need a decision or information only the owner has; offer options when the answer is a choice. '
        + 'If nobody answers in time you are told so: go on with your best judgement and say what you assumed.',
      parameters: {
        type: 'object',
        properties: {
          message: { type: 'string', description: 'What the owner needs to know to answer: the situation, briefly' },
          questions: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', description: 'A short id of the question' },
                question: { type: 'string' },
                detail: { type: 'string' },
                options: {
                  type: 'array',
                  description: 'The choices, if any; the owner can also answer with free text',
                  items: {
                    type: 'object',
                    properties: { value: { type: 'string' }, label: { type: 'string' }, detail: { type: 'string' } },
                    required: ['value', 'label'],
                  },
                },
                multiple: { type: 'boolean', description: 'Whether several options can be chosen' },
              },
              required: ['question'],
            },
          },
        },
        required: ['questions'],
      },
      execute: (args, signal) => this.ask(row, live, args, signal),
    }, {
      name: 'notify_owner',
      description: 'Send the owner a short update on what you are doing or what you found, while you work: it reaches '
        + 'them on every client. Use it for progress worth knowing (a long task, a result ready), not for questions: '
        + 'for those use ask_owner.',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'The update to the owner, a few lines at most' },
        },
        required: ['text'],
      },
      execute: async (args) => {
        const text = String(args?.text || '').trim();
        if (!text) return 'Write the update.';
        if (!this.opts.notify) return 'Notifications are not available.';
        await this.opts.notify({ text, runId: row.id });
        return 'Notified the owner.';
      },
    }, {
      name: 'search_history',
      description: 'Search the earlier work by words (names, subjects, codes): you get the matching requests, when '
        + 'they came, your answers and where their files are. Use it when a request refers to something earlier.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'The words to look for' },
          limit: { type: 'number', description: 'How many results, at most 20 (default 5)' },
        },
        required: ['query'],
      },
      execute: async (args) => {
        const found = await this.search(String(args?.query || ''), {
          workspaceId: this.opts.config.searchAllWorkspaces ? undefined : row.workspaceId,
          excludeRunId: row.id,
          limit: Number(args?.limit) || 5,
        });
        if (!found.length) return 'Nothing found.';
        return found.map((r) => [
          `run ${r.id} · ${(r.startedAt || r.createdAt).toISOString().slice(0, 16).replace('T', ' ')}`
            + `${r.workspace.id !== row.workspaceId ? ` · ${r.workspace.name}` : ''} · ${r.title || r.prompt.split('\n')[0].slice(0, 120)}`,
          `  request: ${r.prompt.slice(0, 600)}`,
          `  answer: ${r.answer.slice(0, 1200)}`,
          ...(r.files ? [`  files: ${path.join(r.workspace.path, r.files)}`] : []),
        ].join('\n')).join('\n\n');
      },
    }];
    if (CONSULT.enabled) {
      tools.push({
        name: 'consult_cloud',
        description: 'Ask a stronger external model how to reason about a hard problem, when you are stuck or before a '
          + 'decision that is hard to undo. The advisor never sees your data: write ONE generic, abstract question about '
          + 'the kind of problem, with no names of people or companies, addresses, emails, phone numbers, amounts, dates, '
          + 'codes, ids, file names or text copied from the task. A question with data is refused and you must rewrite it.',
        parameters: {
          type: 'object',
          properties: { question: { type: 'string', description: 'The generic question, in abstract terms' } },
          required: ['question'],
        },
        execute: async (args) => {
          const result = await CONSULT.consult({
            question: String(args?.question || ''), context: row.prompt, source: 'tool', session: `run:${row.id}`,
          });
          return result.status === 'answered'
            ? result.answer || ''
            : `The question was not sent (${result.status}): ${(result.reasons || []).join('; ')}`;
        },
      });
    }
    return tools;
  }

  // ask_owner: saved first, then the run waits without holding a slot.
  private async ask(row: RunRow, live: Live, args: any, signal: AbortSignal): Promise<string> {
    const questions = normalizeQuestions(args);
    if (!questions.length) return 'Write at least one question.';
    if (this.opts.events.listenerCount('run.request') === 0) return NOBODY_TO_ASK;
    const timeoutMs = this.opts.config.askTimeoutMinutes * 60_000;
    const [req] = await this.db.insert(ownerRequests).values({
      runId: row.id, message: String(args?.message || '').trim() || null, questions: JSON.stringify(questions),
      expiresAt: timeoutMs ? new Date(Date.now() + timeoutMs) : null,
    }).returning();
    await this.db.update(runs).set({ status: 'waiting_owner' }).where(eq(runs.id, row.id));
    await this.event(row.id, 'request', { requestId: req.id, message: req.message, questions });
    logger.info(`Run [${row.id}] asks the owner: ${questions.map((q) => q.question).join(' | ')}`);
    live.idle.pause();
    this.slots.release();
    this.pump();
    const request = this.toRequest(req, questions, row, (await this.workspaces.byId(row.workspaceId)) || undefined);
    let outcome: OwnerAnswer[] | null | 'expired' | 'aborted';
    let timer: NodeJS.Timeout | undefined;
    try {
      outcome = await new Promise((resolve) => {
        this.asks.set(req.id, resolve);
        if (timeoutMs) timer = setTimeout(() => resolve('expired'), timeoutMs);
        const aborted = () => resolve('aborted');
        if (signal?.aborted || live.abort.signal.aborted) return aborted();
        signal?.addEventListener('abort', aborted, { once: true });
        live.abort.signal.addEventListener('abort', aborted, { once: true });
        this.emit('run.request', { request });
      });
    } finally {
      clearTimeout(timer);
      this.asks.delete(req.id);
    }
    if (outcome === 'expired' || outcome === 'aborted') {
      await this.db.update(ownerRequests).set({ status: outcome === 'expired' ? 'expired' : 'cancelled' })
        .where(and(eq(ownerRequests.id, req.id), eq(ownerRequests.status, 'open')));
      await this.event(row.id, 'answer', { requestId: req.id, status: outcome });
    }
    await this.slots.acquire();
    await this.db.update(runs).set({ status: 'running' }).where(and(eq(runs.id, row.id), eq(runs.status, 'waiting_owner')));
    live.idle.resume();
    if (outcome === 'aborted') return 'The question was withdrawn.';
    return formatAnswers(questions, outcome === 'expired' ? null : outcome, outcome === 'expired');
  }

  private async answer(requestId: number, answers: OwnerAnswer[] | null): Promise<boolean> {
    await this.start();
    const clean = (answers || []).map((a) => ({
      id: String(a.id), values: (a.values || []).map(String), ...(a.text?.trim() ? { text: a.text.trim() } : {}),
    })).filter((a) => a.values.length || a.text);
    const status = clean.length ? 'answered' : 'skipped';
    const res = await this.db.update(ownerRequests).set({ status, answers: JSON.stringify(clean), answeredAt: new Date() })
      .where(and(eq(ownerRequests.id, requestId), eq(ownerRequests.status, 'open')));
    if (!affected(res)) return false;
    const [req] = await this.db.select().from(ownerRequests).where(eq(ownerRequests.id, requestId));
    await this.event(req.runId, 'answer', { requestId, status, answers: clean });
    this.emit('request.answered', { requestId, runId: req.runId, status, answers: clean });
    const waiting = this.asks.get(requestId);
    if (waiting) {
      waiting(clean.length ? clean : null);
      return true;
    }
    // The run that asked was interrupted (a restart): a new run continues its harness session with the answer.
    // An approval is read again by the module that asked, when its run is delivered again.
    const asked = req.kind === 'question' ? await this.row(req.runId) : undefined;
    if (asked) {
      const questions = parse<OwnerQuestion[]>(req.questions, []);
      const id = await this.queue({
        workspaceId: asked.workspaceId, conversationId: asked.conversationId, origin: asked.origin, ref: asked.ref,
        prompt: `Earlier you asked the owner, and the work stopped before the answer came.\n\n${formatAnswers(questions, clean.length ? clean : null)}\n\nContinue the task.`,
        resume: asked.harnessRef, parentRunId: asked.id, title: asked.title, files: asked.files, memory: asked.memory,
      });
      logger.info(`Run [${asked.id}]: the owner answered after a restart, run [${id}] continues it`);
    }
    return true;
  }

  // An approval: one question with the options approve and reject, so every client answers it like a question.
  private async approve(runId: number, request: ApprovalRequest): Promise<ApprovalDecision> {
    await this.start();
    const key = String(request.key || '').trim();
    const action = String(request.action || '').trim();
    if (!key || !action) throw new Error('an approval needs a key and an action');
    const run = await this.row(runId);
    if (!run) throw new Error(`run ${runId} not found`);
    let [req] = await this.db.select().from(ownerRequests)
      .where(and(eq(ownerRequests.runId, runId), eq(ownerRequests.kind, 'approval'), eq(ownerRequests.key, key)));
    if (!req) {
      const timeoutMs = this.opts.config.approvalTimeoutMinutes * 60_000;
      const questions: OwnerQuestion[] = [{
        id: 'decision', question: action, detail: request.detail?.trim() || undefined, multiple: false,
        options: [{ value: APPROVE, label: 'Approve' }, { value: REJECT, label: 'Reject' }],
      }];
      [req] = await this.db.insert(ownerRequests).values({
        runId, kind: 'approval', key, message: `Approval needed: ${action}`, questions: JSON.stringify(questions),
        expiresAt: timeoutMs ? new Date(Date.now() + timeoutMs) : null,
      }).returning();
      await this.event(runId, 'approval', { requestId: req.id, key, action, status: 'open' });
      logger.info(`Run [${runId}] asks for approval: ${action}`);
      this.emit('run.request', { request: await this.toRequestAsync(req, run) });
    }
    if (req.status === 'open') {
      const left = req.expiresAt ? req.expiresAt.getTime() - Date.now() : 0;
      let timer: NodeJS.Timeout | undefined;
      const outcome = await new Promise<OwnerAnswer[] | null | 'expired'>((resolve) => {
        const prev = this.asks.get(req.id);
        // Several callers (a delivery again after a restart) wait for the same request.
        this.asks.set(req.id, (answers) => { prev?.(answers); resolve(answers); });
        if (req.expiresAt) timer = setTimeout(() => resolve('expired'), Math.max(0, left));
      }).finally(() => clearTimeout(timer));
      this.asks.delete(req.id);
      if (outcome === 'expired') {
        await this.db.update(ownerRequests).set({ status: 'expired' })
          .where(and(eq(ownerRequests.id, req.id), eq(ownerRequests.status, 'open')));
      }
      [req] = await this.db.select().from(ownerRequests).where(eq(ownerRequests.id, req.id));
    }
    const answers = parse<OwnerAnswer[]>(req.answers, []);
    const decision = answers.find((a) => a.id === 'decision');
    const approved = req.status === 'answered' && !!decision?.values?.includes(APPROVE) && !decision.values.includes(REJECT);
    const note = decision?.text || undefined;
    const status = req.status as OwnerRequestStatus;
    await this.event(runId, 'approval', { requestId: req.id, key, action, status, approved, note });
    logger.info(`Run [${runId}] approval "${action}": ${approved ? 'approved' : `not approved (${status})`}${note ? ` · ${note}` : ''}`);
    return { approved, status, note, requestId: req.id };
  }

  private async listRequests(status = 'open', limit = 50): Promise<OwnerRequest[]> {
    await this.start();
    const rows = await this.db.select().from(ownerRequests)
      .where(status === 'all' ? undefined : eq(ownerRequests.status, status))
      .orderBy(desc(ownerRequests.id)).limit(Math.min(Math.max(1, limit), 500));
    const out: OwnerRequest[] = [];
    for (const req of rows) {
      const run = await this.row(req.runId);
      if (run) out.push(await this.toRequestAsync(req, run));
    }
    return out;
  }

  private async getRequest(requestId: number): Promise<OwnerRequest | null> {
    await this.start();
    const [req] = await this.db.select().from(ownerRequests).where(eq(ownerRequests.id, requestId));
    const run = req ? await this.row(req.runId) : undefined;
    return req && run ? this.toRequestAsync(req, run) : null;
  }

  private async openRequests(): Promise<OwnerRequest[]> {
    await this.start();
    const rows = await this.db.select().from(ownerRequests).where(eq(ownerRequests.status, 'open')).orderBy(asc(ownerRequests.id));
    const out: OwnerRequest[] = [];
    for (const req of rows) {
      const run = await this.row(req.runId);
      if (run) out.push(await this.toRequestAsync(req, run));
    }
    return out;
  }

  private async afterFinish(id: number): Promise<void> {
    const row = await this.row(id);
    if (!row) return;
    const run = await this.toRun(row);
    this.emit('run.finished', { run, summary: await this.runSummary(id) });
    const waiting = this.waiters.get(id) || [];
    this.waiters.delete(id);
    for (const resolve of waiting) resolve(run);
    // Not awaited: a module's handler may wait for an approval, and must not hold back the summary or other runs.
    void this.deliver(row);
  }

  private async deliverPending(origin: string): Promise<void> {
    const rows = await this.db.select().from(runs)
      .where(and(eq(runs.origin, origin), inArray(runs.status, FINISHED_STATUSES), isNull(runs.notifiedAt)))
      .orderBy(asc(runs.id));
    // Each on its own: one waiting for an approval does not hold back the others.
    await Promise.all(rows.map((row) => this.deliver(row)));
  }

  private async deliver(row: RunRow): Promise<void> {
    const handler = this.handlers.get(row.origin);
    if (!handler || row.notifiedAt || this.delivering.has(row.id)) return;
    this.delivering.add(row.id);
    try {
      const [fresh] = await this.db.select({ notifiedAt: runs.notifiedAt }).from(runs).where(eq(runs.id, row.id));
      if (fresh?.notifiedAt) return;
      try {
        await handler(await this.toRun(row));
      } catch (exc: any) {
        logger.error(`Run [${row.id}]: the onFinished handler of ${row.origin} failed: ${exc?.message || exc}`);
        await this.event(row.id, 'error', { message: `onFinished: ${exc?.message || exc}` });
      }
      await this.db.update(runs).set({ notifiedAt: new Date() }).where(eq(runs.id, row.id));
    } finally {
      this.delivering.delete(row.id);
    }
  }

  private async row(id: number): Promise<RunRow | undefined> {
    const [row] = await this.db.select().from(runs).where(eq(runs.id, id));
    return row;
  }

  private async toRun(row: RunRow): Promise<Run> {
    const [ws] = await this.db.select().from(workspaces).where(eq(workspaces.id, row.workspaceId));
    return {
      id: row.id, status: row.status as RunStatus, origin: row.origin, ref: row.ref,
      workspace: ws ? toWorkspace(ws) : { id: row.workspaceId, key: '', name: '', path: '' },
      conversationId: row.conversationId, prompt: row.prompt, title: row.title, files: row.files,
      requester: row.requester, principal: row.principal, answer: row.answer || '', error: row.error,
      parentRunId: row.parentRunId, createdAt: row.createdAt, startedAt: row.startedAt, finishedAt: row.finishedAt,
    };
  }

  private toRequest(req: RequestRow, questions: OwnerQuestion[], run: RunRow, workspace?: Workspace): OwnerRequest {
    return {
      id: req.id, kind: req.kind === 'approval' ? 'approval' : 'question', key: req.key ?? null,
      status: req.status as OwnerRequest['status'], message: req.message || '', questions,
      createdAt: req.createdAt, expiresAt: req.expiresAt,
      run: {
        id: run.id, origin: run.origin, ref: run.ref, conversationId: run.conversationId,
        workspace: workspace || { id: run.workspaceId, key: '', name: '', path: '' },
      },
    };
  }

  private async toRequestAsync(req: RequestRow, run: RunRow): Promise<OwnerRequest> {
    const ws = await this.workspaces.byId(run.workspaceId);
    return this.toRequest(req, parse<OwnerQuestion[]>(req.questions, []), run, ws || undefined);
  }

  private async event(runId: number, type: string, data: any): Promise<void> {
    try {
      await this.db.insert(runEvents).values({ runId, type, data: json(data) });
    } catch (exc: any) {
      logger.warning(`Run [${runId}]: event ${type} not saved: ${exc?.message || exc}`);
    }
  }

  private emit(name: string, payload: any): void {
    try {
      this.opts.events.emit(name, payload);
    } catch (exc: any) {
      logger.warning(`${name} listener failed: ${exc?.message || exc}`);
    }
  }
}
