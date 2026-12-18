// The SQL pool of the core: an external PostgreSQL when db_host is set, otherwise PGlite (Postgres in WASM) under DATA_DIR/db.
import * as fs from 'fs';
import * as path from 'path';
import { Pool } from 'pg';
import { logger } from '../utils/logger';

export interface DbConfig {
  dbHost?: string;
  dbPort?: number;
  dbName?: string;
  dbUser?: string;
  dbPassword?: string;
}

export function isEmbedded(config?: DbConfig | null): boolean {
  return !config?.dbHost;
}

export function embeddedDir(): string {
  return path.join(process.env.DATA_DIR || path.join(process.cwd(), 'data'), 'db');
}

/** Where the data lives, for the logs. */
export function describeDb(config?: DbConfig | null): string {
  return isEmbedded(config)
    ? `embedded PGlite at ${embeddedDir()}`
    : `PostgreSQL at ${config!.dbHost}:${config!.dbPort}/${config!.dbName}`;
}

// PGlite has one session per instance: every caller in the process shares one instance and one pool of one connection.
interface Embedded {
  pool: Pool;
  pglite: any;
  lockFile: string;
  refs: number;
}

let embedded: Promise<Embedded> | null = null;

/** A pool for the database configured; release it with releasePool(). */
export async function acquirePool(config: DbConfig | null | undefined, max: number): Promise<Pool> {
  if (!isEmbedded(config)) {
    return new Pool({
      host: config!.dbHost,
      port: config!.dbPort,
      database: config!.dbName,
      user: config!.dbUser,
      password: config!.dbPassword,
      max,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 5000,
    });
  }
  if (!embedded) {
    embedded = openEmbedded(embeddedDir());
    embedded.catch(() => { embedded = null; });
  }
  const db = await embedded;
  db.refs++;
  return db.pool;
}

/** The PGlite instance behind `pool` when it is the embedded one, else null. */
export async function embeddedInstance(pool: Pool): Promise<any | null> {
  const db = embedded ? await embedded.catch(() => null) : null;
  return db && db.pool === pool ? db.pglite : null;
}

export async function releasePool(pool: Pool | null | undefined): Promise<void> {
  if (!pool) return;
  const db = embedded ? await embedded.catch(() => null) : null;
  if (!db || db.pool !== pool) {
    await pool.end();
    return;
  }
  if (--db.refs > 0) return;
  embedded = null;
  await db.pool.end().catch(() => {});
  await db.pglite.close().catch(() => {});
  removeLock(db.lockFile);
}

async function openEmbedded(dir: string): Promise<Embedded> {
  fs.mkdirSync(dir, { recursive: true });
  const lockFile = takeLock(dir);
  try {
    // Loaded lazily, so a PostgreSQL deployment never loads the WASM runtime.
    const { PGlite } = require('@electric-sql/pglite');
    const { createPgConfig } = require('@electric-sql/pglite/node-postgres');
    const pglite = await PGlite.create(dir);
    const pool = new Pool({ ...(createPgConfig(pglite) as any), max: 1 });
    logger.info(`Database: embedded PGlite at ${dir}`);
    return { pool, pglite, lockFile, refs: 0 };
  } catch (err) {
    removeLock(lockFile);
    throw err;
  }
}

// PGlite does not lock its directory: two processes on it would corrupt the data.
function takeLock(dir: string): string {
  const lockFile = path.join(dir, 'famulus.lock');
  const owner = readLock(lockFile);
  if (owner && owner.pid !== process.pid && isRunning(owner)) {
    throw new Error(`the embedded database ${dir} is in use by process ${owner.pid}`);
  }
  fs.writeFileSync(lockFile, `${process.pid} ${processStart(process.pid)}`);
  process.once('exit', () => removeLock(lockFile));
  return lockFile;
}

function readLock(lockFile: string): { pid: number; start: string } | null {
  try {
    const [pid, start] = fs.readFileSync(lockFile, 'utf8').trim().split(' ');
    return Number(pid) ? { pid: Number(pid), start: start || '' } : null;
  } catch {
    return null;
  }
}

function removeLock(lockFile: string): void {
  if (readLock(lockFile)?.pid === process.pid) {
    try { fs.unlinkSync(lockFile); } catch { /* already gone */ }
  }
}

// A restarted container reuses pids: the owner counts only if the same process (same start time) still runs.
function isRunning(owner: { pid: number; start: string }): boolean {
  try {
    process.kill(owner.pid, 0);
  } catch (err: any) {
    if (err?.code !== 'EPERM') return false;
  }
  const start = processStart(owner.pid);
  return !start || !owner.start || start === owner.start;
}

// Start time of a process from /proc (Linux); empty elsewhere.
function processStart(pid: number): string {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] || '';
  } catch {
    return '';
  }
}
