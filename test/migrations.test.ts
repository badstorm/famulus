// Versioned migrations: the core's on a fresh database, a 0.1 database set aside, a module's own tables.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'famulus-migrations-'));
process.env.DATA_DIR = dataDir;

const { DatabaseModule } = require('../dist/modules/database');
const { acquirePool, releasePool } = require('../dist/db/pool');

async function withPool(fn: (pool: any) => Promise<void>): Promise<void> {
  const pool = await acquirePool({}, 1);
  try { await fn(pool); } finally { await releasePool(pool); }
}

async function open(moduleMigrations: [string, string][] = []): Promise<any> {
  const db = new DatabaseModule();
  for (const [owner, dir] of moduleMigrations) db.moduleMigrations.set(owner, dir);
  await db.setup({});
  return db;
}

async function close(db: any): Promise<void> {
  await releasePool(db.pool);
}

test('a 0.1 database is set aside in its own schema, then the core migrates once', async () => {
  await withPool(async (pool) => {
    await pool.query(`CREATE TABLE agent_tasks (id SERIAL PRIMARY KEY, kind TEXT NOT NULL, reference TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending', email_uid INTEGER, flow_id INTEGER, payload TEXT)`);
    await pool.query(`CREATE INDEX idx_tasks_status ON agent_tasks(status)`);
    await pool.query(`INSERT INTO agent_tasks (kind, reference) VALUES ('mail', 'old')`);
  });

  let db = await open();
  try {
    const old = await db.db.execute(`SELECT reference FROM legacy_v01.agent_tasks`);
    assert.deepEqual(old.rows.map((r: any) => r.reference), ['old']);
    assert.equal((await db.getStats()).total, 0);
    const id = await db.enqueueTask('mail', 'new', { payload: '{}', workspace: { path: '/projects/a', provider: 'local' } });
    assert.equal(await db.pauseTask(id), true);
    assert.equal(await db.isTaskPaused(id), true);
    assert.equal(await db.dequeueTask(), null);
    assert.equal(await db.resumeTask(id), true);
    const task = await db.dequeueTask();
    assert.equal(task.workspace.path, '/projects/a');
  } finally {
    await close(db);
  }

  // A restart applies nothing twice and finds the task a dead process left running.
  db = await open();
  try {
    const applied = await db.db.execute(`SELECT count(*)::int AS n FROM public.__migrations_core`);
    assert.equal(applied.rows[0].n, 1);
    const [task] = await db.loadRecentTasks(1);
    assert.equal(task.status, 'error');
  } finally {
    await close(db);
  }
});

test('a module gets its tables from its own migrations, recorded apart from the core', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'famulus-module-migrations-'));
  fs.mkdirSync(path.join(dir, 'meta'));
  fs.writeFileSync(path.join(dir, '0000_notes.sql'), 'CREATE TABLE "notes" ("id" serial PRIMARY KEY, "text" text NOT NULL);');
  fs.writeFileSync(path.join(dir, 'meta', '_journal.json'), JSON.stringify({
    version: '7', dialect: 'postgresql',
    entries: [{ idx: 0, version: '7', when: 1765000000000, tag: '0000_notes', breakpoints: true }],
  }));
  const db = await open([['@acme/famulus-notes', dir]]);
  try {
    await db.db.execute(`INSERT INTO notes (text) VALUES ('hi')`);
    const rows = await db.db.execute(`SELECT count(*)::int AS n FROM public.__migrations__acme_famulus_notes`);
    assert.equal(rows.rows[0].n, 1);
  } finally {
    await close(db);
  }
});

test('consultations are recorded and read back newest first', async () => {
  const db = await open();
  try {
    await db.recordConsultation({ source: 'tool', status: 'answered', question: 'first' });
    await db.recordConsultation({ source: 'escalation', status: 'refused', question: 'second', reasons: 'names a customer' });
    const rows = await db.recentConsultations(10);
    assert.deepEqual(rows.map((r: any) => r.question), ['second', 'first']);
    assert.ok(rows[0].createdAt instanceof Date);
  } finally {
    await close(db);
  }
});
