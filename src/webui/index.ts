// Web UI — Public API: createWebUiServer, registerExtension, registerCoreRoutes e createServer, importabili da progetti esterni per registrare le proprie estensioni.

import { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { createServer } from './server';
import { registerCoreRoutes } from './core';
import { loadBranding, brandingStyle } from './branding';
import { installLogTransport } from './streaming';
import { ConfigLoader } from '../config';
import { logger } from '../utils/logger';
import { logsRoutes } from './logs/logs.routes';
import { chatRoutes } from './chat/chat.routes';
import { statusRoutes } from './status/status.routes';
import { monitoringRoutes } from './monitoring/monitoring.routes';
import { kbRoutes } from './kb/kb.routes';
import { skillsRoutes } from './skills/skills.routes';
import { configRoutes } from './config/config.routes';
import { consultRoutes } from './consult/consult.routes';
import httpProxy from '@fastify/http-proxy';
import { requireAuth } from './auth/auth.middleware';
import { loadModuleSources, moduleInstances } from '../core/module-loader';
import type { BaseModule, NavItem, WebUiContext } from '../types/module';
import * as path from 'path';
import * as fs from 'fs';
import { engineOf } from '../ai/malleus';

export interface WebUiOptions {
  /** Percorso del file di configurazione YAML (per dati dashboard) */
  configPath?: string;
  /** Secret per firmare i cookie di sessione */
  sessionSecret?: string;
  /** Directory contenente i templates (default: dist/webui/views); può essere un array per view multipli (libreria + estensioni). */
  viewsDir?: string | string[];
  /** Directory extra per asset statici (es. logo di branding del fork), servite sotto /static/ con fall-through dopo la static della libreria. */
  staticDir?: string | string[];
  /** Porta su cui ascoltare */
  port?: number;
  /** Host su cui ascoltare */
  host?: string;
  /** Ambiente: 'development' o 'production' */
  env?: string;
  /** Istanza FamulusAgent nello stesso processo (modalita' combinata, comando "run"); assente se la webui gira da sola (comando "webui"). */
  agent?: { modules: Map<string, any>; ai: any; config: any } | null;
}

export interface WebUiServer {
  /** Avvia il server (inizia ad accettare connessioni) */
  start(): Promise<void>;
  /** Ferma il server e chiude le connessioni */
  stop(): Promise<void>;
  /** Ritorna l'istanza Fastify sottostante */
  getApp(): FastifyInstance;
}

/** Tipo per i plugin di estensione */
export type ExtensionPlugin = FastifyPluginAsync<any>;

/** Registry interno delle estensioni registrate */
const extensions: Map<string, ExtensionPlugin> = new Map();

// Registra un'estensione che aggiunge route personalizzate alla Web UI, registrata dopo le route core quando createWebUiServer() è chiamato.
export function registerExtension(name: string, plugin: ExtensionPlugin): void {
  if (extensions.has(name)) {
    logger.warning(`Extension "${name}" is already registered, overwriting`);
  }
  extensions.set(name, plugin);
  logger.info(`Extension registered: ${name}`);
}

// Rimuove un'estensione precedentemente registrata; ritorna true se era registrata.
export function unregisterExtension(name: string): boolean {
  const deleted = extensions.delete(name);
  if (deleted) {
    logger.info(`Extension unregistered: ${name}`);
  }
  return deleted;
}

// Restituisce l'elenco dei nomi delle estensioni registrate.
export function getExtensions(): string[] {
  return Array.from(extensions.keys());
}

// Svuota tutte le estensioni registrate. Utile in test.
export function clearExtensions(): void {
  extensions.clear();
}

// Crea e configura un'istanza del server Web UI (Nunjucks, statici, sessioni, route core + legacy + estensioni); restituito pronto ma non ancora in ascolto.
export async function createWebUiServer(options: WebUiOptions = {}): Promise<WebUiServer> {
  // Carica la config prima del bootstrap: auth e sessioni possono cosi' usare lo stesso PostgreSQL di FamulusAgent fin dall'avvio.
  let webUiConfig: any = null;
  if (options.configPath) {
    try {
      webUiConfig = ConfigLoader.loadForWebUi(options.configPath);
    } catch (err) {
      logger.warning(`Web UI: impossibile caricare la configurazione: ${err}`);
    }
  }

  // The raw ai section (the parsed config keeps only part of it): engine, model, URL.
  let rawAi: any = {};
  try {
    if (options.configPath) rawAi = require('js-yaml').load(fs.readFileSync(options.configPath, 'utf8'))?.ai || {};
  } catch { /* no or invalid config: defaults */ }
  const engineKind = engineOf(rawAi);

  // Modules: the loaded ones with the agent, otherwise every instance (not set up).
  const agent = options.agent || null;
  const rawConfig = webUiConfig || undefined;
  const modules: Map<string, BaseModule> = agent?.modules
    || new Map(moduleInstances(rawConfig).map((m) => [m.name, m]));

  // Module views after the built-in and pack views (those win on a name clash); assets under /static/modules/<name>/.
  const asList = (v?: string | string[]) => (v ? (Array.isArray(v) ? v : [v]) : []);
  const viewsDirs = asList(options.viewsDir).length ? asList(options.viewsDir) : [path.join(__dirname, 'views')];
  const moduleStatic: Record<string, string> = {};
  const projectStatic: string[] = [];
  for (const source of loadModuleSources(rawConfig)) {
    if (source.viewsDir && !viewsDirs.includes(source.viewsDir)) viewsDirs.push(source.viewsDir);
    if (source.staticDir) {
      for (const m of source.modules) moduleStatic[m.name] = source.staticDir;
      if (source.spec === '<project>') moduleStatic.project = source.staticDir;
      if (source.spec === '<project>') projectStatic.push(source.staticDir); // branding logo at /static/<file>
    }
  }

  // Crea il server Fastify con plugin (cookie, session, view, formbody, static)
  const app = await createServer({
    sessionSecret: options.sessionSecret,
    viewsDir: viewsDirs,
    staticDir: [...asList(options.staticDir), ...projectStatic],
    moduleStatic,
    env: options.env,
  });

  // --- Branding (global Nunjucks: branding.app_name, footer, logo, colori) ---
  const branding = loadBranding();
  const env: any = (app as any).nunjucksEnv;
  if (env) {
    env.addGlobal('branding', branding);
    env.addGlobal('branding_style', brandingStyle(branding));
    const navItems: NavItem[] = Array.from(modules.values()).flatMap((m) => m.navItems || []);
    env.addGlobal('nav_items', navItems);
    env.addGlobal('ai_engine', engineKind);
  }
  logger.info(`Web UI branding: "${branding.app_name}" (footer: ${branding.footer_text})`);

  // --- Streaming: aggancia il winston logger al broadcaster SSE /logs/stream ---
  installLogTransport(logger);

  // Stato del test di connessione AI: letto da /status/services (status bar in pagina); "inactive" se non c'e' agente nello stesso processo.
  const aiCheck: { state: string; message: string } = agent
    ? { state: 'testing', message: 'Verifica connessione AI in corso...' }
    : { state: 'inactive', message: '' };

  if (agent?.ai) {
    // Avvia il check di connessione in background (non blocca l'avvio).
    (async () => {
      try {
        logger.info('Testing AI connection...');
        const [ok, detail] = await agent.ai.testConnection();
        if (ok) {
          aiCheck.state = 'ok';
          aiCheck.message = `Connessione AI verificata (${detail}).`;
          logger.info(`AI connection successful (${detail})`);
        } else {
          aiCheck.state = 'error';
          aiCheck.message = `Test connessione AI fallito: ${detail}`;
          logger.warning(aiCheck.message);
        }
      } catch (err: any) {
        aiCheck.state = 'error';
        aiCheck.message = `Errore: ${err?.message || err}`;
        logger.warning(aiCheck.message);
      }
    })();
  }

  // --- Route core: auth + dashboard + tasks ---
  await registerCoreRoutes(app, { configPath: options.configPath });

  // --- Route legacy portate ---
  await app.register(logsRoutes);
  // Pagina Monitoraggio: URL della UI PI Web da incastonare in iframe (sezione "webui" della config, parseConfig la mette in extra).
  const webuiExtra: any = (webUiConfig && (webUiConfig as any).extra &&
    (webUiConfig as any).extra.webui) || {};
  const monitoraggioUrl: string = webuiExtra.monitoraggio_url || '/piweb/';
  await app.register(chatRoutes);
  await app.register(statusRoutes, {
    aiCheck,
    agent,
    engine: { kind: engineKind, baseUrl: rawAi.openai_base_url || '', modelId: rawAi.openai_model_id || '', apiKey: rawAi.api_key || '' },
  });
  await app.register(monitoringRoutes, { monitoraggioUrl });
  await app.register(kbRoutes, {
    kb: () => agent?.modules?.get('kb') || null,
  });
  await app.register(skillsRoutes);
  await app.register(configRoutes, { configPath: options.configPath });
  // Only with the agent in this process: the consult service lives there.
  if (agent) await app.register(consultRoutes, { agentDir: agent.config?.ai?.agentDir, port: options.port || 3000 });

  // PI Web can run in the same container without publishing its port; the Web UI exposes it under the configured prefix, including WebSocket, for a same-origin iframe.
  const piWebProxyTarget = process.env.PI_WEB_PROXY_TARGET?.trim();
  if (piWebProxyTarget) {
    // @fastify/http-proxy usa il formato callback del preHandler mentre la Web UI espone middleware async: adattiamo i due contratti.
    const proxyAuth = (request: any, reply: any, done: (error?: Error) => void) => {
      requireAuth(request, reply).then(() => done()).catch(done);
    };
    await app.register(httpProxy, {
      upstream: piWebProxyTarget,
      prefix: process.env.PI_WEB_PROXY_PREFIX || '/piweb',
      websocket: true,
      preHandler: proxyAuth,
      // PI Web (>= 1.202611) ha un browserRequestGuard che confronta l'header
      // Origin con l'header Host, e confronta il SOLO Host pubblico (ignora
      // x-forwarded-host di proposito). @fastify/reply-from, usato da
      // @fastify/http-proxy, fa `headers.host = url.host` e quindi l'Host
      // arrivava a PI Web gia' riscritto nell'upstream (127.0.0.1:8504) mentre
      // l'Origin restava quello pubblico: ogni richiesta non-GET (POST/PUT, cioe'
      // salvataggi, create sessione, prompt) rispondeva
      // 403 {"error":"Origin not allowed"}. L'Host va preservato, e la correzione
      // DEVE stare dentro replyOptions: @fastify/http-proxy inoltra a
      // reply.from() solo le opzioni annidate li' (verificato: un
      // rewriteRequestHeaders messo al livello superiore non viene mai invocato).
      replyOptions: {
        rewriteRequestHeaders(request, headers) {
          const host = request.headers.host;
          if (host) headers.host = host;
          return headers;
        },
      },
      // Gli upgrade WebSocket non richiedono la correzione: http-proxy apre la
      // connessione ws con le sole intestazioni di `wsClientOptions.headers` + il
      // cookie della richiesta, quindi a PI Web non arriva Origin e il suo
      // controllo (riservato a upgrade e richieste non-GET) viene saltato.
    });
    logger.info(`PI Web proxy enabled: ${process.env.PI_WEB_PROXY_PREFIX || '/piweb'} -> ${piWebProxyTarget}`);
  }

  // --- Module routes: webui() behind login, publicRoutes() without ---
  const webuiCtx: WebUiContext = { config: webUiConfig, agent, modules, requireAuth };
  for (const m of modules.values()) {
    try {
      if (typeof m.publicRoutes === 'function') {
        await app.register(async (scope) => { await m.publicRoutes!(scope, webuiCtx); });
      }
      if (typeof m.webui === 'function') {
        await app.register(async (scope) => {
          scope.addHook('preHandler', requireAuth);
          await m.webui!(scope, webuiCtx);
        });
        logger.info(`Web UI: routes of module [${m.name}] registered`);
      }
    } catch (exc: any) {
      logger.warning(`Web UI: routes of module [${m.name}] failed: ${exc?.message || exc}`);
    }
  }

  // --- Route delle estensioni (namespace /ext), sempre dietro login ---
  for (const [name, plugin] of extensions) {
    await app.register(async (scope) => {
      scope.addHook('preHandler', requireAuth);
      await scope.register(plugin);
    }, { prefix: '/ext' });
    logger.info(`Extension registered: ${name} (route sotto /ext)`);
  }

  return {
    start: async () => {
      const port = options.port || 3000;
      const host = options.host || '0.0.0.0';
      await app.listen({ port, host });
      logger.info(`Web UI server listening on http://${host}:${port}`);
    },
    stop: async () => {
      await app.close();
      logger.info('Web UI server stopped');
    },
    getApp: () => app,
  };
}

// Re-export per comodità
export { createServer } from './server';
export { registerCoreRoutes } from './core';
export type { ServerOptions } from './server';
export type { CoreRoutesOptions } from './core';
export { loadBranding, brandingStyle } from './branding';
export { logBroadcaster } from './streaming';
export { writePiModelsJson } from './config/config.routes';
export { registerStatusProvider, unregisterStatusProvider } from './status/status.routes';
export type { ServiceStatus } from './status/status.routes';
