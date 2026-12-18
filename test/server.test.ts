// The agent's server: /health, the client API behind a device token, the modules' webhooks, and no pages.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

test('health, API and webhooks answer; the old pages do not exist', async () => {
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'famulus-server-'));
  const { createAgentServer } = require('../dist/server');
  const hook = {
    name: 'hook', description: 'a webhook', setup() {},
    publicRoutes(app: any, ctx: any) {
      app.post('/hooks/test', async () => ({ ok: true, modules: Array.from(ctx.modules.keys()) }));
    },
  };
  const agent = { runs: null, modules: new Map([['hook', hook]]), config: {}, events: new EventEmitter(), harness: null };
  const { app } = await createAgentServer({ agent });
  try {
    assert.equal((await app.inject({ method: 'GET', url: '/health' })).statusCode, 200);
    assert.equal((await app.inject({ method: 'GET', url: '/api/v1/status' })).statusCode, 401);
    assert.deepEqual((await app.inject({ method: 'POST', url: '/hooks/test' })).json(), { ok: true, modules: ['hook'] });
    for (const url of ['/', '/login', '/logs', '/config', '/static/css/app.css']) {
      assert.equal((await app.inject({ method: 'GET', url })).statusCode, 404, url);
    }
  } finally {
    await app.close();
  }
});
