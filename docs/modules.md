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
the task needs (an email UID, a record id) goes in its payload.

## An agent harness

The core runs every prompt through an agent harness and names none: a module provides one as its `harness`
member, an object implementing `AgentHarness` from `@duckpage/famulus`.

| method | what it does |
|---|---|
| `id` | the harness's name; `ai.provider` picks it when several are loaded, otherwise the only one is used |
| `initialize(ctx)` | once, before the first session: `ctx.ai` (model server, model, key and the model details `openai_*`), `ctx.settings` (the harness's own config section, named after its id, e.g. `pi:`), `ctx.systemPrompt`, `ctx.dataDir` for its own state |
| `openSession({ cwd, tools, resume })` | a session working in `cwd`, with the core's `tools` (name, description, JSON schema of the arguments, `execute(args, signal)` returning text) next to the harness's own; `resume` continues the session whose `resumeRef` it is, also after a restart. `prompt(text, attachments)` resolves with the final answer; `subscribe()` streams its events (`text` deltas, whole assistant `message`s, `tool_start`, `tool_end`, `end`, `error`); `abort()`, `dispose()` |
| `testConnection()`, `listModels()` | for `famulus check` and the status |

Tasks keep calling `ctx.ai.analyze(prompt, { cwd })`: each call is one session of the harness. Without a harness the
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

## Questions from a session

An agent session can stop to ask: PI Web's `ask_user` tool (questions, with options or free text) or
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
