# Writing a module

A module is a package whose `package.json` has a `famulus` field naming its entry and what it ships:

```json
"famulus": { "module": "dist/index.js", "skills": "skills", "tools": "tools", "migrations": "drizzle" }
```

The entry exports `MODULE` (or `MODULES`): instances of a class extending `BaseModule` from `@duckpage/famulus`, a
peer dependency that always resolves to the running core.

| member | what it is for |
|---|---|
| `name`, `description`, `requiredConfig`, `isAvailable(config)` | when the module is on (usually: its config section is present) |
| `harness` | the agent harness the module provides (`AgentHarness`, see below) |
| `dependsOn` | modules that must be loaded and set up first |
| `setup(config, ctx)`, `poll()`, `teardown()` | life cycle; `ctx` has the modules, the event bus, `runPipeline`, the database (`ctx.db`) and the [runs](#runs) (`ctx.runs`, `ctx.workspaces`, `ctx.conversations`, `ctx.owner`); `poll()` runs at every tick of the agent loop |
| `hooks` | handlers of named pipelines, e.g. `email.received`, with an optional priority |
| `sessionEnv(config)` | variables for the agent's sessions and tools, set in the agent's environment at start |
| `configSection` | the module's section of the config file, described with JSON Schema ([below](#config-and-actions)) |
| `actions` | what the owner can do with the module besides config ([below](#config-and-actions)) |
| `publicRoutes(app, ctx)` | webhooks on the agent's server, with no device token: check the caller yourself |
| `statusLabel`, `getHealthStatus()` | the module's health in `GET /api/v1/status` and `/modules` |

Skills go to every agent project and tools are linked into `/app/tools`. `famulus new module` starts one with all of
this in place.

## Config and actions

Famulus has no pages: the [client API](api.md), the CLI and the Famulus app are its interfaces. A module does not
ship screens, it describes what it needs and every client renders it.

```ts
configSection: ModuleConfigSection = {
  section: 'mail',                       // the top-level key of config.yaml
  title: 'Email',
  schema: {                              // JSON Schema, draft 2020-12
    type: 'object',
    required: ['host', 'user'],
    additionalProperties: false,
    properties: {
      host: { type: 'string', title: 'IMAP server' },
      port: { type: 'integer', title: 'Port', default: 993 },
      user: { type: 'string', title: 'User' },
      password: { type: 'string', title: 'Password', writeOnly: true },   // a secret
    },
  },
};

actions: Record<string, ModuleAction> = {
  check: {
    title: 'Check the mailbox',
    input: { type: 'object', properties: { folder: { type: 'string', default: 'INBOX' } } },
    run: async (input, { config }) => ({ messages: await countMessages(config, input.folder) }),
  },
};
```

- `GET /api/v1/config/schema` lists the core's sections and every loaded module's; `PUT /api/v1/config/<section>`
  validates the section against its schema and writes it to the file. It applies after a restart.
- Secrets carry `writeOnly: true`: they read as `***`, and `***` written back keeps the stored value. Titles,
  descriptions, `default`, `enum` and `examples` are what a client shows; `x-widget: textarea` asks for a long text.
- An action's `input` is validated before `run(input, { config, modules })`, where `config` is the module's section
  as in the file. The result goes back as JSON; a thrown error is shown to the owner.
  `POST /api/v1/modules/<name>/actions/<action>` runs it.
- A module that still declares `webui`, `navItems` or `configTabs`, from the Web UI of 0.2, is not loaded: the log
  names the new contract.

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

Work for the agent goes in [runs](#runs): there is no other queue.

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
| `runs.request({ workspace, conversation, prompt, attachments, origin, ref, continueSession, thinkingLevel, title, files, memory, requester, principal, answerFile })` | queues a run and returns its id; `continueSession` continues the conversation's harness session (a chat), otherwise each run is a new session (an email); `thinkingLevel` overrides `ai.openai_thinking_level` for this run's session (e.g. `off` for a translation); `title` (what arrived, in a few words) and `files` (its folder in the workspace) go in the [memory](#memory); `memory: false` leaves it out; `requester` is who asked (`owner`, `email:<address>`), `principal` on whose behalf (default `owner`); `answerFile` is the file where the agent writes its real answer (an email's reply): its text becomes the run's answer |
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

### Approvals

A module asks the owner before an action it cannot take back (sending an email, deleting, paying):

```ts
const decision = await ctx.owner.approve(run.id, {
  key: 'reply',                                   // names it in the run
  action: `Send the reply to ${email.fromAddr}`,  // one line
  detail: replyText,                              // what the owner needs to see
});
if (decision.approved) await send(); else note(decision.status, decision.note);
```

An approval is an owner request of kind `approval`: one question (`decision`) with the options `approve` and
`reject`, on the same events as the agent's questions, so the chat, `famulus requests answer` and the app answer it
with no changes. It waits until answered, or `runs.approval_timeout_minutes`. Skipped, expired and rejected are all
*not approved*. Asking again with the same key in the same run finds the same request, open or decided: after a
restart the finished run is delivered again, and the module's call finds the decision taken meanwhile. Every
decision is in the run's events (`approval`) and in the log. `onFinished` handlers run independently of each other,
so one waiting for an approval does not hold back the others.

## An agent harness

The core runs every prompt through an agent harness and names none: a module provides one as its `harness`
member, an object implementing `AgentHarness` from `@duckpage/famulus`.

| method | what it does |
|---|---|
| `id` | the harness's name; `ai.provider` picks it when several are loaded, otherwise the only one is used |
| `initialize(ctx)` | once, before the first session: `ctx.ai` (model server, model, key and the model details `openai_*`), `ctx.settings` (the harness's own config section, named after its id, e.g. `pi:`), `ctx.systemPrompt`, `ctx.dataDir` for its own state, `ctx.skillsDirs` (the modules' skills, then the owner's `SKILLS_DIR`) |
| `openSession({ cwd, tools, resume })` | a session working in `cwd`, with the core's `tools` (name, description, JSON schema of the arguments, `execute(args, signal)` returning text) next to the harness's own; `resume` continues the session whose `resumeRef` it is, also after a restart. `prompt(text, attachments)` resolves with the final answer; `subscribe()` streams its events (`text` deltas, whole assistant `message`s, `tool_start`, `tool_end`, `end`, `error`); `abort()`, `dispose()` |
| `testConnection()`, `listModels()` | for `famulus check` and the status |

A module that only needs an answer calls `ctx.ai.analyze(prompt, { cwd })`: each call is one [run](#runs), a new session of the harness. Without a harness the
agent starts, logs that none is installed, and every prompt fails with the same message.
[`@duckpage/famulus-pi`](https://github.com/duckpage/famulus-pi) is the reference implementation.

## Notifications to the owner

Modules send short updates with `ctx.notify(text, { runId? })`: they are saved (the latest of `GET /notifications`) and
emitted on the bus as `notification` (`{ notification }`), so the app and any module that forwards them (a chat, an
email) see them. `runId` ties the update to a run when it comes from one.

```ts
await ctx.notify(`Downloading ${title}: episode ${i}/${n}`);
```

The agent sends its own updates with the core tool `notify_owner` while it works; they are saved with the run's id.
Do not use notifications for questions or approvals: those are the owner's requests below.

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

## A module of its own

A module meant for other projects lives in its own repository, like
[`famulus-chat`](https://github.com/duckpage/famulus-chat), with a README and a `docs/` folder. A module only for
one agent stays in the project's `modules/` folder ([Projects](projects.md)).
