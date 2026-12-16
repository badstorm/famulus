# Configuration

The configuration is one YAML file: in the container `/data/config/config.yaml`, seeded on the first start from
the project's `config/config.yaml` (or from [config/config.example.yaml](../config/config.example.yaml), which
documents every key of the core). The Web UI edits it at `/config`; restart after a change.

| section | what it sets |
|---|---|
| `ai` | the model server (`openai_base_url`, `openai_model_id`, ...), the system prompt, the language; `ai.cloud` for [cloud consult](cloud-consult.md) |
| `processing` | the poll interval and PostgreSQL (state, queue, Web UI users) |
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
| `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD` | PostgreSQL (`DB_HOST` enables the override) |
| `FAMULUS_PROJECT_DIR` | the project whose `package.json` lists the modules (`/app/project` in a project image) |
| `SKILLS_DIR`, `TOOLS_DIR`, `BRANDING_PATH` | the user's skills (editable from the Web UI), the agent's tools, the branding file |
| `AGENT_MODULES_DIR`, `AGENT_TASKS_DIR`, `AGENT_VIEWS_DIR` | directories scanned for modules, tasks and views written before packages |

Modules read their own variables (e.g. `MAIL_PASSWORD`): see each module's documentation.
