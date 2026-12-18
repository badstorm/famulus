// The config file's sections described as JSON Schema: the core's own (ai, log, processing, runs, modules) and the
// ones modules declare (BaseModule.configSection). The API and the CLI read, validate and write a section from them.
// Secrets are marked `writeOnly: true`: they are masked when read, and a masked value written back keeps the stored one.
import * as fs from 'fs';
import type { BaseModule, JsonSchema, ModuleConfigSection } from '../types/module';

const Ajv2020 = require('ajv/dist/2020');

/** What a secret looks like when read. */
export const MASK = '***';

const str = (title: string, extra: JsonSchema = {}): JsonSchema => ({ type: 'string', title, ...extra });
const int = (title: string, extra: JsonSchema = {}): JsonSchema => ({ type: 'integer', minimum: 0, title, ...extra });
const bool = (title: string, extra: JsonSchema = {}): JsonSchema => ({ type: 'boolean', title, ...extra });
const secret = (title: string, extra: JsonSchema = {}): JsonSchema => str(title, { writeOnly: true, ...extra });

const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'];

export const CORE_SECTIONS: ModuleConfigSection[] = [
  {
    section: 'ai',
    title: 'Model',
    description: 'The local model the agent works with, and the optional cloud consult. Restart after a change.',
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['default_system_prompt'],
      properties: {
        provider: str('Agent harness', { description: 'Its module id (e.g. pi), when the project has more than one', default: 'pi' }),
        engine: str('Engine', { enum: ['malleus', 'openai'], default: 'malleus', description: 'Malleus, or any OpenAI-compatible server' }),
        openai_base_url: str('Server URL', { examples: ['http://malleus:8090/v1'] }),
        openai_provider_id: str('Provider id', { pattern: '^[^/]*$', default: 'malleus', 'x-hidden': true }),
        openai_model_id: str('Model id', { description: "As listed by the server's /v1/models" }),
        openai_model_display_name: str('Model display name'),
        model_name: str('Model reference', { description: '"<provider id>/<model id>"', 'x-hidden': true }),
        api_key: secret('API key', { description: 'Only if the server asks for one (or OPENAI_API_KEY)' }),
        default_system_prompt: str('System prompt', { minLength: 1, 'x-widget': 'textarea' }),
        language: str('Language', { description: 'e.g. "Italian"; empty = the language of the request' }),
        timeout_seconds: int('Timeout (seconds)', { default: 1800 }),
        openai_context_window: int('Context window (tokens)'),
        openai_max_tokens: int('Max output tokens'),
        openai_supports_images: bool('The model reads images'),
        openai_reasoning: bool('The model reasons'),
        openai_thinking_format: str('Thinking format', { examples: ['openai', 'qwen-chat-template'] }),
        openai_thinking_level: str('Thinking level', { enum: THINKING_LEVELS, default: 'medium' }),
        openai_thinking_level_map: {
          type: 'object', title: 'Thinking level map', description: "The server's value for each level",
          additionalProperties: { type: 'string' },
        },
        embedding_base_url: str('Embeddings URL'),
        embedding_model: str('Embeddings model'),
        embedding_api_key: secret('Embeddings API key'),
        embedding_dimensions: int('Embeddings dimensions', { default: 1024 }),
        cloud: {
          type: 'object',
          title: 'Cloud consult',
          description: 'The local model may ask a cloud model how to reason, never with data. Empty model id = off.',
          additionalProperties: false,
          properties: {
            provider: str('Provider', { description: 'A pi-ai provider (anthropic, openai, google, openrouter...)', default: 'anthropic' }),
            model_id: str('Model id'),
            base_url: str('Base URL', { description: 'For an OpenAI-compatible server instead of a built-in provider' }),
            api_key: secret('API key', { description: 'Or CLOUD_API_KEY' }),
            max_per_hour: int('Per hour', { default: 10 }),
            max_per_session: int('Per session', { default: 3 }),
            max_question_chars: int('Question length (characters)', { default: 1500 }),
            auto_escalate: bool('Consult when a session stalls', { default: true }),
            timeout_seconds: int('Timeout (seconds)', { default: 120 }),
          },
        },
      },
    },
  },
  {
    section: 'identity',
    title: 'Identity',
    description: 'Who the agent is and for whom it works: it writes and signs as itself, on the owner\'s behalf.',
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        name: str("The agent's name", { default: 'Famulus', examples: ['Anubi'] }),
        owner: str("The owner's name", { examples: ['Marco Rossi'] }),
        owner_email: str("The owner's email"),
      },
    },
  },
  {
    section: 'log',
    title: 'Log',
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: { level: str('Level', { enum: ['error', 'warn', 'info', 'debug'], default: 'info' }) },
    },
  },
  {
    section: 'processing',
    title: 'Agent loop',
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        poll_interval_seconds: int('Poll interval (seconds)', { minimum: 1, default: 300, description: 'How often modules look for work (e.g. new email)' }),
      },
    },
  },
  {
    section: 'runs',
    title: 'Runs',
    description: 'The work modules request, run by the agent one folder per subject.',
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        max_parallel: int('Runs at once', { minimum: 1, default: 1, description: 'One local model serves one run at a time' }),
        idle_timeout_minutes: int('Idle timeout (minutes)', { default: 90, description: 'A run with no event for this long is stopped; 0 = never' }),
        ask_timeout_minutes: int('Question timeout (minutes)', { default: 60, description: 'How long a question waits for the owner; 0 = no limit' }),
        approval_timeout_minutes: int('Approval timeout (minutes)', { default: 0, description: 'An approval unanswered for this long counts as rejected; 0 = it waits' }),
        conversation_summaries: bool('Conversation summaries', { default: true }),
        search_all_workspaces: bool('Search every workspace', { default: false }),
      },
    },
  },
  {
    section: 'workspaces_dir',
    title: 'Workspaces folder',
    description: 'Where the workspaces folders go (default /data/workspaces). Restart after a change.',
    schema: str('Folder', { examples: ['/data/workspaces'] }),
  },
  {
    section: 'modules',
    title: 'Extra modules',
    description: "Package names or paths, besides the ones in the project's package.json. Restart after a change.",
    schema: { type: 'array', items: { type: 'string', minLength: 1 }, uniqueItems: true },
  },
];

/** The ai section with the harness modules loaded as the choices of ai.provider (the id, e.g. pi). */
function withHarnessChoices(sections: ModuleConfigSection[], modules: BaseModule[]): ModuleConfigSection[] {
  const harnesses = [...new Set(modules.map((m: any) => m?.harness?.id).filter((id: any): id is string => typeof id === 'string' && id.length > 0))];
  if (!harnesses.length) return sections;
  return sections.map((section) => {
    if (section.section !== 'ai') return section;
    const properties = section.schema.properties;
    const provider = properties?.provider;
    if (!properties || !provider) return section;
    return {
      ...section,
      schema: { ...section.schema, properties: { ...properties, provider: { ...provider, enum: harnesses } } },
    };
  });
}

/** The core's sections, then each module's (first declaration of a section wins). */
export function configSections(modules: Iterable<BaseModule>): (ModuleConfigSection & { module?: string })[] {
  const list = Array.from(modules);
  const out: (ModuleConfigSection & { module?: string })[] = [...withHarnessChoices(CORE_SECTIONS, list)];
  for (const m of list) {
    const own = m.configSection;
    if (own?.section && own.schema && !out.some((s) => s.section === own.section)) out.push({ ...own, module: m.name });
  }
  return out;
}

const SECRET_KEY = /(password|secret|token|api_?key|private_?key)$/i;

/** Secrets replaced by MASK: the schema's writeOnly fields, and for sections without one keys named like a secret. */
export function maskSecrets(value: any, schema?: JsonSchema, key = ''): any {
  if (Array.isArray(value)) return value.map((v) => maskSecrets(v, schema?.items));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, maskSecrets(v, childSchema(schema, k), k)]));
  }
  const isSecret = schema ? schema.writeOnly === true : SECRET_KEY.test(key);
  return isSecret && value !== '' && value != null ? MASK : value;
}

/** `next` with every masked secret given back its value in `current`. */
export function keepSecrets(next: any, current: any, schema?: JsonSchema, key = ''): any {
  if (next === MASK && (schema ? schema.writeOnly === true : SECRET_KEY.test(key))) return current;
  if (next && typeof next === 'object' && !Array.isArray(next)) {
    const cur = current && typeof current === 'object' ? current : {};
    return Object.fromEntries(Object.entries(next).map(([k, v]) => [k, keepSecrets(v, cur[k], childSchema(schema, k), k)]));
  }
  return next;
}

function childSchema(schema: JsonSchema | undefined, key: string): JsonSchema | undefined {
  if (!schema) return undefined;
  const prop = schema.properties?.[key];
  if (prop) return prop;
  return typeof schema.additionalProperties === 'object' ? schema.additionalProperties : undefined;
}

let ajv: any = null;
/** The errors of `value` against `schema` ("<path> <message>"), empty when valid. */
export function validateSection(schema: JsonSchema, value: any): string[] {
  ajv ??= new Ajv2020({ allErrors: true, strict: false });
  const validate = ajv.compile(schema);
  if (validate(value)) return [];
  return (validate.errors || []).map((e: any) => {
    const extra = e.keyword === 'additionalProperties' ? ` (${e.params.additionalProperty})`
      : e.keyword === 'enum' ? ` (${e.params.allowedValues.join(', ')})` : '';
    return `${e.instancePath || '/'} ${e.message}${extra}`;
  });
}

export function readConfigFile(configPath: string): Record<string, any> {
  const yaml = require('js-yaml');
  const data = yaml.load(fs.readFileSync(configPath, 'utf8'));
  return data && typeof data === 'object' ? data : {};
}

/** Writes one section of the config file (null removes it), the others untouched. Comments in the file are not kept. */
export function writeConfigSection(configPath: string, section: string, value: any): void {
  const yaml = require('js-yaml');
  const data = readConfigFile(configPath);
  if (value === null) delete data[section];
  else data[section] = value;
  const tmp = `${configPath}.tmp`;
  const mode = fs.statSync(configPath).mode & 0o777;
  fs.writeFileSync(tmp, yaml.dump(data, { lineWidth: 120, noRefs: true }), { mode });
  fs.renameSync(tmp, configPath);
}
