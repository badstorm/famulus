// Drizzle on the core's database: node-postgres for PostgreSQL, PGlite's own driver for the embedded database
// (its node-postgres adapter does not take the query options Drizzle passes).
import type { Pool } from 'pg';
import type { PgDatabase } from 'drizzle-orm/pg-core';
import { embeddedInstance } from './pool';

export type Db = PgDatabase<any, any>;

/** The Drizzle instance for `pool`, and how to migrate it. */
export async function drizzleFor(pool: Pool): Promise<{ db: Db; migrate: (db: Db, config: any) => Promise<void> }> {
  const pglite = await embeddedInstance(pool);
  // Loaded lazily, so a PostgreSQL deployment never loads PGlite.
  if (pglite) {
    return { db: require('drizzle-orm/pglite').drizzle(pglite), migrate: require('drizzle-orm/pglite/migrator').migrate };
  }
  return { db: require('drizzle-orm/node-postgres').drizzle(pool), migrate: require('drizzle-orm/node-postgres/migrator').migrate };
}

/** Rows changed by an update or a delete, on either driver. */
export function affected(res: any): number {
  return Number(res?.rowCount ?? res?.affectedRows ?? 0);
}
