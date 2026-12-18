// The agent's server, started by `famulus run`: /health, the client API under /api/v1 (#20) and the modules' public
// routes (webhooks). No pages: the Famulus app and the CLI are the interfaces.
import Fastify, { type FastifyInstance } from 'fastify';
import { apiRoutes, type ApiOptions } from '../api/routes';
import { logger } from '../utils/logger';
import { installLogBuffer } from '../utils/log-buffer';
import type { PublicRoutesContext } from '../types/module';

export interface AgentServerOptions {
  /** The agent in this process. */
  agent: ApiOptions['agent'];
  /** The config file the agent runs on: read and written by the API. */
  configPath?: string;
  port?: number;
  host?: string;
}

export interface AgentServer {
  app: FastifyInstance;
  start(): Promise<void>;
  stop(): Promise<void>;
}

export async function createAgentServer(options: AgentServerOptions): Promise<AgentServer> {
  const { agent } = options;
  installLogBuffer(logger);
  const app = Fastify({ logger: false });

  app.get('/health', async () => ({ status: 'ok', timestamp: new Date().toISOString() }));

  await app.register(apiRoutes as any, { prefix: '/api/v1', agent, configPath: options.configPath });

  // Webhooks: no device token, the module checks the caller.
  const ctx: PublicRoutesContext = { config: agent.config, agent, modules: agent.modules };
  for (const m of agent.modules.values()) {
    if (typeof m.publicRoutes !== 'function') continue;
    try {
      await app.register(async (scope) => { await m.publicRoutes!(scope, ctx); });
      logger.info(`Server: public routes of module [${m.name}] registered`);
    } catch (exc: any) {
      logger.warning(`Server: public routes of module [${m.name}] failed: ${exc?.message || exc}`);
    }
  }

  return {
    app,
    start: async () => {
      const port = options.port || 3000;
      const host = options.host || '0.0.0.0';
      await app.listen({ port, host });
      logger.info(`Server listening on http://${host}:${port} (API: /api/v1)`);
    },
    stop: async () => {
      await app.close();
    },
  };
}
