# OMP RPC integration (tested with OMP 19.7.0, protocol v1)

GameTester uses the local OMP CLI for two separate roles:

- **Decision provider** (`src/policies/providers/omp-decision.ts`): one
  persistent `omp --mode rpc` child per provider/run. The wire protocol is
  OMP's documented JSONL RPC protocol v1
  (https://github.com/can1357/oh-my-pi/blob/main/docs/rpc.md), **not** JSON-RPC 2.0. There is no `decide` method.
- **Analysis adapter** (`src/policies/providers/omp-rpc.ts`): read-only
  `omp --mode json` runs (`--no-tools --tools read,grep,glob --no-session`).

## Protocol expectations

- Startup: the child writes a `ready` frame
  (`{ type: "ready", protocolVersion: 1, supportedProtocolVersions: [...], ... }`).
  The provider validates `protocolVersion === 1` and that
  `supportedProtocolVersions` includes `1` when present. A child that exits
  before `ready` fails with `omp_unavailable`; invalid protocol advertisement
  fails with `omp_protocol_error`; a startup timeout fails with
  `omp_startup_timeout`.
- Commands are `{ id, type, ... }`. Normal commands answer with
  `{ id, type: "response", command, success, data?, error?, code? }`.
- After `ready`, the provider sends `set_auto_retry { enabled: false }` and
  `set_cache_warming { mode: "off" }` once per child before the first prompt.
- `prompt` carries `{ id, type: "prompt", message, images?: ImageContent[] }`,
  where `ImageContent` is `{ type: "image", mimeType, data }`. A screenshot
  data URL of the form `data:<image mime>;base64,<data>` is parsed into that
  shape; any other screenshot format fails with `unsupported_image`.
- The prompt `response` only confirms admission. Completion comes from a
  correlated `{ type: "prompt_result", id, agentInvoked, status, error?,
  sessionSettled }` frame:
  - `completed` resolves the decision, waiting for `session_settled` (bounded
    by `timeoutMs`) when `sessionSettled` is `false`;
  - `aborted` fails with `aborted`;
  - `error` maps `{ message, httpStatus, retryable, code }` onto
    `ProviderError` (`cost_cap` → `budget_exhausted` when a host `--max-cost`
    cap is set, otherwise `cost_limit`).
- Assistant text is collected from `message_update` (`assistantMessageEvent`
  text deltas) and `message_end` assistant content. Usage is only reported
  when present in a `message_end`/message usage object; `costUsd` stays `null`
  when OMP reports no finite cost.
- Split UTF-8/JSONL chunks are decoded incrementally. Malformed lines,
  duplicate frames, late frames and wrong-id frames are ignored and never
  settle a different request.

## Isolation flags (decision mode)

Default `resolveOmpCommand("rpc")` argv:

```
omp --mode rpc --no-ui --no-session --no-extensions --no-skills --no-rules \
    --no-context-files --no-lsp --no-title --offline --no-tools \
    --system-prompt <decision system prompt>
```

Optional flags are appended only when requested: `--model <provider/model>`,
`--thinking <level>`, `--max-cost <usd>`. Decision mode never grants
filesystem, shell, browser, CDP, eval or global-session tools, and GameTester
never selects a default paid model.

`GAMETESTER_OMP_BIN` / `GAMETESTER_OMP_ARGS` override the executable/argv for
tests and alternate installs. When `GAMETESTER_OMP_ARGS` is set, only
`--mode rpc` is appended if missing; default isolation/model flags are not
forced.

Credentials are passed to the child only through its environment; the
provider never logs its env or argv and redacts secret-like env values from
child stderr and error messages.

## Failure codes

`timeout`, `aborted`, `omp_unavailable`, `omp_exit`, `omp_protocol_error`,
`omp_startup_timeout`, `unsupported_image`, response/prompt error codes
(`provider_error` fallback, `budget_exhausted`/`cost_limit` for `cost_cap`).
On timeout or abort the provider writes a best-effort `{ type: "abort" }`
frame, rejects the pending decision, and retires/kills the child so the next
decision starts a fresh session. `dispose()` is idempotent.

## Tests

`tests/unit/omp.spec.ts` and `tests/e2e/omp-decision.spec.ts` use protocol-
faithful mock servers and make no paid or network model calls. A real OMP
smoke test is skipped unless `GAMETESTER_OMP_REAL_SMOKE=1`; it requires a
working local OMP installation and configured model/credentials, may incur
model cost, and can optionally pass `GAMETESTER_OMP_REAL_MODEL` and
`GAMETESTER_OMP_REAL_LOGS=1`.
