// How the CLI reaches an agent: through its client API (#20) with a device token, or, for what lives in the data
// directory (config, skills, tokens), on the files themselves when the agent is not running.
//
// The connection, in order: FAMULUS_URL + FAMULUS_TOKEN; the one saved by `famulus login`; on the agent's machine
// (the data directory is writable) a token of its own, created in the database and kept in DATA_DIR/owner/cli-token.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DeviceTokens } from '../api/tokens';
import { openDb } from '../db/sqlite';
import { CORE_MIGRATIONS, runMigrations } from '../db/migrate';
import { dataDir } from '../utils/data-path';

export interface Connection {
  url: string;
  token: string;
  /** Where it comes from: the environment, `famulus login`, or the agent's own data directory. */
  source: 'env' | 'login' | 'local';
}

/** The agent did not answer: it is not running, or not at this address. */
export class AgentDown extends Error {}

/** The API answered with an error. */
export class ApiError extends Error {
  constructor(readonly status: number, message: string, readonly body: any) {
    super(message);
  }
}

export function clientFile(): string {
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(base, 'famulus', 'client.json');
}

export function localTokenFile(): string {
  return path.join(dataDir(), 'owner', 'cli-token');
}

export function localUrl(): string {
  return (process.env.FAMULUS_URL || `http://127.0.0.1:${process.env.FAMULUS_PORT || 3000}`).replace(/\/+$/, '');
}

/** True when this process can write the agent's data directory: it runs on the agent's machine (or in its container). */
export function onAgentMachine(): boolean {
  try {
    fs.accessSync(dataDir(), fs.constants.W_OK);
    return fs.existsSync(path.join(dataDir(), 'famulus.db')) || fs.existsSync(path.join(dataDir(), 'config'));
  } catch {
    return false;
  }
}

/** The device tokens in the data directory's database (the core's migrations applied first). */
export async function withLocalTokens<T>(fn: (tokens: DeviceTokens) => Promise<T>): Promise<T> {
  const { db, close } = openDb();
  try {
    runMigrations(db, CORE_MIGRATIONS, 'core');
    return await fn(new DeviceTokens(() => db));
  } finally {
    close();
  }
}

function writePrivate(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, text, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

export function saveLogin(conn: { url: string; token: string; id: number }): void {
  writePrivate(clientFile(), JSON.stringify(conn, null, 2));
}

export function readLogin(): { url: string; token: string; id?: number } | null {
  try {
    const data = JSON.parse(fs.readFileSync(clientFile(), 'utf8'));
    return data?.url && data?.token ? data : null;
  } catch {
    return null;
  }
}

async function localConnection(renew = false): Promise<Connection> {
  const file = localTokenFile();
  let token = '';
  if (!renew) {
    try {
      token = fs.readFileSync(file, 'utf8').trim();
    } catch { /* none yet */ }
  }
  if (!token) {
    const created = await withLocalTokens((tokens) => tokens.create(`cli@${os.hostname()}`));
    token = created.token;
    writePrivate(file, `${token}\n`);
  }
  return { url: localUrl(), token, source: 'local' };
}

/** The connection to use, or an error saying how to get one. */
export async function resolveConnection(): Promise<Connection> {
  if (process.env.FAMULUS_URL && process.env.FAMULUS_TOKEN) {
    return { url: process.env.FAMULUS_URL.replace(/\/+$/, ''), token: process.env.FAMULUS_TOKEN, source: 'env' };
  }
  const login = readLogin();
  if (login) return { url: login.url.replace(/\/+$/, ''), token: login.token, source: 'login' };
  if (onAgentMachine()) return localConnection();
  throw new Error('no agent to talk to: famulus login --url http://<agent>:3000, or run the command on the agent\'s machine');
}

/** A client of /api/v1. */
export class Api {
  private conn: Connection | null = null;

  async connection(): Promise<Connection> {
    this.conn ??= await resolveConnection();
    return this.conn;
  }

  async call<T = any>(method: string, route: string, body?: any): Promise<T> {
    const res = await this.fetch(method, route, body);
    const text = await res.text();
    let data: any = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { error: text };
    }
    if (!res.ok) throw new ApiError(res.status, data?.error || `HTTP ${res.status}`, data);
    return data as T;
  }

  /** The raw response (the event stream), after the same authentication. */
  async fetch(method: string, route: string, body?: any, signal?: AbortSignal): Promise<Response> {
    let conn = await this.connection();
    const send = (c: Connection) => fetch(`${c.url}/api/v1${route}`, {
      method,
      headers: { authorization: `Bearer ${c.token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal,
    });
    let res: Response;
    try {
      res = await send(conn);
      // The local token was revoked: the CLI makes itself a new one.
      if (res.status === 401 && conn.source === 'local') {
        this.conn = conn = await localConnection(true);
        res = await send(conn);
      }
    } catch (exc: any) {
      if (exc?.name === 'AbortError') throw exc;
      throw new AgentDown(`the agent does not answer at ${conn.url} (${exc?.cause?.code || exc?.message || exc})`);
    }
    if (res.status === 401) {
      throw new ApiError(401, conn.source === 'login' ? 'the saved token is no longer valid: famulus login again' : 'the token was refused', null);
    }
    return res;
  }
}
