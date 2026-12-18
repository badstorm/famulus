// The client API: device tokens and the owner's password, runs, the agent's questions answered over HTTP, live
// events, config with secrets masked, skills, revoking a token, and the OpenAPI file listing exactly the routes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'famulus-api-'));
process.env.DATA_DIR = root;
process.env.SKILLS_DIR = path.join(root, 'skills');

const Fastify = require('fastify');
const yaml = require('js-yaml');
const { DatabaseModule } = require('../dist/modules/database');
const { RunService } = require('../dist/runs/service');
const { parseRunsConfig } = require('../dist/runs/types');
const { apiRoutes, maskSecrets } = require('../dist/api/routes');
const { FileAuthStore } = require('../dist/webui/auth/store');

// The agent: asks the owner when the prompt says so, otherwise answers.
const harness = {
  id: 'fake',
  async initialize() {},
  async openSession(opts: any) {
    return {
      id: 's', resumeRef: path.join(opts.cwd, 's.jsonl'),
      async prompt(text: string) {
        if (text === 'ask') {
          const tool = opts.tools.find((t: any) => t.name === 'ask_owner');
          return tool.execute({ questions: [{ id: 'q', question: 'Go on?', options: [{ value: 'y', label: 'Yes' }] }] }, new AbortController().signal);
        }
        return `Done: ${text}`;
      },
      subscribe: () => () => {},
      abort: async () => {},
      dispose: async () => {},
    };
  },
  async testConnection() { return [true, 'ok']; },
  async listModels() { return []; },
};

const configPath = path.join(root, 'config.yaml');
fs.writeFileSync(configPath, 'ai:\n  api_key: "sk-secret"\n  openai_model_id: "m"\nmail:\n  password: "pw"\n  host: "imap.example.com"\n');

let app: any;
let database: any;
let events: EventEmitter;
let runs: any;
const routes: string[] = [];
let token = '';

const call = (method: string, url: string, body?: any, auth = token) => app.inject({
  method, url: `/api/v1${url}`, payload: body, headers: auth ? { authorization: `Bearer ${auth}` } : {},
});

test.before(async () => {
  database = new DatabaseModule();
  await database.setup({});
  events = new EventEmitter();
  runs = new RunService({
    db: () => database.db, dbReady: async () => {}, allReady: async () => {}, harness: async () => harness,
    events, config: parseRunsConfig({}, path.join(root, 'workspaces')),
  });
  app = Fastify();
  app.addHook('onRoute', (r: any) => {
    for (const m of [].concat(r.method)) if (m !== 'HEAD') routes.push(`${String(m).toUpperCase()} ${r.url}`);
  });
  const agent = { runs, modules: new Map([['database', database]]), config: { ai: { modelName: 'local/m' } }, events, harness };
  await app.register(apiRoutes, { prefix: '/api/v1', agent, configPath });
  await app.ready();
});

test.after(async () => {
  await app.close();
  database.teardown();
});

test('a token is given for the owner\'s password, never while it is the default one', async () => {
  assert.equal((await call('GET', '/status', undefined, '')).statusCode, 401);
  assert.equal((await call('POST', '/auth/token', { password: 'wrong', device: 'phone' }, '')).statusCode, 401);
  assert.equal((await call('POST', '/auth/token', { password: 'admin', device: 'phone' }, '')).statusCode, 403);
  await new FileAuthStore().changePassword('a long owner password');
  const res = await call('POST', '/auth/token', { password: 'a long owner password', device: 'phone' }, '');
  assert.equal(res.statusCode, 201);
  token = res.json().token;
  assert.match(token, /^fam_/);
  const status = (await call('GET', '/status')).json();
  assert.equal(status.harness, 'fake');
  assert.equal(status.model, 'local/m');
  assert.deepEqual(status.modules.map((m: any) => m.name), ['database']);
});

test('a run requested over HTTP is queued, runs and is read back with its events and workspace', async () => {
  const res = await call('POST', '/runs', { workspace: 'api:notes', prompt: 'write a note', title: 'A note' });
  assert.equal(res.statusCode, 201);
  const { id } = res.json();
  await runs.wait(id);
  const run = (await call('GET', `/runs/${id}`)).json();
  assert.deepEqual([run.status, run.answer, run.origin, run.title], ['done', 'Done: write a note', 'api', 'A note']);
  assert.match(run.ref, /^device:\d+$/);
  assert.deepEqual((await call('GET', `/runs/${id}/events`)).json().events.map((e: any) => e.type), ['prompt', 'end']);
  assert.equal((await call('GET', '/runs?origin=api')).json().runs[0].id, id);
  const ws = (await call('GET', `/workspaces/${run.workspace.id}`)).json();
  assert.equal(ws.key, 'api:notes');
  assert.match(ws.history, /run \d+ · A note → Done: write a note/);
  assert.equal(ws.notes, null);
  assert.equal((await call('POST', '/runs', { prompt: 'x' })).statusCode, 400);
  assert.equal((await call('GET', '/runs/9999')).statusCode, 404);
  assert.equal((await call('POST', `/runs/${id}/cancel`)).statusCode, 409);
});

test('a question of the agent is listed, streamed live and answered over HTTP', async () => {
  await app.listen({ port: 0, host: '127.0.0.1' });
  const { port } = app.server.address();
  const seen: string[] = [];
  const stream = await new Promise<http.IncomingMessage>((resolve) => {
    http.get({ host: '127.0.0.1', port, path: '/api/v1/events', headers: { authorization: `Bearer ${token}` } }, resolve);
  });
  stream.setEncoding('utf8');
  stream.on('data', (chunk: string) => { for (const m of chunk.matchAll(/^event: (.+)$/gm)) seen.push(m[1]); });

  const { id } = (await call('POST', '/runs', { workspace: 'api:notes', prompt: 'ask' })).json();
  let requests: any[] = [];
  for (let i = 0; i < 100 && !requests.length; i++) {
    requests = (await call('GET', '/requests')).json().requests;
    if (!requests.length) await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(requests[0].questions[0].question, 'Go on?');
  assert.equal(requests[0].run.id, id);
  assert.equal((await call('POST', '/requests/9999/answer', { answers: [] })).statusCode, 404);
  assert.equal((await call('POST', `/requests/${requests[0].id}/answer`, { answers: [{ id: 'q', values: ['y'] }] })).statusCode, 200);
  assert.equal((await call('POST', `/requests/${requests[0].id}/answer`, { answers: [] })).statusCode, 409);
  const run = await runs.wait(id);
  assert.equal(run.answer, 'The owner answers:\n- Go on?: Yes');
  await new Promise((r) => setTimeout(r, 50));
  stream.destroy();
  for (const name of ['run.queued', 'run.started', 'run.request', 'request.answered', 'run.finished']) {
    assert.ok(seen.includes(name), `${name} in ${seen.join(',')}`);
  }
  const unauthorized = await new Promise<number>((resolve) => {
    http.get({ host: '127.0.0.1', port, path: '/api/v1/events' }, (res) => { resolve(res.statusCode!); res.resume(); });
  });
  assert.equal(unauthorized, 401);
});

test('config with secrets masked; skills written, read and removed', async () => {
  const { config } = (await call('GET', '/config')).json();
  assert.equal(config.ai.api_key, '***');
  assert.equal(config.mail.password, '***');
  assert.equal(config.mail.host, 'imap.example.com');
  assert.deepEqual(maskSecrets({ bot_token: '', nested: [{ secret: 'x' }] }), { bot_token: '', nested: [{ secret: '***' }] });

  const content = '---\nname: quotes\ndescription: How to write a quote.\n---\n\nUse the price list.\n';
  assert.equal((await call('PUT', '/skills/quotes', { content: 'no front matter' })).statusCode, 400);
  assert.equal((await call('PUT', '/skills/quotes', { content })).statusCode, 200);
  assert.deepEqual((await call('GET', '/skills')).json().skills.map((s: any) => s.name), ['quotes']);
  assert.equal((await call('GET', '/skills/quotes')).json().content, content);
  assert.equal((await call('GET', '/skills/..%2Fetc')).statusCode, 400);
  assert.equal((await call('DELETE', '/skills/quotes')).statusCode, 200);
  assert.equal((await call('GET', '/skills/quotes')).statusCode, 404);
});

test('a revoked token is refused', async () => {
  const second = (await call('POST', '/auth/token', { password: 'a long owner password', device: 'laptop' }, '')).json();
  const list = (await call('GET', '/tokens', undefined, second.token)).json().tokens;
  assert.deepEqual(list.map((t: any) => t.device), ['laptop', 'phone']);
  assert.equal((await call('DELETE', `/tokens/${second.id}`)).statusCode, 200);
  assert.equal((await call('GET', '/status', undefined, second.token)).statusCode, 401);
  assert.equal((await call('DELETE', `/tokens/${second.id}`)).statusCode, 404);
});

test('docs/openapi.yaml lists exactly the routes of the API', () => {
  const spec = yaml.load(fs.readFileSync(path.join(__dirname, '..', 'docs', 'openapi.yaml'), 'utf8'));
  const documented = Object.entries(spec.paths).flatMap(([p, ops]: [string, any]) =>
    Object.keys(ops).map((m) => `${m.toUpperCase()} /api/v1${p.replace(/\{(\w+)\}/g, ':$1')}`));
  assert.deepEqual([...new Set(routes)].sort(), documented.sort());
});
