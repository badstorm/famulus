// Project and module scaffolding for the `famulus` CLI: init, new module, new skill, add, build.
import * as fs from 'fs';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { logger } from '../utils/logger';

const CORE_ROOT = path.resolve(__dirname, '..', '..');
const CORE_PKG = JSON.parse(fs.readFileSync(path.join(CORE_ROOT, 'package.json'), 'utf8'));
const NPM = process.platform === 'win32' ? 'npm.cmd' : 'npm';

/**
 * The range of the official modules in a new project: the core's minor version (core 0.4.3 -> ^0.4.0).
 * A minor release comes out for the core and every official module together; patches come out per package.
 * A pre-release keeps its own version (^0.4.0-rc.1).
 */
export function officialModuleRange(coreVersion: string): string {
  const m = /^(\d+)\.(\d+)\.\d+$/.exec(coreVersion);
  return m ? `^${m[1]}.${m[2]}.0` : `^${coreVersion}`;
}

/** Config sections of the official modules, added to a new project's config.yaml. */
const OFFICIAL_SECTIONS: Record<string, string> = {
  pi: '', // the agent harness: no section of its own, it reads ai:
  odoo: `# @duckpage/famulus-odoo: stays off while url is empty.
odoo:
  url: ""              # e.g. "http://odoo:8069"
  db: ""
  username: ""
  api_key: ""          # better: ODOO_API_KEY
  default_lang: "en_US"
  agent_role: ""
`,
  email: `# @duckpage/famulus-email: stays off while host is empty; empty smtp_host = no replies.
mail:
  host: ""
  port: 993
  username: ""
  password: ""         # better: MAIL_PASSWORD
  folder: "INBOX"
  ssl_verify: true
  ignore_senders: []
  smtp_host: ""
  smtp_port: 587
  smtp_secure: false

# The default email assistant; set false when a module of this project handles the emails.
email_assistant:
  enabled: true
`,
  chat: `# @duckpage/famulus-chat: empty provider = off. The owner can write stop, start or status in the chat.
chat:
  provider: ""         # telegram | nextcloud_talk
  mirror_consult: true
  telegram:
    bot_token: ""
    chat_id: ""
    owner_id: ""
  nextcloud_talk:
    url: ""
    username: ""
    password: ""
    room_token: ""
    ssl_verify: true
    owner: ""
`,
};

export interface InitOptions {
  /** Official module short names (odoo, email, chat) or package names. */
  modules: string[];
  /** The agent harness, listed first: an official short name or a package name; "none" for no harness. Default: pi. */
  harness?: string;
  /** Checkout of the modules repository: official modules are packed into vendor/ instead of coming from npm. */
  modulesFrom?: string;
  /** Checkout of the core: packed into vendor/ instead of coming from npm. */
  coreFrom?: string;
  install: boolean;
}

function write(file: string, content: string, overwrite = false): void {
  if (!overwrite && fs.existsSync(file)) {
    logger.info(`  kept    ${file}`);
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  logger.info(`  created ${file}`);
}

function readPkg(dir: string): any {
  return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
}

function writePkg(dir: string, pkg: any): void {
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
}

// Renamed official modules: the old short name still works.
const RENAMED: Record<string, string> = { notify: 'chat' };

const OFFICIAL_PREFIX = '@duckpage/famulus-';

// An official module by short name (chat), or by its name before the @duckpage scope (@famulus/chat).
function packageName(spec: string): string {
  const legacy = spec.match(/^@famulus\/([a-z0-9-]+)$/);
  if (legacy) spec = legacy[1];
  spec = RENAMED[spec] || spec;
  return /^[a-z0-9-]+$/.test(spec) && OFFICIAL_SECTIONS[spec] !== undefined ? `${OFFICIAL_PREFIX}${spec}` : spec;
}

function officialShort(pkgName: string): string {
  return pkgName.startsWith(OFFICIAL_PREFIX) ? pkgName.slice(OFFICIAL_PREFIX.length) : pkgName;
}

// A module's checkout under --modules-from: a folder named like the module, or like its repository.
function moduleCheckout(root: string, short: string): string {
  const candidates = [short, `famulus-${short}`].map((name) => path.resolve(root, name));
  const found = candidates.find((dir) => fs.existsSync(path.join(dir, 'package.json')));
  if (!found) throw new Error(`--modules-from: no checkout of ${short} in ${root} (looked for ${candidates.join(', ')})`);
  return found;
}

// `npm pack` of a built package into <project>/vendor; returns the file: spec.
function packInto(projectDir: string, pkgDir: string): string {
  const vendor = path.join(projectDir, 'vendor');
  fs.mkdirSync(vendor, { recursive: true });
  const out = execFileSync(NPM, ['pack', '--silent', '--pack-destination', vendor], { cwd: pkgDir, encoding: 'utf8' });
  const file = out.trim().split('\n').pop()!.trim();
  return `file:vendor/${file}`;
}

function addToModuleList(pkg: any, spec: string): void {
  pkg.famulus = pkg.famulus || {};
  const list: string[] = pkg.famulus.modules || [];
  if (!list.includes(spec)) list.push(spec);
  pkg.famulus.modules = list;
}

function validName(name: string): string {
  if (!/^[a-z][a-z0-9-]*$/.test(name)) throw new Error(`"${name}": use lowercase letters, digits and dashes`);
  return name;
}

/** `famulus init <dir>`: a new project. */
export function initProject(dir: string, opts: InitOptions): void {
  const projectDir = path.resolve(dir);
  const name = validName(path.basename(projectDir));
  fs.mkdirSync(projectDir, { recursive: true });
  logger.info(`Creating the Famulus project ${name} in ${projectDir}`);

  const pkgPath = path.join(projectDir, 'package.json');
  const pkg: any = fs.existsSync(pkgPath) ? readPkg(projectDir) : {
    name,
    version: '0.1.0',
    private: true,
    description: `${name}: a Famulus agent`,
    scripts: {
      build: 'famulus build',
      start: 'famulus run -c config/config.yaml',
      webui: 'famulus webui -c config/config.yaml',
      image: `podman build --format docker -t ${name} .`,
    },
    famulus: { modules: [], skills: 'skills', views: 'views', static: 'static' },
    dependencies: {},
    devDependencies: {},
  };
  pkg.devDependencies = pkg.devDependencies || {};
  pkg.dependencies = pkg.dependencies || {};
  pkg.devDependencies[CORE_PKG.name] = opts.coreFrom
    ? packInto(projectDir, path.resolve(opts.coreFrom))
    : `^${CORE_PKG.version}`;
  pkg.devDependencies.typescript = pkg.devDependencies.typescript || CORE_PKG.devDependencies?.typescript || '^5';
  pkg.devDependencies['@types/node'] = pkg.devDependencies['@types/node'] || CORE_PKG.devDependencies?.['@types/node'] || '^22';

  const sections: string[] = [];
  const harness = opts.harness ?? 'pi';
  const specs = harness === 'none' ? opts.modules : [harness, ...opts.modules.filter((m) => packageName(m) !== packageName(harness))];
  for (const spec of specs) {
    const pkgName = packageName(spec);
    const short = officialShort(pkgName);
    if (opts.modulesFrom && pkgName.startsWith(OFFICIAL_PREFIX)) {
      pkg.dependencies[pkgName] = packInto(projectDir, moduleCheckout(opts.modulesFrom, short));
    } else {
      pkg.dependencies[pkgName] = pkg.dependencies[pkgName] || (pkgName.startsWith(OFFICIAL_PREFIX) ? officialModuleRange(CORE_PKG.version) : 'latest');
    }
    addToModuleList(pkg, pkgName);
    if (OFFICIAL_SECTIONS[short]) sections.push(OFFICIAL_SECTIONS[short]);
  }
  writePkg(projectDir, pkg);
  logger.info(`  wrote   ${pkgPath}`);

  const example = fs.readFileSync(path.join(CORE_ROOT, 'config', 'config.example.yaml'), 'utf8');
  write(path.join(projectDir, 'config', 'config.yaml'),
    example.replace(/# Famulus configuration\.[^\n]*\n/, `# ${name}: Famulus configuration.\n`) +
    (sections.length ? '\n' + sections.join('\n') : ''));
  const brandingSrc = [path.join(CORE_ROOT, 'dist', 'webui', 'branding.yaml'), path.join(CORE_ROOT, 'src', 'webui', 'branding.yaml')]
    .find((f) => fs.existsSync(f));
  if (brandingSrc) {
    write(path.join(projectDir, 'branding.yaml'),
      fs.readFileSync(brandingSrc, 'utf8').replace(/app_name: "Famulus"/, `app_name: "${name}"`));
  }
  write(path.join(projectDir, 'modules', '.gitkeep'), '');
  write(path.join(projectDir, 'vendor', '.gitkeep'), '');
  write(path.join(projectDir, 'views', '.gitkeep'), '');
  write(path.join(projectDir, 'static', '.gitkeep'), '');
  newSkill(projectDir, `${name}-workflow`, `What ${name} does and how: read it before working on a request.`);
  write(path.join(projectDir, 'Containerfile'), containerfile(name));
  write(path.join(projectDir, '.containerignore'), 'node_modules\n**/node_modules\n**/dist\n.git\n');
  write(path.join(projectDir, '.gitignore'), 'node_modules/\ndist/\nmodules/*/dist/\n.env\n*.log\ndata/\nprojects/\n');
  write(path.join(projectDir, 'README.md'), projectReadme(name, pkg.famulus.modules));

  if (opts.install) {
    logger.info('Installing dependencies (npm install)...');
    execFileSync(NPM, ['install', '--no-audit', '--no-fund'], { cwd: projectDir, stdio: 'inherit' });
  }
  logger.info(`Done. Next: cd ${dir} && npx famulus new module <name>, then npm run build && npm start`);
}

/** `famulus new module <name>`: a TypeScript module in modules/<name>, listed in the project. */
export function newModule(projectDir: string, rawName: string): void {
  const name = validName(rawName);
  const dir = path.join(projectDir, 'modules', name);
  const id = name.replace(/-/g, '_');
  const cls = name.split('-').map((p) => p[0].toUpperCase() + p.slice(1)).join('') + 'Module';
  write(path.join(dir, 'package.json'), JSON.stringify({
    name: `${readPkg(projectDir).name}-${name}`,
    version: '0.1.0',
    private: true,
    main: 'dist/index.js',
    famulus: { module: 'dist/index.js', skills: 'skills', views: 'views', tools: 'tools' },
  }, null, 2) + '\n');
  write(path.join(dir, 'tsconfig.json'), JSON.stringify({
    compilerOptions: {
      rootDir: 'src', outDir: 'dist', module: 'commonjs', target: 'es2020', lib: ['es2020'], types: ['node'],
      strict: true, esModuleInterop: true, skipLibCheck: true, sourceMap: true,
    },
    include: ['src/**/*'],
  }, null, 2) + '\n');
  write(path.join(dir, 'src', 'index.ts'), moduleSource(id, cls));
  write(path.join(dir, 'skills', '.gitkeep'), '');
  write(path.join(dir, 'views', '.gitkeep'), '');
  write(path.join(dir, 'tools', '.gitkeep'), '');
  const pkg = readPkg(projectDir);
  addToModuleList(pkg, `./modules/${name}`);
  writePkg(projectDir, pkg);
  logger.info(`Module ${id} added to famulus.modules; it starts when config.yaml has a "${id}:" section.`);
}

/** `famulus new skill <name>`: skills/<name>/SKILL.md. */
export function newSkill(projectDir: string, rawName: string, description?: string): void {
  const name = validName(rawName);
  write(path.join(projectDir, 'skills', name, 'SKILL.md'), `---
name: ${name}
description: ${description || `When to use ${name}: one line the agent reads to decide.`}
---
# ${name}

Write here, for the agent, the steps to follow, the tools to use (\`/app/tools/...\`) and the result expected.
`);
}

/** `famulus add <spec>`: a module package (name, or a path to a built module, packed into vendor/). */
export function addModule(projectDir: string, spec: string): void {
  const pkg = readPkg(projectDir);
  let name = packageName(spec);
  if (spec.startsWith('.') || spec.startsWith('/')) {
    const modDir = path.resolve(spec);
    name = readPkg(modDir).name;
    pkg.dependencies = { ...(pkg.dependencies || {}), [name]: packInto(projectDir, modDir) };
  } else {
    pkg.dependencies = { ...(pkg.dependencies || {}), [name]: pkg.dependencies?.[name] || 'latest' };
  }
  addToModuleList(pkg, name);
  writePkg(projectDir, pkg);
  const short = officialShort(name);
  if (OFFICIAL_SECTIONS[short]) {
    const cfg = path.join(projectDir, 'config', 'config.yaml');
    if (fs.existsSync(cfg) && !fs.readFileSync(cfg, 'utf8').includes(OFFICIAL_SECTIONS[short].split('\n')[1])) {
      fs.appendFileSync(cfg, '\n' + OFFICIAL_SECTIONS[short]);
    }
  }
  logger.info(`${name} added; installing...`);
  execFileSync(NPM, ['install', '--no-audit', '--no-fund'], { cwd: projectDir, stdio: 'inherit' });
}

/** `famulus build`: compiles every local module (modules/<name>/tsconfig.json). */
export function buildProject(projectDir: string): void {
  const modulesDir = path.join(projectDir, 'modules');
  const projects = fs.existsSync(modulesDir)
    ? fs.readdirSync(modulesDir).map((d) => path.join(modulesDir, d)).filter((d) => fs.existsSync(path.join(d, 'tsconfig.json')))
    : [];
  if (!projects.length) {
    logger.info('No local module to build.');
    return;
  }
  // The project's own TypeScript (a devDependency), through its bin link.
  execFileSync(process.platform === 'win32' ? 'npx.cmd' : 'npx', ['--no-install', 'tsc', '-b', ...projects], { cwd: projectDir, stdio: 'inherit' });
  logger.info(`Built: ${projects.map((p) => path.basename(p)).join(', ')}`);
}

function containerfile(name: string): string {
  return `# ${name}: the Famulus image plus this project's modules, skills, views and branding.
# Build: podman build --format docker -t ${name} .
# FAMULUS_IMAGE: the core image, at the core version this project was created with. A core built from source:
#   podman build --format docker --build-arg FAMULUS_IMAGE=localhost/famulus -t ${name} .
ARG FAMULUS_IMAGE=ghcr.io/duckpage/famulus:${CORE_PKG.version}

FROM node:22-trixie AS build
WORKDIR /build
COPY package.json package-lock.json* ./
COPY vendor ./vendor
RUN npm ci --no-audit --no-fund || npm install --no-audit --no-fund
COPY . .
RUN npm run build && npm prune --omit=dev

FROM \${FAMULUS_IMAGE}
COPY --chown=app:app --from=build /build /app/project
ENV FAMULUS_PROJECT_DIR=/app/project
`;
}

function projectReadme(name: string, modules: string[]): string {
  return `# ${name}

A [Famulus](https://github.com/duckpage/famulus) agent.

| path | what |
|---|---|
| \`package.json\` | \`famulus.modules\`: the modules this agent loads (packages and \`./modules/*\`) |
| \`config/config.yaml\` | the configuration (seeded into \`/data/config\` on the container's first start) |
| \`modules/\` | this project's own modules (\`npx famulus new module <name>\`) |
| \`skills/\` | skills for the agent (\`npx famulus new skill <name>\`) |
| \`views/\`, \`static/\` | Web UI templates and assets (\`/static/modules/project/...\`) |
| \`branding.yaml\` | name, logo and colours of the Web UI |
| \`vendor/\` | local checkouts packed by \`--core-from\` and \`--modules-from\` |

Modules: ${modules.length ? modules.map((m) => `\`${m}\``).join(', ') : 'none yet'}.

## Run

\`\`\`sh
npm install
npm run build          # compiles modules/*
npm start              # famulus run -c config/config.yaml (needs PI Web for agent sessions)
\`\`\`

## Image

\`\`\`sh
npm run image          # FROM the Famulus image, see Containerfile
podman run -d -p 127.0.0.1:3000:3000 -v ./data:/data:Z,U -v ./projects:/projects:Z,U ${name}
\`\`\`
`;
}

function moduleSource(id: string, cls: string): string {
  return `// ${id}: a module of this project. It starts when config.yaml has a "${id}:" section.
import { BaseModule, logger, type ConfigTab, type ModuleContext } from '@duckpage/famulus';

export class ${cls} extends BaseModule {
  name = '${id}';
  description = 'Describe what this module does';
  requiredConfig = ['${id}'];
  // Modules that must be loaded first, e.g. ['imap'].
  dependsOn: string[] = [];

  configTabs: ConfigTab[] = [{
    id: '${id}',
    label: '${cls.replace(/Module$/, '')}',
    section: '${id}',
    optional: true,
    fields: [{ key: 'enabled', label: 'Enabled', type: 'checkbox', default: true }],
  }];

  // Handlers of pipelines run by other modules, e.g. 'email.received' (with @duckpage/famulus-email).
  hooks = {};

  async setup(config: any, ctx?: ModuleContext): Promise<void> {
    logger.info(\`\${this.name}: ready\`);
  }

  // Called at every agent tick: poll a source, enqueue work with ctx.modules.get('database').enqueueTask(...).
  async poll(): Promise<void> {}
}

export const MODULE = new ${cls}();
`;
}
