# Agent instructions

This file is the operating guide for every agent (and person) working on this repository.
Read it before you start.

**Everything in this repository is in English**: code, comments, documentation, commit messages,
issues and pull requests. Engineering notes (architecture, plans, ADRs) are not kept here; the repo
holds what is needed to build, run and contribute.

## Workflow: issue → branch → PR

Never work directly on `main`:

1. **Open an issue** with the goal, what you change and how you verify it.
2. **Create a branch** named `type/short-description` (e.g. `feat/webhook-triggers`,
   `fix/imap-reconnect`, `docs/pack-example`). Types: `feat`, `fix`, `perf`, `refactor`, `docs`,
   `chore`, `test`.
3. **One branch = one topic.**
4. **Verify** (build and checks below) *before* considering the work done.
5. **Then** commit, push the branch and open the pull request against `main`. Merging is the owner's
   call: never merge a pull request yourself, never push to `main`.

### Pull requests

- **Start the description with `Closes #NN`** on its own line (`Fixes`/`Resolves` work too). Only
  these English keywords close the issue on merge.
- **Never close the issue by hand**: the merge does it.
- **One pull request = one topic = one issue.** For partial work, describe the part done without a
  closing keyword and leave a comment on the issue with what is left.

### Labels

One label for **where**, one (optional) for **how it ends**; never more than three, never none.

| label | where |
|---|---|
| `agent` | the agent loop, the module contract and loader, tasks, queue and locks, the CLI |
| `modules` | the catalog of official modules, and what a module needs from the core |
| `piweb` | PI Web projects and sessions, the Pi profile, the branding plugin |
| `skills` | bundled skills and the skill mechanism |
| `webui` | the Web UI |
| `local-ai` | the engine connection, Malleus integration, outbound connections |
| `deploy` | the image, quadlet, compose |
| `chore` | maintenance, dependencies, the build |
| `documentation` | README, `docs/`, AGENTS.md, CONTRIBUTING.md |

| label | meaning |
|---|---|
| `done` | closed because it is in production, not just merged |
| `experiment` | an investigation whose result is history, not a plan |

GitHub's defaults (`bug`, `enhancement`, `question`, …) go **on top of** an area label.

## Commits

- **Commit on your topic branch — do not ask for permission.** Push only that branch.
- **Never add the agent as a co-author or change the authorship**: keep the identity configured
  locally, with no agent, model or tool attribution.
- **Every commit is signed off** (`git commit -s`): contributions enter under Apache-2.0 with the
  [DCO](DCO) 1.1. No CLA.
- Messages in English, imperative, saying **why**, not only what.

## Repository layout

```
test/            tests, run against the built dist/ (npm test)
src/             TypeScript sources: agent core, module loader, CLI, Web UI
src/setup/       scripts the container runs at start (Pi profile, branding)
tools/           CLI tools the agent runs (PDF, OCR, Word, Excel); modules add theirs at start
skills/          bundled skills (Agent Skills format)
piweb-plugins/   PI Web plugins shipped in the image
config/          config.example.yaml
deploy/          Containerfile, entrypoint, quadlet, compose
docs/            the documentation, one page per topic
```

Every integration is a **module**, each in its own repository (the official ones: `duckpage/famulus-email`,
`famulus-odoo`, `famulus-chat`). The core knows no domain: if a change needs the core to know
about one, it belongs in a module or in a generic extension point.

`src/` holds **only source files** (and the Web UI views and assets): no notes, no data.

## Code style

- **Comments are short**: one line saying *why*, not paragraphs. If it takes a paragraph, it goes in
  the issue or the pull request.
- No secrets, hosts or customer names in the code, the examples or the tests.

## Documentation

- **The README is the landing page and the install**: what Famulus is in a few lines, the install with npm, a
  table of the docs, the license. Nothing else: every detail goes in `docs/`.
- **`docs/`** holds the documentation, one page per topic, linked from the README's table. A change that changes
  behaviour updates its page in the same pull request.
- The other `.md` files: `CONTRIBUTING.md` and this file. `LICENSE`, `NOTICE`, `THIRD-PARTY-NOTICES.md`,
  `TRADEMARKS.md`, `DCO` are not documentation and stay by nature. Notes, plans and ADRs do not go in the repo.
- Each module has its own README and `docs/` in its repository.
- What must not be lost — a decision, a measurement, a failure — goes into the **issue** that
  motivated it.

## Build and checks

- `npm ci && npm run build` must pass (TypeScript strict), and `npm test`: a change in behaviour comes with its
  test in `test/` (Node's test runner, against the built `dist/`). CI runs both, and the smoke test, on every pull
  request.
- Smoke test: `node dist/index.js run -c config/config.example.yaml` starts and `/health` answers 200.
- A change to `src/db/schema.ts` comes with its migration in the same pull request: `npm run db:generate <name>`
  writes it into `drizzle/`. A migration that was released is never edited; the next change is a new one.
- Image: `podman build --format docker -f deploy/Containerfile -t famulus .`
  (`--format docker` keeps the `HEALTHCHECK`).
- Changes to the module contract or the Pi profile are tested end to end against a real model server, with the
  official modules loaded, and with test data, never a customer's.

## Local by design

- The image opens **no outbound connection** that the user did not configure. A new dependency or
  feature that phones home (telemetry, update checks, downloads at runtime, CDN assets) is a bug:
  bundle it in the image or turn it off, and list what is left in [docs/network.md](docs/network.md).
- Versions of Pi, PI Web and the tool libraries are **pinned** in `deploy/Containerfile`; bump them
  in a dedicated pull request.
- Third-party components redistributed in the image are listed in
  [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
