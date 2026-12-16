// Without processing.db_host the core runs on the embedded PGlite: queue, Web UI auth and sessions, one lock per directory.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'famulus-db-'));
process.env.DATA_DIR = dataDir;

test('the task queue works on the embedded database and survives a reopen', async () => {
  const { DatabaseModule } = require('../dist/modules/database');
  const db = new DatabaseModule();
  assert.equal(db.isAvailable({}), true);
  await db.setup({});
  try {
    const id = await db.enqueueTask('mail', 'message 1', undefined, undefined, '{"a":1}');
    const task = await db.dequeueTask();
    assert.equal(task.id, id);
    assert.equal(task.payload, '{"a":1}');
    await db.finishTask(id, 'error', 'boom');
    assert.equal(await db.requeueFailedTasks(), 1);
    const again = await db.dequeueTask();
    await db.finishTask(again.id, 'done');
    const stats = await db.getStats();
    assert.equal(stats.completed, 1);
    assert.equal(await db.cleanupOldRecords(0), 1);
  } finally {
    const { releasePool } = require('../dist/db/pool');
    await releasePool((db as any).pool);
  }
  assert.ok(fs.existsSync(path.join(dataDir, 'db', 'PG_VERSION')));
});

test('a second process cannot open the same embedded database', async () => {
  const lock = path.join(dataDir, 'db', 'famulus.lock');
  // The parent of this test runner: alive, and not us.
  fs.writeFileSync(lock, String(process.ppid));
  const { acquirePool } = require('../dist/db/pool');
  await assert.rejects(acquirePool({}, 1), /in use by process/);
  fs.unlinkSync(lock);
});

test('Web UI password and sessions live in the embedded database', async () => {
  const { createWebUiServer } = require('../dist/webui');
  const server = await createWebUiServer({});
  const app = server.getApp();
  try {
    const login = await app.inject({ method: 'POST', url: '/login', payload: { password: 'admin' } });
    assert.ok([302, 303].includes(login.statusCode), `login answered ${login.statusCode}`);
    const { acquirePool, releasePool } = require('../dist/db/pool');
    const pool = await acquirePool({}, 1);
    try {
      const users = await pool.query('SELECT username FROM webui_auth_users');
      assert.deepEqual(users.rows.map((r: any) => r.username), ['admin']);
      const sessions = await pool.query('SELECT COUNT(*)::int AS n FROM webui_sessions');
      assert.equal(sessions.rows[0].n, 1);
    } finally {
      await releasePool(pool);
    }
  } finally {
    await app.close();
  }
  assert.equal(fs.existsSync(path.join(dataDir, 'db', 'famulus.lock')), false);
});

test('a config without processing still has one, on the embedded database', () => {
  const file = path.join(dataDir, 'config.yaml');
  fs.writeFileSync(file, 'ai:\n  default_system_prompt: "x"\n');
  const { ConfigLoader } = require('../dist/config');
  const saved = process.env.DB_HOST;
  delete process.env.DB_HOST;
  try {
    const config = ConfigLoader.loadWithEnv(file);
    assert.equal(config.processing.dbHost, '');
    assert.equal(config.processing.pollIntervalSeconds, 300);
  } finally {
    if (saved !== undefined) process.env.DB_HOST = saved;
  }
});
