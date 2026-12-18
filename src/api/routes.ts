// The client API (#20): /api/v1 for the app, the CLI and later device nodes. Every route needs a device token except
// the one that gives tokens out. The routes are listed in docs/openapi.yaml (a test checks it).
import * as fs from 'fs';
import * as path from 'path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { CONSULT } from '../consult/consult';
import { OwnerPassword } from '../owner/password';
import { logBuffer } from '../utils/log-buffer';
import { configSections, keepSecrets, maskSecrets, readConfigFile, validateSection, writeConfigSection } from '../config/sections';
import { scheduleRestart } from '../server/restart';
import { engineOf, fetchModelInfo } from '../ai/malleus';
import { instanceIdentity } from '../owner/identity';
import { moduleInstances } from '../core/module-loader';
import { HISTORY_FILE, NOTES_FILE } from '../runs/memory';
import { listFolder, MAX_UPLOAD_BYTES, mimeOf, resolveInside, runWrittenFiles, saveUploads, uploadFolder, UploadError, uploadsNote } from '../runs/files';
import { loadSkillsFromDir, userSkillsDir } from '../utils/skills';
import { logger } from '../utils/logger';
import { DeviceTokens, type DeviceToken } from './tokens';
import { RunBusyError, type RunService } from '../runs/service';
import type { NotificationService } from '../notifications/service';
import { FINISHED_STATUSES, type RunSummary } from '../runs/types';

export interface ApiOptions {
  /** The agent in this process: its runs, modules, config, harness and event bus. */
  agent: {
    runs: RunService | null;
    notifications?: NotificationService | null;
    modules: Map<string, any>;
    config: any;
    events: import('events').EventEmitter;
    harness?: { id: string } | null;
  };
  /** The YAML file the agent runs on: read and written by /config. */
  configPath?: string;
  /** Restarts the process (POST /restart); default: exit after the answer and start again. */
  restart?: () => void;
}

/** The events a client can follow live on GET /events. */
// Base64 makes the files of a request a third heavier, and the JSON around them needs room too.
const UPLOAD_BODY_LIMIT = Math.ceil(MAX_UPLOAD_BYTES * 1.4) + 1024 * 1024;
// The recent files come from this many latest runs.
const RECENT_FILES_RUNS = 100;

export const API_EVENTS = ['run.queued', 'run.started', 'run.text', 'run.tool', 'run.request', 'run.finished', 'request.answered', 'notification'];

const VERSION: string = (() => {
  try {
    return require(path.resolve(__dirname, '..', '..', 'package.json')).version;
  } catch {
    return '';
  }
})();

const SKILL_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const MAX_FILE = 200_000;

function readText(file: string): string | null {
  try {
    const text = fs.readFileSync(file, 'utf8');
    return text.length > MAX_FILE ? `${text.slice(0, MAX_FILE)}\n…` : text;
  } catch {
    return null;
  }
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

const bad = (message: string) => new HttpError(400, message);
const notFound = (what: string) => new HttpError(404, `${what} not found`);
const intParam = (value: any, what: string) => {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw bad(`${what} must be a positive integer`);
  return n;
};

// Failed password attempts per address: after 10 in 15 minutes, the address waits.
const failures = new Map<string, number[]>();
function tooManyFailures(ip: string): boolean {
  const now = Date.now();
  const recent = (failures.get(ip) || []).filter((t) => now - t < 15 * 60_000);
  failures.set(ip, recent);
  return recent.length >= 10;
}

function healthOf(m: any): { state: string; message?: string } {
  try {
    return m.getHealthStatus?.() || { state: 'unknown' };
  } catch (exc: any) {
    return { state: 'error', message: String(exc?.message || exc) };
  }
}

export async function apiRoutes(app: FastifyInstance, opts: ApiOptions): Promise<void> {
  const { agent } = opts;
  const runs = () => {
    if (!agent.runs) throw new HttpError(503, 'the agent has no database: runs are not available');
    return agent.runs;
  };
  const notifications = () => {
    const service = agent.notifications;
    if (!service) throw new HttpError(503, 'the agent has no database: notifications are not available');
    return service;
  };
  const db = () => {
    const database = agent.modules.get('database');
    if (!database?.db) throw new HttpError(503, 'the database is not ready');
    return database.db;
  };
  const tokens = new DeviceTokens(db);

  app.setErrorHandler((error: any, _request, reply) => {
    const status = error instanceof HttpError ? error.status : error.statusCode && error.statusCode < 500 ? error.statusCode : 500;
    if (status >= 500) logger.error(`api: ${error?.stack || error}`);
    reply.code(status).send({ error: error?.message || String(error) });
  });

  // Every route needs a device token, except the one that gives tokens out.
  app.addHook('onRequest', async (request: FastifyRequest & { device?: DeviceToken }, reply: FastifyReply) => {
    if (request.method === 'POST' && request.routeOptions.url === '/api/v1/auth/token') return;
    const header = String(request.headers.authorization || '');
    // EventSource in a browser cannot set headers: GET /events also takes ?access_token=.
    const query: any = request.query || {};
    const token = header.startsWith('Bearer ') ? header.slice(7).trim()
      : request.routeOptions.url === '/api/v1/events' ? String(query.access_token || '') : '';
    const device = await tokens.verify(token);
    if (!device) return reply.code(401).send({ error: 'a valid device token is needed (Authorization: Bearer <token>)' });
    request.device = device;
  });

  // --- auth and devices ---

  app.post('/auth/token', async (request, reply) => {
    const body: any = request.body || {};
    const ip = request.ip;
    if (tooManyFailures(ip)) return reply.code(429).send({ error: 'too many failed attempts: try again later' });
    // Read at every request: the CLI may have changed the password while the agent runs.
    const owner = new OwnerPassword();
    if (!owner.validate(String(body.password || ''))) {
      failures.get(ip)!.push(Date.now());
      return reply.code(401).send({ error: 'wrong password' });
    }
    if (owner.isDefault()) {
      return reply.code(403).send({ error: "the owner's password is still the default one: set it first (famulus owner password)" });
    }
    const created = await tokens.create(String(body.device || ''));
    logger.info(`api: token ${created.id} created for device "${String(body.device).trim()}"`);
    return reply.code(201).send(created);
  });

  app.get('/tokens', async () => ({ tokens: await tokens.list() }));

  // Change the owner's password: the current one is needed even with a valid device token.
  app.put('/owner/password', async (request) => {
    const body: any = request.body || {};
    const owner = new OwnerPassword();
    if (!owner.validate(String(body.current_password || ''))) throw new HttpError(401, 'wrong password');
    try {
      owner.set(String(body.new_password || ''));
    } catch (exc: any) {
      throw bad(String(exc?.message || exc));
    }
    logger.info('api: owner password changed');
    return { changed: true };
  });

  app.delete('/tokens/:id', async (request) => {
    const id = intParam((request.params as any).id, 'id');
    if (!(await tokens.revoke(id))) throw notFound(`token ${id}`);
    logger.info(`api: token ${id} revoked`);
    return { revoked: id };
  });

  // --- status ---

  app.get('/status', async () => {
    const modules = Array.from(agent.modules.values()).map((m: any) => ({ name: m.name, description: m.description, health: healthOf(m) }));
    const r = agent.runs;
    const identity = agent.config?.extra?.identity || {};
    return {
      version: VERSION,
      instance: { id: instanceIdentity().id, name: identity.name || 'Famulus', owner: identity.owner || null },
      harness: agent.harness?.id || null,
      model: agent.config?.ai?.modelName || null,
      modules,
      runs: r ? await r.counts() : {},
      openRequests: r ? (await r.owner.open()).length : 0,
      consult: { model: CONSULT.cloudModel, enabled: CONSULT.enabled, paused: CONSULT.paused },
    };
  });

  // The model server: with Malleus, whether the model is loaded and what it can do (context window, vision, reasoning).
  app.get('/model', async () => {
    const ai = opts.configPath && fs.existsSync(opts.configPath) ? readConfigFile(opts.configPath).ai || {} : {};
    const engine = engineOf(ai);
    const baseUrl = String(ai.openai_base_url || '');
    const modelId = String(ai.openai_model_id || '');
    let info = null;
    let error = null;
    if (engine === 'malleus' && baseUrl && modelId) {
      try {
        info = await fetchModelInfo(baseUrl, modelId, process.env.OPENAI_API_KEY || process.env.AI_API_KEY || ai.api_key || undefined);
        if (!info) error = `model ${modelId} is not on the server`;
      } catch (exc: any) {
        error = String(exc?.message || exc);
      }
    }
    return { engine, baseUrl, modelId, info, error };
  });

  // --- runs ---

  // A run's origin as people read it: the title of its module's section ("Chat", "Odoo"), "App" for the API.
  const originLabel = (origin: string): string => {
    if (origin === 'api') return 'App';
    const m: any = agent.modules.get(origin);
    return String(m?.configSection?.title || m?.title || origin);
  };
  const labelled = (summary: RunSummary): RunSummary => ({ ...summary, originLabel: originLabel(summary.origin) });

  // ?view=summary: one light row per run (an app's home and activity). ?origin= takes several, comma-separated.
  app.get('/runs', async (request) => {
    const q: any = request.query || {};
    const filter = {
      status: q.status || undefined,
      origin: q.origin ? String(q.origin).split(',') : undefined,
      workspaceId: q.workspace ? intParam(q.workspace, 'workspace') : undefined,
      before: q.before ? intParam(q.before, 'before') : undefined,
      limit: q.limit ? intParam(q.limit, 'limit') : undefined,
    };
    if (q.view === 'summary') return { runs: (await runs().listSummaries(filter)).map(labelled) };
    if (q.view && q.view !== 'full') throw bad('view is summary or full');
    return { runs: await runs().list(filter) };
  });

  // Finished runs matching the core's full-text search, as summary rows.
  app.get('/runs/search', async (request) => {
    const q: any = request.query || {};
    const query = String(q.q || '').trim();
    if (!query) throw bad('q is needed');
    const found = await runs().search(query, {
      workspaceId: q.workspace ? intParam(q.workspace, 'workspace') : undefined,
      limit: q.limit ? intParam(q.limit, 'limit') : 20,
    });
    const out: RunSummary[] = [];
    for (const run of found) {
      const summary = await runs().runSummary(run.id);
      if (summary) out.push(labelled(summary));
    }
    return { runs: out };
  });

  // A run with the files it wrote (`written`), newest first.
  app.get('/runs/:id', async (request) => {
    const id = intParam((request.params as any).id, 'id');
    const run = await runs().get(id);
    if (!run) throw notFound('run');
    return { ...run, children: await runs().children(id), written: runWrittenFiles(run.workspace.path, run) };
  });

  // The files sent with a request or a follow-up, saved in a new folder of the workspace: what the prompt says of
  // them, and the images the harness also gets.
  const uploads = (workspacePath: string, kind: string, attachments: unknown) => {
    if (attachments == null || (Array.isArray(attachments) && !attachments.length)) return { folder: undefined, saved: [], images: [] };
    const folder = uploadFolder(kind);
    try {
      return { folder, ...saveUploads(workspacePath, path.join(folder, 'attachments'), attachments as any) };
    } catch (exc) {
      if (exc instanceof UploadError) throw bad(exc.message);
      throw exc;
    }
  };

  // The owner writes about a finished run: a child run continues it, and its module delivers the new result.
  app.post('/runs/:id/follow-up', { bodyLimit: UPLOAD_BODY_LIMIT }, async (request: FastifyRequest & { device?: DeviceToken }, reply) => {
    const id = intParam((request.params as any).id, 'id');
    const body: any = request.body || {};
    const prompt = String(body.prompt || '').trim();
    if (!prompt) throw bad('prompt is needed');
    const parent = await runs().get(id);
    if (!parent) throw notFound('run');
    // Checked before the files are saved; followUp checks again.
    if (!FINISHED_STATUSES.includes(parent.status)) throw new HttpError(409, `run ${id} is ${parent.status}: a follow-up waits for it to finish`);
    const sent = uploads(parent.workspace.path, 'follow-up', body.attachments);
    try {
      const child = await runs().followUp(id, {
        prompt: prompt + uploadsNote(sent.saved), requester: `device:${request.device?.id ?? ''}`,
        attachments: sent.images.length ? sent.images : undefined,
      });
      if (child === null) throw notFound('run');
      return reply.code(201).send({ id: child });
    } catch (exc) {
      if (exc instanceof RunBusyError) throw new HttpError(409, exc.message);
      throw exc;
    }
  });

  app.get('/runs/:id/events', async (request) => {
    const id = intParam((request.params as any).id, 'id');
    if (!(await runs().get(id))) throw notFound('run');
    return { events: await runs().events(id) };
  });

  app.post('/runs', { bodyLimit: UPLOAD_BODY_LIMIT }, async (request: FastifyRequest & { device?: DeviceToken }, reply) => {
    const body: any = request.body || {};
    const key = String(body.workspace || '').trim();
    const prompt = String(body.prompt || '').trim();
    if (!key) throw bad('workspace (a key, e.g. "api:notes") is needed');
    if (!prompt) throw bad('prompt is needed');
    const r = runs();
    const workspace = await r.workspaces.get(key, { name: body.workspaceName ? String(body.workspaceName) : undefined });
    const conversation = body.conversation ? await r.conversations.get(workspace, String(body.conversation)) : undefined;
    // Files sent with the request: saved in a folder of their own, which becomes the run's folder.
    const uploaded = uploads(workspace.path, 'request', body.attachments);
    const files = uploaded.folder;
    const id = await r.request({
      workspace, conversation, prompt: prompt + uploadsNote(uploaded.saved), origin: 'api', ref: `device:${request.device?.id ?? ''}`,
      requester: `device:${request.device?.id ?? ''}`, principal: 'owner', files,
      attachments: uploaded.images.length ? uploaded.images : undefined,
      continueSession: body.continueSession === true, title: body.title ? String(body.title) : undefined,
    });
    return reply.code(201).send({ id });
  });

  app.post('/runs/:id/cancel', async (request) => {
    const id = intParam((request.params as any).id, 'id');
    if (!(await runs().cancel(id))) throw new HttpError(409, `run ${id} is not queued or running`);
    return { cancelled: id };
  });

  // --- workspaces ---

  app.get('/workspaces', async () => ({ workspaces: await runs().workspaces.list() }));

  app.get('/workspaces/:id', async (request) => {
    const r = runs();
    const workspace = await r.workspaces.byId(intParam((request.params as any).id, 'id'));
    if (!workspace) throw notFound('workspace');
    return {
      ...workspace,
      history: readText(path.join(workspace.path, HISTORY_FILE)),
      notes: readText(path.join(workspace.path, NOTES_FILE)),
      conversations: await r.conversations.list(workspace),
    };
  });

  // --- files ---

  // The files the latest runs wrote, newest first, each with its run and workspace.
  app.get('/files/recent', async (request) => {
    const q: any = request.query || {};
    const limit = Math.min(Math.max(1, q.limit ? intParam(q.limit, 'limit') : 30), 200);
    const before = q.before ? new Date(String(q.before)).getTime() : Infinity;
    if (Number.isNaN(before)) throw bad('before is a date');
    const files: any[] = [];
    for (const run of await runs().list({ limit: RECENT_FILES_RUNS })) {
      for (const f of runWrittenFiles(run.workspace.path, run)) {
        if (f.modifiedAt.getTime() >= before) continue;
        files.push({
          ...f,
          run: { id: run.id, title: run.title, origin: run.origin, status: run.status },
          workspace: { id: run.workspace.id, key: run.workspace.key, name: run.workspace.name },
        });
      }
    }
    files.sort((a, b) => b.modifiedAt.getTime() - a.modifiedAt.getTime());
    return { files: files.slice(0, limit) };
  });

  const workspaceOf = async (request: FastifyRequest) => {
    const workspace = await runs().workspaces.byId(intParam((request.params as any).id, 'id'));
    if (!workspace) throw notFound('workspace');
    return workspace;
  };

  // One folder of a workspace (?path=, the workspace itself when empty).
  app.get('/workspaces/:id/files', async (request) => {
    const workspace = await workspaceOf(request);
    const rel = String((request.query as any)?.path || '');
    const entries = listFolder(workspace.path, rel);
    if (!entries) throw notFound('folder');
    return { path: rel, entries };
  });

  // One file of a workspace, downloaded. Nothing outside the workspace, nothing hidden.
  app.get('/workspaces/:id/files/*', async (request, reply) => {
    const workspace = await workspaceOf(request);
    const rel = String((request.params as any)['*'] || '');
    const file = resolveInside(workspace.path, rel);
    if (!file || !fs.statSync(file).isFile()) throw notFound('file');
    const name = path.basename(file);
    reply.header('content-type', mimeOf(name));
    reply.header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(name)}`);
    reply.header('x-content-type-options', 'nosniff');
    return reply.send(fs.createReadStream(file));
  });

  // --- the agent's questions ---

  app.get('/requests', async (request) => {
    const q: any = request.query || {};
    return { requests: await runs().owner.list(String(q.status || 'open'), q.limit ? intParam(q.limit, 'limit') : undefined) };
  });

  app.post('/requests/:id/answer', async (request) => {
    const id = intParam((request.params as any).id, 'id');
    const body: any = request.body || {};
    if (body.answers != null && !Array.isArray(body.answers)) throw bad('answers must be a list of { id, values, text }, or null to skip');
    const r = runs();
    if (!(await r.owner.get(id))) throw notFound('request');
    if (!(await r.owner.answer(id, body.answers ?? null))) throw new HttpError(409, `request ${id} is no longer open`);
    return { answered: id };
  });

  // --- notifications ---

  app.get('/notifications', async (request) => {
    const q: any = request.query || {};
    const limit = Math.min(Math.max(1, q.limit ? intParam(q.limit, 'limit') : 50), 200);
    const before = q.before ? intParam(q.before, 'before') : undefined;
    const runId = q.run_id ? intParam(q.run_id, 'run_id') : undefined;
    const service = notifications();
    const [list, unread] = await Promise.all([service.list({ limit, before, runId }), service.unread()]);
    return { notifications: list, unread };
  });

  app.post('/notifications/read-all', async () => {
    const read = await notifications().readAll();
    return { read };
  });

  app.post('/notifications/:id/read', async (request) => {
    const id = intParam((request.params as any).id, 'id');
    const notification = await notifications().read(id);
    if (!notification) throw notFound('notification');
    return { notification };
  });

  // --- live events ---

  app.get('/events', async (request, reply) => {
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.write(': connected\n\n');
    let seq = 0;
    const listeners = API_EVENTS.map((name) => {
      const listener = (payload: any) => {
        const data = payload?.summary ? { ...payload, summary: labelled(payload.summary) } : payload;
        res.write(`id: ${++seq}\nevent: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
      };
      agent.events.on(name, listener);
      return [name, listener] as const;
    });
    const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
    request.raw.on('close', () => {
      clearInterval(ping);
      for (const [name, listener] of listeners) agent.events.off(name, listener);
    });
  });

  // --- modules and their actions ---

  // Every installed module, loaded or off: an off module (its section missing) is configured to turn it on.
  const installed = (): any[] => {
    const all = new Map<string, any>(agent.modules);
    try {
      for (const m of moduleInstances(agent.config)) if (!all.has(m.name)) all.set(m.name, m);
    } catch (exc: any) {
      logger.warning(`api: installed modules not listed: ${exc?.message || exc}`);
    }
    return Array.from(all.values());
  };
  const sections = () => configSections(installed());

  app.get('/modules', async () => ({
    modules: installed().map((m: any) => ({
      name: m.name,
      description: m.description,
      loaded: agent.modules.has(m.name),
      health: agent.modules.has(m.name) ? healthOf(m) : { state: 'off', message: 'not loaded: its config section is missing or incomplete' },
      configSection: m.configSection?.section ?? null,
      actions: Object.entries(m.actions || {}).map(([name, a]: [string, any]) => ({
        name, title: a.title, description: a.description ?? null, input: a.input ?? null,
      })),
    })),
  }));

  app.post('/modules/:name/actions/:action', async (request) => {
    const { name, action } = request.params as any;
    const module: any = installed().find((m) => m.name === String(name));
    if (!module) throw notFound(`module ${name}`);
    const act = module.actions?.[String(action)];
    if (!act) throw notFound(`action ${action} of module ${name}`);
    const input = (request.body as any)?.input ?? {};
    if (act.input) {
      const errors = validateSection(act.input, input);
      if (errors.length) throw bad(`invalid input: ${errors.join('; ')}`);
    }
    const section = module.configSection?.section;
    const config = section && opts.configPath && fs.existsSync(opts.configPath) ? readConfigFile(opts.configPath)[section] ?? null : null;
    try {
      return { result: (await act.run(input, { config, modules: agent.modules })) ?? null };
    } catch (exc: any) {
      throw new HttpError(422, String(exc?.message || exc));
    }
  });

  // --- config, skills, consultations, logs ---

  const configFile = () => {
    if (!opts.configPath || !fs.existsSync(opts.configPath)) throw notFound('config file');
    return opts.configPath;
  };

  app.get('/config', async () => {
    const file = configFile();
    const data = readConfigFile(file);
    const schemas = new Map(sections().map((s) => [s.section, s.schema]));
    return { path: file, config: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, maskSecrets(v, schemas.get(k), k)])) };
  });

  app.get('/config/schema', async () => ({
    sections: sections().map((s) => ({
      section: s.section, title: s.title, description: s.description ?? null, module: s.module ?? null, schema: s.schema,
    })),
  }));

  app.put('/config/:section', async (request, reply) => {
    const file = configFile();
    const name = String((request.params as any).section);
    const described = sections().find((s) => s.section === name);
    if (!described) throw notFound(`config section ${name} (no core section and no loaded module declares it)`);
    const body: any = request.body || {};
    if (!('value' in body)) throw bad('the body is { "value": <the section> }, or { "value": null } to remove it');
    let value = body.value;
    if (value !== null) {
      value = keepSecrets(value, readConfigFile(file)[name], described.schema, name);
      const errors = validateSection(described.schema, value);
      if (errors.length) return reply.code(400).send({ error: `invalid ${name} section: ${errors.join('; ')}`, errors });
    }
    writeConfigSection(file, name, value);
    logger.info(`api: config section ${name} ${value === null ? 'removed' : 'saved'}; it applies after a restart`);
    return { saved: true, restartRequired: true };
  });

  app.post('/restart', async (_request, reply) => {
    logger.info('api: restart requested');
    reply.raw.on('finish', () => (opts.restart || scheduleRestart)());
    return { restarting: true };
  });

  const skillFile = (name: string) => {
    if (!SKILL_NAME.test(name)) throw bad('a skill name has letters, digits, "-" and "_"');
    return path.join(userSkillsDir(), name, 'SKILL.md');
  };

  app.get('/skills', async () => ({
    dir: userSkillsDir(),
    skills: loadSkillsFromDir(userSkillsDir()).map((s) => ({ name: s.name, description: s.description, folder: s.folderName })),
  }));

  app.get('/skills/:name', async (request) => {
    const name = String((request.params as any).name);
    const content = readText(skillFile(name));
    if (content == null) throw notFound(`skill ${name}`);
    return { name, content };
  });

  app.put('/skills/:name', async (request) => {
    const name = String((request.params as any).name);
    const content = String((request.body as any)?.content || '');
    if (!/^---\s*\n[\s\S]*?\bdescription:/m.test(content)) throw bad('a skill starts with a front matter that has a description');
    const file = skillFile(name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, 'utf8');
    logger.info(`api: skill ${name} saved`);
    return { saved: name };
  });

  app.delete('/skills/:name', async (request) => {
    const name = String((request.params as any).name);
    const file = skillFile(name);
    if (!fs.existsSync(file)) throw notFound(`skill ${name}`);
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
    logger.info(`api: skill ${name} deleted`);
    return { deleted: name };
  });

  app.get('/consultations', async (request) => {
    const q: any = request.query || {};
    return { consultations: await CONSULT.recent(q.limit ? intParam(q.limit, 'limit') : 50) };
  });

  app.get('/logs', async (request) => {
    const q: any = request.query || {};
    const lines = Math.min(q.lines ? intParam(q.lines, 'lines') : 200, 1000);
    return { lines: logBuffer.last(lines) };
  });
}
