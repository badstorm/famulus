// The core runs prompts through whichever harness a module provides, and says so when there is none.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'famulus-harness-'));
process.env.DATA_DIR = tmpData;

const { HarnessAiClient, NO_HARNESS } = require('../dist/ai/harness-client');
const { FamulusAgent } = require('../dist/core/agent');

const ai = { provider: 'fake', modelName: 'local/model', apiKey: '', openaiBaseUrl: 'http://127.0.0.1:1/v1', openaiModelId: 'model' };
const config = { ai: { ...ai, defaultSystemPrompt: 'You help.' }, extra: { fake: { bash_timeout_s: 5 } } };

// An harness that answers with a fixed text and records what it was asked.
function fakeHarness(id = 'fake', answer = 'Done. ```json\n{"ok": true}\n```') {
  const calls = { init: 0, prompts: [] as { cwd: string; text: string }[], disposed: 0, failInit: false };
  const harness = {
    id,
    async initialize(ctx: any) {
      calls.init++;
      if (calls.failInit) throw new Error('model server down');
      assert.equal(ctx.ai.modelName, 'local/model');
      assert.match(ctx.systemPrompt, /You help\./);
      assert.ok(ctx.dataDir.startsWith(tmpData));
      assert.deepEqual(ctx.settings, id === 'fake' ? { bash_timeout_s: 5 } : {});
      assert.ok(Array.isArray(ctx.skillsDirs));
    },
    async openSession(opts: any) {
      return {
        id: 's1',
        prompt: async (text: string) => { calls.prompts.push({ cwd: opts.cwd, text }); return answer; },
        subscribe: () => () => {},
        abort: async () => {},
        dispose: async () => { calls.disposed++; },
      };
    },
    async testConnection(): Promise<[boolean, string]> { return [true, '1 model']; },
    async listModels() { return [{ provider: 'local', id: 'model' }]; },
  };
  return { harness, calls };
}

test('a prompt runs in its own session, in the given directory, and its JSON is extracted', async () => {
  const { harness, calls } = fakeHarness();
  const client = new HarnessAiClient(config, () => harness, 'You help.');
  const cwd = path.join(tmpData, 'work');
  const res = await client.analyze('Do it', { cwd, saveTranscript: false });
  assert.equal(res.jsonData, '{"ok": true}');
  assert.deepEqual(calls.prompts, [{ cwd, text: 'Do it' }]);
  assert.equal(calls.disposed, 1);
  await client.analyze('Again', { cwd, saveTranscript: false });
  assert.equal(calls.init, 1);
});

test('a failed initialization is retried on the next call', async () => {
  const { harness, calls } = fakeHarness();
  calls.failInit = true;
  const client = new HarnessAiClient(config, () => harness, 'You help.');
  assert.deepEqual(await client.testConnection(), [false, 'Error: model server down']);
  calls.failInit = false;
  assert.deepEqual(await client.testConnection(), [true, '1 model']);
  assert.equal(calls.init, 2);
});

test('an empty answer is an error', async () => {
  const { harness } = fakeHarness('fake', '');
  const client = new HarnessAiClient(config, () => harness, 'You help.');
  await assert.rejects(client.analyze('Do it', { saveTranscript: false }), /empty answer/);
});

test('without a harness the client names the package to add', async () => {
  const client = new HarnessAiClient(config, () => null, 'You help.');
  await assert.rejects(client.analyze('Do it'), (err: Error) => err.message === NO_HARNESS);
  const [ok, detail] = await client.testConnection();
  assert.equal(ok, false);
  assert.match(detail, /famulus-pi/);
});

test('the agent picks the harness named by ai.provider, or the only one', () => {
  const agent = new FamulusAgent(config);
  const mod = (name: string, harness: any) => ({ name, harness }) as any;
  const a = fakeHarness('fake').harness;
  const b = fakeHarness('other').harness;
  agent.modules = new Map([['b', mod('b', b)]]);
  assert.equal(agent.harness, b);
  agent.modules = new Map([['b', mod('b', b)], ['a', mod('a', a)]]);
  assert.equal(agent.harness, a);
  agent.config = { ...config, ai: { ...config.ai, provider: 'pi' } };
  assert.equal(agent.harness, null);
});

test('the config gives the harness the model details and its own section', () => {
  const file = path.join(tmpData, 'config.yaml');
  fs.writeFileSync(file, [
    'ai:',
    '  default_system_prompt: "x"',
    '  openai_base_url: "http://127.0.0.1:9/v1"',
    '  openai_provider_id: "malleus"',
    '  openai_model_id: "qwen"',
    '  openai_context_window: 65536',
    '  openai_supports_images: false',
    'pi:',
    '  bash_timeout_s: 60',
    '',
  ].join('\n'));
  const { ConfigLoader } = require('../dist/config');
  const config = ConfigLoader.loadWithEnv(file);
  assert.equal(config.ai.openaiProviderId, 'malleus');
  assert.equal(config.ai.modelName, 'malleus/qwen');
  assert.equal(config.ai.openaiContextWindow, 65536);
  assert.equal(config.ai.openaiSupportsImages, false);
  assert.equal(config.ai.openaiReasoning, undefined);
  assert.deepEqual(config.extra.pi, { bash_timeout_s: 60 });

  const other = path.join(tmpData, 'openai.yaml');
  fs.writeFileSync(other, [
    'ai:',
    '  default_system_prompt: "x"',
    '  engine: "openai"',
    '  openai_base_url: "https://models.example/v1"',
    '  openai_model_id: "qwen"',
    '',
  ].join('\n'));
  const derived = ConfigLoader.loadWithEnv(other);
  assert.equal(derived.ai.openaiProviderId, 'openai');
  assert.equal(derived.ai.modelName, 'openai/qwen');
});

test("the system prompt is the owner's, then the core's work rules and the active modules", () => {
  const agent = new FamulusAgent(config);
  const prompt: string = (agent as any).buildSystemPrompt();
  assert.match(prompt, /^You help\.\n\n## Who you are\n- You are Famulus, [^\n]+\n[^\n]+\n\n## How you work\n/);
  assert.match(prompt, /Do not install packages/);
  assert.doesNotMatch(prompt, /npx install/);
  assert.match(prompt, /## Active modules\n- database: /);
});

test('configSections offers the harness modules as the choices of ai.provider', () => {
  const { configSections } = require('../dist/config/sections');
  const { harness: a } = fakeHarness('pi');
  const { harness: b } = fakeHarness('other');
  const mod = (name: string, harness: any) => ({ name, harness }) as any;
  const withOne = configSections([mod('pi', a)] as any);
  assert.deepEqual(withOne.find((s: any) => s.section === 'ai').schema.properties.provider.enum, ['pi']);
  const aiSchema = withOne.find((s: any) => s.section === 'ai').schema;
  assert.deepEqual([aiSchema.properties.openai_provider_id['x-hidden'], aiSchema.properties.model_name['x-hidden']], [true, true]);
  const withTwo = configSections([mod('pi', a), mod('other', b)] as any);
  assert.deepEqual(withTwo.find((s: any) => s.section === 'ai').schema.properties.provider.enum, ['pi', 'other']);
  const without = configSections([mod('mail', undefined)] as any);
  assert.equal(without.find((s: any) => s.section === 'ai').schema.properties.provider.enum, undefined);
  assert.equal(require('../dist/config/sections').CORE_SECTIONS.find((s: any) => s.section === 'ai').schema.properties.provider.enum, undefined, 'the static schema is not mutated');
});
