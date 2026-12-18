// The owner's password: it gives out device tokens for the client API (#20). Only a scrypt hash is kept, in
// DATA_DIR/owner/password.json; until the owner sets one, the password is the default and no token is given.
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { dataDir } from '../utils/data-path';

export const DEFAULT_PASSWORD = 'admin';
/** The shortest password the owner may set. */
export const MIN_PASSWORD_LENGTH = 12;

function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$16384$8$1$${salt}$${derived.toString('hex')}`;
}

function verifyPassword(password: string, encoded: string): boolean {
  const parts = encoded.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, n, r, p, salt, expected] = parts;
  try {
    const actual = crypto.scryptSync(password, salt, 64, { N: Number(n), r: Number(r), p: Number(p) });
    const wanted = Buffer.from(expected, 'hex');
    return actual.length === wanted.length && crypto.timingSafeEqual(actual, wanted);
  } catch {
    return false;
  }
}

export function ownerPasswordFile(): string {
  return path.join(dataDir(), 'owner', 'password.json');
}

/** Read from the file at every use: the CLI may change the password while the agent runs. */
export class OwnerPassword {
  constructor(private readonly file: string = ownerPasswordFile()) {}

  private stored(): string | null {
    try {
      return JSON.parse(fs.readFileSync(this.file, 'utf8')).password || null;
    } catch {
      return null;
    }
  }

  /** True while the owner has not set a password. */
  isDefault(): boolean {
    return !this.stored();
  }

  validate(password: string): boolean {
    const stored = this.stored();
    return stored ? verifyPassword(password, stored) : password === DEFAULT_PASSWORD;
  }

  set(password: string): void {
    if (password.length < MIN_PASSWORD_LENGTH) throw new Error(`the password needs at least ${MIN_PASSWORD_LENGTH} characters`);
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ password: hashPassword(password) }, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
}
