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

test("the database: one file, the core's migrations applied once, no task queue", async () => {
  let db = await open();
  assert.equal(db.isAvailable({}), true);
  db.teardown();
  db = await open();
  try {
    assert.ok(fs.existsSync(path.join(dataDir, 'famulus.db')));
    assert.equal(count(db, '__migrations_core'), fs.readdirSync(path.join(__dirname, '..', 'drizzle')).filter((f) => f.endsWith('.sql')).length);
    const tables = db.db.$client.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all().map((r: any) => r.name);
    assert.ok(tables.includes('runs') && tables.includes('workspaces'));
    assert.ok(!tables.includes('agent_tasks'), 'the old task queue is dropped');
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

test('consultations are recorded and read back newest first, also through the consult service', async () => {
  const { CONSULT } = require('../dist/consult/consult');
  const db = await open();
  try {
    await db.recordConsultation({ source: 'tool', status: 'answered', question: 'first' });
    await db.recordConsultation({ source: 'escalation', status: 'refused', question: 'second', reasons: 'names a customer' });
    const rows = await db.recentConsultations(10);
    assert.deepEqual(rows.map((r: any) => r.question), ['second', 'first']);
    assert.ok(rows[0].createdAt instanceof Date);
    assert.deepEqual((await CONSULT.recent(10)).map((r: any) => r.question), ['second', 'first']);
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
    assert.equal(count(db, 'runs'), 0);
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
