// Questions a session asks the owner: the core detects them, a module (e.g. a chat) registers to answer them.
import { logger } from './utils/logger';

export interface SessionQuestionOption {
  value: string;
  label: string;
  detail?: string;
}

export interface SessionQuestion {
  id: string;
  question: string;
  detail?: string;
  /** Empty: free text only. */
  options: SessionQuestionOption[];
  multiple?: boolean;
}

export interface SessionAsk {
  /** 'ask': the ask_user tool; 'intervention': request_human_intervention, one free-text question. */
  kind: 'ask' | 'intervention';
  /** The ask_user request, for kind 'ask'. */
  askId?: string;
  sessionId: string;
  cwd: string;
  /** The agent's last text before asking: context for the owner. */
  message: string;
  questions: SessionQuestion[];
}

export interface SessionAnswer {
  id: string;
  /** Chosen option values. */
  values: string[];
  /** Free text, also allowed next to options. */
  otherText?: string;
}

/** Resolves with the answers, or null when the owner skipped; must stop waiting when the signal aborts. */
export type SessionAskHandler = (ask: SessionAsk, signal: AbortSignal) => Promise<SessionAnswer[] | null>;

class OwnerQuestions {
  private handler: SessionAskHandler | null = null;

  /** One handler per process; returns the function that removes it. */
  setHandler(handler: SessionAskHandler): () => void {
    this.handler = handler;
    return () => {
      if (this.handler === handler) this.handler = null;
    };
  }

  get available(): boolean {
    return this.handler !== null;
  }

  /** The owner's answers; null when nobody answers, the owner skips or the wait times out. */
  async ask(ask: SessionAsk, timeoutMs: number): Promise<SessionAnswer[] | null> {
    const handler = this.handler;
    if (!handler) return null;
    const abort = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<null>((resolve) => {
      // Settle first: a handler that answers on abort must not win the race.
      if (timeoutMs > 0) timer = setTimeout(() => { resolve(null); abort.abort(); }, timeoutMs);
    });
    try {
      return await Promise.race([handler(ask, abort.signal), timeout]);
    } catch (exc: any) {
      logger.warning(`questions: the handler failed: ${exc?.message || exc}`);
      return null;
    } finally {
      clearTimeout(timer);
      abort.abort();
    }
  }
}

/** The process-wide registry: the PI Web client asks through it, a module answers. */
export const OWNER_QUESTIONS = new OwnerQuestions();
