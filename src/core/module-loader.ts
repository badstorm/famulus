// Finds modules (packages, local paths, built-in and legacy directories) and what each one brings: code, skills, tools, migrations.
import * as fs from 'fs';
import * as path from 'path';
import { BaseModule } from '../types/module';
import { logger } from '../utils/logger';
import { registerSkillsDir } from '../utils/skills';

/** The `famulus` field of a module's (or project's) package.json. */
export interface FamulusManifest {
  /** Entry exporting MODULE or MODULES (default: the package's main). */
  module?: string;
  skills?: string;
  tools?: string;
  /** Drizzle migrations of the module's tables (drizzle-kit's out folder), applied by the core before the module starts. */
  migrations?: string;
  /** Project only: the modules the project installs. */
  modules?: string[];
}

/** One place modules come from, with the absolute dirs it contributes. */
export interface ModuleSource {
  /** Package name, path or directory as written in the module list. */
  spec: string;
  /** Root of the package (or the scanned directory). */
  dir: string;
  modules: BaseModule[];
  skillsDir?: string;
  toolsDir?: string;
  migrationsDir?: string;
  /** The package's name, which also names its migrations table. */
  packageName?: string;
}

const PACKAGE_ROOT = path.resolve(__dirname, '..', '..');

/** Root of the project (its package.json lists the modules): FAMULUS_PROJECT_DIR, else the working directory. */
export function projectDir(): string {
  return path.resolve(process.env.FAMULUS_PROJECT_DIR || process.cwd());
}

function readJson(file: string): any {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function projectManifest(): { dir: string; manifest: FamulusManifest } | null {
  const dir = projectDir();
  const pkg = readJson(path.join(dir, 'package.json'));
  // The core's own package.json is not a project.
  if (!pkg || CORE_NAMES.includes(pkg.name) || path.resolve(dir) === PACKAGE_ROOT) return null;
  return { dir, manifest: pkg.famulus || {} };
}

// Module specs: the project's package.json first, then config.yaml `modules:`; duplicates dropped.
export function moduleSpecs(config?: any): string[] {
  const specs: string[] = [];
  const project = projectManifest();
  if (Array.isArray(project?.manifest.modules)) specs.push(...project!.manifest.modules);
  const fromConfig = config?.extra?.modules ?? config?.modules;
  if (Array.isArray(fromConfig)) specs.push(...fromConfig);
  return Array.from(new Set(specs.map(String).filter(Boolean)));
}

// The core's package name, and the name it had before the @duckpage scope (still imported by older modules).
const CORE_NAMES = ['@duckpage/famulus', '@famulus/core'];

// The core always resolves to the running core: a module never loads its own copy (registries are singletons).
let aliasInstalled = false;
export function installCoreAlias(): void {
  if (aliasInstalled) return;
  aliasInstalled = true;
  const Module: any = require('module');
  const original = Module._resolveFilename;
  const entry = require.resolve(path.join(__dirname, '..', 'index'));
  Module._resolveFilename = function (request: string, parent: any, ...rest: any[]) {
    for (const name of CORE_NAMES) {
      if (request === name) return entry;
      if (request.startsWith(`${name}/`)) {
        return original.call(this, path.join(PACKAGE_ROOT, request.slice(name.length + 1)), parent, ...rest);
      }
    }
    return original.call(this, request, parent, ...rest);
  };
}

function exportedModules(mod: any): BaseModule[] {
  const list = mod?.MODULES ?? (mod?.MODULE ? [mod.MODULE] : mod?.default?.MODULES ?? (mod?.default?.MODULE ? [mod.default.MODULE] : []));
  return (Array.isArray(list) ? list : [list])
    .filter((m: any) => m && typeof m.setup === 'function' && m.name)
    .filter((m: any) => {
      const legacy = LEGACY_MEMBERS.filter((k) => m[k] !== undefined && !(Array.isArray(m[k]) && !m[k].length));
      if (!legacy.length) return true;
      logger.error(`Module [${m.name}] not loaded: it declares ${legacy.join(', ')}, from the Web UI that Famulus no longer has. `
        + 'Declare configSection (a JSON Schema) and actions instead: see docs/modules.md.');
      return false;
    });
}

// Members of the removed Web UI: a module that still has them was written for an older core.
const LEGACY_MEMBERS = ['webui', 'navItems', 'configTabs'];

function dirIf(root: string, rel?: string): string | undefined {
  if (!rel) return undefined;
  const full = path.resolve(root, rel);
  return fs.existsSync(full) ? full : undefined;
}

// Resolves a spec to a package root: a local path (relative to the project) or a package name.
function resolvePackageRoot(spec: string): string {
  const base = projectDir();
  if (spec.startsWith('.') || spec.startsWith('/')) return path.resolve(base, spec);
  const pkgJson = require.resolve(`${spec}/package.json`, { paths: [base, PACKAGE_ROOT] });
  return path.dirname(pkgJson);
}

function loadPackageSource(spec: string): ModuleSource {
  const dir = resolvePackageRoot(spec);
  const pkg = readJson(path.join(dir, 'package.json')) || {};
  const manifest: FamulusManifest = pkg.famulus || {};
  const entryRel = manifest.module || pkg.main || 'index.js';
  const modules = exportedModules(require(path.resolve(dir, entryRel)));
  return {
    spec,
    dir,
    modules,
    skillsDir: dirIf(dir, manifest.skills ?? 'skills'),
    toolsDir: dirIf(dir, manifest.tools ?? 'tools'),
    migrationsDir: dirIf(dir, manifest.migrations),
    packageName: pkg.name || path.basename(dir),
  };
}

// Legacy discovery: every <name>.js/.ts in a directory exporting MODULE (built-in modules, AGENT_MODULES_DIR).
function scanDirectory(dir: string, seen: Set<string>): ModuleSource {
  const source: ModuleSource = { spec: dir, dir, modules: [] };
  if (!fs.existsSync(dir)) return source;
  const stems = new Set<string>();
  for (const file of fs.readdirSync(dir)) {
    if (file.startsWith('_') || file.endsWith('.map')) continue;
    if (file.endsWith('.d.ts')) continue;
    if (file.endsWith('.ts') || file.endsWith('.js')) stems.add(file.replace(/\.(ts|js)$/, ''));
    else if (file.endsWith('.so')) stems.add(file.split('.')[0]);
  }
  for (const stem of Array.from(stems).sort()) {
    if (seen.has(stem)) continue;
    seen.add(stem);
    try {
      source.modules.push(...exportedModules(require(path.join(dir, stem))));
    } catch (exc) {
      logger.warning(`Module skipped: [${stem}] import failed: ${exc}`);
    }
  }
  return source;
}

let cache: { key: string; sources: ModuleSource[] } | null = null;

/** All module sources, in load order: built-in, packages and paths from the module list, AGENT_MODULES_DIR. Cached per module list. */
export function loadModuleSources(config?: any): ModuleSource[] {
  const specs = moduleSpecs(config);
  const key = JSON.stringify([specs, process.env.AGENT_MODULES_DIR || '', projectDir()]);
  if (cache && cache.key === key) return cache.sources;
  installCoreAlias();

  const sources: ModuleSource[] = [];
  const seenStems = new Set<string>();
  sources.push(scanDirectory(path.join(__dirname, '..', 'modules'), seenStems));

  for (const spec of specs) {
    try {
      sources.push(loadPackageSource(spec));
    } catch (exc: any) {
      logger.warning(`Module package skipped: [${spec}] ${exc?.message || exc}`);
    }
  }

  if (process.env.AGENT_MODULES_DIR) sources.push(scanDirectory(process.env.AGENT_MODULES_DIR, seenStems));

  // The project contributes skills and tools like a module, with no code.
  const project = projectManifest();
  if (project) {
    sources.push({
      spec: '<project>',
      dir: project.dir,
      modules: [],
      skillsDir: dirIf(project.dir, project.manifest.skills ?? 'skills'),
      toolsDir: dirIf(project.dir, project.manifest.tools ?? 'tools'),
    });
  }

  // First name wins: a later source cannot shadow an earlier module.
  const names = new Set<string>();
  for (const source of sources) {
    source.modules = source.modules.filter((m) => {
      if (names.has(m.name)) {
        logger.warning(`Module [${m.name}] from ${source.spec} ignored: a module with this name is already loaded`);
        return false;
      }
      names.add(m.name);
      return true;
    });
    if (source.skillsDir) registerSkillsDir(source.skillsDir);
  }

  cache = { key, sources };
  return sources;
}

/** Module instances in load order, without isAvailable()/setup(): for the CLI. */
export function moduleInstances(config?: any): BaseModule[] {
  return loadModuleSources(config).flatMap((s) => s.modules);
}

/** The source a module instance came from. */
export function sourceOf(module: BaseModule, config?: any): ModuleSource | undefined {
  return loadModuleSources(config).find((s) => s.modules.includes(module));
}

// Modules ordered so that each one comes after what it depends on; a cycle keeps the remaining ones in load order.
export function orderByDependencies(modules: BaseModule[]): BaseModule[] {
  const byName = new Map(modules.map((m) => [m.name, m]));
  const done = new Set<string>();
  const out: BaseModule[] = [];
  const visit = (m: BaseModule, stack: Set<string>) => {
    if (done.has(m.name) || stack.has(m.name)) return;
    stack.add(m.name);
    for (const dep of m.dependsOn || []) {
      const d = byName.get(dep);
      if (d) visit(d, stack);
    }
    stack.delete(m.name);
    done.add(m.name);
    out.push(m);
  };
  for (const m of modules) visit(m, new Set());
  return out;
}

/** Variables every module wants in the agent's sessions and tools (e.g. a service URL), from modules whose config is present. */
export function collectSessionEnv(config: any): Record<string, string> {
  const env: Record<string, string> = {};
  for (const m of moduleInstances(config)) {
    if (typeof m.sessionEnv !== 'function') continue;
    try {
      if (!m.isAvailable(config)) continue;
      for (const [k, v] of Object.entries(m.sessionEnv(config) || {})) {
        if (v !== undefined && v !== null && v !== '') env[k] = String(v);
      }
    } catch (exc: any) {
      logger.warning(`Module [${m.name}] sessionEnv failed: ${exc?.message || exc}`);
    }
  }
  return env;
}

/** Sets the session variables in this process too, without overriding what the environment already has. */
export function applySessionEnv(config: any): void {
  for (const [k, v] of Object.entries(collectSessionEnv(config))) {
    if (!process.env[k]) process.env[k] = v;
  }
}

/** Links every module's tools into `toolsDir` (the agent calls them by path); returns the linked names. */
export function linkModuleTools(config: any, toolsDir: string): string[] {
  const linked: string[] = [];
  fs.mkdirSync(toolsDir, { recursive: true });
  for (const source of loadModuleSources(config)) {
    if (!source.toolsDir || path.resolve(source.toolsDir) === path.resolve(toolsDir)) continue;
    for (const file of fs.readdirSync(source.toolsDir)) {
      if (file.startsWith('.')) continue; // .gitkeep and the like are not tools
      const target = path.join(toolsDir, file);
      const from = path.join(source.toolsDir, file);
      if (!fs.statSync(from).isFile()) continue;
      try {
        const st = fs.lstatSync(target);
        if (!st.isSymbolicLink()) continue; // a real file in toolsDir (bundled tool) wins
        fs.unlinkSync(target);
      } catch { /* target missing */ }
      fs.symlinkSync(from, target);
      linked.push(file);
    }
  }
  return linked;
}
