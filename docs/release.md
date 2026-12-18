# Release

A GitHub release publishes the core: the workflow [.github/workflows/release.yml](../.github/workflows/release.yml)
runs when a release is **published**, and

1. takes the version from the tag (`v0.2.0` → `0.2.0`; `v0.2.0-rc.1` for a pre-release) and writes it into
   `package.json` for the build: nothing has to change on `main` before a release;
2. builds, tests and publishes **`@duckpage/famulus`** to npm, with provenance (retried if the provenance log fails);
3. builds and pushes the image **`ghcr.io/duckpage/famulus:<version>`**, and `:latest`.

A release marked *pre-release* publishes to the npm tag `next` and does not move `:latest`.

## Releasing

On GitHub, *Releases → Draft a new release*: a new tag `v0.2.0` on `main`, the title `v0.2.0`, the notes, *Publish
release*. The version in `package.json` on `main` is not used by the release and does not need to follow it.

The modules are released from their own repositories the same way. A module built against a new core waits until
that core is served by npm: a few minutes after its release.

## Versions

- A **minor** release (`0.4.0`, `0.5.0`) brings real new features. The core and every official module are released
  at it together, the core first. `famulus init` writes the official modules at the core's minor version (core
  `0.4.3` → `^0.4.0`), so each of them must exist at that minor.
- **Patches** (`0.4.x`) are released per package, when that package changes: a core patch does not need a release
  of the modules, nor the other way round.

## One-time setup

- **npm**: create the organization `duckpage` on npmjs.com, which owns the `@duckpage` scope (`@duckpage/famulus`
  and the modules `@duckpage/famulus-<name>`). Create a *granular access token* with read and write permission on
  that scope's packages, allowed to publish without 2FA, and store it as the secret `NPM_TOKEN` in each repository
  (*Settings > Secrets and variables > Actions*). Granular tokens expire: renew the secret before. After the first
  publish, each package can switch to *trusted publishing* from this workflow (*package settings on npmjs.com*), and
  the token is no longer needed.
- **Image**: nothing to configure, the workflow pushes with the repository's `GITHUB_TOKEN`. After the first push,
  make the package public (*Packages > famulus > Package settings > Change visibility*) and link it to the
  repository, so `podman pull ghcr.io/duckpage/famulus` works without a login.
- **Provenance** needs the repository to be public when the workflow runs, and `repository.url` in `package.json`
  to point to it (it does).
