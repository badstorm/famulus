import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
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
