# Network

The core opens only the connections you configure: the model server and, if you set one, an external PostgreSQL.
The embedded database (PGlite) runs inside the agent's process and opens none. Each module adds its own and
nothing else, and its documentation lists them. The image sets
`PI_OFFLINE=1`, `PI_TELEMETRY=0`, `PI_WEB_SKIP_VERSION_CHECK=1` and `HOSTEXEC_MODE=disabled`, ships `rg`, `fd` and
the OCR language data, and turns off pi's install telemetry in its profile. Modules are installed when the image
is built, never at runtime. A cloud model is possible — it is then the one connection that leaves your network,
and that is your choice to make.

**Cloud consult** (`ai.cloud`, off by default) is the one exception the core can open: the local model asks a cloud
model how to reason about a problem, and what leaves is a single generic question, never the data. How it is
checked is in [Cloud consult](cloud-consult.md).

| connection | opened by | when |
|---|---|---|
| model server | core | always (`ai.openai_base_url`) |
| PostgreSQL | core | only with `processing.db_host` |
| cloud model | core | only with `ai.cloud.model_id` |
| what a module needs | the module | only with its config section; see the module's documentation |
