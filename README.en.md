# dsh-auto-context

> The Chinese product introduction by the author is the original; the text below is its English translation.

**Fully automatic, AI-driven context management for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) — no UI, no buttons, no manual operations.**

[中文 README](README.md) · [MIT License](LICENSE)

After installing it, your context usage simply stays low. The plugin keeps the native
"Conversation" and "Trajectory" tabs untouched: no new pages, buttons, or toggles are added.
In the background it splits the history that is about to be sent to the model into coarse
"stage cards", asks the model to judge the importance of each card, and prunes outdated
content — **the session log and the human-visible conversation remain complete**. The model
can recall pruned originals on demand with `context_recall`, and query project-level durable
facts, temporary observations, and the current session's state card in a structured knowledge
base with five `knowledge_*` tools.

## What it is for

The `dsh-auto-context` plugin performs automatic context management: it splits the history into stage cards, asks the AI to judge each card's importance and prune outdated content, and distills earlier turns into a structured knowledge base shaped as **project → page → section → entry**. The original session events are kept in full — the model can recall pruned originals with `context_recall` and query the knowledge base with five `knowledge_*` tools. As a result, one full round of engineering work can run inside a single conversation while context usage stays much lower, avoiding frequent conversation switching and restating information (i.e. hand-writing a workspace-level handoff document). MIT licensed, installable from npm in one command.

The classic workaround is a workspace handoff document that every conversation rewrites. This plugin automates the whole process:

- only the **current turn and the most recent turn** are kept in raw form; older turns no longer enter the context;
- older turns are **distilled by the AI into durable facts** and written into a **structured knowledge base** (long-term memory);
- turn detection, fact extraction and knowledge-base design are **delegated to the model** — stronger models need less specification; weaker models may need more explicit rules; for a strong model, a rough structure is enough;
- the knowledge base is exposed to the agent **as tools** (`knowledge_index` → `knowledge_digest` → `knowledge_read` → `knowledge_search` → `knowledge_evidence`) and queried on demand instead of being pasted into the context.

**Fully automatic**: nothing to configure or click after installing — no UI, no buttons, no toggles.

> Version 1.17.0 is tested on DeepSeek Harness **0.3.0-rc.2**; the previous release was tested on **0.2.1-rc.2**. `engines.dsh` declares `>=0.2.0 <0.4.0` for an installation-time version check.

## Features

- **Zero UI, zero operations** — install it and forget it; no tabs, buttons, panels, or HTTP routes.
- **Automatic per-turn evaluation** — after every `turn/end` (2.5s debounce) it runs a zero-LLM pruning pass.
- **AI-judged importance** — important / keep / noisy; important cards are pinned automatically, the current turn is always protected.
- **Safe pruning** — prunes by importance and size, replacing pruned surfaces with a one-line placeholder; the original session events are never deleted.
- **Structured knowledge base** — older turns are archived into an entry marker and distilled into project-level facts organized as *project → page → section → entry*.
- **Session state card and temporary observations** — each extraction maintains a per-session state card (`currentTask / pending / lastError / artifacts`) stored separately and overwritten in place; tool/error/active observations are session-scoped, can be removed by the AI or expired after `kgTempKeepTurns`, and deleted entries leave a tombstone so their original evidence can still be retrieved.
- **Recall on demand** — `context_recall` returns the full original text of pruned cards.
- **Fail-open** — background failures are logged only; they never block or interrupt the conversation.

## Install

Requirements: DeepSeek Harness `>=0.2.0 <0.4.0`, Node.js `^22.19.0 || >=24.0.0`.

```bash
# from GitHub
dsh plugin --profile web add github:ASD-2233996/dsh-auto-context
# restart dsh afterwards (bundle plugins are composed at startup)
```

Or from a local checkout:

```bash
git clone https://github.com/ASD-2233996/dsh-auto-context.git
dsh plugin --profile web add ./dsh-auto-context
```

After installing, `dsh --profile web --dump-config` should show both the row id `context-manager` and the package name `'@asd2233996/dsh-auto-context'`:

```bash
dsh --profile web --dump-config | grep -n -A1 "id: context-manager"
```

A normal startup log should not contain `entry did not activate`.

## How it works

| Trigger | When | Action | Cost |
|---|---|---|---|
| ① | after every turn (`turn/end`, 2.5s debounce) | zero-cost pruning evaluation using existing analysis | no LLM |
| ② | context usage above `autoPruneTargetPercent` (default 40%) | AI classification, then prune back to target | one classification call (hash-cached) |
| ②' | idle longer than `autoPruneIdleAfterMs` (default 5 min) | prune further down to `autoPruneIdleTargetPercent` (default 25%) | no LLM |
| ③ | cumulative usage above `autoScanAfterTokens` (default 10M) | fallback AI analysis | same as ② |

After fact extraction, older turns are folded into a constant-size archive marker; the model
only sees that marker on subsequent requests. The original events stay in the session log.

## Configuration

Override any key in your profile's `cordis.patch.yml` (all keys have safe defaults):

```yaml
- id: context-manager
  name: '@asd2233996/dsh-auto-context'
  config:
    autoPrune: true
    autoPruneTargetPercent: 40
    autoPruneIdleTargetPercent: 25
    autoPruneIdleAfterMs: 300000
    autoScanAfterTokens: 10000000
```

Full key reference: see the Chinese README.

## Knowledge base tools

`knowledge_index` → `knowledge_digest(scope)` → `knowledge_read(id)` → `knowledge_search(query)`
→ `knowledge_evidence(ids)`, plus `context_recall` for pruned originals. All are model tools;
nothing is exposed to the user interface.

The current session's state card is available through `knowledge_read("__current__")`. Deleted
temporary entries keep a bounded tombstone, so `knowledge_evidence` can still point back to the
original user / tool / assistant evidence. State cards and temporary entries are never injected
into every turn; they only appear when the model queries the knowledge base.

Why 1.17.0 introduced state cards and temporary memory: [docs/why-1.17.0.md](docs/why-1.17.0.md)
(Chinese).

## Data and privacy

- Writes only to `$DSH_HOME/context-manager/`; never to your workspace.
- No HTTP routes, no browser half, no new network requests.
- Atomic writes with `.bak` backups; session logs are never modified.

## Tests

```bash
npm install
npm test
```

220 test cases covering pruning, archiving, the knowledge base, tools, memory/state cards, and host wiring.
The host packages (`@deepseek-ai/*`) are pinned in `devDependencies`, so tests run without a
pre-installed harness.

## License

[MIT](LICENSE) © 2026 ASD-2233996
