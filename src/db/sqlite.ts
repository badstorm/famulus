// The agent's database: one SQLite file in the data directory, used through Drizzle.
import * as fs from 'fs';
import * as path from 'path';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { dataDir } from '../utils/data-path';

export type Db = BetterSQLite3Database<any>;

/** The database file: DATA_DIR/famulus.db. */
export function dbFile(): string {
  return path.join(dataDir(), 'famulus.db');
}

/** Opens `file` (created if missing) and returns Drizzle on it and the connection to close. */
export function openDb(file: string = dbFile()): { db: Db; close: () => void } {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const Database = require('better-sqlite3');
  const sqlite = new Database(file);
  // WAL: readers never wait for the writer; busy_timeout: a second process waits for the lock instead of failing.
  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('busy_timeout = 5000');
  sqlite.pragma('foreign_keys = ON');
  const { drizzle } = require('drizzle-orm/better-sqlite3');
  return { db: drizzle(sqlite), close: () => sqlite.close() };
}

/** Rows changed by an update or a delete. */
export function affected(res: any): number {
  return Number(res?.changes ?? 0);
}
