import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { Pool } from 'pg';
import { acquirePool, describeDb, DbConfig, releasePool } from '../../db/pool';
import { logger } from '../../utils/logger';

export const DEFAULT_PASSWORD = 'admin';

export interface AuthState {
  password: string;
  mustChange: boolean;
}

export interface AuthStore {
  init(): Promise<void>;
  validatePassword(password: string): Promise<boolean>;
  isDefaultPassword(): Promise<boolean>;
  getMustChange(): Promise<boolean>;
  changePassword(password: string): Promise<void>;
}

function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$16384$8$1$${salt}$${derived.toString('hex')}`;
}

function verifyPassword(password: string, encoded: string): boolean {
  const parts = encoded.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return password === encoded;
  const [, n, r, p, salt, expected] = parts;
  try {
    const actual = crypto.scryptSync(password, salt, 64, {
      N: Number(n), r: Number(r), p: Number(p),
    });
    const wanted = Buffer.from(expected, 'hex');
    return actual.length === wanted.length && crypto.timingSafeEqual(actual, wanted);
  } catch {
    return false;
  }
}

function passwordStatePath(): string {
  const base = process.env.DATA_DIR || path.join(process.cwd(), 'data');
  return path.join(base, 'webui', 'password.json');
}

/** Fallback per sviluppo locale quando PostgreSQL non e' configurato. */
export class FileAuthStore implements AuthStore {
  private state: AuthState;
  private file: string;

  constructor(file: string = passwordStatePath()) {
    this.file = file;
    this.state = this.load();
  }

  async init(): Promise<void> {}

  private load(): AuthState {
    try {
      if (fs.existsSync(this.file)) {
        const data = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<AuthState>;
        return { password: data.password || DEFAULT_PASSWORD, mustChange: data.mustChange ?? false };
      }
    } catch (err) {
      logger.warning(`Login controller: impossibile leggere ${this.file}: ${err}`);
    }
    return { password: hashPassword(DEFAULT_PASSWORD), mustChange: true };
  }

  async validatePassword(password: string): Promise<boolean> {
    return verifyPassword(password, this.state.password);
  }

  async isDefaultPassword(): Promise<boolean> {
    return verifyPassword(DEFAULT_PASSWORD, this.state.password);
  }

  async getMustChange(): Promise<boolean> {
    return this.state.mustChange;
  }

  async changePassword(password: string): Promise<void> {
    this.state = { password: hashPassword(password), mustChange: false };
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8');
    fs.renameSync(tmp, this.file);
  }
}

export type WebuiDatabaseConfig = DbConfig;

/** Web UI auth and sessions in the agent's database (external PostgreSQL or embedded PGlite). */
export class PostgresAuthStore implements AuthStore {
  pool: Pool = null as any;
  private initialized = false;

  constructor(private config?: WebuiDatabaseConfig | null) {}

  async init(): Promise<void> {
    if (this.initialized) return;
    if (!this.pool) this.pool = await acquirePool(this.config, 5);
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS webui_auth_users (
        username TEXT PRIMARY KEY,
        password_hash TEXT NOT NULL,
        must_change BOOLEAN NOT NULL DEFAULT FALSE,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS webui_sessions (
        sid TEXT PRIMARY KEY,
        sess JSONB NOT NULL,
        expire TIMESTAMPTZ NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_webui_sessions_expire ON webui_sessions(expire);
    `);
    await this.migratePasswordFile();
    await this.migrateSessionFile();
    this.initialized = true;
    logger.info(`Web UI auth/sessions on ${describeDb(this.config)}`);
  }

  private async migratePasswordFile(): Promise<void> {
    const result = await this.pool.query('SELECT username FROM webui_auth_users LIMIT 1');
    if (result.rowCount) return;
    const file = passwordStatePath();
    let state: Partial<AuthState> = { password: hashPassword(DEFAULT_PASSWORD), mustChange: true };
    try {
      if (fs.existsSync(file)) state = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      logger.warning(`Migrazione password Web UI fallita, uso il default: ${err}`);
    }
    const password = state.password || hashPassword(DEFAULT_PASSWORD);
    const encoded = password.startsWith('scrypt$') ? password : hashPassword(password);
    await this.pool.query(
      'INSERT INTO webui_auth_users (username, password_hash, must_change) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
      ['admin', encoded, state.mustChange ?? true]
    );
    if (fs.existsSync(file)) fs.unlinkSync(file);
    logger.info('Web UI: password migrata nel database');
  }

  private async migrateSessionFile(): Promise<void> {
    const count = await this.pool.query('SELECT COUNT(*)::int AS count FROM webui_sessions');
    if (Number(count.rows[0]?.count || 0) > 0) return;
    const file = path.join(process.env.DATA_DIR || path.join(process.cwd(), 'data'), 'webui', 'sessions.json');
    if (!fs.existsSync(file)) return;
    const data = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, any>;
    for (const [sid, sess] of Object.entries(data)) {
      const cookie = sess?.cookie || {};
      const expire = cookie.expires
        ? new Date(cookie.expires)
        : new Date(Date.now() + Number(cookie.maxAge || 86400000));
      if (expire > new Date()) {
        await this.pool.query(
          'INSERT INTO webui_sessions (sid, sess, expire) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
          [sid, sess, expire]
        );
      }
    }
    fs.unlinkSync(file);
    logger.info('Web UI: sessioni migrate nel database');
  }

  async validatePassword(password: string): Promise<boolean> {
    const result = await this.pool.query('SELECT password_hash FROM webui_auth_users WHERE username = $1', ['admin']);
    return result.rowCount === 1 && verifyPassword(password, result.rows[0].password_hash);
  }

  async isDefaultPassword(): Promise<boolean> {
    const result = await this.pool.query('SELECT password_hash FROM webui_auth_users WHERE username = $1', ['admin']);
    return result.rowCount === 1 && verifyPassword(DEFAULT_PASSWORD, result.rows[0].password_hash);
  }

  async getMustChange(): Promise<boolean> {
    const result = await this.pool.query('SELECT must_change FROM webui_auth_users WHERE username = $1', ['admin']);
    return result.rowCount !== 1 || result.rows[0].must_change === true;
  }

  async changePassword(password: string): Promise<void> {
    await this.pool.query(
      'UPDATE webui_auth_users SET password_hash = $1, must_change = FALSE, updated_at = NOW() WHERE username = $2',
      [hashPassword(password), 'admin']
    );
  }

  async close(): Promise<void> {
    const pool = this.pool;
    this.pool = null as any;
    await releasePool(pool);
  }
}
