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
| `famulus run -c config/config.yaml` | the agent and its server: the [client API](api.md) and the modules' webhooks |

```
package.json         famulus.modules: ["@duckpage/famulus-email", "@duckpage/famulus-odoo", "./modules/orders"]
config/config.yaml   seeded into /data/config on the container's first start
modules/<name>/      your modules
skills/              skills for the agent; with the modules' skills, copied into every agent project
Containerfile        FROM the core image, adds the project in /app/project
```

The commands for a running agent (status, config, runs, questions) are in [The CLI](cli.md).

How to build and run a project is in [Install](install.md); how to write the modules in [Writing a module](modules.md).
