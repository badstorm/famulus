// The agent's database: the core's migrations and the modules', applied at start; the log of cloud consultations.
import * as fs from 'fs';
import * as path from 'path';
import { desc } from 'drizzle-orm';
import { Db, dbFile, openDb } from '../db/sqlite';
import { consultations } from '../db/schema';
import { CORE_MIGRATIONS, runMigrations } from '../db/migrate';
import { BaseModule } from '../types/module';
import { logger } from '../utils/logger';
import { dataDir } from '../utils/data-path';
import { CONSULT } from '../consult/consult';

export class DatabaseModule extends BaseModule {
  name = 'database';
  description = 'The SQLite database of the data directory: runs, workspaces, the modules\' tables';
  // Always loaded: every agent has its database.
  requiredConfig: string[] = [];

  private close: (() => void) | null = null;
  /** Drizzle on the agent's database; modules get it as ctx.db. */
  db: Db = null as any;

  /** Migrations folders of the other modules, by module name: applied at setup, before those modules start. */
  moduleMigrations = new Map<string, string>();

  async setup(): Promise<void> {
    const file = dbFile();
    const opened = openDb(file);
    this.db = opened.db;
    this.close = opened.close;
    logger.info(`Database: ${file}`);
    const legacy = path.join(dataDir(), 'db');
    if (fs.existsSync(path.join(legacy, 'PG_VERSION'))) {
      logger.warning(`Database: ${legacy} holds a Famulus 0.1 database (PGlite); it is not read`);
    }

    // Before anything reads the database: the first run must not start before the tables exist.
    runMigrations(this.db, CORE_MIGRATIONS, 'core');
    for (const [owner, folder] of this.moduleMigrations) {
      runMigrations(this.db, folder, owner);
      logger.info(`Database: migrations of [${owner}] applied`);
    }
    CONSULT.setStore(this);
    logger.info('Database ready');
  }

  teardown(): void {
    CONSULT.setStore(null);
    try {
      this.close?.();
    } catch (err) {
      logger.warning(`Database: close failed: ${err}`);
    }
    this.close = null;
    this.db = null as any;
  }

  /** A cloud consultation, for the log of consultations. */
  async recordConsultation(row: typeof consultations.$inferInsert): Promise<void> {
    await this.db.insert(consultations).values(row);
  }

  async recentConsultations(limit = 50): Promise<(typeof consultations.$inferSelect)[]> {
    return this.db.select().from(consultations).orderBy(desc(consultations.id)).limit(limit);
  }
}

export const MODULE = new DatabaseModule();
