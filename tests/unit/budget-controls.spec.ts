import { describe, expect, it } from "vitest";
import { scalePreset } from "../../src/contracts/playtime.js";
import type { Preset } from "../../src/contracts/manifest.js";
import { BudgetTracker } from "../../src/runner/budget.js";
import { OpenAICompatProvider } from "../../src/policies/providers/openai-compat.js";
import { ProviderError, type BoundedObservationContext } from "../../src/policies/providers/provider.js";

const basePreset: Preset = {
  id: "explore",
  maxWallMs: 60_000,
  maxActions: 50,
  maxModelCalls: 4,
  maxModelAttempts: 6,
  maxCostUsd: 0.5,
  maxArtifactBytes: 25_000_000,
  maxIdleMs: 15_000,
  perfSampling: false,
  perfSampleIntervalMs: 1000,
};

function context(gate: BoundedObservationContext["modelBudget"]): BoundedObservationContext {
  return {
    runId: "run_budget",
    goal: "Reach level 2",
    stepIndex: 0,
    maxSteps: 5,
    allowReload: false,
    allowedActions: ["tap", "wait"],
    observation: {
      observationId: "obs_000001",
      seq: 1,
      url: "http://127.0.0.1/game",
      title: "Game",
      textSummary: "Menu",
      probe: null,
      viewportCss: { width: 1440, height: 900 },
    },
    memory: { currentScreen: "", knownControls: [], lastSteps: [], findings: [] },
    screenshotDataUrl: null,
    modelBudget: gate,
  };
}

function okDecision(usage = { prompt_tokens: 100, completion_tokens: 50 }): Response {
  return new Response(
    JSON.stringify({
      choices: [{ message: { content: JSON.stringify({ plan: [], done: true }) } }],
      usage,
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

const cappedBaseConfig = {
  maxWallMs: 10_000,
  maxActions: 10,
  maxModelCalls: 10,
  maxModelAttempts: 10,
  maxArtifactBytes: 100_000,
  maxIdleMs: 2000,
};

function cappedTracker(maxCostUsd = 0.01): BudgetTracker {
  return new BudgetTracker({
    ...cappedBaseConfig,
    maxCostUsd,
    costAccounting: "known",
  });
}

function trackerGate(tracker: BudgetTracker): NonNullable<BoundedObservationContext["modelBudget"]> {
  return {
    consumeAttempt: (maximumCostUsd) => tracker.tryConsumeModelAttempt(maximumCostUsd),
    settleAttempt: (reserved, actual) => tracker.settleModelAttemptCost(reserved, actual),
  };
}

/** Prices are $1000/1M tokens => $0.001/token. */
const CAPPED_PRICING = {
  inputPrice: 1000,
  outputPrice: 1000,
  contextSize: 4,
  maxOutputTokens: 2,
  costCapUsd: 0.01,
};
// Max request cost = (4 prompt + 2 completion) * $0.001 = $0.006.

function cappedProvider(
  fetchImpl: typeof fetch,
  overrides: Partial<ConstructorParameters<typeof OpenAICompatProvider>[0]> = {},
): OpenAICompatProvider {
  return new OpenAICompatProvider({
    baseUrl: "http://127.0.0.1:9/v1",
    model: "paid",
    ...CAPPED_PRICING,
    maxRetries: 0,
    maxRetryDelayMs: 0,
    fetchImpl,
    ...overrides,
  });
}

describe("independent playtime/model/attempt/cost limits", () => {
  it("extending playtime from 5 to 30 to 180 minutes never increases model call, attempt or cost limits", () => {
    for (const minutes of [5, 30, 180]) {
      const scaled = scalePreset(basePreset, minutes);
      expect(scaled.maxWallMs).toBe(minutes * 60_000);
      expect(scaled.maxModelCalls).toBe(basePreset.maxModelCalls);
      expect(scaled.maxModelAttempts).toBe(basePreset.maxModelAttempts);
      expect(scaled.maxCostUsd).toBe(basePreset.maxCostUsd);
    }
  });

  it("separates decision and provider-attempt budgets including retries", () => {
    const tracker = new BudgetTracker({
      maxWallMs: 10_000,
      maxActions: 5,
      maxModelCalls: 2,
      maxModelAttempts: 3,
      maxArtifactBytes: 100_000,
      maxIdleMs: 2000,
    });
    expect(tracker.tryConsumeModelAttempt()).toEqual({ ok: true });
    expect(tracker.tryConsumeModelAttempt()).toEqual({ ok: true });
    expect(tracker.tryConsumeModelAttempt()).toEqual({ ok: true });
    const fourth = tracker.tryConsumeModelAttempt();
    expect(fourth.ok).toBe(false);
    if (!fourth.ok) expect(fourth.reason).toBe("budget_limit");
    tracker.recordDecision();
    tracker.recordDecision();
    const decisionExhausted = tracker.tryConsumeModelAttempt();
    expect(decisionExhausted.ok).toBe(false);
  });

  it("fails closed for maxModelCalls=0 and for cost caps with unknown pricing before any fetch", async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls++;
      return okDecision();
    };
    const provider = new OpenAICompatProvider({
      baseUrl: "http://127.0.0.1:9/v1",
      model: "paid-model",
      inputPrice: 10,
      outputPrice: 20,
      fetchImpl,
    });
    const zeroBudget = new BudgetTracker({
      maxWallMs: 10_000,
      maxActions: 5,
      maxModelCalls: 0,
      maxArtifactBytes: 100_000,
      maxIdleMs: 2000,
    });
    await expect(
      provider.decide(context({ consumeAttempt: () => zeroBudget.tryConsumeModelAttempt() })),
    ).rejects.toMatchObject({ code: "budget_exhausted" });
    expect(calls).toBe(0);

    const unknownPricingBudget = new BudgetTracker({
      maxWallMs: 10_000,
      maxActions: 5,
      maxModelCalls: 3,
      maxModelAttempts: 3,
      maxCostUsd: 1,
      costAccounting: "unknown",
      maxArtifactBytes: 100_000,
      maxIdleMs: 2000,
    });
    await expect(
      provider.decide(context({ consumeAttempt: (est) => unknownPricingBudget.tryConsumeModelAttempt(est) })),
    ).rejects.toMatchObject({ code: "cost_limit" });
    expect(calls).toBe(0);
  });

  it("counts every 429 retry as a real attempt and refuses further attempts once exhausted", async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls++;
      if (calls === 1) {
        return new Response(JSON.stringify({ error: "rate limited" }), {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "0" },
        });
      }
      return okDecision();
    };
    const tracker = new BudgetTracker({
      maxWallMs: 10_000,
      maxActions: 5,
      maxModelCalls: 2,
      maxModelAttempts: 2,
      maxArtifactBytes: 100_000,
      maxIdleMs: 2000,
    });
    const provider = new OpenAICompatProvider({
      baseUrl: "http://127.0.0.1:9/v1",
      model: "m",
      maxRetries: 5,
      maxRetryDelayMs: 10,
      fetchImpl,
    });
    const decision = await provider.decide(context({ consumeAttempt: () => tracker.tryConsumeModelAttempt() }));
    expect(decision.done).toBe(true);
    expect(calls).toBe(2);
    expect(tracker.counts.attemptCount).toBe(2);
    expect(tracker.counts.decisionCount).toBe(0);
  });

  it("enforces a hard cost cap on estimate before the request and tracks reported cost separately from unknown", async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls++;
      return okDecision({ prompt_tokens: 1000, completion_tokens: 1000 });
    };
    const provider = new OpenAICompatProvider({
      baseUrl: "http://127.0.0.1:9/v1",
      model: "paid",
      inputPrice: 1000,
      outputPrice: 1000,
      costCapUsd: 0.01,
      fetchImpl,
    });
    const tracker = new BudgetTracker({
      maxWallMs: 10_000,
      maxActions: 5,
      maxModelCalls: 3,
      maxModelAttempts: 3,
      maxCostUsd: 0.01,
      costAccounting: "known",
      maxArtifactBytes: 100_000,
      maxIdleMs: 2000,
    });
    await expect(
      provider.decide(context({ consumeAttempt: (est) => tracker.tryConsumeModelAttempt(est) })),
    ).rejects.toMatchObject({ code: "cost_limit" });
    expect(calls).toBe(0);

    const unknownTracker = new BudgetTracker({
      maxWallMs: 10_000,
      maxActions: 5,
      maxModelCalls: 3,
      maxModelAttempts: 3,
      maxArtifactBytes: 100_000,
      maxIdleMs: 2000,
    });
    unknownTracker.recordCost(null);
    const snap = unknownTracker.snapshot();
    expect(snap.costUnknown).toBe(true);
    expect(snap.costKnownUsd).toBe(0);
  });

  it("seeds cumulative consumption on resume and preserves caps", () => {
    const tracker = new BudgetTracker({
      maxWallMs: 10_000,
      maxActions: 10,
      maxModelCalls: 2,
      maxModelAttempts: 3,
      maxArtifactBytes: 100_000,
      maxIdleMs: 60_000,
    });
    tracker.seed({ elapsedWallMs: 4000, actionsCount: 2, decisions: 2, attempts: 2 });
    const snap = tracker.snapshot();
    expect(snap.elapsedWallMs).toBeGreaterThanOrEqual(4000);
    expect(snap.actionsCount).toBe(2);
    expect(snap.decisionCount).toBe(2);
    const exhausted = tracker.tryConsumeModelAttempt();
    expect(exhausted.ok).toBe(false);
  });

  it("logs retryable provider errors with budget semantics distinct from decisions", () => {
    const err = new ProviderError("no budget", { code: "budget_exhausted" });
    expect(err.code).toBe("budget_exhausted");
  });

  it("reserves hard-cap cost admission and settles reservations before allowing the next attempt", () => {
    const tracker = cappedTracker(0.01);
    const first = tracker.tryConsumeModelAttempt(0.006);
    expect(first).toEqual({ ok: true, reservedCostUsd: 0.006 });
    const second = tracker.tryConsumeModelAttempt(0.006);
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.reason).toBe("cost_limit");
      expect(second.detail).toContain("maxCostUsd");
    }
    expect(tracker.snapshot()).toMatchObject({
      attemptCount: 1,
      costKnownUsd: 0,
      costReservedUsd: 0.006,
      costUnresolvedUsd: 0,
      costUnknown: false,
    });
    tracker.settleModelAttemptCost(0.006, 0.002);
    expect(tracker.snapshot()).toMatchObject({
      costKnownUsd: 0.002,
      costReservedUsd: 0,
      costUnresolvedUsd: 0,
    });
    const third = tracker.tryConsumeModelAttempt(0.006);
    expect(third).toEqual({ ok: true, reservedCostUsd: 0.006 });
  });

  it("rejects reservations under a cap without accounting or a valid reservation amount", () => {
    const unknownAccounting = new BudgetTracker({
      ...cappedBaseConfig,
      maxCostUsd: 0.01,
      costAccounting: "unknown",
    });
    const noAccounting = unknownAccounting.tryConsumeModelAttempt(0.001);
    expect(noAccounting.ok).toBe(false);
    if (!noAccounting.ok) expect(noAccounting.reason).toBe("cost_limit");

    const missingReservation = cappedTracker(0.01).tryConsumeModelAttempt();
    expect(missingReservation.ok).toBe(false);
    if (!missingReservation.ok) expect(missingReservation.reason).toBe("cost_limit");

    const negative = cappedTracker(0.01).tryConsumeModelAttempt(-0.001);
    expect(negative.ok).toBe(false);
    if (!negative.ok) expect(negative.reason).toBe("cost_limit");

    const nan = cappedTracker(0.01).tryConsumeModelAttempt(Number.NaN);
    expect(nan.ok).toBe(false);
  });

  it("blocks future paid requests when a settled actual cost exceeds its reservation", () => {
    const tracker = cappedTracker(0.02);
    expect(tracker.tryConsumeModelAttempt(0.006)).toEqual({ ok: true, reservedCostUsd: 0.006 });
    tracker.settleModelAttemptCost(0.006, 0.01);
    expect(tracker.snapshot()).toMatchObject({
      costKnownUsd: 0.01,
      costReservedUsd: 0,
      costUnresolvedUsd: 0,
    });
    const next = tracker.tryConsumeModelAttempt(0.001);
    expect(next.ok).toBe(false);
    if (!next.ok) {
      expect(next.reason).toBe("cost_limit");
      expect(next.detail).toContain("without a reservation");
    }
  });

  it("recordCost(null) under a cap blocks the next reservation while a reported zero does not", () => {
    const tracker = cappedTracker(0.01);
    tracker.recordCost(null);
    expect(tracker.snapshot()).toMatchObject({ costUnknown: true, costKnownUsd: 0 });
    const rejected = tracker.tryConsumeModelAttempt(0.001);
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.reason).toBe("cost_limit");
    expect(tracker.snapshot().attemptCount).toBe(0);

    const zeroTracker = cappedTracker(0.01);
    zeroTracker.recordCost(0);
    expect(zeroTracker.tryConsumeModelAttempt(0.001)).toEqual({ ok: true, reservedCostUsd: 0.001 });
  });

  it("seeds unresolved cost and unreserved-unknown flags on resume", () => {
    const tracker = cappedTracker(0.01);
    tracker.seed({ unresolvedCostUsd: 0.004 });
    expect(tracker.snapshot().costUnresolvedUsd).toBe(0.004);
    expect(tracker.tryConsumeModelAttempt(0.007).ok).toBe(false);
    expect(tracker.tryConsumeModelAttempt(0.006)).toEqual({ ok: true, reservedCostUsd: 0.006 });
    expect(tracker.tryConsumeModelAttempt(0.001)).toMatchObject({ ok: false, reason: "cost_limit" });

    const unknownTracker = cappedTracker(0.01);
    unknownTracker.seed({ unknownUnreserved: true });
    expect(unknownTracker.snapshot().costUnknown).toBe(true);
    expect(unknownTracker.tryConsumeModelAttempt(0.001).ok).toBe(false);
  });

  it("keeps a 429 attempt reservation unresolved and rejects a retry when the cap cannot cover both", async () => {
    let calls = 0;
    const bodies: Array<{ max_tokens?: number }> = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      calls++;
      bodies.push(JSON.parse(String(init?.body)) as { max_tokens?: number });
      if (calls === 1) {
        return new Response(JSON.stringify({ error: "rate limited" }), {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "0" },
        });
      }
      return okDecision({ prompt_tokens: 4, completion_tokens: 2 });
    };
    const tracker = cappedTracker(0.01);
    const provider = cappedProvider(fetchImpl, { maxRetries: 2 });
    const error = await provider
      .decide(context(trackerGate(tracker)))
      .then(() => null, (err: unknown) => err);
    expect(error).toMatchObject({ code: "cost_limit" });
    expect(calls).toBe(1);
    expect(bodies[0]?.max_tokens).toBe(2);
    expect(tracker.snapshot()).toMatchObject({
      attemptCount: 1,
      costKnownUsd: 0,
      costReservedUsd: 0,
      costUnresolvedUsd: 0.006,
      costUnknown: true,
    });
  });

  it("allows the retry under a larger cap, settles the actual reported cost once, and retains prior unresolved spend", async () => {
    let calls = 0;
    let settleCalls = 0;
    const bodies: Array<{ max_tokens?: number }> = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      calls++;
      bodies.push(JSON.parse(String(init?.body)) as { max_tokens?: number });
      if (calls === 1) {
        return new Response(JSON.stringify({ error: "rate limited" }), {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "0" },
        });
      }
      return okDecision({ prompt_tokens: 4, completion_tokens: 2 });
    };
    const tracker = cappedTracker(0.02);
    const gate: NonNullable<BoundedObservationContext["modelBudget"]> = {
      consumeAttempt: (maximumCostUsd) => tracker.tryConsumeModelAttempt(maximumCostUsd),
      settleAttempt: (reserved, actual) => {
        settleCalls++;
        tracker.settleModelAttemptCost(reserved, actual);
      },
    };
    const provider = cappedProvider(fetchImpl, { maxRetries: 2 });
    const decision = await provider.decide(context(gate));
    expect(decision.done).toBe(true);
    expect(decision.usage?.budgetSettled).toBe(true);
    expect(decision.usage?.costKind).toBe("estimate");
    expect(calls).toBe(2);
    expect(bodies[0]?.max_tokens).toBe(2);
    expect(settleCalls).toBe(2);
    expect(tracker.snapshot()).toMatchObject({
      attemptCount: 2,
      costKnownUsd: 0.006,
      costReservedUsd: 0,
      costUnresolvedUsd: 0.006,
      costUnknown: true,
    });
  });

  it("settles timeouts, malformed bodies, network errors and aborts as unresolved reservations", async () => {
    const timeoutTracker = cappedTracker(0.01);
    const timeoutProvider = cappedProvider(
      async (_url, init) => {
        const deferred = Promise.withResolvers<Response>();
        init?.signal?.addEventListener("abort", () => deferred.reject(new Error("timed out")), { once: true });
        return await deferred.promise;
      },
      { timeoutMs: 5, maxRetries: 0 },
    );
    await expect(timeoutProvider.decide(context(trackerGate(timeoutTracker)))).rejects.toMatchObject({
      code: "network_error",
    });
    expect(timeoutTracker.snapshot()).toMatchObject({
      attemptCount: 1,
      costKnownUsd: 0,
      costReservedUsd: 0,
      costUnresolvedUsd: 0.006,
      costUnknown: true,
    });

    let malformedCalls = 0;
    const malformedTracker = cappedTracker(0.01);
    const malformedProvider = cappedProvider(
      async () => {
        malformedCalls++;
        return new Response("{not json", { status: 200, headers: { "content-type": "application/json" } });
      },
      { maxRetries: 0 },
    );
    await expect(malformedProvider.decide(context(trackerGate(malformedTracker)))).rejects.toMatchObject({
      code: "network_error",
    });
    expect(malformedCalls).toBe(1);
    expect(malformedTracker.snapshot()).toMatchObject({
      attemptCount: 1,
      costKnownUsd: 0,
      costReservedUsd: 0,
      costUnresolvedUsd: 0.006,
      costUnknown: true,
    });

    const networkTracker = cappedTracker(0.01);
    const networkProvider = cappedProvider(
      async () => {
        throw new Error("connection refused");
      },
      { maxRetries: 0 },
    );
    await expect(networkProvider.decide(context(trackerGate(networkTracker)))).rejects.toMatchObject({
      code: "network_error",
    });
    expect(networkTracker.snapshot()).toMatchObject({
      attemptCount: 1,
      costUnresolvedUsd: 0.006,
      costReservedUsd: 0,
      costUnknown: true,
    });

    const abortController = new AbortController();
    let abortCalls = 0;
    const abortTracker = cappedTracker(0.01);
    const abortProvider = cappedProvider(
      async (_url, init) => {
        abortCalls++;
        const deferred = Promise.withResolvers<Response>();
        init?.signal?.addEventListener("abort", () => deferred.reject(new Error("aborted")), { once: true });
        setTimeout(() => abortController.abort(), 5);
        return await deferred.promise;
      },
      { maxRetries: 3, timeoutMs: 5000 },
    );
    await expect(
      abortProvider.decide(context(trackerGate(abortTracker)), abortController.signal),
    ).rejects.toMatchObject({ code: "aborted" });
    expect(abortCalls).toBe(1);
    expect(abortTracker.snapshot()).toMatchObject({
      attemptCount: 1,
      costKnownUsd: 0,
      costReservedUsd: 0,
      costUnresolvedUsd: 0.006,
      costUnknown: true,
    });
  });

  it("fails closed before any fetch when contextSize, pricing or the budget gate is missing and never uses a byte heuristic", async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls++;
      return okDecision({ prompt_tokens: 4, completion_tokens: 2 });
    };

    const missingContextTracker = cappedTracker(0.01);
    const missingContextProvider = new OpenAICompatProvider({
      baseUrl: "http://127.0.0.1:9/v1",
      model: "paid",
      inputPrice: 1000,
      outputPrice: 1000,
      maxOutputTokens: 2,
      costCapUsd: 0.01,
      maxRetries: 0,
      fetchImpl,
    });
    await expect(
      missingContextProvider.decide(context(trackerGate(missingContextTracker))),
    ).rejects.toMatchObject({ code: "cost_limit" });
    expect(calls).toBe(0);
    expect(missingContextTracker.snapshot().attemptCount).toBe(0);

    const incompletePricesTracker = cappedTracker(0.01);
    const incompletePricesProvider = new OpenAICompatProvider({
      baseUrl: "http://127.0.0.1:9/v1",
      model: "paid",
      inputPrice: 1000,
      contextSize: 4,
      maxOutputTokens: 2,
      costCapUsd: 0.01,
      maxRetries: 0,
      fetchImpl,
    });
    await expect(
      incompletePricesProvider.decide(context(trackerGate(incompletePricesTracker))),
    ).rejects.toMatchObject({ code: "cost_limit" });
    expect(calls).toBe(0);
    expect(incompletePricesTracker.snapshot().attemptCount).toBe(0);

    const noGateProvider = new OpenAICompatProvider({
      baseUrl: "http://127.0.0.1:9/v1",
      model: "paid",
      inputPrice: 1000,
      outputPrice: 1000,
      contextSize: 4,
      maxOutputTokens: 2,
      costCapUsd: 0.01,
      maxRetries: 0,
      fetchImpl,
    });
    await expect(noGateProvider.decide(context(undefined))).rejects.toMatchObject({ code: "cost_limit" });
    expect(calls).toBe(0);

    // The body is tiny (>1 token by bytes / 2), but the verified context window
    // makes the worst-case request (100+1)*$0.001 = $0.101 exceed the $0.01 cap.
    const heuristicTracker = cappedTracker(0.01);
    const heuristicProvider = new OpenAICompatProvider({
      baseUrl: "http://127.0.0.1:9/v1",
      model: "paid",
      inputPrice: 1000,
      outputPrice: 1000,
      contextSize: 100,
      maxOutputTokens: 1,
      costCapUsd: 0.01,
      maxRetries: 0,
      fetchImpl,
    });
    const heuristicError = await heuristicProvider
      .decide(context(trackerGate(heuristicTracker)))
      .then(() => null, (err: unknown) => err);
    expect(heuristicError).toMatchObject({ code: "cost_limit" });
    expect(String((heuristicError as ProviderError).message)).toContain("Model budget exhausted");
    expect(calls).toBe(0);
    expect(heuristicTracker.snapshot().attemptCount).toBe(0);
  });

  it("marks missing or partial usage on a 200 as unknown, retains the unresolved reservation, and blocks the next attempt", async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls++;
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ plan: [], done: true }) } }],
          usage: { prompt_tokens: 4 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const tracker = cappedTracker(0.01);
    const provider = cappedProvider(fetchImpl, { maxRetries: 0 });
    const decision = await provider.decide(context(trackerGate(tracker)));
    expect(decision.done).toBe(true);
    expect(decision.usage).toMatchObject({
      budgetSettled: true,
      costKind: "unknown",
      costUsd: null,
    });
    expect(tracker.snapshot()).toMatchObject({
      attemptCount: 1,
      costKnownUsd: 0,
      costReservedUsd: 0,
      costUnresolvedUsd: 0.006,
      costUnknown: true,
    });

    const secondError = await provider
      .decide(context(trackerGate(tracker)))
      .then(() => null, (err: unknown) => err);
    expect(secondError).toMatchObject({ code: "cost_limit" });
    expect(calls).toBe(1);
    expect(tracker.snapshot().attemptCount).toBe(1);
  });

  it("admits only one of two concurrent reservations when both cannot fit under the cap", async () => {
    const tracker = cappedTracker(0.01);
    const gate = trackerGate(tracker);
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls++;
      const delay = Promise.withResolvers<void>();
      setTimeout(delay.resolve, 10);
      await delay.promise;
      return okDecision({ prompt_tokens: 4, completion_tokens: 2 });
    };
    const providerA = cappedProvider(fetchImpl, { maxRetries: 0 });
    const providerB = cappedProvider(fetchImpl, { maxRetries: 0 });
    const results = await Promise.allSettled([
      providerA.decide(context(gate)),
      providerB.decide(context(gate)),
    ]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({ code: "cost_limit" });
    expect(calls).toBe(1);
    expect(tracker.snapshot()).toMatchObject({
      attemptCount: 1,
      costKnownUsd: 0.006,
      costReservedUsd: 0,
      costUnresolvedUsd: 0,
      costUnknown: false,
    });
  });

  it("keeps no-cap retry behavior unchanged: no reservation, no settle calls, no max_tokens", async () => {
    const tracker = new BudgetTracker(cappedBaseConfig);
    let settleCalls = 0;
    const gate: NonNullable<BoundedObservationContext["modelBudget"]> = {
      consumeAttempt: (maximumCostUsd) => tracker.tryConsumeModelAttempt(maximumCostUsd),
      settleAttempt: () => {
        settleCalls++;
      },
    };
    let calls = 0;
    const bodies: Array<{ max_tokens?: number }> = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      calls++;
      bodies.push(JSON.parse(String(init?.body)) as { max_tokens?: number });
      if (calls === 1) {
        return new Response(JSON.stringify({ error: "rate limited" }), {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "0" },
        });
      }
      return okDecision();
    };
    const provider = new OpenAICompatProvider({
      baseUrl: "http://127.0.0.1:9/v1",
      model: "m",
      inputPrice: 1,
      outputPrice: 2,
      maxRetries: 1,
      maxRetryDelayMs: 0,
      fetchImpl,
    });
    const decision = await provider.decide(context(gate));
    expect(decision.done).toBe(true);
    expect(decision.usage?.budgetSettled).toBeUndefined();
    expect(decision.usage?.costKind).toBe("estimate");
    expect(calls).toBe(2);
    expect(settleCalls).toBe(0);
    expect(bodies[0]?.max_tokens).toBeUndefined();
    expect(tracker.counts.attemptCount).toBe(2);
    expect(tracker.snapshot()).toMatchObject({
      costKnownUsd: 0,
      costReservedUsd: 0,
      costUnresolvedUsd: 0,
      costUnknown: false,
    });
  });
});
