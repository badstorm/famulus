// The client API: device tokens and the owner's password, runs, the agent's questions answered over HTTP, live
// events, config read and written by section against its schema, module actions, skills, revoking a token, and the
// OpenAPI file listing exactly the routes.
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
// An installed module that is off (its section missing): still configurable, its action still runs.
process.env.AGENT_MODULES_DIR = path.join(root, 'modules');
fs.mkdirSync(process.env.AGENT_MODULES_DIR);
fs.writeFileSync(path.join(process.env.AGENT_MODULES_DIR, 'notes.js'), `module.exports.MODULE = {
  name: 'notes', description: 'Notes', requiredConfig: ['notes'], setup() {},
  configSection: { section: 'notes', title: 'Notes', schema: { type: 'object', properties: { folder: { type: 'string' } } } },
  actions: { hello: { title: 'Hello', run: () => 'hi' } },
};`);

const Fastify = require('fastify');
const yaml = require('js-yaml');
const { DatabaseModule } = require('../dist/modules/database');
const { RunService } = require('../dist/runs/service');
const { NotificationService } = require('../dist/notifications/service');
const { parseRunsConfig } = require('../dist/runs/types');
const { apiRoutes } = require('../dist/api/routes');
const { maskSecrets } = require('../dist/config/sections');
const { OwnerPassword } = require('../dist/owner/password');

// The agent: asks the owner when the prompt says so, writes a report when asked, otherwise answers.
const seenImages: string[] = [];
const harness = {
  id: 'fake',
  async initialize() {},
  async openSession(opts: any) {
    return {
      id: 's', resumeRef: path.join(opts.cwd, 's.jsonl'),
      async prompt(text: string, images?: any[]) {
        for (const i of images || []) seenImages.push(i.name);
        if (text.startsWith('make a report')) {
          fs.mkdirSync(path.join(opts.cwd, 'output'), { recursive: true });
          fs.writeFileSync(path.join(opts.cwd, 'output', 'report.pdf'), '%PDF-1.4 report');
          fs.writeFileSync(path.join(opts.cwd, 'NOTES.md'), 'remembered');
          fs.mkdirSync(path.join(opts.cwd, '.famulus'), { recursive: true });
          fs.writeFileSync(path.join(opts.cwd, '.famulus', 'session.jsonl'), '{}');
        }
        if (text === 'ask') {
          const tool = opts.tools.find((t: any) => t.name === 'ask_owner');
          return tool.execute({ questions: [{ id: 'q', question: 'Go on?', options: [{ value: 'y', label: 'Yes' }] }] }, new AbortController().signal);
        }
        if (text === 'notify') {
          const tool = opts.tools.find((t: any) => t.name === 'notify_owner');
          return tool.execute({ text: 'Halfway through' }, new AbortController().signal);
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
fs.writeFileSync(configPath, 'ai:\n  api_key: "sk-secret"\n  openai_model_id: "m"\n  default_system_prompt: "Be useful."\n'
  + 'mail:\n  password: "pw"\n  host: "imap.example.com"\nother:\n  token: "t"\n');

// A module with a config section and actions.
const restarts: number[] = [];
const mailModule = {
  name: 'mail', description: 'Email', getHealthStatus: () => ({ state: 'ok' }),
  configSection: {
    section: 'mail', title: 'Email',
    schema: {
      type: 'object', additionalProperties: false, required: ['host'],
      properties: { host: { type: 'string', minLength: 1 }, port: { type: 'integer' }, password: { type: 'string', writeOnly: true } },
    },
  },
  actions: {
    check: {
      title: 'Check the mailbox',
      input: { type: 'object', properties: { folder: { type: 'string' } }, required: ['folder'] },
      run: (input: any, ctx: any) => {
        if (input.folder === 'broken') throw new Error('no such folder');
        return { folder: input.folder, host: ctx.config.host, password: ctx.config.password };
      },
    },
  },
};

let app: any;
let database: any;
let events: EventEmitter;
let runs: any;
let notifications: any;
const routes: string[] = [];
let token = '';

const call = (method: string, url: string, body?: any, auth = token) => app.inject({
  method, url: `/api/v1${url}`, payload: body, headers: auth ? { authorization: `Bearer ${auth}` } : {},
});

test.before(async () => {
  database = new DatabaseModule();
  await database.setup({});
  events = new EventEmitter();
  notifications = new NotificationService({ db: () => database.db, dbReady: async () => {}, events });
  runs = new RunService({
    db: () => database.db, dbReady: async () => {}, allReady: async () => {}, harness: async () => harness,
    events, config: parseRunsConfig({}, path.join(root, 'workspaces')),
    notify: (input: any) => notifications.send({ ...input, source: 'agent' }),
  });
  app = Fastify();
  app.addHook('onRoute', (r: any) => {
    for (const m of [].concat(r.method)) if (m !== 'HEAD') routes.push(`${String(m).toUpperCase()} ${r.url}`);
  });
  const agent = { runs, notifications, modules: new Map<string, any>([['database', database], ['mail', mailModule]]), config: { ai: { modelName: 'local/m' } }, events, harness };
  await app.register(apiRoutes, { prefix: '/api/v1', agent, configPath, restart: () => restarts.push(Date.now()) });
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
  assert.throws(() => new OwnerPassword().set('short'), /at least 12/);
  new OwnerPassword().set('a long owner password');
  assert.equal((await call('POST', '/auth/token', { password: 'admin', device: 'phone' }, '')).statusCode, 401);
  const res = await call('POST', '/auth/token', { password: 'a long owner password', device: 'phone' }, '');
  assert.equal(res.statusCode, 201);
  token = res.json().token;
  assert.match(token, /^fam_/);
  const status = (await call('GET', '/status')).json();
  assert.equal(status.harness, 'fake');
  assert.equal(status.model, 'local/m');
  assert.deepEqual(status.modules.map((m: any) => m.name), ['database', 'mail']);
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

test('a follow-up continues a finished run with its origin and files, and cancels its open approval', async () => {
  const id = await runs.request({ workspace: 'email:bianchi', prompt: 'Reply to Bianchi', origin: 'mail', ref: '42', files: 'mail-42', title: 'Bianchi' });
  await runs.wait(id);
  const pending = runs.owner.approve(id, { key: 'reply', action: 'Send the reply to Bianchi' });
  for (let i = 0; i < 100 && !(await call('GET', '/requests')).json().requests.some((r: any) => r.run.id === id); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  const res = await call('POST', `/runs/${id}/follow-up`, { prompt: 'more formal, please' });
  assert.equal(res.statusCode, 201);
  const child = res.json().id;
  assert.deepEqual(await pending, { approved: false, status: 'cancelled', note: undefined, requestId: (await pending).requestId });
  assert.ok(!(await call('GET', '/requests')).json().requests.some((r: any) => r.run.id === id), 'no open request left');
  const done = await runs.wait(child);
  assert.deepEqual([done.origin, done.ref, done.files, done.title, done.parentRunId, done.workspace.key],
    ['mail', '42', 'mail-42', 'Bianchi', id, 'email:bianchi']);
  assert.equal(done.answer, 'Done: The owner follows up on this work:\n\nmore formal, please');
  assert.match(done.requester, /^device:\d+$/);
  assert.deepEqual((await call('GET', `/runs/${id}`)).json().children.map((c: any) => [c.id, c.status]), [[child, 'done']]);

  // Someone listens, so the agent's question waits for an answer: the run has not finished.
  const listening = () => {};
  events.on('run.request', listening);
  const { id: asking } = (await call('POST', '/runs', { workspace: 'api:notes', prompt: 'ask' })).json();
  let open: any;
  for (let i = 0; i < 100 && !open; i++) {
    open = (await call('GET', '/requests')).json().requests.find((r: any) => r.run.id === asking);
    if (!open) await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal((await call('POST', `/runs/${asking}/follow-up`, { prompt: 'and also' })).statusCode, 409, 'not finished yet');
  await call('POST', `/requests/${open.id}/answer`, { answers: [{ id: 'q', values: ['y'] }] });
  await runs.wait(asking);
  events.off('run.request', listening);
  assert.equal((await call('POST', '/runs/9999/follow-up', { prompt: 'x' })).statusCode, 404);
  assert.equal((await call('POST', `/runs/${id}/follow-up`, { prompt: ' ' })).statusCode, 400);
});

test('files: sent with a request, written by a run, listed, recent, downloaded, never outside the workspace', async () => {
  const b64 = (t: string) => Buffer.from(t).toString('base64');
  const res = await call('POST', '/runs', {
    workspace: 'api:files', prompt: 'make a report',
    attachments: [{ name: 'photo.png', mimeType: 'image/png', data: b64('png') }, { name: '../../escape.txt', data: b64('x') }],
  });
  assert.equal(res.statusCode, 201);
  const id = res.json().id;
  await runs.wait(id);
  const run = (await call('GET', `/runs/${id}`)).json();
  assert.match(run.files, /^request-\d{8}T\d{6}-[0-9a-f]{4}$/);
  assert.match(run.prompt, new RegExp(`Files sent with this request \\(in the workspace\\): \`${run.files}/attachments/photo.png\`, \`${run.files}/attachments/escape.txt\``));
  assert.deepEqual(seenImages, ['photo.png'], 'an image reaches the harness as an image');
  assert.deepEqual(run.written.map((f: any) => f.path), ['output/report.pdf'], 'only what the run wrote: not the uploads, the memory or hidden files');

  const recent = (await call('GET', '/files/recent?limit=5')).json().files;
  assert.deepEqual([recent[0].path, recent[0].run.id, recent[0].workspace.key], ['output/report.pdf', id, 'api:files']);

  const ws = run.workspace.id;
  const root = (await call('GET', `/workspaces/${ws}/files`)).json().entries;
  assert.deepEqual(root.filter((e: any) => e.type === 'dir').map((e: any) => e.name), ['output', run.files], 'folders first');
  assert.ok(root.some((e: any) => e.name === 'NOTES.md' && e.type === 'file'));
  assert.ok(!root.some((e: any) => e.name.startsWith('.')), 'hidden folders are not listed');
  assert.deepEqual((await call('GET', `/workspaces/${ws}/files?path=${run.files}/attachments`)).json().entries.map((e: any) => e.name), ['escape.txt', 'photo.png']);

  const file = await call('GET', `/workspaces/${ws}/files/output/report.pdf`);
  assert.equal(file.statusCode, 200);
  assert.equal(file.headers['content-type'], 'application/pdf');
  assert.equal(file.body, '%PDF-1.4 report');
  fs.symlinkSync('/etc/hostname', path.join(run.workspace.path, 'output', 'link'));
  for (const bad of ['output/link', '..%2F..%2Fconfig.yaml', '.famulus/session.jsonl', 'output', 'nope.txt']) {
    assert.equal((await call('GET', `/workspaces/${ws}/files/${bad}`)).statusCode, 404, bad);
  }
  assert.equal((await call('GET', `/workspaces/${ws}/files?path=..`)).statusCode, 404);
  assert.equal((await call('POST', '/runs', { workspace: 'api:files', prompt: 'x', attachments: [{ name: 'a' }] })).statusCode, 400);
  assert.equal((await call('POST', '/runs', { workspace: 'api:files', prompt: 'x', attachments: 'nope' })).statusCode, 400);

  // The summary counts what the run wrote.
  const summary = (await call('GET', '/runs?view=summary')).json().runs.find((r: any) => r.id === id);
  assert.equal(summary.written, 1);

  // A follow-up takes files too: in a folder of their own, named in the prompt, images as images; the run's folder stays.
  const fu = await call('POST', `/runs/${id}/follow-up`, { prompt: 'use this logo', attachments: [{ name: 'logo.png', mimeType: 'image/png', data: b64('logo') }] });
  assert.equal(fu.statusCode, 201);
  const child = await runs.wait(fu.json().id);
  assert.match(child.prompt, /`follow-up-\d{8}T\d{6}-[0-9a-f]{4}\/attachments\/logo\.png`/);
  assert.deepEqual(seenImages, ['photo.png', 'logo.png']);
  assert.equal(child.files, run.files);
  assert.equal((await call('POST', `/runs/${id}/follow-up`, { prompt: 'x', attachments: 'nope' })).statusCode, 400);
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

test('runs as summaries: the start of request and answer, open requests, the decision, a readable origin', async () => {
  const id = await runs.request({ workspace: 'email:rossi', prompt: 'Reply to Rossi\n\nabout the **quote**', origin: 'mail', title: 'Quote' });
  await runs.wait(id);
  const pending = runs.owner.approve(id, { key: 'reply', action: 'Send the reply to Rossi' });
  let row: any;
  for (let i = 0; i < 100 && !row?.openRequests; i++) {
    row = (await call('GET', '/runs?view=summary&origin=mail')).json().runs[0];
    if (!row?.openRequests) await new Promise((r) => setTimeout(r, 10));
  }
  assert.deepEqual([row.id, row.openRequests, row.decision], [id, 1, null]);
  const request = (await call('GET', '/requests')).json().requests.find((r: any) => r.run.id === id);
  await call('POST', `/requests/${request.id}/answer`, { answers: [{ id: 'decision', values: ['approve'], text: 'go' }] });
  assert.equal((await pending).approved, true);

  const finished = new Promise<any>((resolve) => events.once('run.finished', resolve));
  const { id: fromApi } = (await call('POST', '/runs', { workspace: 'api:notes', prompt: 'list the notes' })).json();
  assert.equal((await finished).summary.id, fromApi, 'run.finished carries the summary');

  const rows = (await call('GET', '/runs?view=summary&origin=mail,api&limit=10')).json().runs;
  const api = rows.find((r: any) => r.id === fromApi);
  const mail = rows.find((r: any) => r.id === id);
  assert.equal(api.originLabel, 'App');
  assert.equal(mail.originLabel, 'Email');
  assert.equal(mail.request, 'Reply to Rossi about the quote');
  assert.equal(mail.answer, 'Done: Reply to Rossi about the quote');
  assert.equal(mail.workspace.key, 'email:rossi');
  assert.equal(mail.openRequests, 0);
  assert.deepEqual([mail.decision.action, mail.decision.approved, mail.decision.note], ['Send the reply to Rossi', true, 'go']);
  assert.equal(mail.prompt, undefined, 'a summary is light');
  assert.ok(rows.every((r: any) => ['mail', 'api'].includes(r.origin)));
  assert.equal((await call('GET', '/runs?view=nope')).statusCode, 400);
});

test('config read with secrets masked, written by section against its schema, the secrets kept', async () => {
  const { config } = (await call('GET', '/config')).json();
  assert.equal(config.ai.api_key, '***');
  assert.equal(config.mail.password, '***');
  assert.equal(config.mail.host, 'imap.example.com');
  assert.equal(config.other.token, '***', 'a section with no schema: masked by key name');
  assert.deepEqual(maskSecrets({ bot_token: '', nested: [{ secret: 'x' }] }), { bot_token: '', nested: [{ secret: '***' }] });

  const schema = (await call('GET', '/config/schema')).json().sections;
  assert.deepEqual(schema.map((s: any) => s.section), ['ai', 'identity', 'log', 'processing', 'runs', 'workspaces_dir', 'modules', 'mail', 'notes']);
  assert.equal(schema.find((s: any) => s.section === 'mail').module, 'mail');

  const bad = await call('PUT', '/config/mail', { value: { host: '', port: 'x', user: 'me' } });
  assert.equal(bad.statusCode, 400);
  assert.equal(bad.json().errors.length, 3, bad.json().error);
  assert.equal((await call('PUT', '/config/nothing', { value: {} })).statusCode, 404);
  assert.equal((await call('PUT', '/config/mail', {})).statusCode, 400);

  const saved = await call('PUT', '/config/mail', { value: { host: 'mail.example.com', port: 993, password: '***' } });
  assert.deepEqual(saved.json(), { saved: true, restartRequired: true });
  const file = yaml.load(fs.readFileSync(configPath, 'utf8'));
  assert.deepEqual(file.mail, { host: 'mail.example.com', port: 993, password: 'pw' }, 'the masked password keeps the stored one');
  assert.equal(file.ai.api_key, 'sk-secret', 'other sections untouched');

  assert.equal((await call('PUT', '/config/runs', { value: { max_parallel: 0 } })).statusCode, 400);
  assert.equal((await call('PUT', '/config/runs', { value: { max_parallel: 2 } })).statusCode, 200);
  assert.equal((await call('PUT', '/config/ai', { value: { ...file.ai, api_key: '***', engine: 'other' } })).statusCode, 400);
  assert.equal((await call('PUT', '/config/modules', { value: ['@duckpage/famulus-email'] })).statusCode, 200);
  assert.deepEqual(yaml.load(fs.readFileSync(configPath, 'utf8')).modules, ['@duckpage/famulus-email']);
  assert.equal((await call('PUT', '/config/modules', { value: null })).statusCode, 200);
  assert.equal('modules' in yaml.load(fs.readFileSync(configPath, 'utf8')), false);
  assert.equal((await call('PUT', '/config/workspaces_dir', { value: 42 })).statusCode, 400);
  assert.equal((await call('PUT', '/config/workspaces_dir', { value: '/srv/workspaces' })).statusCode, 200);
  assert.equal(yaml.load(fs.readFileSync(configPath, 'utf8')).workspaces_dir, '/srv/workspaces');
  assert.equal((await call('PUT', '/config/workspaces_dir', { value: null })).statusCode, 200);
  assert.equal('workspaces_dir' in yaml.load(fs.readFileSync(configPath, 'utf8')), false);

  assert.deepEqual((await call('POST', '/restart')).json(), { restarting: true });
  assert.equal(restarts.length, 1);
});

test('a module action: listed, its input validated, its result or its error returned', async () => {
  const mail = (await call('GET', '/modules')).json().modules.find((m: any) => m.name === 'mail');
  assert.deepEqual([mail.health.state, mail.configSection, mail.actions.map((a: any) => a.name)], ['ok', 'mail', ['check']]);
  assert.equal((await call('POST', '/modules/mail/actions/check', { input: {} })).statusCode, 400);
  const res = await call('POST', '/modules/mail/actions/check', { input: { folder: 'INBOX' } });
  assert.deepEqual(res.json().result, { folder: 'INBOX', host: 'mail.example.com', password: 'pw' });
  const failed = await call('POST', '/modules/mail/actions/check', { input: { folder: 'broken' } });
  assert.deepEqual([failed.statusCode, failed.json().error], [422, 'no such folder']);
  assert.equal((await call('POST', '/modules/mail/actions/nope', {})).statusCode, 404);
  assert.equal((await call('POST', '/modules/nope/actions/check', {})).statusCode, 404);
  const notes = (await call('GET', '/modules')).json().modules.find((m: any) => m.name === 'notes');
  assert.deepEqual([notes.loaded, notes.health.state, mail.loaded], [false, 'off', true]);
  assert.deepEqual((await call('POST', '/modules/notes/actions/hello', {})).json(), { result: 'hi' });
  assert.equal((await call('PUT', '/config/notes', { value: { folder: 'n' } })).statusCode, 200);
});

test('skills written, read and removed', async () => {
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

test('notifications: saved, listed with unread, read, read-all, and sent by the agent with its run', async () => {
  const seen: any[] = [];
  const listener = (payload: any) => seen.push(payload.notification);
  events.on('notification', listener);
  const first = await notifications.send({ text: 'Order 42 imported', source: 'odoo' });
  const second = await notifications.send({ text: 'Downloading: 1/2', source: 'downloader' });
  events.off('notification', listener);
  assert.deepEqual(seen.map((n: any) => n.id), [first.id, second.id]);

  let feed = (await call('GET', '/notifications')).json();
  assert.deepEqual(feed.notifications.map((n: any) => n.text), ['Downloading: 1/2', 'Order 42 imported']);
  assert.deepEqual(feed.notifications.map((n: any) => n.source), ['downloader', 'odoo']);
  assert.equal(feed.unread, 2);

  const read = await call('POST', `/notifications/${first.id}/read`);
  assert.equal(read.statusCode, 200);
  assert.equal(read.json().notification.text, 'Order 42 imported');
  assert.ok(read.json().notification.readAt);
  assert.equal((await call('POST', '/notifications/9999/read')).statusCode, 404);
  feed = (await call('GET', '/notifications')).json();
  assert.equal(feed.unread, 1, 'reading one leaves the other unread');

  const older = (await call('GET', `/notifications?before=${second.id}`)).json().notifications;
  assert.deepEqual(older.map((n: any) => n.id), [first.id]);
  assert.equal((await call('POST', '/notifications/read-all')).json().read, 1);
  assert.equal((await call('GET', '/notifications')).json().unread, 0);
  assert.equal((await call('POST', '/notifications/read-all')).json().read, 0);

  const { id } = (await call('POST', '/runs', { workspace: 'api:notify', prompt: 'notify' })).json();
  await runs.wait(id);
  const ofRun = (await call('GET', `/notifications?run_id=${id}`)).json().notifications;
  assert.deepEqual(ofRun.map((n: any) => [n.text, n.source, n.runId]), [['Halfway through', 'agent', id]]);
});

test('the owner password changes with the current one; tokens accept the new password', async () => {
  assert.equal((await call('PUT', '/owner/password', { current_password: 'wrong', new_password: 'another long password' })).statusCode, 401);
  assert.equal((await call('PUT', '/owner/password', { current_password: 'a long owner password', new_password: 'short' })).statusCode, 400);
  assert.deepEqual((await call('PUT', '/owner/password', { current_password: 'a long owner password', new_password: 'another long password' })).json(), { changed: true });
  assert.equal((await call('POST', '/auth/token', { password: 'a long owner password', device: 'phone' }, '')).statusCode, 401);
  assert.equal((await call('POST', '/auth/token', { password: 'another long password', device: 'phone' }, '')).statusCode, 201);
});

test('the full-text search returns finished runs matching the query as summaries', async () => {
  const created = await call('POST', '/runs', { workspace: 'api:search', prompt: 'find the zebra report' });
  await runs.wait(created.json().id);
  assert.equal((await call('GET', '/runs/search')).statusCode, 400);
  const res = await call('GET', '/runs/search?q=zebra');
  assert.equal(res.statusCode, 200);
  const found = res.json().runs;
  assert.equal(found.length, 1);
  assert.equal(found[0].id, created.json().id);
  assert.equal(found[0].originLabel, 'App');
  assert.match(found[0].request, /zebra report/);
  assert.deepEqual((await call('GET', '/runs/search?q=nothingmatches')).json().runs, []);
});

test('docs/openapi.yaml lists exactly the routes of the API', () => {
  const spec = yaml.load(fs.readFileSync(path.join(__dirname, '..', 'docs', 'openapi.yaml'), 'utf8'));
  const documented = Object.entries(spec.paths).flatMap(([p, ops]: [string, any]) =>
    // A trailing {path} is a wildcard route (a file anywhere in a folder tree).
    Object.keys(ops).map((m) => `${m.toUpperCase()} /api/v1${p.replace(/\{path\}$/, '*').replace(/\{(\w+)\}/g, ':$1')}`));
  assert.deepEqual([...new Set(routes)].sort(), documented.sort());
});
