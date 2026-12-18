# Using it with Malleus

The `ai` section starts on [Malleus](https://github.com/duckpage/malleus): `http://malleus:8090/v1`,
provider `malleus`, the model picked from its `/v1/models`. The status bar then shows the model as loaded, loading,
unloaded or failed, and a button reads the context window, vision and the reasoning switch from Malleus' `/models`
and `/props`. Two things to know:

- Malleus keeps **one model resident**: switching model costs 30–60 s, so let the agents of a host share one
  model.
- With `MALLEUS_SLOTS=1` (its default) requests are served one at a time, and Famulus never starts a session while
  another one is running. More slots let several agents decode together on the models that allow it.

Long prompts — email threads, attachments, records from your systems — are where an agent spends its time, and they are where
Malleus is fastest. For another server pick *Other OpenAI-compatible server* in the AI tab (`ai.engine: openai`).

When a task is beyond the local model, it can ask a cloud model how to reason about it, without sending any data:
see [Cloud consult](cloud-consult.md).
