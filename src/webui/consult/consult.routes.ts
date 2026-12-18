// Consult: its status and its log for the Web UI (the agent consults through the core's consult_cloud tool).
import { FastifyPluginAsync } from 'fastify';
import { requireAuth } from '../auth/auth.middleware';
import { CONSULT } from '../../consult/consult';
import { registerStatusProvider } from '../status/status.routes';

export const consultRoutes: FastifyPluginAsync = async (app) => {
  // Visible whenever it is on: questions leave the machine, the team must know.
  if (CONSULT.cloudModel) registerStatusProvider('consult', () => ({
    id: 'consult',
    label: `Cloud consult (${CONSULT.cloudModel})`,
    state: CONSULT.enabled ? (CONSULT.paused ? 'unknown' : 'ok') : 'error',
    message: CONSULT.paused ? 'paused by the owner' : CONSULT.enabled ? 'generic questions only' : 'local model not configured',
  }));

  app.get('/consult/recent', { preHandler: [requireAuth] }, async () => ({
    enabled: CONSULT.enabled,
    paused: CONSULT.paused,
    model: CONSULT.cloudModel,
    items: await CONSULT.recent(50),
  }));
};
