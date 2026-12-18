// Store sessioni su file JSON: sopravvive ai riavvii di processo, a differenza del default in-memory di @fastify/session.
import * as fs from 'fs';
import * as path from 'path';
import { logger } from '../utils/logger';

interface SessionData {
  [key: string]: any;
}

// @fastify/session >= 11.2 saves an existing session with compareAndSet: the write must see the generation it read.
function generationOf(session: SessionData | undefined, id: string): string {
  return session?.__fastifySessionMetadata?.generation ?? id;
}

function changedError(): Error {
  const error: any = new Error('The session does not exist or has changed');
  error.code = 'ENOENT';
  return error;
}

function expiryOf(session: SessionData): Date {
  const cookie: any = session.cookie || {};
  return cookie.expires ? new Date(cookie.expires) : new Date(Date.now() + Number(cookie.maxAge || 86400000));
}

export class FileSessionStore {
  private file: string;
  private sessions: Map<string, SessionData> = new Map();
  private saveTimer: NodeJS.Timeout | null = null;

  constructor(file?: string) {
    const baseDataDir = process.env.DATA_DIR || path.join(process.cwd(), 'data');
    this.file = file || path.join(baseDataDir, 'webui', 'sessions.json');
    this.load();
  }

  private load(): void {
    try {
      if (fs.existsSync(this.file)) {
        const raw = fs.readFileSync(this.file, 'utf8');
        const data = JSON.parse(raw);
        if (data && typeof data === 'object') {
          for (const [k, v] of Object.entries(data)) this.sessions.set(k, v as SessionData);
        }
      }
    } catch (err) {
      logger.warning(`Session store: impossibile leggere ${this.file}, parto vuoto: ${err}`);
    }
  }

  private scheduleSave(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.save();
    }, 250);
  }

  private save(): void {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const obj: Record<string, any> = {};
      for (const [k, v] of this.sessions.entries()) obj[k] = v;
      const tmp = this.file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(obj), 'utf8');
      fs.renameSync(tmp, this.file);
    } catch (err) {
      logger.warning(`Session store: errore nel salvataggio: ${err}`);
    }
  }

  get(id: string, callback: (err: Error | null, session?: SessionData) => void): void {
    process.nextTick(() => {
      const s = this.sessions.get(id);
      callback(null, s ? { ...s } : undefined);
    });
  }

  set(id: string, session: SessionData, callback: (err?: Error | null) => void): void {
    process.nextTick(() => {
      this.sessions.set(id, { ...session });
      this.scheduleSave();
      callback();
    });
  }

  compareAndSet(id: string, expectedGeneration: string, session: SessionData, callback: (err?: Error | null) => void): void {
    process.nextTick(() => {
      const stored = this.sessions.get(id);
      if (!stored || generationOf(stored, id) !== expectedGeneration) return callback(changedError());
      this.sessions.set(id, { ...session });
      this.scheduleSave();
      callback();
    });
  }

  destroy(id: string, callback: (err?: Error | null) => void): void {
    process.nextTick(() => {
      this.sessions.delete(id);
      this.scheduleSave();
      callback();
    });
  }

  touch(id: string, session: SessionData, callback: (err?: Error | null) => void): void {
    this.set(id, session, callback);
  }

  flush(callback?: () => void): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    this.save();
    callback?.();
  }
}
