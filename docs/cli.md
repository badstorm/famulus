# The CLI

`famulus` installs, configures, watches and drives an agent with no other interface. Besides the project commands
([Projects](projects.md)) and `famulus run`, its commands talk to a running agent through the
[client API](api.md). Config, skills and tokens also work on the data directory when the agent is down.

## Connecting

The CLI uses the first of these it finds:

1. `FAMULUS_URL` and `FAMULUS_TOKEN` in the environment.
2. The token saved by `famulus login`. Use it from another machine:
   `famulus login --url http://agent:3000` asks for the owner's password and saves a device token in
   `~/.config/famulus/client.json` (mode 600). `famulus logout` revokes the token and forgets it.
3. On the agent's machine, or in its container, the CLI makes a token of its own (`cli@<host>`), keeps it in
   `DATA_DIR/owner/cli-token`, and talks to `http://127.0.0.1:3000` (`FAMULUS_PORT` changes the port). So this
   works with no login:

   ```sh
   podman exec -it my-agent famulus status
   ```

First, set the owner's password: `famulus owner password`. Typed twice, or the first line of stdin in a script.

## Commands

Every listing also takes `--json`.

| command | what it does |
|---|---|
| `status` | the instance (name, owner, id), version, harness and model, modules and their health, runs by status, open questions, cloud consult |
| `config show [section]` | the config, secrets masked |
| `config get <section.key>`, `config set <section.key> [value]` | one value. A value is read as its schema wants it (`993` → number). A secret given no value is asked without echo, or read from stdin. |
| `config edit <section>` | the section in `$EDITOR`, with what each key means as comments. It is saved when valid, otherwise the editor reopens with the errors. Secrets show as `***`: leave them as they are to keep them. |
| `config schema [section]` | the sections; with a name, its keys with types, defaults and secrets |
| `restart` | restarts the agent, to apply the config |
| `modules`, `module action <module> <action> [--input json]` | the modules with their health, config section and actions; runs one (`famulus module action imap check`) |
| `runs [--status --origin --workspace -n]` | the runs, newest first (`runs --status queued` is the queue) |
| `runs show <id>`, `runs events <id>` | one run's request and answer; what happened in it |
| `runs send <workspace> <prompt> [--wait]` | work for the agent in a workspace (`api:notes`). With `--wait`, the CLI follows the run and prints the answer. |
| `runs watch [id]`, `runs cancel <id>` | follows the agent live: its text, tool calls, questions, the end; stops a run |
| `requests [--all]`, `requests answer <id> [--skip]` | the agent's questions and the modules' [approvals](modules.md#approvals). Answering asks each one: options by number (an approval: 1 approve, 2 reject), or free text. `--answers <json>` is for scripts. |
| `workspaces`, `workspaces show <id>` | the workspaces; one with its conversations, `history.md` and `NOTES.md` |
| `skills`, `skills show/add/edit/rm <name>` | the owner's skills; `add` and `edit` open `$EDITOR` |
| `owner password` | sets the owner's password |
| `token create <device>`, `token list`, `token revoke <id>` | device tokens, in the agent's database (on its machine) |
| `logs [-n 100] [-f]`, `consultations` | the last lines of the log (`-f` follows it); the cloud consultations |

`-c <file>` on the `config` commands works on that file instead of the running agent. When the agent does not
answer, `config` and `skills` work on `DATA_DIR/config/config.yaml` and `SKILLS_DIR` by themselves and say so.

## From the Web UI of 0.2

| page | now |
|---|---|
| login, password change | `famulus owner password`; `famulus login` from another machine |
| status bar | `famulus status` (Malleus' model: `GET /api/v1/model`) |
| logs | `famulus logs -f` |
| configuration tabs (AI, processing, modules) | `famulus config edit <section>`, `config set`, `config schema` |
| a module's tab and its buttons (chat test message) | `famulus config edit chat`, `famulus module action chat test` |
| skills | `famulus skills`, `skills add/edit/rm` |
| cloud consultations | `famulus consultations` |
| knowledge base | gone with the `kb` module |
| PI Web sessions | `famulus runs`, `runs watch`, `runs send`, `requests answer` |
