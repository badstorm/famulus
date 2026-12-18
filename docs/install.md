# Install

Requirements: Node 22, Podman (or Docker) and an OpenAI-compatible model server reachable from the container —
[Malleus](https://github.com/duckpage/malleus) by default.

## With npm

```sh
npx @duckpage/famulus init my-agent -m email,odoo,chat
cd my-agent
npm run build && npm run image
mkdir -p data projects
podman run -d --name my-agent -p 127.0.0.1:3000:3000 \
  -v ./data:/data:Z,U -v ./projects:/projects:Z,U my-agent
```

`npm run image` builds the project's image `FROM` the core image, `ghcr.io/duckpage/famulus` at the version of
the core the project was created with (`FAMULUS_IMAGE` in the project's `Containerfile`).

## From source

```sh
# the core image
git clone https://github.com/duckpage/famulus && cd famulus
npm ci && npm run build
podman build --format docker -f deploy/Containerfile -t famulus .

# the modules, next to the core
for m in email odoo chat; do
  git clone https://github.com/duckpage/famulus-$m ../famulus-$m
  (cd ../famulus-$m && npm install --no-save ../famulus && npm run build)
done

# a project: your agent, with the core and the modules packed into vendor/
node dist/index.js init ../my-agent -m email,odoo,chat --core-from . --modules-from ..
cd ../my-agent
npm run build && npm run image -- --build-arg FAMULUS_IMAGE=localhost/famulus
mkdir -p data projects
podman run -d --name my-agent -p 127.0.0.1:3000:3000 \
  -v ./data:/data:Z,U -v ./projects:/projects:Z,U my-agent
```

`FAMULUS_IMAGE` makes the project's image start from the core image you just built; without it, it starts from
the published `ghcr.io/duckpage/famulus` at the core's version.

`--modules-from` is the directory that holds the module checkouts: a folder per module named after its repository
(`famulus-email`) or its short name (`email`). `npm install --no-save ../famulus` builds the modules against your
core checkout instead of the core on npm.

## First start

On first start the container copies the project's `config/config.yaml` to `data/config/config.yaml`. Set the
model server and the modules' sections there or through the [client API](api.md) (`PUT /api/v1/config/<section>`), then restart. Every
setting is described in [Configuration](configuration.md). The queue and the activity go to the agent's SQLite
database, `data/famulus.db`: nothing to install ([Database](configuration.md#database)).

## Several agents, production

- **Several agents sharing one Malleus**: [deploy/compose.yaml](../deploy/compose.yaml).
- **Production (rootless Podman, systemd)**: [deploy/famulus@.container](../deploy/famulus@.container), one instance
  per agent — `systemctl --user start famulus@sales famulus@support`.
