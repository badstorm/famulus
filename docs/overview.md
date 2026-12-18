# Overview

Famulus is DuckPage's open-source framework for AI agents that work on your own machines. It takes work as it
arrives — an email, a webhook, a message — hands it to an agent with a real workspace (files, attachments,
tools), and brings the result back where it belongs, while a person can watch every run live and step in.

*Famulus* is Latin for the assistant who does the work for the master, under the master's eye. The master holds
the hammer: [Malleus](https://github.com/duckpage/malleus) runs the model on your hardware, Famulus puts it to
work. Any OpenAI-compatible server (llama.cpp, vLLM, Ollama) works too.

## Why it exists

- **Local by design.** The default engine is a local one. The image makes no outbound connection you did not
  configure: no telemetry, no update checks, no runtime downloads (see [Network](network.md)).
- **Built for Malleus.** Malleus is the default engine: the API (`GET /api/v1/model`) shows whether its model is loaded
  and reads the model's context window and reasoning switch from it ([Malleus](malleus.md)).
- **One container, one agent.** Install it in minutes, then run one instance per team or mailbox. Many agents
  share one engine.
- **A small core, modules for the rest.** Every integration is a module, and so is whatever makes an agent yours.
  A project lists the modules it uses — no forks.

## How it works

```
engine (Malleus, or any OpenAI-compatible server) → agent harness (pi) → runs in workspaces
                                   ↑
 Famulus core: agent loop · runs, workspaces and memory · owner requests · skills · client API · CLI
 modules:      the agent harness · triggers (mailbox, webhooks, chat…) · connectors and tools for the agent · pages and settings
```

The agent loop is an *agent harness*, provided by a module: [pi](https://pi.dev), through
[`@duckpage/famulus-pi`](https://github.com/duckpage/famulus-pi), is the one `famulus init` adds. Famulus runs
the agent's work itself: one folder per subject (a *workspace*), queued *runs*, and the memory of earlier work. It is
the layer between the agent and the business. With the email module, for example, the full loop is:

1. a mail arrives in the configured IMAP mailbox;
2. Famulus queues a run in the sender's workspace, with the email and its attachments, the earlier messages of the
   thread and the skills;
3. a pi session works on it: it reads PDFs, spreadsheets and scans with the bundled tools, and uses the tools and
   skills the other modules add;
4. the reply and its attachments go back by SMTP;
5. the run, its events and a line in the workspace's `history.md` stay for the next time.

When the local model is stuck, it can ask a cloud model how to reason about the problem, without sending any data
([Cloud consult](cloud-consult.md)).

## Modules

| package | what it adds |
|---|---|
| [`@duckpage/famulus-pi`](https://github.com/duckpage/famulus-pi) | the agent harness: prompts run as sessions of the [pi](https://pi.dev) coding agent |
| [`@duckpage/famulus-email`](https://github.com/duckpage/famulus-email) | IMAP trigger, SMTP replies, the default email assistant, a base class for your own email handling |
| [`@duckpage/famulus-odoo`](https://github.com/duckpage/famulus-odoo) | Odoo client, the `odoo.mjs` tool and the `odoo-formatting` skill for the agent, sender lookup in Odoo |
| [`@duckpage/famulus-chat`](https://github.com/duckpage/famulus-chat) | chat with the owner on Telegram or Nextcloud Talk: notifications, commands, cloud consultations |

A module stays off until its config section is filled in. To write your own, see [Writing a module](modules.md).
