// The CLI's commands for a running agent (#22): status, config, modules, runs, questions, workspaces, skills, tokens,
// logs. They talk to the client API (#20); config, skills and tokens also work on the data directory.
import type { Command } from 'commander';
import * as os from 'os';
import { logger } from '../utils/logger';
import { MASK } from '../config/sections';
import { OwnerPassword } from '../owner/password';
import { Api, clientFile, onAgentMachine, readLogin, saveLogin, withLocalTokens } from './client';
import { configStore, InvalidSection, skillsStore, type ConfigStore } from './stores';
import { ask, editText, readSecret } from './prompt';
import { print, printJson, short, table, toYaml, when } from './format';

const yaml = require('js-yaml');

type Action = (...args: any[]) => Promise<void>;

/** Runs a command: quiet logger, errors as one line and exit 1. */
function run(fn: Action): Action {
  return async (...args: any[]) => {
    logger.level = process.env.LOG_LEVEL || 'warn';
    try {
      await fn(...args);
    } catch (exc: any) {
      process.stderr.write(`famulus: ${exc?.message || exc}\n`);
      process.exit(1);
    }
  };
}

const intArg = (value: string, what: string) => {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new Error(`${what} must be a positive integer`);
  return n;
};

// --- config helpers ---

/** The schema of `key` (dots for nested keys) inside a section's schema. */
function schemaAt(schema: any, keys: string[]): any {
  let s = schema;
  for (const k of keys) {
    s = s?.properties?.[k] ?? (typeof s?.additionalProperties === 'object' ? s.additionalProperties : undefined);
    if (!s) return undefined;
  }
  return s;
}

function getPath(obj: any, keys: string[]): any {
  return keys.reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), obj);
}

function setPath(obj: any, keys: string[], value: any): any {
  const root = obj && typeof obj === 'object' ? obj : {};
  let o = root;
  for (const k of keys.slice(0, -1)) {
    if (!o[k] || typeof o[k] !== 'object') o[k] = {};
    o = o[k];
  }
  o[keys[keys.length - 1]] = value;
  return root;
}

/** A value typed on the command line, read as the schema wants it. */
function parseValue(text: string, schema: any): any {
  const types = [].concat(schema?.type || []);
  if (types.length === 1 && types[0] === 'string') return text;
  const value = yaml.load(text);
  return value === undefined ? text : value;
}

function splitKey(key: string): [string, string[]] {
  const [section, ...rest] = key.split('.');
  if (!section) throw new Error('a key is <section>[.<key>...], e.g. mail.host');
  return [section, rest];
}

function savedNote(store: ConfigStore): string {
  return store.live ? 'Saved. It applies after a restart: famulus restart' : `Saved in ${store.where}. It applies at the next start.`;
}

function describeSchema(schema: any, indent = ''): string[] {
  const lines: string[] = [];
  if (schema?.type === 'array') {
    lines.push(`${indent}(a list of ${schema.items?.type || 'values'})`);
    return lines;
  }
  for (const [key, p] of Object.entries<any>(schema?.properties || {})) {
    const type = [].concat(p.type || (p.enum ? 'enum' : 'any')).join('|');
    const extra = [
      p.enum ? `one of: ${p.enum.map((v: any) => JSON.stringify(v)).join(', ')}` : '',
      p.default !== undefined ? `default ${JSON.stringify(p.default)}` : '',
      p.writeOnly ? 'secret' : '',
    ].filter(Boolean).join('; ');
    lines.push(`${indent}${key}  ${type}  ${p.title || ''}${extra ? `  (${extra})` : ''}`.trimEnd());
    if (p.description) lines.push(`${indent}    ${p.description}`);
    if (p.type === 'object' && p.properties) lines.push(...describeSchema(p, `${indent}  `));
  }
  return lines;
}

/** The YAML text `config edit` opens: what each key is, then the section. */
function editableSection(info: any, value: any, errors: string[] = []): string {
  const head = [
    `# ${info.title} (${info.section}): saved when you close the editor, if valid. Secrets show as ${MASK}: leave them to keep them.`,
    ...(info.description ? [`# ${info.description}`] : []),
    ...describeSchema(info.schema).map((l) => `#   ${l}`),
    ...(errors.length ? ['#', '# Not saved:', ...errors.map((e) => `#   ${e}`)] : []),
    '',
  ];
  return `${head.join('\n')}\n${value === undefined || value === null ? '' : toYaml(value)}`;
}

// --- runs ---

function runRow(r: any) {
  return {
    id: r.id, status: r.status, origin: r.origin, workspace: r.workspace?.key ?? '', created: when(r.createdAt),
    title: short(r.title || r.prompt, 50),
  };
}

/** Follows the live events (of one run, or all) until the run ends or Ctrl-C. */
async function watchEvents(api: Api, runId: number | null, onReady?: () => Promise<number | void>): Promise<any> {
  const controller = new AbortController();
  process.once('SIGINT', () => controller.abort());
  const res = await api.fetch('GET', '/events', undefined, controller.signal);
  if (!res.ok || !res.body) throw new Error(`events: HTTP ${res.status}`);
  let id = runId;
  if (onReady) id = (await onReady()) ?? id;
  const mine = (n: any) => id === null || n === id;
  const decoder = new TextDecoder();
  let buffer = '';
  let textOpen = false;
  const endText = () => {
    if (textOpen) process.stdout.write('\n');
    textOpen = false;
  };
  try {
    for await (const chunk of res.body as any) {
      buffer += decoder.decode(chunk, { stream: true });
      let cut: number;
      while ((cut = buffer.indexOf('\n\n')) >= 0) {
        const block = buffer.slice(0, cut);
        buffer = buffer.slice(cut + 2);
        const name = block.match(/^event: (.+)$/m)?.[1];
        const dataLine = block.match(/^data: (.+)$/m)?.[1];
        if (!name || !dataLine) continue;
        const data = JSON.parse(dataLine);
        const tag = id === null ? `[run ${data.runId ?? data.run?.id ?? data.request?.run?.id ?? '?'}] ` : '';
        switch (name) {
          case 'run.text':
            if (!mine(data.runId)) break;
            if (!textOpen) process.stdout.write(tag);
            textOpen = true;
            process.stdout.write(data.delta);
            break;
          case 'run.tool':
            if (!mine(data.runId) || data.phase !== 'start') break;
            endText();
            print(`${tag}» ${data.name}`);
            break;
          case 'run.queued':
          case 'run.started':
            if (!mine(data.run?.id)) break;
            endText();
            print(`${tag}${name === 'run.queued' ? 'queued' : 'started'}: ${short(data.run.title || data.run.prompt, 70)} (${data.run.workspace?.key})`);
            break;
          case 'run.request':
            if (!mine(data.request?.run?.id)) break;
            endText();
            print(`${tag}? question ${data.request.id}: ${data.request.questions.map((q: any) => q.question).join(' / ')}`);
            print(`  answer with: famulus requests answer ${data.request.id}`);
            break;
          case 'request.answered':
            if (!mine(data.runId)) break;
            endText();
            print(`${tag}question ${data.requestId}: ${data.status}`);
            break;
          case 'run.finished':
            if (!mine(data.run?.id)) break;
            endText();
            print(`${tag}${data.run.status}${data.run.error ? `: ${data.run.error}` : ''}`);
            if (id !== null) return data.run;
            break;
        }
      }
    }
  } catch (exc: any) {
    if (exc?.name !== 'AbortError') throw exc;
  } finally {
    controller.abort();
  }
  return null;
}

// --- questions ---

/** Asks each question in the terminal: options by number (several with commas when allowed), or free text. */
async function askAnswers(request: any): Promise<any[]> {
  if (request.message) print(request.message);
  const answers: any[] = [];
  for (const q of request.questions) {
    print(`\n${q.question}`);
    if (q.detail) print(`  ${q.detail}`);
    q.options.forEach((o: any, i: number) => print(`  ${i + 1}) ${o.label}${o.detail ? ` — ${o.detail}` : ''}`));
    for (;;) {
      const hint = q.options.length ? (q.multiple ? 'numbers with commas, or text' : 'a number, or text') : 'text';
      const reply = (await ask(`> (${hint}; empty: no answer) `)).trim();
      if (!reply) break;
      const parts = reply.split(',').map((s) => s.trim());
      const numbers = parts.every((p) => /^\d+$/.test(p)) ? parts.map(Number) : null;
      if (numbers && q.options.length) {
        if (numbers.some((n) => n < 1 || n > q.options.length)) { print(`  choose between 1 and ${q.options.length}`); continue; }
        if (numbers.length > 1 && !q.multiple) { print('  one choice only'); continue; }
        answers.push({ id: q.id, values: numbers.map((n) => q.options[n - 1].value) });
      } else {
        answers.push({ id: q.id, text: reply });
      }
      break;
    }
  }
  return answers;
}

export function registerClientCommands(program: Command): void {
  const api = new Api();

  // --- connection ---

  program.command('login')
    .description("Get a device token for this machine with the owner's password, and save it")
    .option('--url <url>', "The agent's address", 'http://127.0.0.1:3000')
    .option('--device <name>', 'A name for this device', `cli@${os.hostname()}`)
    .action(run(async (opts) => {
      const url = String(opts.url).replace(/\/+$/, '');
      const password = await readSecret('Owner password', true);
      let res: Response;
      try {
        res = await fetch(`${url}/api/v1/auth/token`, {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password, device: opts.device }),
        });
      } catch (exc: any) {
        throw new Error(`the agent does not answer at ${url} (${exc?.cause?.code || exc?.message})`);
      }
      const body: any = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
      saveLogin({ url, token: body.token, id: body.id });
      print(`Logged in to ${url} as device "${opts.device}" (token ${body.id}, saved in ${clientFile()}).`);
    }));

  program.command('logout')
    .description('Revoke the token saved by famulus login and forget it')
    .action(run(async () => {
      const login = readLogin();
      if (!login) return print('Not logged in.');
      if (login.id) await api.call('DELETE', `/tokens/${login.id}`).catch(() => {});
      require('fs').rmSync(clientFile(), { force: true });
      print(`Logged out of ${login.url}.`);
    }));

  // --- status ---

  program.command('status')
    .description('The agent: version, model, modules and their health, runs, open questions')
    .option('--json', 'JSON output')
    .action(run(async (opts) => {
      const s = await api.call('GET', '/status');
      if (opts.json) return printJson(s);
      const conn = await api.connection();
      print(`${s.instance?.name || 'Famulus'}${s.instance?.owner ? `, assistant of ${s.instance.owner}` : ''} · Famulus ${s.version} at ${conn.url}`);
      if (s.instance?.id) print(`Instance id ${s.instance.id}`);
      print(`Harness ${s.harness ?? 'none'}, model ${s.model || '(not set)'}`);
      print(`Runs: ${Object.entries(s.runs).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}; open questions: ${s.openRequests}`);
      print(`Cloud consult: ${s.consult.enabled ? `${s.consult.model}${s.consult.paused ? ' (paused)' : ''}` : 'off'}`);
      print('');
      print(table(s.modules.map((m: any) => ({ name: m.name, health: m.health.state, message: short(m.health.message, 70) })),
        [['name', 'module'], ['health', 'health'], ['message', '']]));
    }));

  program.command('restart')
    .description('Restart the agent, to apply the config')
    .action(run(async () => {
      await api.call('POST', '/restart');
      print('Restarting.');
    }));

  // --- config ---

  const config = program.command('config').description('The configuration, one section at a time, validated against its schema');
  const cfgOpt = (c: Command) => c.option('-c, --config <path>', 'Work on this file instead of the running agent');

  cfgOpt(config.command('show [section]').description('The config (or one section) with secrets masked'))
    .option('--json', 'JSON output')
    .action(run(async (section: string | undefined, opts) => {
      const store = await configStore(api, opts.config);
      const data = await store.read();
      const value = section ? data[section] : data;
      if (section && value === undefined) throw new Error(`no section ${section} in the config`);
      opts.json ? printJson(value) : print(toYaml(section ? { [section]: value } : value));
    }));

  cfgOpt(config.command('get <key>').description('One value, e.g. mail.host (secrets masked)'))
    .action(run(async (key: string, opts) => {
      const [section, keys] = splitKey(key);
      const value = getPath((await configStore(api, opts.config).then((s) => s.read()))[section], keys);
      if (value === undefined) throw new Error(`${key} is not set`);
      print(typeof value === 'object' ? toYaml(value) : String(value));
    }));

  cfgOpt(config.command('set <key> [value]').description('Set one value, e.g. mail.port 993; a secret with no value is asked without echo'))
    .action(run(async (key: string, value: string | undefined, opts) => {
      const [section, keys] = splitKey(key);
      if (!keys.length) throw new Error('set a key inside a section (e.g. mail.host); whole sections: famulus config edit');
      const store = await configStore(api, opts.config);
      const info = (await store.sections()).find((s) => s.section === section);
      if (!info) throw new Error(`no config section ${section}: see famulus config schema`);
      const schema = schemaAt(info.schema, keys);
      if (value === undefined) {
        if (!schema?.writeOnly) throw new Error(`a value is needed for ${key}`);
        value = await readSecret(`${key}`);
      }
      const current = (await store.read())[section];
      await store.write(section, setPath(current ? JSON.parse(JSON.stringify(current)) : {}, keys, parseValue(value, schema)));
      print(savedNote(store));
    }));

  cfgOpt(config.command('edit <section>').description('Edit a section in $EDITOR; it is saved when valid'))
    .action(run(async (section: string, opts) => {
      const store = await configStore(api, opts.config);
      const info = (await store.sections()).find((s) => s.section === section);
      if (!info) throw new Error(`no config section ${section}: see famulus config schema`);
      let value = (await store.read())[section];
      let errors: string[] = [];
      for (;;) {
        const text = editText(editableSection(info, value, errors), '.yaml');
        let edited: any;
        try {
          edited = yaml.load(text) ?? null;
        } catch (exc: any) {
          errors = [`YAML: ${exc.message.split('\n')[0]}`];
          if ((await ask('Not valid YAML. Edit again? [Y/n] ')).trim().toLowerCase().startsWith('n')) throw new Error('not saved');
          continue;
        }
        try {
          await store.write(section, edited);
          return print(edited === null ? `Section ${section} removed. ${savedNote(store)}` : savedNote(store));
        } catch (exc) {
          if (!(exc instanceof InvalidSection)) throw exc;
          errors = exc.errors;
          value = edited;
          print(exc.message);
          if ((await ask('Edit again? [Y/n] ')).trim().toLowerCase().startsWith('n')) throw new Error('not saved');
        }
      }
    }));

  cfgOpt(config.command('schema [section]').description('The sections and their keys (types, defaults, secrets)'))
    .option('--json', 'JSON output')
    .action(run(async (section: string | undefined, opts) => {
      const sections = await (await configStore(api, opts.config)).sections();
      const chosen = section ? sections.filter((s) => s.section === section) : sections;
      if (section && !chosen.length) throw new Error(`no config section ${section}`);
      if (opts.json) return printJson(section ? chosen[0] : sections);
      for (const s of chosen) {
        print(`${s.section}: ${s.title}${s.module ? ` (module ${s.module})` : ''}`);
        if (s.description) print(`  ${s.description}`);
        if (section) print(describeSchema(s.schema, '  ').join('\n'));
      }
    }));

  // --- modules ---

  program.command('modules')
    .description('The loaded modules: health, config section, actions')
    .option('--json', 'JSON output')
    .action(run(async (opts) => {
      const { modules } = await api.call('GET', '/modules');
      if (opts.json) return printJson(modules);
      if (modules.some((m: any) => m.loaded === false)) {
        process.stderr.write('(off: installed, its config section is missing; famulus config edit <section> turns it on)\n');
      }
      print(table(modules.map((m: any) => ({
        name: m.name, health: m.health.state, section: m.configSection ?? '', actions: m.actions.map((a: any) => a.name).join(', '),
      })), [['name', 'module'], ['health', 'health'], ['section', 'config'], ['actions', 'actions']]));
    }));

  program.command('module').description("A module's actions")
    .command('action <module> <action>')
    .description('Run an action of a module, e.g. famulus module action imap check')
    .option('--input <json>', "The action's input, as JSON", '{}')
    .option('--json', 'JSON output')
    .action(run(async (name: string, action: string, opts) => {
      let input: any;
      try {
        input = JSON.parse(opts.input);
      } catch {
        throw new Error('--input is not valid JSON');
      }
      const { result } = await api.call('POST', `/modules/${encodeURIComponent(name)}/actions/${encodeURIComponent(action)}`, { input });
      opts.json || typeof result !== 'object' ? (opts.json ? printJson(result) : print(String(result))) : print(toYaml(result));
    }));

  // --- runs ---

  const runs = program.command('runs')
    .description('The runs: the work of the agent, newest first (subcommands: show, events, send, cancel, watch)')
    .option('--status <status>', 'queued, running, waiting_owner, done, error, interrupted')
    .option('--origin <origin>', 'The module that requested them, or api')
    .option('--workspace <id>', 'A workspace id')
    .option('-n, --limit <n>', 'How many', '20')
    .option('--json', 'JSON output')
    .action(run(async (opts) => {
      const q = new URLSearchParams();
      for (const k of ['status', 'origin', 'workspace']) if (opts[k]) q.set(k, opts[k]);
      q.set('limit', String(intArg(opts.limit, 'limit')));
      const { runs: list } = await api.call('GET', `/runs?${q}`);
      if (opts.json) return printJson(list);
      print(table(list.map(runRow), [['id', 'id'], ['status', 'status'], ['origin', 'origin'], ['workspace', 'workspace'], ['created', 'created'], ['title', 'title']], 'no runs'));
    }));

  runs.command('show <id>').description('One run: its request and answer').option('--json', 'JSON output')
    .action(run(async (id: string, opts) => {
      const r = await api.call('GET', `/runs/${intArg(id, 'id')}`);
      if (opts.json) return printJson(r);
      print(`Run ${r.id}: ${r.status} · ${r.origin}${r.ref ? ` (${r.ref})` : ''} · ${r.workspace?.key} · ${when(r.createdAt)}`);
      if (r.requester) print(`Requested by ${r.requester}, on behalf of ${r.principal}`);
      if (r.title) print(`Title: ${r.title}`);
      if (r.files) print(`Files: ${r.files}`);
      print(`\n--- request\n${r.prompt}`);
      if (r.answer) print(`\n--- answer\n${r.answer}`);
      if (r.error) print(`\n--- error\n${r.error}`);
    }));

  runs.command('events <id>').description('What happened in a run: messages, tool calls, questions').option('--json', 'JSON output')
    .action(run(async (id: string, opts) => {
      const { events } = await api.call('GET', `/runs/${intArg(id, 'id')}/events`);
      if (opts.json) return printJson(events);
      for (const e of events) {
        const d = e.data || {};
        const text = e.type === 'tool_start' ? `${d.name} ${short(JSON.stringify(d.args ?? ''), 100)}`
          : e.type === 'tool_end' ? `${d.name}${d.isError ? ' (error)' : ''}`
            : typeof d === 'string' ? d : d.text ?? d.message ?? d.error ?? (Object.keys(d).length ? JSON.stringify(d) : '');
        print(`${when(e.at)}  ${e.type.padEnd(10)} ${short(text, 140)}`);
      }
    }));

  runs.command('send <workspace> <prompt...>')
    .description('Give the agent work in a workspace (a key, e.g. api:notes); --wait follows it to the end')
    .option('--title <title>', 'A few words for the history')
    .option('--conversation <key>', 'A conversation in the workspace')
    .option('--wait', 'Follow the run and print the answer')
    .action(run(async (workspace: string, words: string[], opts) => {
      const body = { workspace, prompt: words.join(' '), title: opts.title, conversation: opts.conversation };
      if (!opts.wait) {
        const { id } = await api.call('POST', '/runs', body);
        return print(`Run ${id} queued: famulus runs watch ${id}`);
      }
      const finished = await watchEvents(api, null, async () => {
        const { id } = await api.call('POST', '/runs', body);
        print(`Run ${id} queued.`);
        return id;
      });
      if (finished?.answer) print(`\n${finished.answer}`);
      if (finished && finished.status !== 'done') process.exitCode = 1;
    }));

  runs.command('cancel <id>').description('Stop a queued or running run')
    .action(run(async (id: string) => {
      await api.call('POST', `/runs/${intArg(id, 'id')}/cancel`);
      print(`Run ${id} cancelled.`);
    }));

  runs.command('watch [id]').description("Follow the agent live (one run, or all): its text, tools, questions")
    .action(run(async (id?: string) => {
      const runId = id ? intArg(id, 'id') : null;
      if (runId !== null) {
        const r = await api.call('GET', `/runs/${runId}`);
        if (['done', 'error', 'interrupted'].includes(r.status)) {
          return print(`Run ${runId} already ended: ${r.status}\n\n${r.answer || r.error || ''}`);
        }
      } else {
        print('Following every run (Ctrl-C to stop).');
      }
      const finished = await watchEvents(api, runId);
      if (finished?.answer) print(`\n${finished.answer}`);
    }));

  // --- questions ---

  const requests = program.command('requests')
    .description("The agent's open questions (subcommand: answer)")
    .option('--all', 'Answered and expired ones too')
    .option('--json', 'JSON output')
    .action(run(async (opts) => {
      const { requests: list } = await api.call('GET', `/requests?status=${opts.all ? 'all' : 'open'}`);
      if (opts.json) return printJson(list);
      print(table(list.map((r: any) => ({
        id: r.id, kind: r.kind, status: r.status, run: r.run?.id, workspace: r.run?.workspace?.key, asked: when(r.createdAt),
        questions: short(r.questions.map((q: any) => q.question).join(' / '), 60),
      })), [['id', 'id'], ['kind', 'kind'], ['status', 'status'], ['run', 'run'], ['workspace', 'workspace'], ['asked', 'asked'], ['questions', 'questions']], 'no open questions'));
    }));

  requests.command('answer <id>')
    .description('Answer a question of the agent: each question is asked here')
    .option('--skip', 'Skip it: the agent goes on with its own judgement')
    .option('--answers <json>', 'The answers as JSON, for scripts: [{ "id", "values", "text" }]')
    .action(run(async (id: string, opts) => {
      const requestId = intArg(id, 'id');
      let answers: any[] | null = null;
      if (opts.answers) {
        answers = JSON.parse(opts.answers);
      } else if (!opts.skip) {
        const { requests: open } = await api.call('GET', '/requests?status=open&limit=500');
        const request = open.find((r: any) => r.id === requestId);
        if (!request) throw new Error(`question ${requestId} is not open (famulus requests --all)`);
        answers = await askAnswers(request);
      }
      await api.call('POST', `/requests/${requestId}/answer`, { answers });
      print(answers ? 'Answered.' : 'Skipped.');
    }));

  // --- workspaces ---

  const workspaces = program.command('workspaces').description('The workspaces: one folder per subject (subcommand: show)')
    .option('--json', 'JSON output')
    .action(run(async (opts) => {
      const { workspaces: list } = await api.call('GET', '/workspaces');
      if (opts.json) return printJson(list);
      print(table(list, [['id', 'id'], ['key', 'key'], ['name', 'name'], ['path', 'path']], 'no workspaces'));
    }));

  workspaces.command('show <id>').description('A workspace: its conversations, history.md and NOTES.md').option('--json', 'JSON output')
    .action(run(async (id: string, opts) => {
      const w = await api.call('GET', `/workspaces/${intArg(id, 'id')}`);
      if (opts.json) return printJson(w);
      print(`${w.name} (${w.key}) · ${w.path}`);
      if (w.conversations?.length) {
        print('\nConversations:');
        print(table(w.conversations.map((c: any) => ({ id: c.id, title: short(c.title || c.key, 60), updated: when(c.updatedAt) })),
          [['id', 'id'], ['updated', 'updated'], ['title', 'title']]));
      }
      print(`\n--- history.md\n${w.history ?? '(none yet)'}`);
      print(`\n--- NOTES.md\n${w.notes ?? '(none yet)'}`);
    }));

  // --- skills ---

  const skills = program.command('skills').description("The owner's skills (subcommands: show, edit, add, rm)")
    .option('--json', 'JSON output')
    .action(run(async (opts) => {
      const list = await (await skillsStore(api)).list();
      if (opts.json) return printJson(list);
      print(table(list.map((s) => ({ name: s.name, description: short(s.description, 90) })), [['name', 'skill'], ['description', 'description']], 'no skills'));
    }));

  skills.command('show <name>').description("A skill's SKILL.md")
    .action(run(async (name: string) => {
      const content = await (await skillsStore(api)).read(name);
      if (content === null) throw new Error(`no skill ${name}`);
      print(content);
    }));

  const editSkill = async (name: string, isNew: boolean) => {
    const store = await skillsStore(api);
    const current = await store.read(name);
    if (isNew && current !== null) throw new Error(`skill ${name} exists: famulus skills edit ${name}`);
    if (!isNew && current === null) throw new Error(`no skill ${name}: famulus skills add ${name}`);
    let text = current ?? `---\nname: ${name}\ndescription: When to use this skill, in one sentence.\n---\n\n# ${name}\n\n`;
    for (;;) {
      text = editText(text, '.md');
      if (text === current) return print('Unchanged.');
      try {
        await store.write(name, text);
        return print(`Skill ${name} saved.`);
      } catch (exc: any) {
        print(`Not saved: ${exc.message}`);
        if ((await ask('Edit again? [Y/n] ')).trim().toLowerCase().startsWith('n')) throw new Error('not saved');
      }
    }
  };
  skills.command('edit <name>').description('Edit a skill in $EDITOR').action(run((name: string) => editSkill(name, false)));
  skills.command('add <name>').description('Write a new skill in $EDITOR').action(run((name: string) => editSkill(name, true)));
  skills.command('rm <name>').description('Remove a skill')
    .action(run(async (name: string) => {
      if (!(await (await skillsStore(api)).remove(name))) throw new Error(`no skill ${name}`);
      print(`Skill ${name} removed.`);
    }));

  // --- tokens (on the data directory) ---

  const token = program.command('token').description("Device tokens of the client API, in the agent's database");
  const needData = () => {
    if (!onAgentMachine()) throw new Error("run it on the agent's machine (in the container: podman exec <name> famulus token ...)");
  };
  token.command('create <device>').description('A token for a device: shown only now')
    .action(run(async (device: string) => {
      needData();
      if (new OwnerPassword().isDefault()) process.stderr.write("(the owner's password is not set yet: famulus owner password)\n");
      const created = await withLocalTokens((t) => t.create(device));
      print(`Token ${created.id} for "${device}" (shown only now):\n${created.token}`);
    }));
  token.command('list').description('The tokens, revoked ones included').option('--json', 'JSON output')
    .action(run(async (opts) => {
      needData();
      const list = await withLocalTokens((t) => t.list());
      if (opts.json) return printJson(list);
      print(table(list.map((t) => ({
        id: t.id, device: t.device, created: when(t.createdAt), used: when(t.lastUsedAt), revoked: when(t.revokedAt),
      })), [['id', 'id'], ['device', 'device'], ['created', 'created'], ['used', 'last used'], ['revoked', 'revoked']], 'no tokens'));
    }));
  token.command('revoke <id>').description('Revoke a token: its requests are refused from now on')
    .action(run(async (id: string) => {
      needData();
      if (!(await withLocalTokens((t) => t.revoke(intArg(id, 'id'))))) throw new Error(`no token ${id}, or already revoked`);
      print(`Token ${id} revoked.`);
    }));

  // --- logs and consultations ---

  program.command('logs')
    .description("The last lines of the agent's log")
    .option('-n, --lines <n>', 'How many', '100')
    .option('-f, --follow', 'Keep printing new lines')
    .action(run(async (opts) => {
      const n = intArg(opts.lines, 'lines');
      let last: any = null;
      const show = async (count: number) => {
        const { lines } = await api.call('GET', `/logs?lines=${count}`);
        const from = last ? lines.findIndex((l: any) => l.ts === last.ts && l.message === last.message) + 1 : 0;
        for (const l of lines.slice(from)) print(l.message);
        if (lines.length) last = lines[lines.length - 1];
      };
      await show(n);
      if (!opts.follow) return;
      for (;;) {
        await new Promise((r) => setTimeout(r, 2000));
        await show(1000);
      }
    }));

  program.command('consultations')
    .description('The log of cloud consultations, newest first')
    .option('-n, --limit <n>', 'How many', '20')
    .option('--json', 'JSON output')
    .action(run(async (opts) => {
      const { consultations } = await api.call('GET', `/consultations?limit=${intArg(opts.limit, 'limit')}`);
      if (opts.json) return printJson(consultations);
      print(table(consultations.map((c: any) => ({
        id: c.id, at: when(c.createdAt), source: c.source, status: c.status, question: short(c.question, 70),
      })), [['id', 'id'], ['at', 'at'], ['source', 'source'], ['status', 'status'], ['question', 'question']], 'no consultations'));
    }));
}

