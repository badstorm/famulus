# Configuration

The configuration is one YAML file: in the container `/data/config/config.yaml`, seeded on the first start from
the project's `config/config.yaml` (or from [config/config.example.yaml](../config/config.example.yaml), which
documents every key of the core). The CLI and the [client API](api.md) edit it one section at a time, validated against the section's schema
(`GET /api/v1/config/schema`); restart after a change.

| section | what it sets |
|---|---|
| `ai` | the agent harness (`provider`, when there are several), the model server and the model (`engine` malleus or openai, `openai_base_url`, `openai_model_id`, and optionally `openai_context_window`, `openai_supports_images`, `openai_max_tokens`, `openai_reasoning`, ...). The harness provider id (`malleus` or `openai`) and the model reference (`<provider>/<model id>`) are derived automatically, the system prompt, the language; `ai.cloud` for [cloud consult](cloud-consult.md) |
| `identity` | who the agent is and for whom it works: `name` (default Famulus), `owner`, `owner_email`. The agent writes and signs as `name`, on the owner's behalf, never as the person it answers. |
| the harness's id (`pi`) | the harness's own settings, e.g. the timeouts of [`@duckpage/famulus-pi`](https://github.com/duckpage/famulus-pi/blob/main/docs/usage.md#settings) |
| `processing` | the poll interval of the agent loop (`POLL_INTERVAL_SECONDS`) |
| `runs` | [runs](modules.md#runs): `max_parallel` (1), `idle_timeout_minutes` (90, 0 = never), `ask_timeout_minutes` (60, 0 = no limit), `approval_timeout_minutes` (0: an [approval](modules.md#approvals) waits until answered); [memory](modules.md#memory): `conversation_summaries` (true), `search_all_workspaces` (false) |
| `workspaces_dir` | where the workspaces' folders go (default `/data/workspaces`) |
| `log` | the log level |
| any other | a module's section (`mail`, `chat`, ...): see the module's documentation |

## Environment variables

| Variable | What it does |
|---|---|
| `OPENAI_API_KEY` | key for the model server, when it asks for one |
| `CLOUD_API_KEY` | key for the cloud consult model (`ai.cloud`), instead of writing it in the config |
| `DATA_DIR` | the data directory (`/data` in the image): config, the database `famulus.db`, the owner's password (`owner/password.json`) |
| `FAMULUS_PROJECT_DIR` | the project whose `package.json` lists the modules (`/app/project` in a project image) |
| `SKILLS_DIR`, `TOOLS_DIR` | the owner's skills (editable through the API), the agent's tools |
| `AGENT_MODULES_DIR` | a directory scanned for modules written before packages |

Modules read their own variables (e.g. `MAIL_PASSWORD`): see each module's documentation.

## Database

Each agent has its own database: one SQLite file, `/data/famulus.db`, with the workspaces, runs and owner requests,
the consultations and the tables of the modules. Nothing to install or configure; agents do not share a database, they
talk to each other through [famulus-link](https://github.com/duckpage/famulus-link).

The tables are created and changed by versioned migrations ([Drizzle](https://orm.drizzle.team)), applied at start:
the core's from `drizzle/` in the package, each module's from its own folder (see [Writing a module](modules.md)).

Back up `/data` with the agent stopped. While it runs, copy the database with SQLite's own backup, from the host
(`sqlite3 data/famulus.db ".backup backup/famulus.db"`): a plain copy of the file alone can miss the writes still in
`famulus.db-wal`.

A Famulus 0.1 database (PGlite, in `/data/db`) is not read: the agent starts with an empty queue and leaves that
folder as it is.
