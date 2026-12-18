// Versioned migrations: the core's from drizzle/, each module's from the folder its package.json names.
import * as fs from 'fs';
import * as path from 'path';
import type { Db } from './sqlite';

/** The core's migrations, shipped in the package next to dist/. */
export const CORE_MIGRATIONS = path.resolve(__dirname, '..', '..', 'drizzle');

/** Table recording which migrations of `owner` ran: one per module, so their numbering never collides. */
export function migrationsTable(owner: string): string {
  return `__migrations_${owner.replace(/[^a-z0-9_]/gi, '_').toLowerCase()}`;
}

/** Applies the migrations in `folder` not yet recorded for `owner`. */
export function runMigrations(db: Db, folder: string, owner: string): void {
  if (!fs.existsSync(path.join(folder, 'meta', '_journal.json'))) {
    throw new Error(`no Drizzle migrations in ${folder} (meta/_journal.json missing)`);
  }
  const { migrate } = require('drizzle-orm/better-sqlite3/migrator');
  migrate(db, { migrationsFolder: folder, migrationsTable: migrationsTable(owner) });
}
