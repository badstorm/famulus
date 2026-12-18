# Writing a module

A module is a package whose `package.json` has a `famulus` field naming its entry and what it ships:

```json
"famulus": { "module": "dist/index.js", "skills": "skills", "tools": "tools", "views": "views", "static": "static" }
```

The entry exports `MODULE` (or `MODULES`): instances of a class extending `BaseModule` from `@duckpage/famulus`, a
peer dependency that always resolves to the running core.

| member | what it is for |
|---|---|
| `name`, `description`, `requiredConfig`, `isAvailable(config)` | when the module is on (usually: its config section is present) |
| `harness` | the agent harness the module provides (`AgentHarness`, see below) |
| `dependsOn` | modules that must be loaded and set up first |
| `setup(config, ctx)`, `poll()`, `teardown()` | life cycle; `ctx` has the modules, the task registry, the event bus (`task.finished`) and `runPipeline` |
| `tasks` | queued work, by `kind` (`ctx.modules.get('database').enqueueTask(...)`) |
| `hooks` | handlers of named pipelines, e.g. `email.received`, with an optional priority |
| `sessionEnv(config)` | variables for the agent's sessions and tools (written by `famulus prepare` before PI Web starts) |
| `configTabs` | a tab in `/config`: declared fields, or the module's own template with `save()` |
| `webui(app, ctx)`, `publicRoutes(app, ctx)`, `navItems` | Web UI pages behind login, webhooks, menu entries |
| `statusLabel`, `getHealthStatus()` | an item in the status bar |

Skills go to every agent project, tools are linked into `/app/tools`, views join the Web UI templates and static
files are served under `/static/modules/<name>/`. `famulus new module` starts one with all of this in place.

## Tables of a module

A module that keeps data declares its tables with [Drizzle](https://orm.drizzle.team) and ships their migrations:

1. the schema in the module (`src/schema.ts`, `sqliteTable(...)` from `drizzle-orm/sqlite-core`), and a `drizzle.config.ts`
   with `dialect: 'sqlite'` and `out: './drizzle'`;
2. `npx drizzle-kit generate --name <change>` after every change of the schema; the `drizzle/` folder goes in the
   package (`files`) and in `package.json`: `"famulus": { "module": "dist/index.js", "migrations": "drizzle" }`;
3. `dependsOn: ['database']`, then `ctx.db` in `setup()` is the Drizzle instance:
   `await ctx.db.insert(notes).values({ text })`.

The core applies a module's migrations when the database starts, before the module's setup, and records them in a
table of their own (`__migrations_<package name>`), so the numbering of a module never collides with the core's or
another module's. The database is the agent's SQLite file (`/data/famulus.db`).

Tasks go in the queue with `ctx.modules.get('database').enqueueTask(kind, reference, { payload, workspace })`; what
the task needs (an email UID, a record id) goes in its payload. New work for the agent goes in [runs](#runs) instead.

## Runs

A module asks the agent for work with a **run**: a prompt executed by the core through the agent harness, in a
**workspace**, the folder of one subject (a customer, a chat). Runs are queued in the database and executed
`runs.max_parallel` at a time (default 1, one local model); every event is recorded.

```ts
// In setup(ctx), with dependsOn: ['database'].
const ws = await ctx.workspaces.get(`email:${from}`, { name: senderName });   // DATA_DIR/workspaces/<name>/
const conv = (await ctx.conversations.find(ws, references)) || await ctx.conversations.get(ws, messageId);
await ctx.runs.request({ workspace: ws, conversation: conv, prompt, attachments, origin: 'mail', ref: uid });

ctx.runs.onFinished('mail', async (run) => {
  // run.status: 'done' | 'error' | 'interrupted'; run.answer, run.error, run.ref, run.workspace.path
});
```

| call | what it does |
|---|---|
| `workspaces.get(key, { name, path })` | the workspace of `key`, created with its folder on first use; `path` puts it outside `workspaces_dir` |
| `conversations.get(workspace, key, { title })`, `find(workspace, keys)` | runs that follow each other (an email thread, a chat): no two runs of a conversation run at once |
| `runs.request({ workspace, conversation, prompt, attachments, origin, ref, continueSession, title, files, memory })` | queues a run and returns its id; `continueSession` continues the conversation's harness session (a chat), otherwise each run is a new session (an email); `title` (what arrived, in a few words) and `files` (its folder in the workspace) go in the [memory](#memory); `memory: false` leaves it out |
| `runs.wait(id)` | the run once finished |
| `runs.onFinished(origin, handler)` | every finished run of `origin`, also the ones that finished or were interrupted while the module was not listening (a restart); at least once, so a crash during the handler delivers the run again |
| `runs.cancel(id)`, `runs.get(id)`, `runs.events(id)` | stop a run; read it and its events |

A run goes `queued → running → (waiting_owner →) done | error | interrupted`. A run left running by a restart becomes
`interrupted`, with its events; the module decides whether to request it again. A run with no event for
`runs.idle_timeout_minutes` is stopped. With [cloud consult](cloud-consult.md) on, a run that stalls or ends without an
answer gets one round of generic advice from the cloud model (`ai.cloud.auto_escalate`), and the agent has the
`consult_cloud` tool. `ctx.ai.analyze(prompt, { cwd })` is a run too, in the workspace of `cwd`.

Events on `ctx.events`: `run.queued`, `run.started`, `run.finished` (`{ run }`), `run.text` (`{ runId, delta }`),
`run.tool` (`{ runId, phase, name }`), `run.request` (`{ request }`) and `request.answered`.

### Memory

The agent remembers earlier work in three ways, and what it remembers stays in its workspace:

1. **The conversation.** A run in a conversation that starts a new session gets, above its prompt, the
   conversation's summary and its earlier requests with their answers and files. So an email that replies to an
   earlier one does not start from zero. The local model rewrites the summary after each run
   (`runs.conversation_summaries`). A run that continues its session (`continueSession`) already has all of this.
2. **The workspace.** The core adds one line per run to `history.md`: when, what arrived (`title`), what the agent
   answered, where the files are (`files`). `NOTES.md` belongs to the agent: the system prompt asks it to read both
   files and to keep in `NOTES.md` the facts and decisions worth knowing next time.
3. **The search.** The tool `search_history` finds earlier runs by their words (SQLite FTS5 over title, request and
   answer), only in the run's workspace unless `runs.search_all_workspaces` is true. Searching by meaning, with
   embeddings, will come later.

`ctx.runs.search(query, { workspaceId })` gives a module the same search. `ctx.ai.analyze()` runs without memory:
a task's folder is not a subject's workspace.

### Questions to the owner

The agent has the tool `ask_owner`: questions, with options or free text. The request is saved, the run waits
(`waiting_owner`) without holding its slot, and `run.request` goes on the bus. A module that can reach the owner (a
chat) shows it and answers:

```ts
ctx.events.on('run.request', async ({ request }) => {
  // request.id, request.message, request.questions[{ id, question, options[{ value, label }], multiple }],
  // request.run.origin / .ref / .workspace: where it comes from
});
await ctx.owner.answer(requestId, [{ id: 'pick', values: ['b'], text: 'the cheaper one' }]);   // null: skip
const open = await ctx.owner.open();   // still unanswered, e.g. to show them again after a restart
```

With no listener the tool tells the agent that nobody can answer. A question unanswered after
`runs.ask_timeout_minutes` lets the agent go on with its own judgement. After a restart the question stays open; its
answer queues a new run that continues the interrupted harness session.

## An agent harness

The core runs every prompt through an agent harness and names none: a module provides one as its `harness`
member, an object implementing `AgentHarness` from `@duckpage/famulus`.

| method | what it does |
|---|---|
| `id` | the harness's name; `ai.provider` picks it when several are loaded, otherwise the only one is used |
| `initialize(ctx)` | once, before the first session: `ctx.ai` (model server, model, key and the model details `openai_*`), `ctx.settings` (the harness's own config section, named after its id, e.g. `pi:`), `ctx.systemPrompt`, `ctx.dataDir` for its own state |
| `openSession({ cwd, tools, resume })` | a session working in `cwd`, with the core's `tools` (name, description, JSON schema of the arguments, `execute(args, signal)` returning text) next to the harness's own; `resume` continues the session whose `resumeRef` it is, also after a restart. `prompt(text, attachments)` resolves with the final answer; `subscribe()` streams its events (`text` deltas, whole assistant `message`s, `tool_start`, `tool_end`, `end`, `error`); `abort()`, `dispose()` |
| `testConnection()`, `listModels()` | for `famulus check` and the status |

Tasks keep calling `ctx.ai.analyze(prompt, { cwd })`: each call is one [run](#runs), a new session of the harness. Without a harness the
agent starts, logs that none is installed, and every prompt fails with the same message.
[`@duckpage/famulus-pi`](https://github.com/duckpage/famulus-pi) is the reference implementation.

## Cloud consultations

The core exports `CONSULT`, the [cloud consult](cloud-consult.md) service. A module can observe every
consultation and pause them:

```ts
import { CONSULT } from '@duckpage/famulus';

const stop = CONSULT.onConsult((event) => {
  // event.source: 'tool' | 'escalation'; event.question; event.result.status, .reasons, .answer
});
CONSULT.paused = true;   // consultations are refused until set back to false
```

`@duckpage/famulus-chat` uses it to copy consultations into the chat and to let the owner write `stop` and `start`.

## Questions from a PI Web session

Until PI Web leaves the core (#19), an agent session started with `PiWebProjectClient` can stop to ask: PI Web's `ask_user` tool (questions, with options or free text) or
`request_human_intervention` (one free-text request). The core finds the question when the run ends, hands it to the
handler a module registered, waits for the answers, sends them to the same session and waits for it to finish. Every
session started with `PiWebProjectClient` gets this, whatever started it (an email, a chat message, a task).

```ts
import { OWNER_QUESTIONS } from '@duckpage/famulus';

const remove = OWNER_QUESTIONS.setHandler(async (ask, signal) => {
  // ask.kind: 'ask' | 'intervention'; ask.message: the agent's text before asking; ask.questions[]
  // resolve with [{ id, values: [option values], otherText }], or null to skip
});
```

While the session waits for the owner the model lock is released, so other sessions can run. A question unanswered
after `piweb.ask_timeout_ms` (default one hour) is skipped and the agent goes on with its own judgement. Without a
handler nothing changes: the session ends with its question. `ask_user` is off in the image unless a module turns it
on with `PI_WEB_ASK_USER=true` from `sessionEnv()`; `@duckpage/famulus-chat` does, and answers in the chat.

`converse({ cwd, text, sessionId })` continues an existing session instead of starting one, for conversations.

## A module of its own

A module meant for other projects lives in its own repository, like
[`famulus-chat`](https://github.com/duckpage/famulus-chat), with a README and a `docs/` folder. A module only for
one agent stays in the project's `modules/` folder ([Projects](projects.md)).
