// The AI client tasks receive (`ctx.ai`): one prompt, one session of the loaded agent harness.
import * as fs from 'fs';
import * as path from 'path';
import { BaseAiClient, AiOptions, AiResponse } from '../types/ai';
import { AgentHarness, HarnessModel } from '../types/harness';
import { agentDataDir, dataDir } from '../utils/data-path';
import { logger } from '../utils/logger';
import { allSkillsDirs } from '../utils/skills';
import type { RunService } from '../runs/service';

export const NO_HARNESS = 'No agent harness installed: add one to the project (famulus add @duckpage/famulus-pi)';

export class HarnessAiClient extends BaseAiClient {
  private ready: Promise<void> | null = null;

  /**
   * `harness` is resolved lazily: modules set up after the client is created. With `runs` (the agent's run service)
   * every prompt is a recorded run; without it, a session of its own.
   */
  constructor(
    config: any,
    private readonly harness: () => AgentHarness | null,
    systemPrompt?: string,
    private readonly runs?: () => RunService | null,
  ) {
    super(config, systemPrompt);
  }

  /** The harness, initialized once. */
  async loaded(): Promise<AgentHarness> {
    const harness = this.harness();
    if (!harness) throw new Error(NO_HARNESS);
    this.ready = this.ready || harness.initialize({
      ai: this.config.ai,
      settings: this.config.extra?.[harness.id] || {},
      systemPrompt: this.systemPrompt,
      dataDir: path.join(agentDataDir(), 'harness', harness.id),
      skillsDirs: allSkillsDirs(),
    }).catch((exc) => {
      this.ready = null; // a later call retries, e.g. once the model server is up
      throw exc;
    });
    await this.ready;
    return harness;
  }

  async analyze(prompt: string, options: AiOptions = {}): Promise<AiResponse> {
    const cwd = path.resolve(options.cwd || `${agentDataDir()}/output`);
    fs.mkdirSync(cwd, { recursive: true });
    logger.debug(`Prompt length: ${prompt.length} characters`);
    const runs = this.runs?.();
    const content = runs ? await this.viaRun(runs, prompt, cwd, options) : await this.direct(prompt, cwd);
    if (options.saveTranscript !== false) this.saveTranscript(prompt, content, options.transcriptDir);
    logger.info('AI analysis completed');
    return { content, jsonData: this.extractJson(content) || null };
  }

  // A run in the workspace of the directory: queued like any other, so it waits for a free model and is recorded.
  private async viaRun(runs: RunService, prompt: string, cwd: string, options: AiOptions): Promise<string> {
    const workspace = await runs.workspaces.get(`dir:${cwd}`, { name: path.basename(cwd), path: cwd });
    // A task's folder is not a subject's workspace: no history.md, no notes.
    const id = await runs.request({ workspace, prompt, origin: options.origin || 'analyze', ref: options.ref, memory: false });
    const run = await runs.wait(id);
    if (run.status !== 'done') throw new Error(run.error || `run ${id} ended ${run.status}`);
    return run.answer;
  }

  private async direct(prompt: string, cwd: string): Promise<string> {
    const harness = await this.loaded();
    logger.info(`Calling the agent (${harness.id})`);
    const session = await harness.openSession({ cwd });
    let content: string;
    try {
      content = await session.prompt(prompt);
    } finally {
      await session.dispose().catch(() => {});
    }
    if (!content) {
      throw new Error(`The agent (${harness.id}) returned an empty answer and no error: check the model server, the model and its key`);
    }
    return content;
  }

  private saveTranscript(prompt: string, content: string, dir?: string): void {
    try {
      const transcriptDir = dir || path.join(dataDir(), 'logs/transcripts');
      fs.mkdirSync(transcriptDir, { recursive: true });
      const timestamp = new Date().toISOString().replace(/[:.]/g, '_');
      fs.writeFileSync(path.join(transcriptDir, `transcript_${timestamp}.md`),
        ['# Transcript', `_Generated: ${new Date().toISOString()}_`, '', '## Prompt', prompt, '', '## Response', content, ''].join('\n'),
        'utf-8');
    } catch (exc) {
      logger.warn('Failed to write transcript:', exc);
    }
  }

  async testConnection(): Promise<[boolean, string]> {
    try {
      return await (await this.loaded()).testConnection();
    } catch (error: any) {
      return [false, `Error: ${error?.message || error}`];
    }
  }

  async listModels(): Promise<HarnessModel[]> {
    try {
      return await (await this.loaded()).listModels();
    } catch {
      return [];
    }
  }
}
