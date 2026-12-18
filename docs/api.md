# Client API

The app, the CLI and later device nodes work with a Famulus agent through one API: JSON over HTTP under `/api/v1`,
on the agent's server (port 3000 in the image), next to `/health` and the webhooks of the modules. Every route is in
[openapi.yaml](openapi.yaml); a test checks that the file lists exactly the routes the server has.

## Tokens

Every route needs a device token, `Authorization: Bearer <token>`. Only the token's hash is stored, with the
device's name and its last use. To get one:

- for the owner's password: `POST /api/v1/auth/token` with `{ "password": "...", "device": "Marco phone" }`. While the
  password is still the default one (`admin`), no token is given out: set it first with `famulus owner password`
  (in the container: `podman exec -it <name> famulus owner password`). Ten wrong passwords in 15 minutes from one
  address are refused for a while.
- on the agent's machine, `famulus token create <device>` creates one directly in the database; the CLI makes its
  own there too ([The CLI](cli.md)).

`GET /api/v1/tokens` lists them; `DELETE /api/v1/tokens/<id>` revokes one, and its requests are refused from then on.
`PUT /api/v1/owner/password` with `{ "current_password": "…", "new_password": "…" }` changes the password (at least 12 characters).

```sh
TOKEN=$(curl -s -X POST localhost:3000/api/v1/auth/token -H 'content-type: application/json' \
  -d '{"password":"…","device":"laptop"}' | jq -r .token)
curl -s localhost:3000/api/v1/status -H "Authorization: Bearer $TOKEN"
```

## What it serves

| | |
|---|---|
| `GET /status` | version, harness and model, modules with their health, runs by status, open questions |
| `GET /runs/search?q=` | the core's full-text search over finished runs, as summary rows (`workspace`, `limit`) |
| `GET /runs`, `GET /runs/<id>`, `GET /runs/<id>/events` | the [runs](modules.md#runs), newest first, and what happened in one; `?view=summary` gives one light row per run (the start of request and answer, open requests, the latest decision, how many files it wrote, a readable origin), `?origin=` takes several, comma-separated |
| `POST /runs`, `POST /runs/<id>/cancel` | work for the agent (`{ "workspace": "api:notes", "prompt": "…" }`), and stopping it. `attachments: [{ name, mimeType, data }]` (base64, 20 MB at most) are saved in `request-<time>/attachments/`, named in the prompt, and images reach the agent as images |
| `POST /runs/<id>/follow-up` | the owner writes about a finished run (`{ "prompt": "make it more formal" }`): a child run continues it with its context, and its module delivers the new result (an email's reply is asked for approval again); the run's open requests are cancelled. `GET /runs/<id>` lists its `children`. It takes `attachments` like `POST /runs`, saved in `follow-up-<time>/attachments/` |
| `GET /workspaces`, `GET /workspaces/<id>` | the workspaces; one with its `history.md`, `NOTES.md` and conversations |
| `GET /runs/<id>` → `written`, `GET /files/recent` | the files a run wrote (modified in its workspace between its creation and its end; not hidden ones, not the workspace's memory); the files the latest runs wrote, newest first |
| `GET /workspaces/<id>/files?path=`, `GET /workspaces/<id>/files/<path>` | a folder of a workspace; downloading one file. Nothing outside the workspace (also through a symlink), nothing hidden |
| `GET /requests`, `POST /requests/<id>/answer` | the agent's questions, and answering them like the chat does |
| `GET /notifications`, `POST /notifications/<id>/read`, `POST /notifications/read-all` | the owner's updates from modules and the agent (`notify_owner`), newest first, with the unread count; marking them read |
| `GET /events` | live events (server-sent events) |
| `GET /model` | the model server and model; with Malleus, whether the model is loaded and what it can do |
| `GET /modules`, `POST /modules/<name>/actions/<action>` | the modules with their health, config section and [actions](modules.md#config-and-actions); running an action |
| `GET /config`, `GET /config/schema` | the configuration, secrets masked; the JSON Schema of every section |
| `PUT /config/<section>`, `POST /restart` | writing one section, validated against its schema (`{ "value": … }`); restarting to apply it |
| `GET /skills`, `GET/PUT/DELETE /skills/<name>` | the owner's skills |
| `GET /consultations`, `GET /logs` | cloud consultations, the last lines of the log |

## Live events

`GET /api/v1/events` is a stream of server-sent events: `run.queued`, `run.started`, `run.text` (the agent's text as it
writes), `run.tool`, `run.request` (a question for the owner), `run.finished`, `request.answered`, `notification` (an
update for the owner). `run.queued`, `run.started`
and `run.finished` carry the run and its `summary`, the same row as `GET /runs?view=summary`, so a list updates without
another call. A comment every
25 seconds keeps the connection open through proxies. A browser's `EventSource`, which cannot set headers, passes the
token as `?access_token=`.

```sh
curl -N localhost:3000/api/v1/events -H "Authorization: Bearer $TOKEN"
```

## Exposing it

The API works the same on a private network and behind a TLS proxy on the Internet: the deployment decides. On the
Internet, put it behind HTTPS only; tokens travel in a header on every request.
