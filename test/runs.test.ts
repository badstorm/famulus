// Runs: workspaces and conversations, the queue and its slots, questions to the owner, a restart, the idle timeout.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'famulus-runs-'));
process.env.DATA_DIR = root;

const { DatabaseModule } = require('../dist/modules/database');
const { RunService } = require('../dist/runs/service');
const { parseRunsConfig, formatAnswers } = require('../dist/runs/types');
const { slugify } = require('../dist/runs/workspaces');
const { ftsQuery, SUMMARY_PROMPT } = require('../dist/runs/memory');
const { HarnessAiClient } = require('../dist/ai/harness-client');

type Script = (text: string, s: FakeSession) => Promise<string>;

interface FakeSession {
  opts: any;
  emit(event: any): void;
  /** Resolves when the run aborts the session. */
  aborted: Promise<void>;
  signal: AbortSignal;
  tool(name: string): any;
}

// A harness whose sessions answer through `script`; records what each session was opened with.
function fakeHarness(script: Script) {
  const opened: any[] = [];
  let n = 0;
  const harness = {
    id: 'fake',
    async initialize() {},
    async openSession(opts: any) {
      opened.push(opts);
      const listeners = new Set<(e: any) => void>();
      const abort = new AbortController();
      const aborted = new Promise<void>((resolve) => abort.signal.addEventListener('abort', () => resolve()));
      const s: FakeSession = {
        opts,
        emit: (e) => listeners.forEach((l) => l(e)),
        aborted,
        signal: abort.signal,
        tool: (name) => (opts.tools || []).find((t: any) => t.name === name),
      };
      return {
        id: `s${++n}`,
        resumeRef: opts.resume || path.join(opts.cwd, '.famulus', 'sessions', `s${n}.jsonl`),
        prompt: (text: string) => script(text, s),
        subscribe: (l: any) => { listeners.add(l); return () => listeners.delete(l); },
        abort: async () => abort.abort(),
        dispose: async () => {},
      };
    },
    async testConnection(): Promise<[boolean, string]> { return [true, 'ok']; },
    async listModels() { return []; },
  };
  return { harness, opened };
}

let dbCount = 0;
async function openDb() {
  process.env.DATA_DIR = path.join(root, `db${++dbCount}`);
  const db = new DatabaseModule();
  await db.setup({});
  return db;
}

function service(db: any, script: Script, config: any = {}, extra: any = {}) {
  const fake = fakeHarness(script);
  const events = new EventEmitter();
  const runs = new RunService({
    db: () => db.db,
    dbReady: async () => {},
    allReady: async () => {},
    harness: async () => fake.harness,
    events,
    config: { ...parseRunsConfig({}, path.join(process.env.DATA_DIR!, 'workspaces')), ...config },
    ...extra,
  });
  return { runs, events, fake };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const once = (events: EventEmitter, name: string) => new Promise<any>((resolve) => events.once(name, resolve));

test('a workspace is one folder per key, a conversation one per key in it', async () => {
  const db = await openDb();
  const { runs } = service(db, async () => 'ok');
  try {
    assert.equal(slugify('Rossi & Figli S.p.A.'), 'rossi-figli-s-p-a');
    assert.equal(slugify('Società Ünità'), 'societa-unita');
    const a = await runs.workspaces.get('email:info@rossi.it', { name: 'Rossi' });
    assert.equal(a.path, path.join(runs.config.workspacesDir, 'rossi'));
    assert.ok(fs.statSync(a.path).isDirectory());
    assert.deepEqual(await runs.workspaces.get('email:info@rossi.it'), a);
    const b = await runs.workspaces.get('email:altro@rossi.it', { name: 'Rossi' });
    assert.equal(b.path, path.join(runs.config.workspacesDir, 'rossi-2'));
    const c = await runs.conversations.get(a, '<m1@rossi.it>', { title: 'Ordine' });
    assert.equal((await runs.conversations.get(a.id, '<m1@rossi.it>')).id, c.id);
    assert.equal((await runs.conversations.find(a, ['<m9@rossi.it>', '<m1@rossi.it>']))?.id, c.id);
    assert.equal(await runs.conversations.find(b, ['<m1@rossi.it>']), null);
  } finally {
    db.teardown();
  }
});

test('a run executes in its workspace, records its events and reaches its origin once', async () => {
  const db = await openDb();
  const { runs, events, fake } = service(db, async (text, s) => {
    s.emit({ type: 'text', delta: 'Wor' });
    s.emit({ type: 'tool_start', toolCallId: 't1', name: 'read', args: { path: 'a.txt' } });
    s.emit({ type: 'tool_end', toolCallId: 't1', name: 'read', isError: false });
    s.emit({ type: 'message', text: `Working on: ${text}` });
    return 'All done.';
  });
  const seen: string[] = [];
  for (const name of ['run.queued', 'run.started', 'run.text', 'run.tool', 'run.finished']) events.on(name, () => seen.push(name));
  const delivered: any[] = [];
  runs.onFinished('mail', (run: any) => { delivered.push(run); });
  try {
    const id = await runs.request({ workspace: 'email:a@b.it', prompt: 'Read a.txt', origin: 'mail', ref: 'uid-7' });
    const run = await runs.wait(id);
    assert.equal(run.status, 'done');
    assert.equal(run.answer, 'All done.');
    assert.equal(run.ref, 'uid-7');
    assert.equal(fake.opened[0].cwd, run.workspace.path);
    assert.deepEqual(fake.opened[0].tools.map((t: any) => t.name), ['ask_owner', 'notify_owner', 'search_history'], 'consult_cloud only when the cloud is configured');
    assert.deepEqual((await runs.events(id)).map((e: any) => e.type), ['prompt', 'tool_start', 'tool_end', 'message', 'end']);
    assert.deepEqual(seen, ['run.queued', 'run.started', 'run.text', 'run.tool', 'run.tool', 'run.finished']);
    await sleep(20);
    assert.deepEqual(delivered.map((r) => r.id), [id]);
    assert.deepEqual(await runs.wait(id), { ...run }, 'a finished run is read back');
  } finally {
    db.teardown();
  }
});

test('with max_parallel 1 runs go one at a time; a conversation never runs twice at once', async () => {
  const db = await openDb();
  let active = 0;
  let peak = 0;
  const order: string[] = [];
  const script: Script = async (text) => {
    active++;
    peak = Math.max(peak, active);
    order.push(`start ${text}`);
    await sleep(30);
    order.push(`end ${text}`);
    active--;
    return `answer ${text}`;
  };
  const one = service(db, script);
  try {
    const ids = [await one.runs.request({ workspace: 'w', prompt: 'A', origin: 't' }), await one.runs.request({ workspace: 'w', prompt: 'B', origin: 't' })];
    await Promise.all(ids.map((id) => one.runs.wait(id)));
    assert.equal(peak, 1);
    assert.deepEqual(order, ['start A', 'end A', 'start B', 'end B']);

    peak = 0;
    const two = service(db, script, { maxParallel: 2 });
    const ws = await two.runs.workspaces.get('w');
    const conv = await two.runs.conversations.get(ws, 'thread');
    const same = [
      await two.runs.request({ workspace: ws, conversation: conv, prompt: 'C', origin: 't' }),
      await two.runs.request({ workspace: ws, conversation: conv, prompt: 'D', origin: 't' }),
    ];
    await Promise.all(same.map((id) => two.runs.wait(id)));
    assert.equal(peak, 1, 'same conversation: one after the other');
    peak = 0;
    const other = [await two.runs.request({ workspace: ws, prompt: 'E', origin: 't' }), await two.runs.request({ workspace: ws, prompt: 'F', origin: 't' })];
    await Promise.all(other.map((id) => two.runs.wait(id)));
    assert.equal(peak, 2, 'no conversation: in parallel');
  } finally {
    db.teardown();
  }
});

test('a run can override the thinking level for its own session, leaving other runs on the global setting', async () => {
  const db = await openDb();
  const { runs, fake } = service(db, async () => 'ok');
  try {
    const off = await runs.request({ workspace: 'w', prompt: 'translate', origin: 't', thinkingLevel: 'off' });
    const normal = await runs.request({ workspace: 'w', prompt: 'work', origin: 't' });
    await runs.wait(off);
    await runs.wait(normal);
    assert.equal(fake.opened[0].thinkingLevel, 'off');
    assert.equal(fake.opened[1].thinkingLevel, undefined);
    await assert.rejects(
      runs.request({ workspace: 'w', prompt: 'bad', origin: 't', thinkingLevel: 'huge' as any }),
      /invalid thinkingLevel/,
    );
  } finally {
    db.teardown();
  }
});

test('a run continuing its conversation resumes the harness session of the previous run', async () => {
  const db = await openDb();
  const { runs, fake } = service(db, async () => 'ok');
  try {
    const ws = await runs.workspaces.get('chat:1');
    const conv = await runs.conversations.get(ws, 'chat');
    await runs.wait(await runs.request({ workspace: ws, conversation: conv, prompt: 'hi', origin: 'chat' }));
    await runs.wait(await runs.request({ workspace: ws, conversation: conv, prompt: 'again', origin: 'chat', continueSession: true }));
    await runs.wait(await runs.request({ workspace: ws, conversation: conv, prompt: 'new', origin: 'chat' }));
    assert.equal(fake.opened[0].resume, undefined);
    assert.equal(fake.opened[1].resume, path.join(ws.path, '.famulus', 'sessions', 's1.jsonl'));
    assert.equal(fake.opened[2].resume, undefined);
  } finally {
    db.teardown();
  }
});

test('the agent asks the owner: the run waits without its slot, and gets the answer', async () => {
  const db = await openDb();
  const order: string[] = [];
  const { runs, events } = service(db, async (text, s) => {
    if (text !== 'ask') {
      order.push(text);
      return 'other done';
    }
    const reply = await s.tool('ask_owner').execute({
      message: 'Two offers came in.',
      questions: [{ id: 'pick', question: 'Which supplier?', options: [{ value: 'a', label: 'Alfa' }, { value: 'b', label: 'Beta' }] }],
    }, s.signal);
    order.push('answered');
    return reply;
  });
  events.on('run.request', async ({ request }: any) => {
    assert.equal(request.message, 'Two offers came in.');
    assert.equal(request.run.origin, 'chat');
    assert.equal(request.run.workspace.key, 'w');
    assert.equal((await runs.get(request.run.id)).status, 'waiting_owner');
    assert.equal((await runs.owner.open()).length, 1);
    // Another run uses the free slot while the owner thinks.
    await runs.wait(await runs.request({ workspace: 'w', prompt: 'meanwhile', origin: 'other' }));
    assert.equal(await runs.owner.answer(request.id, [{ id: 'pick', values: ['b'], text: 'cheaper' }]), true);
    assert.equal(await runs.owner.answer(request.id, []), false, 'answered once');
  });
  try {
    const run = await runs.wait(await runs.request({ workspace: 'w', prompt: 'ask', origin: 'chat' }));
    assert.equal(run.status, 'done');
    assert.equal(run.answer, 'The owner answers:\n- Which supplier?: Beta; cheaper');
    assert.deepEqual(order, ['meanwhile', 'answered']);
    assert.deepEqual((await runs.events(run.id)).map((e: any) => e.type), ['prompt', 'request', 'answer', 'end']);
    assert.deepEqual(await runs.owner.open(), []);
  } finally {
    db.teardown();
  }
});

test('nobody to ask, or no answer in time: the agent goes on with its own judgement', async () => {
  const db = await openDb();
  const ask = async (_text: string, s: FakeSession) => s.tool('ask_owner').execute({ questions: [{ question: 'Ok?' }] }, s.signal);
  const alone = service(db, ask);
  try {
    const run = await alone.runs.wait(await alone.runs.request({ workspace: 'w', prompt: 'x', origin: 't' }));
    assert.match(run.answer, /^Nobody can answer/);

    const late = service(db, ask, { askTimeoutMinutes: 0.001 });
    late.events.on('run.request', () => {});
    const timed = await late.runs.wait(await late.runs.request({ workspace: 'w', prompt: 'y', origin: 't' }));
    assert.match(timed.answer, /did not answer in time/);
    const [{ data }] = (await late.runs.events(timed.id)).filter((e: any) => e.type === 'answer');
    assert.equal(data.status, 'expired');
    assert.equal(formatAnswers([{ id: 'q', question: 'Ok?', options: [] }], null), 'The owner did not answer. Go on with your best judgement and say what you assumed.');
  } finally {
    db.teardown();
  }
});

test('after a restart a question stays open; its answer queues a run that resumes the session', async () => {
  const db = await openDb();
  // The process that dies: its run waits for ever (no timers left behind).
  const before = service(db, async (_text, s) => s.tool('ask_owner').execute({ questions: [{ id: 'q', question: 'Send it?' }] }, s.signal),
    { askTimeoutMinutes: 0, idleTimeoutMinutes: 0 });
  const asked = once(before.events, 'run.request');
  const first = await before.runs.request({ workspace: 'w', prompt: 'prepare the offer', origin: 'mail', ref: 'uid-1' });
  const { request } = await asked;

  // A new process on the same database.
  const after = service(db, async (text) => `resumed with: ${text}`);
  const delivered: any[] = [];
  after.runs.onFinished('mail', (run: any) => { delivered.push(run); });
  try {
    await after.runs.start();
    const interrupted = await after.runs.get(first);
    assert.equal(interrupted.status, 'interrupted');
    await sleep(20);
    assert.deepEqual(delivered.map((r) => [r.id, r.status]), [[first, 'interrupted']]);
    assert.deepEqual((await after.runs.owner.open()).map((r: any) => r.id), [request.id]);

    const queued = once(after.events, 'run.queued');
    assert.equal(await after.runs.owner.answer(request.id, [{ id: 'q', values: [], text: 'yes, today' }]), true);
    const { run: next } = await queued;
    assert.equal(next.parentRunId, first);
    assert.equal(next.ref, 'uid-1');
    const done = await after.runs.wait(next.id);
    assert.equal(done.status, 'done');
    assert.match(done.answer, /Send it\?: yes, today/);
    assert.equal(after.fake.opened[0].resume, path.join(interrupted.workspace.path, '.famulus', 'sessions', 's1.jsonl'));
    await sleep(20);
    assert.deepEqual(delivered.map((r) => r.id), [first, next.id]);
  } finally {
    db.teardown();
  }
});

test('a run without progress is stopped; a queued run can be cancelled; an empty answer is an error', async () => {
  const db = await openDb();
  const { runs } = service(db, async (text, s) => {
    if (text === 'hang') {
      await s.aborted;
      throw new Error('aborted');
    }
    return text === 'empty' ? '' : 'ok';
  }, { idleTimeoutMinutes: 0.002 });
  try {
    const hang = await runs.request({ workspace: 'w', prompt: 'hang', origin: 't' });
    const queued = await runs.request({ workspace: 'w', prompt: 'never', origin: 't' });
    assert.equal(await runs.cancel(queued), true);
    const cancelled = await runs.wait(queued);
    assert.deepEqual([cancelled.status, cancelled.error], ['interrupted', 'cancelled']);
    const stalled = await runs.wait(hang);
    assert.equal(stalled.status, 'error');
    assert.match(stalled.error, /no progress/);
    const empty = await runs.wait(await runs.request({ workspace: 'w', prompt: 'empty', origin: 't' }));
    assert.equal(empty.status, 'error');
    assert.match(empty.error, /empty answer/);
  } finally {
    db.teardown();
  }
});

test('analyze() is a run in the workspace of its directory', async () => {
  const db = await openDb();
  const { runs, fake } = service(db, async () => 'Sure. ```json\n{"ok": true}\n```');
  const client = new HarnessAiClient({ ai: { defaultSystemPrompt: 'x' } }, () => fake.harness, 'x', () => runs);
  try {
    const cwd = path.join(root, 'project');
    const res = await client.analyze('Check it', { cwd, saveTranscript: false, origin: 'task', ref: 'r1' });
    assert.equal(res.jsonData, '{"ok": true}');
    const ws = await runs.workspaces.get(`dir:${cwd}`);
    assert.equal(ws.path, cwd);
    assert.equal(fake.opened[0].cwd, cwd);
    const run = await runs.get(1);
    assert.deepEqual([run.origin, run.ref, run.prompt], ['task', 'r1', 'Check it']);
  } finally {
    db.teardown();
  }
});

test('memory: a new session in a conversation starts from its summary and earlier runs; history.md gets a line', async () => {
  const db = await openDb();
  const prompts: string[] = [];
  const summaries: string[] = [];
  const { runs, fake } = service(db, async (text) => {
    prompts.push(text);
    return `Answered: ${text.split('\n').slice(-1)[0]}`;
  }, {}, {
    systemPrompt: () => 'You help.',
    complete: async (system: string, text: string) => {
      assert.equal(system, SUMMARY_PROMPT);
      summaries.push(text);
      return `Summary ${summaries.length}: Rossi orders pallets.`;
    },
  });
  try {
    const ws = await runs.workspaces.get('email:rossi', { name: 'Rossi' });
    const conv = await runs.conversations.get(ws, '<m1>');
    await runs.wait(await runs.request({ workspace: ws, conversation: conv, prompt: 'Quote 40 pallets', origin: 'mail', title: 'Email from Rossi: pallets', files: 'emails/1' }));
    await runs.wait(await runs.request({ workspace: ws, conversation: conv, prompt: 'And 10 more?', origin: 'mail', title: 'Email from Rossi: more', files: 'emails/2' }));

    await sleep(20); // the summary is written after the result is delivered
    assert.equal(prompts[0], 'Quote 40 pallets', 'nothing before the first run');
    assert.match(prompts[1], /^## This conversation so far\n\nSummary 1: Rossi orders pallets\./);
    assert.match(prompts[1], /Email from Rossi: pallets · files: emails\/1\n  your answer: Answered: Quote 40 pallets/);
    assert.match(prompts[1], /## Now\n\nAnd 10 more\?$/);
    assert.match(summaries[1], /Previous summary:\nSummary 1/);
    assert.equal((await runs.conversations.byId(conv.id)).summary, 'Summary 2: Rossi orders pallets.');
    assert.equal((await runs.get(2)).prompt, 'And 10 more?', 'the run keeps the prompt as requested');

    assert.match(fake.opened[0].systemPrompt, /^You help\.\n\n## Memory\n/);
    assert.ok(fake.opened[0].systemPrompt.includes(ws.path));
    assert.ok(fake.opened[0].systemPrompt.includes('NOTES.md'));
    const history = fs.readFileSync(path.join(ws.path, 'history.md'), 'utf8').trim().split('\n');
    assert.equal(history[0], '# History');
    assert.match(history[history.length - 2], /· run 1 · Email from Rossi: pallets → Answered: Quote 40 pallets · files: emails\/1$/);
    assert.match(history[history.length - 1], /· run 2 · Email from Rossi: more → /);

    // A chat continues its session: no context on top. Without memory: no history line, no instructions.
    await runs.wait(await runs.request({ workspace: ws, conversation: conv, prompt: 'Thanks', origin: 'chat', continueSession: true }));
    assert.equal(prompts[2], 'Thanks');
    await runs.wait(await runs.request({ workspace: ws, prompt: 'A task', origin: 'task', memory: false }));
    assert.equal(fake.opened[3].systemPrompt, 'You help.');
    assert.equal(fs.readFileSync(path.join(ws.path, 'history.md'), 'utf8').trim().split('\n').length, history.length + 1);
  } finally {
    db.teardown();
  }
});

test('search_history finds earlier work by words, in the run\'s workspace unless all are allowed', async () => {
  const db = await openDb();
  const answers: Record<string, string> = {
    'rossi 1': 'Rossi ordered 40 pallets for the Società warehouse.',
    'bianchi 1': 'Bianchi asked for pallets too.',
  };
  let found = '';
  const script: Script = async (text, s) => {
    if (text.startsWith('search ')) {
      found = await s.tool('search_history').execute({ query: text.slice(7) }, s.signal);
      return 'searched';
    }
    return answers[text] || 'ok';
  };
  const { runs } = service(db, script);
  try {
    assert.equal(ftsQuery('"pallets" OR (Rossi*'), '"pallets" OR "or" OR "rossi"');
    assert.equal(ftsQuery('?!'), '');
    await runs.wait(await runs.request({ workspace: 'rossi', prompt: 'rossi 1', origin: 'mail', title: 'Order', files: 'emails/7' }));
    await runs.wait(await runs.request({ workspace: 'bianchi', prompt: 'bianchi 1', origin: 'mail' }));

    await runs.wait(await runs.request({ workspace: 'rossi', prompt: 'search societa pallets?', origin: 'chat' }));
    assert.match(found, /^run 1 · .* · Order\n  request: rossi 1\n  answer: Rossi ordered 40 pallets/);
    assert.ok(found.includes(path.join(runs.config.workspacesDir, 'rossi', 'emails', '7')));
    assert.ok(!found.includes('Bianchi'), 'another workspace stays out');
    await runs.wait(await runs.request({ workspace: 'rossi', prompt: 'search nothing-like-this', origin: 'chat' }));
    assert.equal(found, 'Nothing found.');

    const all = service(db, script, { searchAllWorkspaces: true });
    await all.runs.wait(await all.runs.request({ workspace: 'rossi', prompt: 'search pallets', origin: 'chat' }));
    assert.match(found, /bianchi 1/);
  } finally {
    db.teardown();
  }
});

test('the result is delivered before the conversation summary, and the next run of the conversation waits for it', async () => {
  const db = await openDb();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const prompts: string[] = [];
  const { runs } = service(db, async (text) => { prompts.push(text); return 'ok'; }, {}, {
    complete: async () => { await gate; return 'The summary.'; },
  });
  const delivered: number[] = [];
  runs.onFinished('mail', (run: any) => { delivered.push(run.id); });
  try {
    const ws = await runs.workspaces.get('w');
    const conv = await runs.conversations.get(ws, 'thread');
    const first = await runs.request({ workspace: ws, conversation: conv, prompt: 'one', origin: 'mail' });
    await runs.wait(first);
    await sleep(20);
    assert.deepEqual(delivered, [first], 'delivered while the summary is still being written');
    const second = await runs.request({ workspace: ws, conversation: conv, prompt: 'two', origin: 'mail' });
    await sleep(30);
    assert.equal(prompts.length, 1, 'the next run waits for the summary');
    release();
    await runs.wait(second);
    assert.match(prompts[1], /The summary\./);
    await sleep(30); // the second run's own summary and delivery, before the database closes
  } finally {
    db.teardown();
  }
});
