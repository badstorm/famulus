// Web UI - Server Factory: creates and configures a Fastify server instance with Nunjucks, cookie-based sessions, cookie and form body parsing.

import Fastify, { FastifyInstance } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import fastifySession from '@fastify/session';
import fastifyFormbody from '@fastify/formbody';
import * as path from 'path';
import * as fs from 'fs';
import { logger } from '../utils/logger';
import { nunjucksView } from './nunjucks-view';
import { FileSessionStore } from './session-store';
import { PostgresSessionStore } from './session-store';
import { PostgresAuthStore, FileAuthStore, AuthStore, WebuiDatabaseConfig } from './auth/store';
import { loginController } from './auth/login.controller';
import * as crypto from 'crypto';
import { dataDir } from '../utils/data-path';

// No secret configured: a random one, created once and kept on the data volume (never a built-in default).
function persistentSessionSecret(): string {
  const file = path.join(dataDir(), 'webui', 'session_secret');
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    const secret = crypto.randomBytes(32).toString('hex');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, secret, { mode: 0o600 });
    return secret;
  }
}

export interface ServerOptions {
  /** Secret used to sign session cookies */
  sessionSecret?: string;
  /** Directory containing view templates (defaults to dist/webui/views); can be a string or array for multiple view directories. */
  viewsDir?: string | string[];
  /** Extra static asset directories (e.g. fork branding logos) served under /static/, with fall-through after the library's own static dir. */
  staticDir?: string | string[];
  /** Environment: 'development' or 'production' */
  env?: string;
  /** The database shared with DatabaseModule; without db_host, the embedded one. */
  database?: WebuiDatabaseConfig | null;
  /** Static dir of each module, served under /static/modules/<name>/. */
  moduleStatic?: Record<string, string>;
}

// Creates a Fastify server instance with all Web UI plugins registered; the server is NOT started — call `.listen()` or wrap it with `createWebUiServer()`.
export async function createServer(options: ServerOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger: false, // Use our own winston logger
  });

  const viewsDir = options.viewsDir || path.join(__dirname, 'views');
  const env = options.env || process.env.NODE_ENV || 'development';

  // --- Cookie parser ---
  await app.register(fastifyCookie);

  // --- Form body parser (for login / password-change forms) ---
  await app.register(fastifyFormbody);

  // --- Auth e session management ---
  const sessionSecret = options.sessionSecret || process.env.WEBUI_SESSION_SECRET || persistentSessionSecret();

  let authStore: AuthStore = new FileAuthStore();
  let sessionStore: any = new FileSessionStore();
  let postgresAuthStore: PostgresAuthStore | null = null;
  try {
    postgresAuthStore = new PostgresAuthStore(options.database);
    await postgresAuthStore.init();
    authStore = postgresAuthStore;
    sessionStore = new PostgresSessionStore(postgresAuthStore.pool);
  } catch (err) {
    await postgresAuthStore?.close().catch(() => {});
    postgresAuthStore = null;
    logger.warning(`Web UI: database for auth/sessions not available, falling back to files: ${err}`);
  }
  loginController.useStore(authStore);

  await app.register(fastifySession, {
    store: sessionStore,
    secret: sessionSecret,
    cookieName: 'famulus_session',
    cookie: {
      secure: env === 'production',
      httpOnly: true,
      maxAge: 24 * 60 * 60 * 1000, // 1 day
      path: '/',
    },
    saveUninitialized: false,
    rolling: true,
  });

  app.addHook('onClose', async () => {
    await postgresAuthStore?.close();
  });

  // --- Template engine: Nunjucks (custom plugin for full {% include %} support) ---
  await app.register(nunjucksView, {
    root: viewsDir,
    layout: 'layouts/main.view.html',
    options: {
      autoescape: true,
      noCache: env !== 'production',
    },
  });

  // --- File statici: root in ordine di precedenza, prima la libreria poi le directory extra da options.staticDir (fall-through). ---
  const staticRoots: string[] = [];
  const libStatic = path.join(__dirname, 'static');
  if (fs.existsSync(libStatic)) staticRoots.push(libStatic);
  const extraStatic = options.staticDir
    ? (Array.isArray(options.staticDir) ? options.staticDir : [options.staticDir])
    : [];
  for (const d of extraStatic) {
    if (d && fs.existsSync(d) && !staticRoots.includes(d)) staticRoots.push(d);
  }
  if (staticRoots.length === 0 && !Object.keys(options.moduleStatic || {}).length) {
    logger.warning(`Web UI: nessuna directory static, i temi e gli JS streaming non saranno serviti`);
  } else {
    const _MIME: Record<string, string> = {
      '.css': 'text/css; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
      '.mjs': 'application/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
      '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
      '.gif': 'image/gif', '.ico': 'image/x-icon', '.webp': 'image/webp', '.txt': 'text/plain; charset=utf-8',
      '.map': 'application/json; charset=utf-8', '.woff': 'font/woff', '.woff2': 'font/woff2',
    };
    app.get('/static/*', async (req, reply) => {
      let rel = String((req.params as Record<string, string>)['*'] || '');
      if (!rel || rel.includes('..')) return reply.code(400).send('Bad request');
      let roots = staticRoots;
      const mod = rel.match(/^modules\/([^/]+)\/(.+)$/);
      if (mod) {
        const dir = options.moduleStatic?.[mod[1]];
        if (!dir) return reply.code(404).send('Not found');
        roots = [dir];
        rel = mod[2];
      }
      for (const root of roots) {
        const rootAbs = path.resolve(root);
        const full = path.resolve(rootAbs, rel);
        if (!full.startsWith(rootAbs + path.sep)) continue;
        try {
          if (fs.statSync(full).isFile()) {
            reply.header('Content-Type', _MIME[path.extname(full).toLowerCase()] || 'application/octet-stream');
            reply.header('Cache-Control', 'public, max-age=300');
            return reply.send(fs.createReadStream(full));
          }
        } catch { /* non esiste in questa root: prova la successiva */ }
      }
      return reply.code(404).send('Not found');
    });
  }

  // --- Health check endpoint (no auth required) ---
  app.get('/health', async () => {
    return { status: 'ok', timestamp: new Date().toISOString() };
  });

  logger.info('Web UI server factory: plugins registered (cookie, formbody, session, nunjucks)');
  logger.info(`  Views directory: ${Array.isArray(viewsDir) ? viewsDir.join(', ') : viewsDir}`);

  return app;
}
