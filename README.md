# Famulus

![Famulus, forged to serve local AI](https://raw.githubusercontent.com/duckpage/duckpage-brand/refs/heads/main/brands/famulus/logo/svg/cover/cover-dark.svg)

<div align="center">

[📦 npm](https://www.npmjs.com/package/@duckpage/famulus) / [🔨 Malleus](https://github.com/duckpage/malleus) / [🌐 duckpage.dev](https://www.duckpage.dev)

</div>

**Local AI agents, built for Malleus. Your data stays yours.**

Famulus is DuckPage's open-source framework for AI agents that work on your own machines: it takes the work as it
arrives — an email, a webhook, a message — and hands it to an agent with a real workspace, while a person can
watch every run. [Malleus](https://github.com/duckpage/malleus) runs the model on your hardware, Famulus puts it to
work.

## Install

Requirements: Node 22, Podman (or Docker) and an OpenAI-compatible model server — Malleus by default.

```sh
npx @duckpage/famulus init my-agent -m email,odoo,chat
cd my-agent
npm run build && npm run image
mkdir -p data projects
podman run -d --name my-agent -p 127.0.0.1:3000:3000 \
  -v ./data:/data:Z,U -v ./projects:/projects:Z,U my-agent
```

Set the model server and the modules in `data/config/config.yaml`, restart, then set the owner's password with
`podman exec -it my-agent famulus owner password`: the Famulus app and the CLI use the [client API](docs/api.md)
on port 3000 with a token given for it.

To build the core and the modules yourself, see [from source](docs/install.md#from-source).

## Documentation

| | |
|---|---|
| [Overview](docs/overview.md) | why it exists, how it works, the modules |
| [Install](docs/install.md) | npm, from source, first start, several agents, systemd |
| [Malleus](docs/malleus.md) | using it with Malleus or another OpenAI-compatible server |
| [Projects](docs/projects.md) | your agent as a project, and the `famulus` CLI |
| [Client API](docs/api.md) | the HTTP API of the app and the CLI: tokens, runs, questions, live events |
| [Writing a module](docs/modules.md) | the module contract, config schema and actions, hooks, runs |
| [Configuration](docs/configuration.md) | the config sections and the environment variables |
| [Network](docs/network.md) | every connection the image can open |
| [Cloud consult](docs/cloud-consult.md) | asking a cloud model how to reason, without sending data |
| [Release](docs/release.md) | publishing the npm package and the image |

Modules: [famulus-email](https://github.com/duckpage/famulus-email),
[famulus-odoo](https://github.com/duckpage/famulus-odoo), [famulus-chat](https://github.com/duckpage/famulus-chat).
Contributions follow [CONTRIBUTING.md](CONTRIBUTING.md): an issue, a branch, a pull request.

## License

**Apache License 2.0** ([LICENSE](LICENSE)), with the [NOTICE](NOTICE) and the
[third-party notices](THIRD-PARTY-NOTICES.md). The name and the logo are not licensed with the code
([TRADEMARKS.md](TRADEMARKS.md)). The software is provided **"as is"**, without warranty of any kind — see sections 7 and 8 of the
[license](LICENSE).
