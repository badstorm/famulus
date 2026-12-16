// Client REST generico per progetti/sessioni PI Web, riusabile da qualunque trigger (non solo email).
import { logger } from '../utils/logger';
import { piWebSessionLock } from './piweb-session-lock';
import { CONSULT } from '../consult/consult';
import { OWNER_QUESTIONS, type SessionAnswer, type SessionAsk } from '../questions';

// A session that keeps asking is stopped after this many rounds of answers.
const MAX_ASK_ROUNDS = 10;

/** Sessione senza progressi per sessionMaxWaitMs: interrotta, il risultato non e' affidabile. */
export class PiWebSessionTimeoutError extends Error {
  constructor(public sessionId: string, public waitedMs: number) {
    super(`sessione PI Web ${sessionId} interrotta dopo ${Math.round(waitedMs / 60000)} minuti senza progressi`);
    this.name = 'PiWebSessionTimeoutError';
  }
}

export interface PiWebProjectClientConfig {
  url: string;          // base URL dell'istanza PI Web (es. http://localhost:8504)
  projectsRoot: string; // radice progetti come la vede PI Web (nel container piweb)
  localRoot: string;    // radice progetti come la vede questo agente (stesso mount)
  apiTimeoutMs: number;
  sessionPollMs: number;    // intervallo di polling dello stato sessione, in attesa che finisca
  sessionMaxWaitMs: number; // inattivita' massima prima di interrompere la sessione; 0 = mai
  askTimeoutMs: number;     // how long a question waits for the owner; 0 = no limit
  defaultModelProvider?: string; // provider/modello da assegnare a ogni sessione creata (da config.ai.modelName "<provider>/<model>")
  defaultModelId?: string;
}

/** Legge extra.<key> (sezione unica "piweb": stessa usata per l'istanza del servizio) e normalizza la config, o null se assente/disattivata/incompleta. */
export function loadPiWebProjectConfig(config: any, configKey = 'piweb', label = 'piweb'): PiWebProjectClientConfig | null {
  const pw = (config.extra && config.extra[configKey]) || {};
  if (!pw.enabled) {
    logger.info(`${label}: disattivato (${configKey}.enabled=false)`);
    return null;
  }
  // url/projects_root accettano gli alias storici base_url/projects_dir; local_root default = projects_root (stesso mount, caso comune).
  const url = pw.url || pw.base_url;
  const projectsRoot = pw.projects_root || pw.projects_dir;
  const localRoot = pw.local_root || projectsRoot;
  if (!url || !projectsRoot || !localRoot) {
    logger.warning(`${label}: configurazione incompleta (${configKey}: url, projects_root) — disattivato`);
    return null;
  }
  // "<providerId>/<modelId>" (stesso riferimento scritto da config.routes.ts in ai.model_name).
  const [modelProvider, ...modelIdParts] = String(config.ai?.modelName || '').split('/');
  const modelId = modelIdParts.join('/');
  return {
    url: url.replace(/\/+$/, ''),
    projectsRoot: projectsRoot.replace(/\/+$/, ''),
    localRoot: localRoot.replace(/\/+$/, ''),
    apiTimeoutMs: parseInt(pw.api_timeout_ms, 10) || 20000,
    sessionPollMs: parseInt(pw.session_poll_ms, 10) || 5000,
    sessionMaxWaitMs: Number.isFinite(parseInt(pw.session_max_wait_ms, 10)) ? parseInt(pw.session_max_wait_ms, 10) : 90 * 60 * 1000,
    askTimeoutMs: Number.isFinite(parseInt(pw.ask_timeout_ms, 10)) ? parseInt(pw.ask_timeout_ms, 10) : 60 * 60 * 1000,
    defaultModelProvider: modelProvider || undefined,
    defaultModelId: modelId || undefined,
  };
}

/** Immagine inline per il prompt PI Web (base64; png/jpeg/gif/webp, max 16). */
export interface PiWebImageAttachment { kind: 'image'; mimeType: string; data: string; name?: string }

export interface ConverseOptions {
  cwd: string;
  text: string;
  /** Continue this session; empty: a new one. */
  sessionId?: string;
  /** Name of a new session in PI Web's list. */
  name?: string;
  attachments?: PiWebImageAttachment[];
}

export class PiWebProjectClient {
  constructor(private cfg: PiWebProjectClientConfig, private label = 'piweb') {}

  get config(): PiWebProjectClientConfig {
    return this.cfg;
  }

  async api(method: string, apiPath: string, body?: any): Promise<any> {
    const cfg = this.cfg;
    const res = await fetch(cfg.url + apiPath, {
      method,
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(cfg.apiTimeoutMs),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`PI Web API ${method} ${apiPath} -> ${res.status}: ${text.slice(0, 300)}`);
    }
    if (res.status === 204) return null;
    return res.json();
  }

  // Trova il progetto PI Web esistente per un dato path, altrimenti lo crea.
  async findOrCreateProject(pwPath: string, name: string): Promise<string> {
    const listResp = await this.api('GET', '/api/projects');
    const projects: any[] = Array.isArray(listResp) ? listResp : listResp?.projects || [];
    const existing = projects.find((p) => p.path === pwPath);
    if (existing?.id) return existing.id;

    const project = await this.api('POST', '/api/projects', { name: name.slice(0, 120), path: pwPath, create: true });
    const projectId: string = project?.id ?? project?.project?.id;
    if (!projectId) throw new Error('PI Web non ha restituito l\'id del progetto');
    return projectId;
  }

  private async listWorkspaces(projectId: string): Promise<any[]> {
    const wsResp = await this.api('GET', `/api/projects/${projectId}/workspaces`);
    return Array.isArray(wsResp) ? wsResp : wsResp?.workspaces || [];
  }

  // Marca il workspace principale come trusted (serve per avviare sessioni).
  async trustMainWorkspace(projectId: string): Promise<void> {
    const wss = await this.listWorkspaces(projectId);
    const ws = wss.find((w: any) => w.isMain) || wss[0];
    if (ws?.id) {
      await this.api('PUT', `/api/projects/${projectId}/workspaces/${ws.id}/trust`, { trusted: true });
    }
  }

  // Marca come trusted il workspace (es. git worktree) con quel path; errore se PI Web non lo vede.
  async trustWorkspace(projectId: string, wsPath: string): Promise<void> {
    const target = wsPath.replace(/\/+$/, '');
    const ws = (await this.listWorkspaces(projectId)).find((w: any) => String(w.path || '').replace(/\/+$/, '') === target);
    if (!ws?.id) throw new Error(`PI Web: workspace ${wsPath} non trovato nel progetto ${projectId}`);
    await this.api('PUT', `/api/projects/${projectId}/workspaces/${ws.id}/trust`, { trusted: true });
  }

  // Senza modello impostato prima del primo prompt, PI Web non genera il titolo della sessione.
  private async setDefaultModel(sessionId: string, cwd: string): Promise<void> {
    const { defaultModelProvider, defaultModelId } = this.cfg;
    if (!defaultModelProvider || !defaultModelId) return;
    try {
      await this.api('POST', `/api/sessions/${sessionId}/model`, {
        cwd, provider: defaultModelProvider, modelId: defaultModelId,
      });
    } catch (exc: any) {
      logger.warning(`${this.label}: impossibile impostare il modello sulla sessione ${sessionId}: ${exc?.message}`);
    }
  }

  private isStatusBusy(status: any): boolean {
    return Boolean(status?.isStreaming || status?.isBashRunning || status?.isCompacting)
      || (status?.pendingMessageCount ?? 0) > 0;
  }

  // Attende che la sessione sia idle; interrompe solo dopo sessionMaxWaitMs senza progressi (modello lento ok).
  private async waitSessionIdle(sessionId: string, cwd: string): Promise<void> {
    const cfg = this.cfg;
    let lastProgress = '';
    let lastProgressAt = Date.now();
    // Piccolo margine iniziale: subito dopo l'invio del prompt la sessione puo'
    // non aver ancora impostato isStreaming, altrimenti la prima lettura la
    // vedrebbe erroneamente "idle" prima che l'agente abbia anche solo iniziato.
    await new Promise((resolve) => setTimeout(resolve, Math.min(1500, cfg.sessionPollMs)));
    while (true) {
      let status: any;
      try {
        status = await this.api('GET', `/api/sessions/${sessionId}/status?cwd=${encodeURIComponent(cwd)}`);
      } catch (exc: any) {
        // Errore transitorio: non vale come "finita", conta come nessun progresso.
        logger.warning(`${this.label}: impossibile leggere lo stato della sessione ${sessionId}: ${exc?.message}`);
        status = null;
      }
      if (status && !this.isStatusBusy(status)) return;
      // Nuovi messaggi o token = la sessione sta avanzando.
      const progress = status ? JSON.stringify([status.messageCount, status.tokens]) : lastProgress;
      if (progress !== lastProgress) {
        lastProgress = progress;
        lastProgressAt = Date.now();
      } else if (cfg.sessionMaxWaitMs > 0 && Date.now() - lastProgressAt >= cfg.sessionMaxWaitMs) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, cfg.sessionPollMs));
    }
    logger.warning(`${this.label}: sessione ${sessionId} senza progressi da ${cfg.sessionMaxWaitMs}ms — la interrompo`);
    // Abort ferma anche un comando bash appeso, altrimenti resterebbe busy per sempre.
    await this.api('POST', `/api/sessions/${sessionId}/abort`, { cwd })
      .catch((exc: any) => logger.warning(`${this.label}: abort sessione ${sessionId} fallito: ${exc?.message}`));
    throw new PiWebSessionTimeoutError(sessionId, cfg.sessionMaxWaitMs);
  }

  /** Vero se una sessione qualunque (anche aperta a mano) e' al lavoro. Fail-open. */
  async isAnyBusy(): Promise<boolean> {
    let projects: any[];
    try {
      const listResp = await this.api('GET', '/api/projects');
      projects = Array.isArray(listResp) ? listResp : listResp?.projects || [];
    } catch (exc: any) {
      logger.warning(`${this.label}: impossibile elencare i progetti PI Web: ${exc?.message}`);
      return false;
    }
    for (const project of projects) {
      if (!project?.path) continue;
      // Le sessioni sono per cwd: vanno controllati anche i workspace (git worktree), non solo la radice.
      const cwds = new Set<string>([project.path]);
      if (project.id) {
        try {
          for (const ws of await this.listWorkspaces(project.id)) if (ws?.path) cwds.add(ws.path);
        } catch { /* solo radice */ }
      }
      for (const cwd of cwds) {
        let sessions: any[];
        try {
          const listResp = await this.api('GET', `/api/sessions?cwd=${encodeURIComponent(cwd)}`);
          sessions = Array.isArray(listResp) ? listResp : listResp?.sessions || [];
        } catch {
          continue;
        }
        for (const session of sessions) {
          try {
            const status = await this.api('GET', `/api/sessions/${session.id}/status?cwd=${encodeURIComponent(cwd)}`);
            if (this.isStatusBusy(status)) return true;
          } catch {
            continue;
          }
        }
      }
    }
    return false;
  }

  private messageText(message: any): string {
    const c = message?.content;
    if (typeof c === 'string') return c;
    if (Array.isArray(c)) return c.map((p: any) => (typeof p === 'string' ? p : (p?.text || ''))).join('');
    return '';
  }

  /** Testo dell'ultimo messaggio assistant della sessione. */
  private async lastAssistantMessageText(sessionId: string, cwd: string): Promise<string> {
    try {
      const resp = await this.api('GET', `/api/sessions/${sessionId}/messages?cwd=${encodeURIComponent(cwd)}&limit=200`);
      const messages: any[] = Array.isArray(resp) ? resp : resp?.messages || [];
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i]?.role === 'assistant') return this.messageText(messages[i]);
      }
    } catch (exc: any) {
      logger.warning(`${this.label}: messaggi sessione ${sessionId} non leggibili: ${exc?.message}`);
    }
    return '';
  }

  /** The session's messages as plain text: input for the local model, which writes the generic question. */
  private async transcript(sessionId: string, cwd: string): Promise<string> {
    try {
      const resp = await this.api('GET', `/api/sessions/${sessionId}/messages?cwd=${encodeURIComponent(cwd)}&limit=200`);
      const messages: any[] = Array.isArray(resp) ? resp : resp?.messages || [];
      return messages.map((m) => `[${m?.role}] ${this.messageText(m)}`).join('\n');
    } catch (exc: any) {
      logger.warning(`${this.label}: messaggi sessione ${sessionId} non leggibili: ${exc?.message}`);
      return '';
    }
  }

  private async escalate(sessionId: string, cwd: string): Promise<string | null> {
    const transcript = await this.transcript(sessionId, cwd);
    if (!transcript) return null;
    try {
      const question = await CONSULT.writeQuestion(transcript);
      const result = await CONSULT.consult({ question, context: transcript, source: 'escalation', session: sessionId });
      return result.status === 'answered' ? result.answer || null : null;
    } catch (exc: any) {
      logger.warning(`${this.label}: escalation della sessione ${sessionId} fallita: ${exc?.message}`);
      return null;
    }
  }

  /** The question the session ended its run with (ask_user or request_human_intervention), if nothing came after it. */
  async pendingQuestion(sessionId: string, cwd: string): Promise<SessionAsk | null> {
    let messages: any[];
    try {
      const resp = await this.api('GET', `/api/sessions/${sessionId}/messages?cwd=${encodeURIComponent(cwd)}&limit=50`);
      messages = Array.isArray(resp) ? resp : resp?.messages || [];
    } catch (exc: any) {
      logger.warning(`${this.label}: messaggi sessione ${sessionId} non leggibili: ${exc?.message}`);
      return null;
    }
    const last = messages[messages.length - 1];
    if (last?.role !== 'toolResult' || last.isError) return null;
    const before = messages.slice(0, -1).reverse().find((m) => m?.role === 'assistant');
    const message = this.messageText(before).trim();
    const ask = last.details?.ask;
    if (last.toolName === 'ask_user' && ask?.askId && Array.isArray(ask.questions)) {
      return {
        kind: 'ask', askId: ask.askId, sessionId, cwd, message,
        questions: ask.questions.map((q: any) => ({
          id: String(q.id), question: String(q.question || ''), detail: q.detail,
          options: (q.options || []).map((o: any) => ({ value: String(o.value), label: String(o.label || o.value), detail: o.detail })),
          multiple: q.multiple === true,
        })),
      };
    }
    if (last.toolName === 'request_human_intervention') {
      const reason = String(last.details?.reason || this.messageText(last)).trim();
      return { kind: 'intervention', sessionId, cwd, message, questions: [{ id: 'intervention', question: reason, options: [] }] };
    }
    return null;
  }

  // Sends the owner's answers (or the skip) and lets the session go on.
  private async reply(ask: SessionAsk, answers: SessionAnswer[] | null): Promise<void> {
    const { sessionId, cwd } = ask;
    if (ask.kind === 'ask') {
      if (answers?.length) await this.api('POST', `/api/sessions/${sessionId}/ask/submit`, { cwd, askId: ask.askId, answers });
      else await this.api('POST', `/api/sessions/${sessionId}/ask/cancel`, { cwd, askId: ask.askId });
      return;
    }
    const answer = answers?.[0];
    const text = [...(answer?.values || []), answer?.otherText || ''].filter(Boolean).join('\n').trim();
    await this.api('POST', `/api/sessions/${sessionId}/prompt`, {
      cwd,
      text: text
        ? `The user answers:\n\n${text}`
        : 'The user did not answer. Go on with your best judgement and say what you assumed.',
    });
  }

  // While the session asks and someone can answer: wait for the owner (model lock released), reply, wait again.
  private async answerQuestions(sessionId: string, cwd: string): Promise<void> {
    for (let round = 0; round < MAX_ASK_ROUNDS && OWNER_QUESTIONS.available; round++) {
      const ask = await this.pendingQuestion(sessionId, cwd);
      if (!ask) return;
      logger.info(`${this.label}: sessione ${sessionId} chiede: ${ask.questions.map((q) => q.question).join(' | ')}`);
      piWebSessionLock.release();
      let answers: SessionAnswer[] | null;
      try {
        answers = await OWNER_QUESTIONS.ask(ask, this.cfg.askTimeoutMs);
      } finally {
        await piWebSessionLock.acquire();
      }
      await this.reply(ask, answers);
      await this.waitSessionIdle(sessionId, cwd);
    }
  }

  // Waits for the run to end, answers its questions, escalates once when it stalls or has no answer.
  private async complete(sessionId: string, cwd: string): Promise<string> {
    let stalled: PiWebSessionTimeoutError | null = null;
    try {
      await this.waitSessionIdle(sessionId, cwd);
      await this.answerQuestions(sessionId, cwd);
    } catch (exc) {
      if (!(exc instanceof PiWebSessionTimeoutError) || !CONSULT.autoEscalate) throw exc;
      stalled = exc;
    }
    const answer = stalled ? '' : await this.lastAssistantMessageText(sessionId, cwd);
    if (answer || !CONSULT.autoEscalate) return answer;
    // Stuck or no answer: one round of generic advice from the cloud model, then the same session goes on.
    const advice = await this.escalate(sessionId, cwd);
    if (!advice) {
      if (stalled) throw stalled;
      return answer;
    }
    await this.api('POST', `/api/sessions/${sessionId}/prompt`, {
      cwd,
      text: `An external advisor, who does not see your data, suggests how to approach the problem:\n\n${advice}\n\n`
        + 'Check this advice against what you see, then continue and complete the task.',
    });
    await this.waitSessionIdle(sessionId, cwd);
    await this.answerQuestions(sessionId, cwd);
    return await this.lastAssistantMessageText(sessionId, cwd);
  }

  /**
   * Sends a prompt to a new session (or to sessionId) and waits until it is really done, answering its questions
   * through OWNER_QUESTIONS. Serialized by the process lock: never two sessions running at once.
   */
  async converse(opts: ConverseOptions): Promise<{ sessionId: string; answer: string }> {
    const { cwd } = opts;
    await piWebSessionLock.acquire();
    try {
      let sessionId = opts.sessionId || '';
      if (!sessionId) {
        const session = await this.api('POST', '/api/sessions', { cwd });
        sessionId = session?.id ?? session?.session?.id;
        if (!sessionId) {
          logger.warning(`${this.label}: PI Web non ha restituito lo sessionId della nuova sessione`);
          return { sessionId: '', answer: '' };
        }
        await this.setDefaultModel(sessionId, cwd);
        if (opts.name) {
          // Comando slash /name (vedi PI Web sessionCommandService): rinomina la sessione nella lista di PI Web.
          await this.api('POST', `/api/sessions/${sessionId}/commands/run`, { text: `/name ${opts.name}`, cwd })
            .catch((exc: any) => logger.warning(`${this.label}: rinomina sessione fallita: ${exc?.message}`));
        }
      }
      const attachments = opts.attachments?.length ? { attachments: opts.attachments } : {};
      await this.api('POST', `/api/sessions/${sessionId}/prompt`, { text: opts.text, cwd, ...attachments });
      return { sessionId, answer: await this.complete(sessionId, cwd) };
    } finally {
      piWebSessionLock.release();
    }
  }

  /** A new session with the prompt; the text of its last assistant message. See converse(). */
  async runSession(cwd: string, promptText: string, sessionName?: string, attachments?: PiWebImageAttachment[]): Promise<string> {
    return (await this.converse({ cwd, text: promptText, name: sessionName, attachments })).answer;
  }
}
