// Who asked and for whom; approvals: waited for, answered from anywhere, found again after a restart, rejected on
// timeout; the answer file as the run's answer; the instance's key pair and the agent's identity in its prompt.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'famulus-identity-'));
process.env.DATA_DIR = root;

const { DatabaseModule } = require('../dist/modules/database');
const { RunService } = require('../dist/runs/service');
const { parseRunsConfig } = require('../dist/runs/types');
const { instanceIdentity, signIdentity, verifyIdentity, identityFile } = require('../dist/owner/identity');
const { FamulusAgent } = require('../dist/core/agent');

// The agent writes its reply in the file named by the prompt and ends with "Done.".
const harness = {
  id: 'fake',
  async initialize() {},
  async openSession(opts: any) {
    return {
      id: 's', resumeRef: path.join(opts.cwd, 's.jsonl'),
      async prompt(text: string) {
        const m = text.match(/write (\S+)/);
        if (m) fs.writeFileSync(path.join(opts.cwd, m[1]), 'Dear Rossi,\n\nthe **order** ships Monday.\n');
        return 'Done.';
      },
      subscribe: () => () => {},
      abort: async () => {},
      dispose: async () => {},
    };
  },
  async testConnection() { return [true, 'ok']; },
  async listModels() { return []; },
};

let database: any;
const events = new EventEmitter();
const make = (config: any = {}) => new RunService({
  db: () => database.db, dbReady: async () => {}, allReady: async () => {}, harness: async () => harness,
  events, config: parseRunsConfig(config, path.join(root, 'workspaces')),
});

test.before(async () => {
  database = new DatabaseModule();
  await database.setup({});
});
test.after(() => database.teardown());

test('requester and principal are kept; the answer file becomes the answer and the history line', async () => {
  const runs = make();
  const id = await runs.request({
    workspace: 'email:rossi@example.com', prompt: 'write reply.md', origin: 'mail', title: 'Email from Rossi: order 42',
    requester: 'email:rossi@example.com', answerFile: 'reply.md',
  });
  const run = await runs.wait(id);
  assert.deepEqual([run.requester, run.principal], ['email:rossi@example.com', 'owner']);
  assert.equal(run.answer, 'Dear Rossi,\n\nthe **order** ships Monday.');
  const history = fs.readFileSync(path.join(run.workspace.path, 'history.md'), 'utf8');
  // The greeting alone would say nothing: the start of the reply, on one line.
  assert.match(history, /order 42 → Dear Rossi, the order ships Monday\./);
  assert.ok((await runs.events(id)).some((e: any) => e.type === 'message' || e.type === 'end'));
});

test('an approval waits for the owner; asking again finds the same request, decided', async () => {
  const runs = make();
  const id = await runs.request({ workspace: 'api:a', prompt: 'hello', origin: 'mail' });
  await runs.wait(id);
  const asked = new Promise<any>((resolve) => events.once('run.request', ({ request }) => resolve(request)));
  const pending = runs.owner.approve(id, { key: 'reply', action: 'Send the reply to rossi@example.com', detail: 'Dear Rossi...' });
  const request = await asked;
  assert.deepEqual([request.kind, request.key, request.questions[0].question], ['approval', 'reply', 'Send the reply to rossi@example.com']);
  assert.deepEqual(request.questions[0].options.map((o: any) => o.value), ['approve', 'reject']);
  assert.equal(await runs.owner.answer(request.id, [{ id: 'decision', values: ['approve'], text: 'ok, go' }]), true);
  assert.deepEqual(await pending, { approved: true, status: 'answered', note: 'ok, go', requestId: request.id });

  // After a restart the module asks again: same request, same decision, no new question.
  const again = await make().owner.approve(id, { key: 'reply', action: 'Send the reply to rossi@example.com' });
  assert.equal(again.approved, true);
  assert.equal(again.requestId, request.id);
  assert.equal((await runs.owner.list('all')).filter((r: any) => r.kind === 'approval').length, 1);
  const logged = (await runs.events(id)).filter((e: any) => e.type === 'approval');
  assert.ok(logged.some((e: any) => e.data.approved === true && e.data.note === 'ok, go'));
});

test('a rejected, skipped or expired approval is not approved; a decision taken while nobody waits is kept', async () => {
  const runs = make({ approval_timeout_minutes: 0 });
  const id = await runs.request({ workspace: 'api:b', prompt: 'hello', origin: 'mail' });
  await runs.wait(id);
  const next = () => new Promise<any>((resolve) => events.once('run.request', ({ request }) => resolve(request)));

  let asked = next();
  let pending = runs.owner.approve(id, { key: 'one', action: 'Delete the file' });
  await runs.owner.answer((await asked).id, [{ id: 'decision', values: ['reject'] }]);
  assert.deepEqual([(await pending).approved, (await pending).status], [false, 'answered']);

  asked = next();
  pending = runs.owner.approve(id, { key: 'two', action: 'Pay the invoice' });
  await runs.owner.answer((await asked).id, null);
  assert.deepEqual([(await pending).approved, (await pending).status], [false, 'skipped']);

  // Answered while the module was not waiting (the agent was down): found decided.
  asked = next();
  const waiting = make().owner.approve(id, { key: 'three', action: 'Send' });
  const req = await asked;
  const other = make();
  await other.owner.answer(req.id, [{ id: 'decision', values: ['approve'] }]);
  // The first service waits in memory: answered through another service it is read on its next call.
  assert.equal((await make().owner.approve(id, { key: 'three', action: 'Send' })).approved, true);
  void waiting;

  const timed = make({ approval_timeout_minutes: 0.001 });
  const expired = await timed.owner.approve(id, { key: 'four', action: 'Send late' });
  assert.deepEqual([expired.approved, expired.status], [false, 'expired']);
  await assert.rejects(runs.owner.approve(id, { key: '', action: 'x' }), /key and an action/);
});

test('the instance has a key pair: its public key is the id, its signature checks out', () => {
  const { id } = instanceIdentity();
  assert.match(id, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(instanceIdentity().id, id, 'the same identity on every call');
  assert.equal(fs.statSync(identityFile()).mode & 0o777, 0o600);
  const signature = signIdentity('hello');
  assert.equal(verifyIdentity(id, 'hello', signature), true);
  assert.equal(verifyIdentity(id, 'hullo', signature), false);
});

test("the agent's prompt says who it is and that it never signs as the sender", () => {
  const text = FamulusAgent.identityPrompt({ name: 'Anubi', owner: 'Marco Rossi', owner_email: 'marco@example.com' });
  assert.match(text, /You are Anubi, the assistant of Marco Rossi \(marco@example.com\)/);
  assert.match(text, /sign as Anubi/);
  assert.match(text, /Never write or sign as the person you are answering/);
  assert.match(FamulusAgent.identityPrompt(undefined), /You are Famulus/);
});
