# Projects

A project is your agent: a small repository that lists its modules and adds what is yours. The CLI creates and
grows it:

| command | what it does |
|---|---|
| `famulus init <dir> -m email,odoo,chat` | a new project, with the pi agent harness first (`--harness <package or none>` for another; `--core-from`, `--modules-from`: pack local checkouts into `vendor/`) |
| `famulus new module <name>` | a TypeScript module in `modules/<name>`, listed in `famulus.modules` |
| `famulus new skill <name>` | `skills/<name>/SKILL.md` ([Agent Skills](https://agentskills.io)) |
| `famulus add <package or path>` | installs a module and lists it |
| `famulus build` | compiles the project's modules |
| `famulus run -c config/config.yaml` | the agent and the Web UI (`famulus webui` for the Web UI alone) |

```
package.json         famulus.modules: ["@duckpage/famulus-email", "@duckpage/famulus-odoo", "./modules/orders"]
config/config.yaml   seeded into /data/config on the container's first start
modules/<name>/      your modules
skills/              skills for the agent; with the modules' skills, copied into every agent project
views/, static/      Web UI templates and assets; branding.yaml: name, logo, colours
Containerfile        FROM the core image, adds the project in /app/project
```

How to build and run a project is in [Install](install.md); how to write the modules in [Writing a module](modules.md).
