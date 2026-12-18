// The agent's SQLite database: the queue, the consultations, a restart, the migrations of the core and of a module.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'famulus-db-'));
process.env.DATA_DIR = dataDir;

const { DatabaseModule } = require('../dist/modules/database');

async function open(moduleMigrations: [string, string][] = []): Promise<any> {
  const db = new DatabaseModule();
  for (const [owner, dir] of moduleMigrations) db.moduleMigrations.set(owner, dir);
  await db.setup({});
  return db;
}

const count = (db: any, table: string) => db.db.$client.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;

test('the queue: enqueue, dequeue, fail, retry, pause, resume, stats, cleanup', async () => {
  const db = await open();
  try {
    assert.equal(db.isAvailable({}), true);
    const id = await db.enqueueTask('mail', 'message 1', { payload: '{"a":1}', workspace: { path: '/projects/a', provider: 'local' } });
    const task = await db.dequeueTask();
    assert.equal(task.id, id);
    assert.equal(task.payload, '{"a":1}');
    assert.equal(task.workspace.path, '/projects/a');
    assert.equal(await db.dequeueTask(), null);
    await db.finishTask(id, 'error', 'boom');
    assert.equal(await db.requeueFailedTasks(), 1);
    assert.equal(await db.pauseTask(id), true);
    assert.equal(await db.isTaskPaused(id), true);
    assert.equal(await db.dequeueTask(), null);
    assert.equal(await db.resumeTask(id), true);
    const again = await db.dequeueTask();
    await db.finishTask(again.id, 'done');
    const stats = await db.getStats();
    assert.equal(stats.completed, 1);
    assert.equal(stats.total, 1);
    const [recent] = await db.loadRecentTasks(5);
    assert.ok(recent.finishedAt instanceof Date);
    assert.equal(await db.cleanupOldRecords(0), 1);
  } finally {
    db.teardown();
  }
  assert.ok(fs.existsSync(path.join(dataDir, 'famulus.db')));
});

test('a restart applies no migration twice and fails what a dead process left running', async () => {
  let db = await open();
  const id = await db.enqueueTask('mail', 'left running');
  await db.dequeueTask();
  db.teardown();
  db = await open();
  try {
    assert.equal(count(db, '__migrations_core'), fs.readdirSync(path.join(__dirname, '..', 'drizzle')).filter((f) => f.endsWith('.sql')).length);
    const [task] = await db.loadRecentTasks(1);
    assert.equal(task.id, id);
    assert.equal(task.status, 'error');
  } finally {
    db.teardown();
  }
});

test('a module gets its tables from its own migrations, recorded apart from the core', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'famulus-module-migrations-'));
  fs.mkdirSync(path.join(dir, 'meta'));
  fs.writeFileSync(path.join(dir, '0000_notes.sql'), 'CREATE TABLE `notes` (`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL, `text` text NOT NULL);');
  fs.writeFileSync(path.join(dir, 'meta', '_journal.json'), JSON.stringify({
    version: '7', dialect: 'sqlite',
    entries: [{ idx: 0, version: '6', when: 1765000000000, tag: '0000_notes', breakpoints: true }],
  }));
  const db = await open([['@acme/famulus-notes', dir]]);
  try {
    db.db.$client.prepare(`INSERT INTO notes (text) VALUES ('hi')`).run();
    assert.equal(count(db, 'notes'), 1);
    assert.equal(count(db, '__migrations__acme_famulus_notes'), 1);
  } finally {
    db.teardown();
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
    db.teardown();
  }
});

test('a 0.1 database (PGlite) is left alone and the agent starts on SQLite', async () => {
  const legacy = path.join(dataDir, 'db');
  fs.mkdirSync(legacy, { recursive: true });
  fs.writeFileSync(path.join(legacy, 'PG_VERSION'), '17\n');
  const db = await open();
  try {
    assert.equal(fs.readFileSync(path.join(legacy, 'PG_VERSION'), 'utf8'), '17\n');
    assert.equal((await db.getStats()).total >= 0, true);
  } finally {
    db.teardown();
  }
});

test('the Web UI keeps its password and sessions in files', async () => {
  const { createWebUiServer } = require('../dist/webui');
  const server = await createWebUiServer({});
  const app = server.getApp();
  try {
    const login = await app.inject({ method: 'POST', url: '/login', payload: { password: 'admin' } });
    assert.ok([302, 303].includes(login.statusCode), `login answered ${login.statusCode}`);
  } finally {
    await app.close();
  }
});

test('a config without processing still has one', () => {
  const file = path.join(dataDir, 'config.yaml');
  fs.writeFileSync(file, 'ai:\n  default_system_prompt: "x"\n');
  const { ConfigLoader } = require('../dist/config');
  const config = ConfigLoader.loadWithEnv(file);
  assert.equal(config.processing.pollIntervalSeconds, 300);
  assert.equal('dbHost' in config.processing, false);
});
