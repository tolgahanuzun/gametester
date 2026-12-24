# Provider and Timeline Benchmarks

GameTester ships two reproducible benchmark scripts. Default runs use local mocks only and make **no paid provider requests**.

## Provider benchmark

```bash
npm run benchmark -- --providers local-mock,omp-mock --cold 3 --warm 3 --out benchmark.json
```

Default providers:
- `local-mock`: OpenAI-compatible provider against a local mock HTTP endpoint (15 ms deterministic mock latency).
- `omp-mock`: OMP decision provider against a protocol-faithful mock RPC child (15 ms deterministic mock latency).

Mock latency is **not** real model or OMP performance. Reports label each provider `kind: "mock" | "real"`.

Real provider comparison is opt-in and requires explicit configuration (credentials come from the environment variable named by `--api-key-env`, never argv):

```bash
# Direct API only
npm run benchmark -- --providers openai-compat --opt-in-real \
  --base-url https://example.invalid/v1 --model <model-id> --api-key-env OPENAI_API_KEY --allow-external

# OMP only (uses OMP's own configured auth; pins model provider/model)
npm run benchmark -- --providers omp --opt-in-real --omp-model <provider/model> --cold 1 --warm 1

# Same-model/effort comparison (run each provider with identical fixture/limits)
npm run benchmark -- --providers openai-compat,omp --opt-in-real \
  --base-url https://example.invalid/v1 --model <model-id> --api-key-env OPENAI_API_KEY --allow-external \
  --omp-model <provider/model> --cold 1 --warm 1
```

Metrics recorded per trial:
- queue latency, browser preparation/readiness, first action latency;
- frame capture and encode timing (`observation.captured.captureMs/encodeMs/frameBytes`);
- input dispatch + settle (`action.intent` → `action.result`);
- model latency p50/p95 (`model.decision` events), decisions, real HTTP attempts (including retries), serialized input bytes;
- reported tokens and cost with `actual` / `estimate` / `unknown` distinguished (unknown is never reported as `$0`);
- actions/min, verified goal (`goalVerification: verified_pass`), false-PASS count, findings and evidence completeness;
- environment: Node, platform, Chromium, Playwright and OMP versions.

Speed is never reported alone: verified goal, finding/evidence completeness and cost are always shown with actions/min.

## Timeline streaming benchmark

```bash
npm run benchmark:timeline -- --events 10000
npm run benchmark:timeline -- --events 100000
```

Compares the legacy full-file re-read each poll with the incremental `TimelineTail` reader on deterministic synthetic timelines appended in chunks. Reports total bytes read, parsed events, poll count, elapsed time and peak RSS delta. Structural unit tests (`tests/unit/timeline-tail.spec.ts`) assert read volume proportional to appended bytes instead of relying on timing thresholds.
