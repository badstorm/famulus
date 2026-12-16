// A session that asks: the core hands the question to the registered handler, replies, and the session goes on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'http';

const { PiWebProjectClient } = require('../dist/modules/piweb-project-client');
const { OWNER_QUESTIONS } = require('../dist/questions');
const { piWebSessionLock } = require('../dist/modules/piweb-session-lock');

// A PI Web that asks once (ask_user or request_human_intervention), then answers with what it was told.
function fakePiWeb(kind: 'ask' | 'intervention') {
  const calls: { path: string; body: any }[] = [];
  let messages: any[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : undefined;
      const url = (req.url || '').split('?')[0];
      calls.push({ path: `${req.method} ${url}`, body });
      const json = (data: any) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(data)); };
      if (req.method === 'POST' && url === '/api/sessions') return json({ id: 's1' });
      if (url.endsWith('/status')) return json({ isStreaming: false, messageCount: messages.length });
      if (url.endsWith('/messages')) return json({ messages });
      if (url.endsWith('/prompt') && messages.length === 0) {
        messages = [
          { role: 'user', content: [{ type: 'text', text: body.text }] },
          { role: 'assistant', content: [{ type: 'text', text: 'I need to know one thing.' }] },
          kind === 'ask'
            ? { role: 'toolResult', toolName: 'ask_user', isError: false,
              details: { ask: { askId: 'a1', questions: [{ id: 'lang', question: 'Which language?', options: [{ value: 'it', label: 'Italian' }, { value: 'en', label: 'English' }] }] } } }
            : { role: 'toolResult', toolName: 'request_human_intervention', isError: false, details: { reason: 'Tell me the name' } },
        ];
        return json({ accepted: true });
      }
      if (url.endsWith('/ask/submit') || url.endsWith('/ask/cancel') || url.endsWith('/prompt')) {
        const told = url.endsWith('/ask/submit') ? JSON.stringify(body.answers) : url.endsWith('/ask/cancel') ? 'skipped' : body.text;
        messages = [...messages, { role: 'assistant', content: [{ type: 'text', text: `done: ${told}` }] }];
        return json({ accepted: true });
      }
      return json({});
    });
  });
  return { server, calls };
}

async function client(server: http.Server) {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as any).port;
  return new PiWebProjectClient({
    url: `http://127.0.0.1:${port}`, projectsRoot: '/p', localRoot: '/p',
    apiTimeoutMs: 2000, sessionPollMs: 10, sessionMaxWaitMs: 5000, askTimeoutMs: 200,
  }, 'test');
}

test('an ask_user question goes to the handler and the answers to the session', async () => {
  const { server, calls } = fakePiWeb('ask');
  const piweb = await client(server);
  let seen: any = null;
  let lockFreeWhileAsking = false;
  const remove = OWNER_QUESTIONS.setHandler(async (ask: any) => {
    seen = ask;
    lockFreeWhileAsking = !(piWebSessionLock as any).busy;
    return [{ id: 'lang', values: ['it'] }];
  });
  try {
    const { sessionId, answer } = await piweb.converse({ cwd: '/p/x', text: 'write a greeting' });
    assert.equal(sessionId, 's1');
    assert.equal(seen.kind, 'ask');
    assert.equal(seen.message, 'I need to know one thing.');
    assert.equal(seen.questions[0].options[1].label, 'English');
    assert.ok(lockFreeWhileAsking, 'the model lock is released while the owner answers');
    const submit = calls.find((c) => c.path.endsWith('/ask/submit'));
    assert.deepEqual(submit?.body, { cwd: '/p/x', askId: 'a1', answers: [{ id: 'lang', values: ['it'] }] });
    assert.equal(answer, 'done: [{"id":"lang","values":["it"]}]');
  } finally {
    remove();
    server.close();
  }
});

test('an intervention gets the free-text answer as a prompt; a timeout skips', async () => {
  const { server } = fakePiWeb('intervention');
  const piweb = await client(server);
  const remove = OWNER_QUESTIONS.setHandler(async (ask: any) => [{ id: ask.questions[0].id, values: [], otherText: 'Marco' }]);
  try {
    const { answer } = await piweb.converse({ cwd: '/p/x', text: 'greet someone' });
    assert.equal(answer, 'done: The user answers:\n\nMarco');
  } finally {
    remove();
    server.close();
  }

  const second = fakePiWeb('ask');
  const piweb2 = await client(second.server);
  const removeSlow = OWNER_QUESTIONS.setHandler((_ask: any, signal: AbortSignal) => new Promise((resolve) => {
    signal.addEventListener('abort', () => resolve([{ id: 'lang', values: ['en'] }]));
  }));
  try {
    const { answer } = await piweb2.converse({ cwd: '/p/x', text: 'write a greeting' });
    assert.equal(answer, 'done: skipped');
  } finally {
    removeSlow();
    second.server.close();
  }
});

test('without a handler the session ends with its question', async () => {
  const { server, calls } = fakePiWeb('ask');
  const piweb = await client(server);
  try {
    const answer = await piweb.runSession('/p/x', 'write a greeting');
    assert.equal(answer, 'I need to know one thing.');
    assert.equal(calls.some((c) => c.path.includes('/ask/')), false);
  } finally {
    server.close();
  }
});
