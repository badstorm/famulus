// The CLI against a running agent's API (a fake harness): status, config read and written by section, a run sent
// and followed to its answer, a question answered from the CLI, skills, modules; and config, skills and tokens on the
// data directory when the agent is down.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'events';
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'famulus-cli-'));
process.env.DATA_DIR = root;
process.env.SKILLS_DIR = path.join(root, 'skills');
fs.mkdirSync(process.env.SKILLS_DIR, { recursive: true });

const yaml = require('js-yaml');
const { DatabaseModule } = require('../dist/modules/database');
const { RunService } = require('../dist/runs/service');
const { parseRunsConfig } = require('../dist/runs/types');
const { createAgentServer } = require('../dist/server');
const { DeviceTokens } = require('../dist/api/tokens');

const CLI = path.join(__dirname, '..', 'dist', 'index.js');
const configPath = path.join(root, 'config', 'config.yaml');
fs.mkdirSync(path.dirname(configPath), { recursive: true });
fs.writeFileSync(configPath, 'ai:\n  default_system_prompt: "Be useful."\n  api_key: "sk-secret"\nruns:\n  max_parallel: 1\n');

// The agent: asks the owner when the prompt says so, otherwise answers.
const harness = {
  id: 'fake',
  async initialize() {},
  async openSession(opts: any) {
    return {
      id: 's', resumeRef: path.join(opts.cwd, 's.jsonl'),
      async prompt(text: string) {
        if (text === 'ask me') {
          const tool = opts.tools.find((t: any) => t.name === 'ask_owner');
          return tool.execute({ questions: [{ id: 'size', question: 'Which size?', options: [{ value: 's', label: 'Small' }, { value: 'l', label: 'Large' }] }] }, new AbortController().signal);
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

let server: any;
let database: any;
let url = '';
let token = '';

/** Runs the CLI; resolves with its output and exit code. */
function cli(args: string[], opts: { env?: Record<string, string>; input?: string } = {}): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [CLI, ...args], {
      timeout: 30_000,
      env: { ...process.env, FAMULUS_URL: url, FAMULUS_TOKEN: token, XDG_CONFIG_HOME: path.join(root, 'xdg'), LOG_LEVEL: 'error', ...opts.env },
    }, (error: any, stdout, stderr) => resolve({ code: error ? error.code ?? 1 : 0, out: String(stdout), err: String(stderr) }));
    child.stdin!.end(opts.input ?? '');
  });
}

test.before(async () => {
  database = new DatabaseModule();
  await database.setup({});
  const events = new EventEmitter();
  const runs = new RunService({
    db: () => database.db, dbReady: async () => {}, allReady: async () => {}, harness: async () => harness,
    events, config: parseRunsConfig({}, path.join(root, 'workspaces')),
  });
  const modules = new Map<string, any>([['database', database]]);
  server = await createAgentServer({ agent: { runs, modules, config: { ai: { modelName: 'local/m' } }, events, harness }, configPath, port: 0, host: '127.0.0.1' });
  await server.app.listen({ port: 0, host: '127.0.0.1' });
  url = `http://127.0.0.1:${server.app.server.address().port}`;
  token = (await new DeviceTokens(() => database.db).create('test')).token;
});

test.after(async () => {
  await server.app.close();
  database.teardown();
});

test('status and an unknown token', async () => {
  const ok = await cli(['status']);
  assert.equal(ok.code, 0, ok.err);
  assert.match(ok.out, /Harness fake, model local\/m/);
  const refused = await cli(['status'], { env: { FAMULUS_TOKEN: 'fam_nope' } });
  assert.equal(refused.code, 1);
  assert.match(refused.err, /token was refused/);
});

test('config: show masked, set a value and a secret from stdin, a mistake refused, edit in $EDITOR', async () => {
  const shown = await cli(['config', 'show', 'ai']);
  assert.match(shown.out, /api_key: '\*\*\*'/);
  assert.equal((await cli(['config', 'set', 'runs.max_parallel', '2'])).code, 0);
  assert.equal(yaml.load(fs.readFileSync(configPath, 'utf8')).runs.max_parallel, 2);
  const bad = await cli(['config', 'set', 'runs.max_parallel', '0']);
  assert.equal(bad.code, 1);
  assert.match(bad.err, /must be >= 1/);
  assert.equal((await cli(['config', 'set', 'ai.api_key'], { input: 'sk-new\n' })).code, 0);
  assert.equal(yaml.load(fs.readFileSync(configPath, 'utf8')).ai.api_key, 'sk-new');
  assert.equal((await cli(['config', 'get', 'ai.api_key'])).out.trim(), '***');

  // An editor that sets the language and leaves the masked key as it is.
  const editor = path.join(root, 'editor.sh');
  fs.writeFileSync(editor, '#!/bin/sh\nprintf "language: Italian\\n" >> "$1"\n', { mode: 0o755 });
  const edited = await cli(['config', 'edit', 'ai'], { env: { EDITOR: editor } });
  assert.equal(edited.code, 0, edited.err + edited.out);
  const ai = yaml.load(fs.readFileSync(configPath, 'utf8')).ai;
  assert.deepEqual([ai.language, ai.api_key], ['Italian', 'sk-new']);
  assert.match((await cli(['config', 'schema', 'runs'])).out, /max_parallel  integer/);
});

test('a run sent and followed to its answer; a question answered from the CLI', async () => {
  const sent = await cli(['runs', 'send', 'api:notes', 'write', 'a', 'note', '--wait']);
  assert.equal(sent.code, 0, sent.err);
  assert.match(sent.out, /Done: write a note/);
  assert.match((await cli(['runs'])).out, /done\s+api\s+api:notes/);

  const asked = cli(['runs', 'send', 'api:notes', 'ask me', '--wait']);
  let open = '';
  for (let i = 0; i < 100 && !/Which size/.test(open); i++) {
    open = (await cli(['requests'])).out;
    if (!/Which size/.test(open)) await new Promise((r) => setTimeout(r, 50));
  }
  const id = open.match(/^(\d+)\s+question\s+open/m)?.[1];
  assert.ok(id, open);
  const answered = await cli(['requests', 'answer', id, '--answers', '[{"id":"size","values":["l"]}]']);
  assert.equal(answered.code, 0, answered.err);
  const result = await asked;
  assert.match(result.out, /question \d+ · |\? question \d+: Which size\?/);
  assert.match(result.out, /The owner answers:\n- Which size\?: Large/);
});

test('skills through the API; modules listed', async () => {
  const editor = path.join(root, 'skill-editor.sh');
  fs.writeFileSync(editor, '#!/bin/sh\nsed -i "s/When to use this skill, in one sentence./How to write a quote./" "$1"\n', { mode: 0o755 });
  assert.equal((await cli(['skills', 'add', 'quotes'], { env: { EDITOR: editor } })).code, 0);
  assert.match((await cli(['skills'])).out, /quotes\s+How to write a quote\./);
  assert.equal((await cli(['skills', 'rm', 'quotes'])).code, 0);
  assert.match((await cli(['modules'])).out, /database/);
});

test('with the agent down: config and skills on the files, tokens on the database', async () => {
  const down = { FAMULUS_URL: '', FAMULUS_TOKEN: '', FAMULUS_PORT: '1' };
  const set = await cli(['config', 'set', 'log.level', 'debug'], { env: down });
  assert.equal(set.code, 0, set.err);
  assert.match(set.err, /not running: working on/);
  assert.equal(yaml.load(fs.readFileSync(configPath, 'utf8')).log.level, 'debug');
  assert.match((await cli(['skills'], { env: down })).out, /no skills/);
  const created = await cli(['token', 'create', 'phone'], { env: down });
  assert.match(created.out, /fam_/);
  assert.match((await cli(['token', 'list'], { env: down })).out, /phone/);
  const status = await cli(['status'], { env: down });
  assert.equal(status.code, 1);
  assert.match(status.err, /does not answer/);
});
