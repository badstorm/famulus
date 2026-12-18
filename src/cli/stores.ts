// Config and skills for the CLI: through the agent's API when it runs, else on the files of the data directory.
import * as fs from 'fs';
import * as path from 'path';
import { ConfigLoader } from '../config';
import { configSections, keepSecrets, maskSecrets, readConfigFile, validateSection, writeConfigSection } from '../config/sections';
import { moduleInstances } from '../core/module-loader';
import { loadSkillsFromDir, userSkillsDir } from '../utils/skills';
import { dataDir } from '../utils/data-path';
import { AgentDown, Api, ApiError } from './client';

export interface SectionInfo {
  section: string;
  title: string;
  description: string | null;
  module: string | null;
  schema: any;
}

/** A section that did not pass its schema: one message per problem. */
export class InvalidSection extends Error {
  constructor(readonly section: string, readonly errors: string[]) {
    super(`invalid ${section} section:\n  ${errors.join('\n  ')}`);
  }
}

export interface ConfigStore {
  /** "the agent at <url>" or "<file>". */
  where: string;
  /** True when the agent is running: a change applies after `famulus restart`. */
  live: boolean;
  sections(): Promise<SectionInfo[]>;
  /** The whole config, secrets masked. */
  read(): Promise<Record<string, any>>;
  /** Writes one section (masked secrets keep their value); null removes it. Throws InvalidSection. */
  write(section: string, value: any): Promise<void>;
}

/** The config file on this machine: -c, FAMULUS_CONFIG, DATA_DIR/config/config.yaml, ./config.yaml. */
export function localConfigFile(option?: string): string {
  if (option) return path.resolve(option);
  if (process.env.FAMULUS_CONFIG) return path.resolve(process.env.FAMULUS_CONFIG);
  const inData = path.join(dataDir(), 'config', 'config.yaml');
  return fs.existsSync(inData) ? inData : path.resolve('config.yaml');
}

class ApiConfig implements ConfigStore {
  live = true;
  constructor(private readonly api: Api, readonly where: string) {}
  async sections() {
    return (await this.api.call('GET', '/config/schema')).sections;
  }
  async read() {
    return (await this.api.call('GET', '/config')).config;
  }
  async write(section: string, value: any) {
    try {
      await this.api.call('PUT', `/config/${encodeURIComponent(section)}`, { value });
    } catch (exc) {
      if (exc instanceof ApiError && exc.status === 400 && Array.isArray(exc.body?.errors)) throw new InvalidSection(section, exc.body.errors);
      throw exc;
    }
  }
}

class FileConfig implements ConfigStore {
  live = false;
  constructor(readonly where: string) {}
  async sections() {
    const config = ConfigLoader.loadLenient(this.where);
    return configSections(moduleInstances(config)).map((s) => ({
      section: s.section, title: s.title, description: s.description ?? null, module: s.module ?? null, schema: s.schema,
    }));
  }
  async read() {
    const schemas = new Map((await this.sections()).map((s) => [s.section, s.schema]));
    const data = readConfigFile(this.where);
    return Object.fromEntries(Object.entries(data).map(([k, v]) => [k, maskSecrets(v, schemas.get(k), k)]));
  }
  async write(section: string, value: any) {
    const described = (await this.sections()).find((s) => s.section === section);
    if (!described) throw new Error(`no config section ${section}: no core section and no installed module declares it`);
    if (value !== null) {
      value = keepSecrets(value, readConfigFile(this.where)[section], described.schema, section);
      const errors = validateSection(described.schema, value);
      if (errors.length) throw new InvalidSection(section, errors);
    }
    writeConfigSection(this.where, section, value);
  }
}

/** The agent's API when it answers, else the config file here (when there is one). */
export async function configStore(api: Api, fileOption?: string): Promise<ConfigStore> {
  const file = localConfigFile(fileOption);
  if (fileOption) return new FileConfig(file);
  try {
    await api.call('GET', '/config/schema');
    return new ApiConfig(api, `the agent at ${(await api.connection()).url}`);
  } catch (exc: any) {
    const down = exc instanceof AgentDown || /no agent to talk to/.test(String(exc?.message));
    if (down && fs.existsSync(file)) {
      process.stderr.write(`(the agent is not running: working on ${file})\n`);
      return new FileConfig(file);
    }
    throw exc;
  }
}

export interface SkillsStore {
  list(): Promise<{ name: string; description: string }[]>;
  /** The SKILL.md, or null. */
  read(name: string): Promise<string | null>;
  write(name: string, content: string): Promise<void>;
  remove(name: string): Promise<boolean>;
}

const SKILL_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const checkName = (name: string) => {
  if (!SKILL_NAME.test(name)) throw new Error('a skill name has letters, digits, "-" and "_"');
};

class ApiSkills implements SkillsStore {
  constructor(private readonly api: Api) {}
  async list() {
    return (await this.api.call('GET', '/skills')).skills;
  }
  async read(name: string) {
    try {
      return (await this.api.call('GET', `/skills/${encodeURIComponent(name)}`)).content;
    } catch (exc) {
      if (exc instanceof ApiError && exc.status === 404) return null;
      throw exc;
    }
  }
  async write(name: string, content: string) {
    await this.api.call('PUT', `/skills/${encodeURIComponent(name)}`, { content });
  }
  async remove(name: string) {
    try {
      await this.api.call('DELETE', `/skills/${encodeURIComponent(name)}`);
      return true;
    } catch (exc) {
      if (exc instanceof ApiError && exc.status === 404) return false;
      throw exc;
    }
  }
}

class DirSkills implements SkillsStore {
  private file(name: string) {
    checkName(name);
    return path.join(userSkillsDir(), name, 'SKILL.md');
  }
  async list() {
    return loadSkillsFromDir(userSkillsDir()).map((s) => ({ name: s.name, description: s.description }));
  }
  async read(name: string) {
    try {
      return fs.readFileSync(this.file(name), 'utf8');
    } catch {
      return null;
    }
  }
  async write(name: string, content: string) {
    if (!/^---\s*\n[\s\S]*?\bdescription:/m.test(content)) throw new Error('a skill starts with a front matter that has a description');
    const file = this.file(name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, 'utf8');
  }
  async remove(name: string) {
    const file = this.file(name);
    if (!fs.existsSync(file)) return false;
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
    return true;
  }
}

/** The agent's API when it answers, else SKILLS_DIR here. */
export async function skillsStore(api: Api): Promise<SkillsStore> {
  try {
    await api.call('GET', '/skills');
    return new ApiSkills(api);
  } catch (exc: any) {
    const down = exc instanceof AgentDown || /no agent to talk to/.test(String(exc?.message));
    if (down && fs.existsSync(userSkillsDir())) {
      process.stderr.write(`(the agent is not running: working on ${userSkillsDir()})\n`);
      return new DirSkills();
    }
    throw exc;
  }
}
