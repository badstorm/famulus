# Cloud consult

The local model (Malleus) does the work. When a problem is beyond it, it can ask a cloud model **how to reason**
about it: the approach, the steps, the pitfalls. No data leaves the machine: only one generic question.

It is off unless `ai.cloud.model_id` is set.

```yaml
ai:
  cloud:
    provider: "anthropic"        # a pi-ai provider (anthropic, openai, google, openrouter...)
    model_id: ""                 # empty = off
    base_url: ""                 # set it for any OpenAI-compatible server instead of a built-in provider
    api_key: ""                  # better: CLOUD_API_KEY
    max_per_hour: 10
    max_per_session: 3
    max_question_chars: 1500
    auto_escalate: true          # consult on its own when a session stalls or ends with no answer
    timeout_seconds: 120
```

A change to `ai.cloud` takes effect at the next container start.

## When it is used

- **The `consult_cloud` tool.** The agent calls it when it is stuck or before a decision that is hard to undo. The
  tool tells the agent to write one abstract question, with no names, amounts, codes or copied text.
- **Automatically**, with `auto_escalate`: when a run stalls (`runs.idle_timeout_minutes`) or ends with no answer,
  the local model writes a generic question from what it was doing, and the advice is sent back into the same
  session, once.

## What leaves, and how it is checked

The cloud model gets one question and no tools: it cannot read files, run commands or reach your systems. Before the
question is sent, two checks must both pass:

1. **A deterministic filter** refuses emails, URLs and domains, IBAN, phone numbers, VAT and tax codes, amounts,
   long numbers, IP addresses, file paths, and the distinctive words of the task — names and codes taken from the
   session's messages and tool results, which go only to the core, never out.
2. **The local model** is asked whether the text contains any personal or business data. Only a plain "no" lets it
   through. If the check cannot run (the local model is down), nothing is sent.

A refused question goes back to the agent with the reason, and the agent rewrites it.

## Limits and log

- `max_per_hour` and `max_per_session` cap the calls; `max_question_chars` caps the question.
- Every consultation, sent or refused, is written in the `consultations` table (question, status, reasons, answer,
  model) and logged.
- The Web UI status bar shows *Cloud consult* while the feature is on.
- With [`@duckpage/famulus-chat`](https://github.com/duckpage/famulus-chat) every consultation is copied into the chat, and
  the owner can write `stop` and `start` to pause and resume them.

## How it is wired

The `consult_cloud` tool is a Pi extension written into the Pi profile at the container start. It calls the core on
`127.0.0.1` with a token kept in the profile (`famulus-consult.json`, readable only by the container user); the core
runs the checks and the call. Modules can observe consultations through `CONSULT`
([Writing a module](modules.md#cloud-consultations)).
