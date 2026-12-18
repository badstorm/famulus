#!/usr/bin/env node

import { Command } from 'commander';
import { ConfigLoader } from './config';
import { FamulusAgent } from './core/agent';
import { logger } from './utils/logger';
import { createAgentServer, type AgentServer } from './server';
import { applySessionEnv, collectSessionEnv, linkModuleTools, loadModuleSources, projectDir } from './core/module-loader';
import { setOwnerPassword } from './cli/owner';
import { instanceIdentity } from './owner/identity';
import { registerClientCommands } from './cli/commands';
import { initProject, newModule, newSkill, addModule, buildProject } from './cli/scaffold';
import * as path from 'path';
import * as fs from 'fs';

// The agent's server, kept for graceful shutdown.
let server: AgentServer | null = null;

const program = new Command();

program
  .name('famulus')
  .description('Famulus: local AI agents, built for Malleus')
  .version(require('../package.json').version);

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
  .description('Start the agent without its server (no client API, no webhooks)')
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

// Container default: the agent and its server (client API, webhooks) in one process.
program
  .command('run')
  .description('Start the agent and its server: the client API (/api/v1) and the modules\' webhooks')
  .option('-c, --config <path>', 'Path to config file', './config.yaml')
  .option('-p, --port <number>', 'Server port', '3000')
  .option('-h, --host <host>', 'Server host', '0.0.0.0')
  .action(async (options) => {
    try {
      const configPath = path.resolve(options.config);
      if (!fs.existsSync(configPath)) {
        logger.error(`Config file not found: ${configPath}`);
        process.exit(1);
      }
      const config = ConfigLoader.loadWithEnv(configPath);
      applySessionEnv(config);

      const agent = new FamulusAgent(config);
      logger.info(`Instance id: ${instanceIdentity().id}`);
      server = await createAgentServer({ agent, configPath, port: parseInt(options.port, 10), host: options.host });
      await server.start();
      agent.ai.testConnection()
        .then(([ok, detail]) => (ok ? logger.info(`AI connection OK (${detail})`) : logger.warning(`AI connection failed: ${detail}`)))
        .catch((err: any) => logger.warning(`AI connection failed: ${err?.message || err}`));

      // The agent loop never returns: a fatal error stops the server too.
      await agent.run().catch(async (err: any) => {
        logger.error(`Fatal agent error: ${err?.stack || err}`);
        await server?.stop().catch(() => {});
        process.exit(1);
      });
    } catch (error: any) {
      logger.error(`Fatal error: ${error.message}`);
      process.exit(1);
    }
  });

// Container start: the modules' tools linked into TOOLS_DIR (and their session variables in a shell file, if asked).
program
  .command('prepare')
  .description('Write the session environment of the modules and link their tools')
  .option('-c, --config <path>', 'Path to config file', './config.yaml')
  .option('--env-out <path>', 'Shell file with the exports', '')
  .option('--tools-dir <path>', 'Directory the agent runs tools from', process.env.TOOLS_DIR || '')
  .action((options) => {
    const configPath = path.resolve(options.config);
    const config = ConfigLoader.loadLenient(configPath) || ({ ai: {}, extra: {} } as any);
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
  .description('Create a project: package.json with its modules, config, skills, Containerfile')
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

const ownerCmd = program.command('owner').description("The owner's access to the agent");
ownerCmd.command('password')
  .description("Set the owner's password (typed twice, or the first line of stdin): devices get API tokens with it")
  .action(async () => {
    try {
      await setOwnerPassword();
    } catch (error: any) {
      logger.error(error.message);
      process.exit(1);
    }
  });

// Commands for a running agent, through its client API (#22).
registerClientCommands(program);

// Graceful shutdown
type ShutdownHandler = () => void;
const shutdownHandler: ShutdownHandler = async () => {
  if (server) {
    try {
      await server.stop();
    } catch (err) {
      logger.error('Error stopping the server:', err);
    }
    server = null;
  }
  logger.info('Shutting down gracefully');
  process.exit(0);
};


// Public API for modules and projects: import from '@duckpage/famulus'.
export { FamulusAgent };
export { BaseModule } from './types/module';
export type {
  ModuleContext, PipelineContext, HookHandler, HookFn, JsonSchema, ModuleConfigSection, ModuleAction, ModuleActionContext,
  PublicRoutesContext,
} from './types/module';
// Fastify types for a module's public routes, so modules depend on the core only.
export type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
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
export { RunService, Slots, normalizeQuestions } from './runs/service';
export type { RunServiceOptions } from './runs/service';
export { Workspaces, Conversations, slugify } from './runs/workspaces';
export { parseRunsConfig, formatAnswers, FINISHED_STATUSES, APPROVE, REJECT } from './runs/types';
export { HISTORY_FILE, NOTES_FILE, memoryInstructions, historyLine, conversationContext, ftsQuery, completeLocal, noReasoningFields } from './runs/memory';
export type {
  Run, RunStatus, RunRequest, RunFinishedHandler, RunsConfig, Workspace, Conversation, OwnerRequest, OwnerRequestStatus,
  OwnerQuestion, OwnerQuestionOption, OwnerAnswer, ApprovalRequest, ApprovalDecision,
} from './runs/types';
export { DatabaseModule } from './modules/database';
export { consultations, workspaces, conversations, runs, runEvents, ownerRequests } from './db/schema';
export { migrationsTable } from './db/migrate';
export { affected, dbFile } from './db/sqlite';
export type { Db } from './db/sqlite';
export {
  projectDir, moduleSpecs, loadModuleSources, moduleInstances, collectSessionEnv,
} from './core/module-loader';
export type { FamulusManifest, ModuleSource } from './core/module-loader';
export { registerSkillsDir, registeredSkillsDirs, loadAllSkills, userSkillsDir, allSkillsDirs } from './utils/skills';
/** @deprecated Old name, kept for packs written against Duck Agent. */
export { FamulusAgent as DuckAgent };
export { createAgentServer } from './server';
export type { AgentServer, AgentServerOptions } from './server';
export { CORE_SECTIONS, configSections, maskSecrets, keepSecrets, validateSection, MASK } from './config/sections';
export { OwnerPassword, DEFAULT_PASSWORD, MIN_PASSWORD_LENGTH } from './owner/password';
export { instanceIdentity, signIdentity, verifyIdentity } from './owner/identity';
export type { InstanceIdentity } from './owner/identity';
export { DeviceTokens } from './api/tokens';
export { parseSkillFrontmatter, loadSkillsFromDir, scaffoldSkillsToProject, renderSkillMap,
  loadSkillBody,
  stripSkillFrontmatter,
} from './utils/skills';
export type { SkillInfo } from './utils/skills';
export { CONSULT, ConsultService, parseCloudConfig } from './consult/consult';
export type { CloudConfig, ConsultRequest, ConsultResult, ConsultEvent, ConsultObserver, ConsultStatus, ConsultStore } from './consult/consult';
export { checkQuestion } from './consult/guard';

// CLI only when run directly, and last: modules loaded by a command import the exports above.
if (require.main === module) {
  process.on('SIGTERM', shutdownHandler);
  process.on('SIGINT', shutdownHandler);
  program.parse();
}
