#!/usr/bin/env node

import { Command } from 'commander';
import { ConfigLoader } from './config';
import { FamulusAgent } from './core/agent';
import { logger } from './utils/logger';
import { createWebUiServer, writePiModelsJson } from './webui';
import { applySessionEnv, collectSessionEnv, linkModuleTools, loadModuleSources, projectDir } from './core/module-loader';
import { initProject, newModule, newSkill, addModule, buildProject } from './cli/scaffold';
import type { WebUiServer } from './webui';
import * as path from 'path';
import * as fs from 'fs';

// Web UI server, kept for graceful shutdown.
let webUiServer: WebUiServer | null = null;

const program = new Command();

program
  .name('famulus')
  .description('Famulus: local AI agents, built for Malleus')
  .version(require('../package.json').version);

// Views: built-in first, then the pack's (AGENT_VIEWS_DIR).
function viewsDirs(): string[] {
  const dirs = [path.join(__dirname, 'webui', 'views')];
  if (process.env.AGENT_VIEWS_DIR) dirs.push(process.env.AGENT_VIEWS_DIR);
  return dirs;
}

// Verifica configurazione + connessione AI (usato da 'start --check' e da 'check').
async function runCheck(configPath: string): Promise<void> {
  if (!fs.existsSync(configPath)) {
    logger.error(`Config file not found: ${configPath}`);
    logger.info('Copy config.yaml.template and fill in your settings.');
    process.exit(1);
  }

  const config = ConfigLoader.loadWithEnv(configPath);
  logger.info('Configuration loaded successfully');
  logger.info(`AI Provider: ${config.ai.provider}`);
  const agent = new FamulusAgent(config);
  logger.info(`Modules active: ${Array.from(agent.modules.keys()).join(', ') || 'none'}`);
  const [ok, detail] = await agent.ai.testConnection();
  logger.info(`AI Connection: ${ok ? '✓ OK' : '✗ FAILED'} - ${detail}`);

  process.exit(ok ? 0 : 1);
}

program
  .command('start')
  .description('Start the agent (no Web UI)')
  .option('-c, --config <path>', 'Path to config file', './config.yaml')
  .option('--check', 'Check configuration and connections')
  .action(async (options) => {
    try {
      const configPath = path.resolve(options.config);

      if (options.check) {
        await runCheck(configPath);
        return;
      }

      const agent = new FamulusAgent(ConfigLoader.loadWithEnv(configPath));
      logger.info('Famulus started');
      await agent.run();

    } catch (error: any) {
      logger.error(`Fatal error: ${error.message}`);
      process.exit(1);
    }
  });

program
  .command('check')
  .description('Check configuration and connections without starting the agent')
  .option('-c, --config <path>', 'Path to config file', './config.yaml')
  .action(async (options) => {
    try {
      await runCheck(path.resolve(options.config));
    } catch (error: any) {
      logger.error(`Fatal error: ${error.message}`);
      process.exit(1);
    }
  });

program
  .command('test-connection')
  .description('Test AI connection')
  .option('-c, --config <path>', 'Path to config file', './config.yaml')
  .action(async (options) => {
    try {
      const configPath = path.resolve(options.config);
      const config = ConfigLoader.loadWithEnv(configPath);
      const agent = new FamulusAgent(config);
      const [ok, detail] = await agent.ai.testConnection();
      console.log(ok ? `✓ ${detail}` : `✗ ${detail}`);
      process.exit(ok ? 0 : 1);
    } catch (error: any) {
      console.error(`✗ ${error.message}`);
      process.exit(1);
    }
  });

program
  .command('webui')
  .description('Start the Web UI server')
  .option('-c, --config <path>', 'Path to config file', './config.yaml')
  .option('-p, --port <number>', 'Port to listen on', '3000')
  .option('-h, --host <host>', 'Host to bind to', '0.0.0.0')
  .action(async (options) => {
    try {
      const configPath = path.resolve(options.config);
      const configExists = fs.existsSync(configPath);

      webUiServer = await createWebUiServer({
        configPath: configExists ? configPath : undefined,
        viewsDir: viewsDirs(),
        port: parseInt(options.port, 10),
        host: options.host,
      });

      await webUiServer.start();
    } catch (error: any) {
      logger.error(`Web UI startup error: ${error.message}`);
      process.exit(1);
    }
  });

// Container default: agent and Web UI in one process (live streaming, logs and chat need the agent in-process).
program
  .command('run')
  .description('Start the agent and the Web UI in the same process')
  .option('-c, --config <path>', 'Path to config file', './config.yaml')
  .option('-p, --port <number>', 'Web UI port', '3000')
  .option('-h, --host <host>', 'Web UI host', '0.0.0.0')
  .action(async (options) => {
    try {
      const configPath = path.resolve(options.config);
      if (!fs.existsSync(configPath)) {
        logger.error(`Config file not found: ${configPath}`);
        process.exit(1);
      }
      const config = ConfigLoader.loadWithEnv(configPath);
      applySessionEnv(config);
      const raw: any = require('js-yaml').load(fs.readFileSync(configPath, 'utf8'));
      if (raw?.ai) writePiModelsJson(raw.ai);

      const agent = new FamulusAgent(config);
      webUiServer = await createWebUiServer({
        configPath,
        viewsDir: viewsDirs(),
        port: parseInt(options.port, 10),
        host: options.host,
        agent,
      });
      await webUiServer.start();

      // The agent loop never returns: a fatal error stops the Web UI too.
      await agent.run().catch(async (err: any) => {
        logger.error(`Fatal agent error: ${err?.stack || err}`);
        await webUiServer?.stop().catch(() => {});
        process.exit(1);
      });
    } catch (error: any) {
      logger.error(`Fatal error: ${error.message}`);
      process.exit(1);
    }
  });

// Container start, before PI Web: the modules' session variables in a shell file, their tools linked into TOOLS_DIR.
program
  .command('prepare')
  .description('Write the session environment of the modules and link their tools')
  .option('-c, --config <path>', 'Path to config file', './config.yaml')
  .option('--env-out <path>', 'Shell file with the exports', '')
  .option('--tools-dir <path>', 'Directory the agent runs tools from', process.env.TOOLS_DIR || '')
  .action((options) => {
    const configPath = path.resolve(options.config);
    const config = ConfigLoader.loadForWebUi(configPath) || ({ ai: {}, extra: {} } as any);
    const sources = loadModuleSources(config);
    logger.info(`Modules: ${sources.flatMap((s) => s.modules.map((m) => m.name)).join(', ') || 'none'}`);
    if (options.toolsDir) {
      const linked = linkModuleTools(config, options.toolsDir);
      if (linked.length) logger.info(`Module tools linked into ${options.toolsDir}: ${linked.join(', ')}`);
    }
    const env = collectSessionEnv(config);
    const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
    const text = Object.entries(env).map(([k, v]) => `export ${k}=${quote(v)}`).join('\n') + (Object.keys(env).length ? '\n' : '');
    if (options.envOut) {
      fs.mkdirSync(path.dirname(path.resolve(options.envOut)), { recursive: true });
      fs.writeFileSync(options.envOut, text, { mode: 0o600 });
    } else {
      process.stdout.write(text);
    }
  });

// Projects: create one, add modules and skills, build its modules.
function cliAction(fn: (...args: any[]) => void) {
  return (...args: any[]) => {
    try {
      fn(...args);
    } catch (error: any) {
      logger.error(error.message);
      process.exit(1);
    }
  };
}

program
  .command('init <dir>')
  .description('Create a project: package.json with its modules, config, skills, views, branding, Containerfile')
  .option('-m, --modules <list>', 'Modules, comma separated (odoo, email, chat or package names)', '')
  .option('--harness <name>', 'Agent harness (pi, a package name, or none)', 'pi')
  .option('--modules-from <dir>', 'Checkout of the modules repository: pack the official modules into vendor/')
  .option('--core-from <dir>', 'Checkout of the core: pack it into vendor/')
  .option('--no-install', 'Do not run npm install')
  .action(cliAction((dir: string, options: any) => initProject(dir, {
    modules: String(options.modules || '').split(',').map((s: string) => s.trim()).filter(Boolean),
    harness: options.harness,
    modulesFrom: options.modulesFrom,
    coreFrom: options.coreFrom,
    install: options.install !== false,
  })));

const newCmd = program.command('new').description('Add a module or a skill to the project in the current directory');
newCmd.command('module <name>').description('A TypeScript module in modules/<name>, listed in famulus.modules')
  .action(cliAction((name: string) => newModule(projectDir(), name)));
newCmd.command('skill <name>').description('skills/<name>/SKILL.md')
  .action(cliAction((name: string) => newSkill(projectDir(), name)));

program
  .command('add <module>')
  .description('Install a module (package name, or path to a built module) and list it in famulus.modules')
  .action(cliAction((spec: string) => addModule(projectDir(), spec)));

program
  .command('build')
  .description("Compile the project's modules (modules/*/tsconfig.json)")
  .action(cliAction(() => buildProject(projectDir())));

// Graceful shutdown
type ShutdownHandler = () => void;
const shutdownHandler: ShutdownHandler = async () => {
  if (webUiServer) {
    logger.info('Stopping Web UI server...');
    try {
      await webUiServer.stop();
    } catch (err) {
      logger.error('Error stopping Web UI server:', err);
    }
    webUiServer = null;
  }
  logger.info('Shutting down gracefully');
  process.exit(0);
};


// Public API for modules and projects: import from '@duckpage/famulus'.
export { FamulusAgent };
export { BaseModule, AiTask, TaskRegistry } from './types/module';
export type {
  TaskContext, ModuleContext, PipelineContext, HookHandler, HookFn, ConfigTab, ConfigTabField, NavItem, WebUiContext,
} from './types/module';
// Fastify types for module routes, so modules depend on the core only.
export type { FastifyInstance as WebUiApp, FastifyRequest, FastifyReply } from 'fastify';
export { BaseAiClient, extractJson, extractSection, attachmentSection } from './types/ai';
export type { AiResponse, AiOptions } from './types/ai';
export { HarnessAiClient, NO_HARNESS } from './ai/harness-client';
export type {
  AgentHarness, HarnessContext, HarnessSession, HarnessSessionOptions, HarnessEvent, HarnessListener, HarnessAttachment, HarnessModel,
  HarnessTool,
} from './types/harness';
export { resolveEsmEntry, getDynamicImport } from './utils/esm';
export { ConfigLoader } from './config';
export type { Config, AiConfig, ProcessingConfig } from './config';
export { logger } from './utils/logger';
export { dataDir, agentDataDir } from './utils/data-path';
export { RetryableTaskError } from './utils/retryable-error';
export { PiWebProjectClient, PiWebSessionTimeoutError, loadPiWebProjectConfig } from './modules/piweb-project-client';
export type { PiWebProjectClientConfig, PiWebImageAttachment, ConverseOptions } from './modules/piweb-project-client';
export { RunService, Slots, normalizeQuestions } from './runs/service';
export type { RunServiceOptions } from './runs/service';
export { Workspaces, Conversations, slugify } from './runs/workspaces';
export { parseRunsConfig, formatAnswers, FINISHED_STATUSES } from './runs/types';
export { HISTORY_FILE, NOTES_FILE, memoryInstructions, historyLine, conversationContext, ftsQuery, completeLocal } from './runs/memory';
export type {
  Run, RunStatus, RunRequest, RunFinishedHandler, RunsConfig, Workspace, Conversation, OwnerRequest, OwnerRequestStatus,
  OwnerQuestion, OwnerQuestionOption, OwnerAnswer,
} from './runs/types';
export { OWNER_QUESTIONS } from './questions';
export { ACTIVITY_REGISTRY, KIND_LLM, STATUS_DONE, STATUS_ERROR } from './activity';
export type { SessionAsk, SessionAnswer, SessionQuestion, SessionQuestionOption, SessionAskHandler } from './questions';
export { piWebSessionLock } from './modules/piweb-session-lock';
export { DatabaseModule } from './modules/database';
export type { EnqueueOptions } from './modules/database';
export { agentTasks, consultations } from './db/schema';
export { migrationsTable } from './db/migrate';
export { affected, dbFile } from './db/sqlite';
export type { Db } from './db/sqlite';
export { registerStatusProvider, unregisterStatusProvider } from './webui';
export type { ServiceStatus } from './webui';
export {
  projectDir, moduleSpecs, loadModuleSources, moduleInstances, collectSessionEnv,
} from './core/module-loader';
export type { FamulusManifest, ModuleSource } from './core/module-loader';
export { registerSkillsDir, registeredSkillsDirs, loadAllSkills } from './utils/skills';
/** @deprecated Old name, kept for packs written against Duck Agent. */
export { FamulusAgent as DuckAgent };
export { resolvePiAgentDir } from './ai/agent-dir';
export { createWebUiServer } from './webui';
export { registerExtension, unregisterExtension, getExtensions, clearExtensions } from './webui';
export type { WebUiOptions, WebUiServer } from './webui';
export { parseSkillFrontmatter, loadSkillsFromDir, scaffoldSkillsToProject, renderSkillMap,
  loadSkillBody,
  stripSkillFrontmatter,
} from './utils/skills';
export type { SkillInfo } from './utils/skills';
export type { WorkspaceRef } from './types/workspace';
export { CONSULT, ConsultService, parseCloudConfig } from './consult/consult';
export type { CloudConfig, ConsultRequest, ConsultResult, ConsultEvent, ConsultObserver, ConsultStatus } from './consult/consult';
export { checkQuestion } from './consult/guard';

// CLI only when run directly, and last: modules loaded by a command import the exports above.
if (require.main === module) {
  process.on('SIGTERM', shutdownHandler);
  process.on('SIGINT', shutdownHandler);
  program.parse();
}
