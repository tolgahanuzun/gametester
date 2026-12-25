# AI Game Playtest

AI Game Playtest is a local gameplay quality assurance runner for browser games. It drives Chromium with mouse, keyboard, and emulated touch input, then produces structured findings and replayable evidence. It provides a command line interface, a local web interface, and a Model Context Protocol (MCP) server over standard input and output.

## Features

- Smoke, replay, and bounded exploratory play policies.
- Validated project manifests, scenarios, profiles, and execution budgets.
- Durable runs backed by SQLite, with worker recovery and idempotent requests.
- Timeline, screenshots, findings, reports, and checksummed ZIP exports.
- Chromium desktop and mobile emulation profiles.
- Optional OpenAI-compatible model provider; deterministic offline provider is the default.
- Local-only web UI and a typed stdio MCP interface.

## Architecture

```mermaid
flowchart LR
  CLI[CLI] --> Service[Playtest Service]
  UI[Local Web UI] --> Service
  MCP[stdio MCP] --> Service
  Service --> Store[SQLite Run Store]
  Service --> Worker[Worker Process]
  Worker --> Driver[Chromium Browser Driver]
  Worker --> Policy[Smoke / Replay / Explore]
  Worker --> Evidence[Timeline and Artifacts]
  Evidence --> Reports[Reports and ZIP Export]
```

The CLI, web UI, and MCP server share the same service layer. The worker performs browser sessions independently and persists run state and evidence through the service's storage model.

## Requirements

- Node.js 24 or later (the project uses `node:sqlite`).
- Playwright Chromium: `npx playwright install chromium`.
- Linux, Windows, and macOS are supported by Node.js and Playwright; browser installation requirements vary by platform.

## Install and quickstart

```bash
npm ci
npx playwright install chromium
npm run build
```

Register the sample project, start a worker in one terminal, and run a scenario in another:

```bash
node dist/cli/index.js project validate ./fixtures/sample-manifest.yaml
node dist/cli/index.js project register ./fixtures/sample-manifest.yaml
node dist/cli/index.js worker start
node dist/cli/index.js run --project fixtures --scenario dom-menu-smoke --wait
```

Inspect or export a run with `status <run-id>`, `report <run-id>`, and `export <run-id> --output ./qa-result.zip`.

## CLI commands

The CLI entry point is `gameplay-qa` after installation, or `node dist/cli/index.js` from a checkout. Main commands are `project validate`, `project register`, `worker start`, `run`, `status`, `cancel`, `report`, `export`, `ui`, and `mcp`. Run `gameplay-qa --help` and `gameplay-qa <command> --help` for available options.

## Local web UI

Start the worker in one terminal, then run:

```bash
gameplay-qa --data-dir .gameplay-qa ui --port 4317
```

Open the printed `http://127.0.0.1:<port>` URL. The UI can start and cancel runs, display live status and timelines, inspect findings and registered evidence, and download report archives. Port `0` requests an ephemeral port. The server binds only to loopback (`npm run serve` also binds loopback only) and validates Host and Origin headers.

LAN mode is opt-in with `gameplay-qa ui --allow-lan` (or `npm run serve -- --allow-lan`). Use it only on a trusted private network: Host and Origin checks reduce cross-site and DNS-rebinding risk but are not authentication, and there is no login or user isolation.

For a fresh AI exploration test, save a short **Game Guide** in the project:
genre, objective, controls, symbols, and common transitions. A ZIP or URL can be
registered before the guide is ready. Paste your own guide, use the copyable
prompt with another agent, or request a draft from the helper for a selected
local build. Draft generation reads a bounded set of source snippets; it never
runs the game or saves the guide automatically.

In **Agent Studio**, save provider connections and credentials separately from
model profiles. Choose one primary and at most one optional helper. The primary
plays by default. The helper provides brief advice only when progress stalls and
never sends browser inputs. Reasoning levels are model/endpoint specific;
**Default** leaves the provider setting untouched. Reports identify the role
and requested effort, not any hidden provider reasoning level.

New AI exploration tests in the UI, CLI and MCP default to 15 minutes and cannot
start with less. Test-specific instructions are separate from the guide. The
guide, profile identities, and effort are pinned when queued. Historical resume
and deterministic replay keep their own snapshots and budgets.

## MCP over stdio

Configure an MCP client to launch the built CLI:

```json
{
  "mcpServers": {
    "gameplay-qa": {
      "command": "node",
      "args": ["/path/to/repository/dist/cli/index.js", "--data-dir", ".gameplay-qa", "mcp", "--transport", "stdio"]
    }
  }
}
```

Use an absolute path to the CLI entry point in client configurations. The worker must be running separately to execute runs. Standard output is reserved for JSON-RPC; diagnostics are written to standard error.


## Reliability, goals and budgets

- **Goal verification is separate from execution status and verdict.** Runs persist `goalVerification` (`not_configured`, `verified_pass`, `verified_fail`, `not_verified`) alongside `state`, `stopReason` and `verdict`. Exploration that ends without an independent terminal verifier closes as `exploration_completed` + `partial`, never a verified PASS. `pixelChanged` is a transition check only and can never prove a terminal game goal.
- **Exported routes replay the full resumed lineage and stop on divergence.** Recorded timelines remap seeded action/observation IDs on resume; exported routes include `startState` and per-step `expectedVisualChange`. Replay checks the start state and each recorded transition, stops with `replay_diverged` and an evidence-backed finding on the first mismatch instead of continuing silently.
- **Independent budgets.** Playtime presets cap wall time, actions, model decisions (`maxModelCalls`), real provider attempts including retries (`maxModelAttempts`), optional hard USD cost (`maxCostUsd`) and artifacts separately. New URL/folder projects default to the built-in `local-qa` exploration preset (1 hour, 1,000 decisions, 3,000 attempts, 7,200 actions, 500 MB evidence, 120 s idle). Existing project presets remain unchanged; select `local-qa` in the planner's Advanced settings, pass `--preset local-qa` to the CLI, or use `presetId: "local-qa"` with MCP. Choosing a longer playtime never increases a configured decision/attempt/cost cap. Select `local-qa-learning` explicitly for a local exploratory game when model latency must not consume its browser-controlled timer. This uses Playwright's virtual clock only during decisions, retains real host budgets, labels the evidence as learning-only, and never publishes a clean release PASS or overwrites real QA coverage. Remote/server clocks are not paused. Default QA remains real-time. A stagnation signal requests recovery instead of terminating the run; verified completion, explicit budgets, cancellation and fatal errors still apply. Unknown pricing/cost is reported as unknown (not `$0`). A hard cost cap reserves the verified maximum request cost (`contextSize` + `maxOutputTokens` + known prices) before every attempt, settles reported usage, and retains failed/unreported attempts as unresolved spend; without a provable bound or (for OMP internal calls) it fails closed. Resume and failed-only batch reruns preserve the frozen model lineage and cumulative consumption.
- **Frozen credentials and consent.** Enqueue freezes provider/model/endpoint, pricing only on an exact identity match, external-transfer consent and a domain-separated credential fingerprint (never the raw secret). Rotation, deletion, environment-variable replacement, frozen connection change or consent revocation fails explicitly with zero provider requests; an active profile switch alone does not invalidate an unchanged frozen connection.
- **Bounded shutdown.** The worker stops claiming new work on the first signal and drains active runs for `--shutdown-grace-ms` (default 10 s); a second signal (or grace expiry) cancels only that worker's active runs through their own AbortControllers, preserving queued jobs and finalizing cancelled/interrupted evidence within a bounded escalation window.
- **Live timeline streaming** uses an incremental byte-cursor reader per SSE connection (bounded bytes/events per poll, backpressure, reconnect via `afterSeq`/`Last-Event-ID`, and gzip finalization handling).
- **Analysis cache** is keyed by project, immutable build/content digest, analyzer/method version, provider/model/config, prompt/schema revision and external-transfer consent. Mutable URL targets use a content snapshot plus TTL. Use the “Analyze again (ignore cache)” button or `?refresh=1` to force reanalysis; corrupt or missing cache never triggers an automatic paid call.

Action results retain the dispatch status, guard result and the observed
transition independently. Pixel evidence and viewport-visible game text are
not proof of semantic success; a timer change alone is uncertain. Exploration
refreshes current level/counters from visible text, clears stale move history
on scene/retry changes and uses fresh screenshots when no state is readable.
Previously exported replay routes retain their legacy hash comparison.

For optional local provider diagnostics, set GQA_DEBUG_LLM=1 or
GQA_DEBUG_LLM_FILE to an explicit output path. The JSONL records requests
without images and responses, with the configured credential and common
secret formats redacted. The default lives under .gameplay-qa/debug;
it is disabled by default and the default file is outside run exports. Keep any custom path outside run directories. These diagnostics
can still contain private game/guide text; keep them local.

## Benchmarks

```bash
npm run benchmark              # local mock providers only (no paid requests)
npm run benchmark:timeline     # synthetic incremental timeline benchmark
```

See [docs/benchmark.md](docs/benchmark.md) and [docs/omp-rpc.md](docs/omp-rpc.md) (supported OMP 19.7.0 RPC protocol v1 and opt-in real smoke).

## Security model

Targets must be declared in a validated manifest. Browser egress is constrained by an origin allowlist; every HTTP(S) redirect hop is validated before it is fetched, and private, loopback, and metadata addresses are blocked for remote HTTPS targets. Runs execute from an immutable snapshot captured at `start_run`. The local UI binds to `127.0.0.1` by default; opt-in LAN mode (`--allow-lan`) is intended for trusted private networks only, and Host/Origin validation is not authentication. Artifact access is limited to registered artifacts with filesystem containment checks. Model and page content cannot issue arbitrary navigation, evaluate code, execute shell commands, or read arbitrary files. Secrets are redacted from supported output paths, and browser storage state is not packaged. See [SECURITY.md](SECURITY.md) and the [threat model](docs/security-threat-model.md).

## Documentation

- [Quickstart and command examples](docs/quickstart.md)
- [Architecture](docs/architecture.md)
- [Input contract](docs/input-contract.md)
- [Example report](docs/example-report.md)
- [Benchmarks](docs/benchmark.md)
- [OMP RPC integration](docs/omp-rpc.md)

## License

This project and its included fixtures are licensed under Apache-2.0. See [LICENSE](LICENSE).

### Learning Engine

Opt-in private game maps, guarded browser actions, verified branch checkpoints, and post-session learning: [setup and mapping-agent workflow](docs/learning-engine.md).
