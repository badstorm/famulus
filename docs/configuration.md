# Configuration

The configuration is one YAML file: in the container `/data/config/config.yaml`, seeded on the first start from
the project's `config/config.yaml` (or from [config/config.example.yaml](../config/config.example.yaml), which
documents every key of the core). The Web UI edits it at `/config`; restart after a change.

| section | what it sets |
|---|---|
| `ai` | the agent harness (`provider`, when there are several), the model server (`openai_base_url`, `openai_model_id`, ...), the system prompt, the language; `ai.cloud` for [cloud consult](cloud-consult.md) |
| `processing` | the poll interval and the [database](#database) (state, queue, Web UI users) |
| `webui` | the Web UI, and its home page (PI Web) |
| `piweb` | PI Web: projects root, session timeouts, how long a question waits for the owner, the agent's shell timeout |
| `log` | the log level |
| any other | a module's section (`mail`, `chat`, ...): see the module's documentation |

## Environment variables

| Variable | What it does |
|---|---|
| `WEBUI_SESSION_SECRET` | secret for the session cookies; if unset, a random one is created once in `/data/webui/session_secret` |
| `OPENAI_API_KEY` | key for the model server, when it asks for one |
| `CLOUD_API_KEY` | key for the cloud consult model (`ai.cloud`), instead of writing it in the config |
| `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD` | an external PostgreSQL (`DB_HOST` enables the override) |
| `DATA_DIR` | the data directory (`/data` in the image); the embedded database lives in its `db/` |
| `FAMULUS_PROJECT_DIR` | the project whose `package.json` lists the modules (`/app/project` in a project image) |
| `SKILLS_DIR`, `TOOLS_DIR`, `BRANDING_PATH` | the user's skills (editable from the Web UI), the agent's tools, the branding file |
| `AGENT_MODULES_DIR`, `AGENT_TASKS_DIR`, `AGENT_VIEWS_DIR` | directories scanned for modules, tasks and views written before packages |

Modules read their own variables (e.g. `MAIL_PASSWORD`): see each module's documentation.

## Database

The task queue, the activity log and the Web UI users live in a PostgreSQL database. Two ways to have it:

- **Embedded** (default): leave `processing.db_host` empty. The agent runs [PGlite](https://github.com/electric-sql/pglite),
  PostgreSQL compiled to WebAssembly, inside its own process, with the data in `/data/db`. No server to install.
  One process at a time can open it: a second one on the same `/data` logs that the database is in use and runs
  without the queue.
- **External**: set `processing.db_host` (or `DB_HOST`) to a PostgreSQL server. Use it when several agents share one
  server, as in [deploy/compose.yaml](../deploy/compose.yaml), or for a server you already back up and monitor.

Both speak the same SQL, so modules work the same on either. Moving from one to the other does not copy the data:
the agent starts with an empty queue and the default Web UI password.

Back up the embedded database by stopping the agent and copying `/data/db`.

The tables are created and changed by versioned migrations ([Drizzle](https://orm.drizzle.team)), applied at start:
the core's from `drizzle/` in the package, each module's from its own folder (see [Writing a module](modules.md)).
A database from Famulus 0.1, made before migrations existed, is not upgraded: its tables move to the schema
`legacy_v01`, untouched, and the agent starts with an empty queue.
