import path from "node:path";
import { PNG } from "pngjs";
import { afterEach, describe, expect, it } from "vitest";
import type { ObservationMode } from "../../src/contracts/manifest.js";
import type { Observation } from "../../src/contracts/observation.js";
import { ScreenshotManager } from "../../src/evidence/screenshots.js";
import { ExplorePolicy } from "../../src/policies/explore-policy.js";
import { emptyMemory, type PolicyContext } from "../../src/policies/policy.js";
import { OpenAICompatProvider } from "../../src/policies/providers/openai-compat.js";
import {
  ProviderError,
  type BoundedObservationContext,
  type ModelBudgetGate,
  type ModelDecision,
  type ModelProvider,
} from "../../src/policies/providers/provider.js";
import { removeDir, tempDir } from "../helpers.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) removeDir(d);
});

function makePng(
  width: number,
  height: number,
  pixel: (x: number, y: number) => [number, number, number],
): Buffer {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b] = pixel(x, y);
      const i = (y * width + x) * 4;
      png.data[i] = r;
      png.data[i + 1] = g;
      png.data[i + 2] = b;
      png.data[i + 3] = 255;
    }
  }
  return PNG.sync.write(png);
}

function observation(overrides: Partial<Observation> = {}): Observation {
  return {
    observationId: "obs_000001",
    runId: "run_test0001",
    seq: 1,
    capturedAt: "2026-01-01T00:00:00.000Z",
    viewportCss: { width: 1440, height: 900 },
    imagePixels: { width: 1440, height: 900 },
    screenshotRelPath: null,
    fullPngRelPath: null,
    url: "http://127.0.0.1:1234/index.html",
    title: "Fixture",
    textSummary: "Menu",
    interactiveCount: 2,
    visualHash: "0000000000000000",
    visualHashMasked: "0000000000000000",
    probe: null,
    ...overrides,
  };
}

function context(overrides: Partial<PolicyContext> = {}): PolicyContext {
  const goal = "Reach level 2";
  return {
    runId: "run_test0001",
    runDir: process.cwd(),
    scenario: {
      id: "sc",
      targetId: "t",
      mode: "explore",
      profile: "desktop",
      preset: "explore",
      goal,
      allowReload: true,
    },
    goal,
    allowReload: true,
    observation: observation(),
    memory: emptyMemory(goal),
    stepIndex: 0,
    remainingActions: 10,
    maxActions: 20,
    ...overrides,
  };
}

class CapturingProvider implements ModelProvider {
  readonly name = "capture";
  readonly wantsImage: boolean;
  inputs: BoundedObservationContext[] = [];
  private readonly decision: ModelDecision;

  constructor(opts: { wantsImage?: boolean; decision?: ModelDecision } = {}) {
    this.wantsImage = opts.wantsImage === true;
    this.decision = opts.decision ?? {
      plan: [{ action: { kind: "tap", at: { x: 0.5, y: 0.5 } } }],
      confidence: 0.9,
    };
  }

  async decide(input: BoundedObservationContext): Promise<ModelDecision> {
    this.inputs.push(input);
    return this.decision;
  }
}

function boundedInput(overrides: Partial<BoundedObservationContext> = {}): BoundedObservationContext {
  return {
    runId: "run_test0001",
    goal: "Reach level 2",
    stepIndex: 0,
    maxSteps: 10,
    allowReload: false,
    allowedActions: ["tap", "wait"],
    observation: {
      observationId: "obs_000001",
      seq: 1,
      url: "http://127.0.0.1:1234/index.html",
      title: "Fixture",
      textSummary: "Menu",
      probe: null,
      viewportCss: { width: 1440, height: 900 },
    },
    memory: { currentScreen: "menu", knownControls: [], lastSteps: [], findings: [] },
    screenshotDataUrl: null,
    ...overrides,
  };
}

function makeGate(maxCalls: number, reason: "budget_limit" | "time_limit" = "budget_limit") {
  let consumed = 0;
  const gate: ModelBudgetGate & { consumed: () => number } = {
    consumeAttempt() {
      consumed++;
      if (consumed > maxCalls) {
        return { ok: false, reason, detail: `limit ${maxCalls}` };
      }
      return { ok: true };
    },
    consumed: () => consumed,
  };
  return gate;
}

async function captureProviderError(promise: Promise<unknown>): Promise<ProviderError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(ProviderError);
    return err as ProviderError;
  }
  throw new Error("expected provider rejection");
}

describe("GT-04 screenshot canonical path", () => {
  it("tracks canonicalRelPath across saved, duplicate and quota-dropped frames", () => {
    const dir = tempDir("gqa-gt04-");
    dirs.push(dir);
    const mgr = new ScreenshotManager(dir, 10_000_000);
    const png = makePng(80, 80, (x) => (x < 40 ? [10, 10, 10] : [240, 240, 240]));
    const first = mgr.savePng(png, { observationId: "obs_000001", seq: 1 });
    expect(first.canonicalRelPath).toBe("artifacts/obs_000001_thumb.jpg");
    const dup = mgr.savePng(png, { observationId: "obs_000002", seq: 2 });
    expect(dup.duplicate).toBe(true);
    expect(dup.thumb).toBeNull();
    expect(dup.canonicalRelPath).toBe(first.thumb!.relPath);

    const dropDir = tempDir("gqa-gt04-drop-");
    dirs.push(dropDir);
    const dropMgr = new ScreenshotManager(dropDir, 1024);
    const bigPng = makePng(400, 400, (x, y) => [(x * 3) % 256, (y * 5) % 256, 90]);
    const dropped = dropMgr.savePng(bigPng, { observationId: "obs_000001", seq: 1 });
    expect(dropped.dropped).toBe(true);
    expect(dropped.canonicalRelPath).toBeNull();
    // Duplicate of a frame that was never saved: still no canonical artifact.
    const dupAfterDrop = dropMgr.savePng(bigPng, { observationId: "obs_000002", seq: 2 });
    expect(dupAfterDrop.duplicate).toBe(true);
    expect(dupAfterDrop.canonicalRelPath).toBeNull();
  });
});

describe("GT-05 observation modes and findings", () => {
  it("passes probe null in visual-only and the read-only probe in assisted-readonly/fixture", async () => {
    const probe = { screen: "menu", hint: { kind: "tap", at: { x: 0.5, y: 0.5 } } };
    const cases: Array<{ mode: ObservationMode; expectProbe: unknown }> = [
      { mode: "visual-only", expectProbe: null },
      { mode: "assisted-readonly", expectProbe: probe },
      { mode: "fixture", expectProbe: probe },
    ];
    for (const c of cases) {
      const provider = new CapturingProvider();
      const policy = new ExplorePolicy({ provider, observationMode: c.mode });
      const gate = makeGate(3);
      await policy.decide(
        context({
          observation: observation({ probe }),
          observationMode: c.mode,
          modelBudget: gate,
        }),
      );
      expect(provider.inputs).toHaveLength(1);
      expect(provider.inputs[0]!.observation.probe).toEqual(c.expectProbe);
      expect(provider.inputs[0]!.modelBudget).toBe(gate);
    }

    // Constructor option omitted: falls back to ctx.observationMode, then visual-only.
    const ctxProvider = new CapturingProvider();
    const ctxPolicy = new ExplorePolicy({ provider: ctxProvider });
    await ctxPolicy.decide(
      context({ observation: observation({ probe }), observationMode: "assisted-readonly" }),
    );
    expect(ctxProvider.inputs[0]!.observation.probe).toEqual(probe);
  });

  it("prefers the ephemeral current frame over disk artifacts", async () => {
    const provider = new CapturingProvider({ wantsImage: true });
    const policy = new ExplorePolicy({ provider, observationMode: "visual-only" });
    const decision = await policy.decide(
      context({ currentFrameDataUrl: "data:image/jpeg;base64,AAAA" }),
    );
    expect(provider.inputs[0]!.screenshotDataUrl).toBe("data:image/jpeg;base64,AAAA");
    expect(decision.findings?.some((f) => f.class === "environment_limited") ?? false).toBe(false);
  });

  it("emits an environment_limited finding when visual input is unavailable", async () => {
    const provider = new CapturingProvider({ wantsImage: true });
    const policy = new ExplorePolicy({ provider, observationMode: "visual-only" });
    const decision = await policy.decide(context());
    expect(provider.inputs[0]!.screenshotDataUrl).toBeNull();
    const finding = decision.findings?.find((f) => f.class === "environment_limited");
    expect(finding).toBeDefined();
    expect(finding!.severity).toBe("P2");
    expect(finding!.confidence).toBe("high");
    expect(finding!.category).toBe("environment");
    expect(finding!.origin).toBe("model");
    expect(finding!.title).toBe("Visual input unavailable");
    expect(finding!.evidenceIds).toEqual(["obs_000001"]);
    expect(decision.note).toContain("visual_input_unavailable");
  });

  it("maps model proposedFindings to UX_review findings with bounded fields", async () => {
    const provider = new CapturingProvider({
      decision: {
        plan: [{ action: { kind: "tap", at: { x: 0.5, y: 0.5 } } }],
        confidence: 0.9,
        proposedFindings: [
          {
            severity: "P2",
            title: "T".repeat(200),
            expected: "E".repeat(450),
            observed: "O".repeat(700),
            observationId: "obs_000009",
            evidenceIds: ["obs_000001", "obs_000009", "art_0001"],
          },
          { severity: "P3", confidence: "high", title: "Button misaligned" },
        ],
      },
    });
    const policy = new ExplorePolicy({ provider });
    const decision = await policy.decide(context());
    const findings = decision.findings ?? [];
    expect(findings).toHaveLength(2);
    const first = findings[0]!;
    expect(first.origin).toBe("model");
    expect(first.class).toBe("UX_review");
    expect(first.category).toBe("ux");
    expect(first.confidence).toBe("medium");
    expect(first.title).toHaveLength(160);
    expect(first.description.length).toBeLessThanOrEqual(600);
    expect(first.expected).toHaveLength(400);
    expect(first.observed).toHaveLength(600);
    expect(first.observationId).toBe("obs_000009");
    expect(first.evidenceIds).toEqual(["obs_000009", "obs_000001", "art_0001"]);
    const second = findings[1]!;
    expect(second.severity).toBe("P3");
    expect(second.confidence).toBe("high");
    expect(second.evidenceIds).toEqual(["obs_000001"]);
  });

  it("does not surface model findings on low-confidence wait fallbacks", async () => {
    const provider = new CapturingProvider({
      decision: {
        plan: [{ action: { kind: "tap", at: { x: 0.5, y: 0.5 } } }],
        confidence: 0.1,
        proposedFindings: [{ severity: "P1", title: "Hallucinated issue" }],
      },
    });
    const policy = new ExplorePolicy({ provider });
    const decision = await policy.decide(context());
    expect(decision.note).toBe("low_confidence_single_step");
    expect(decision.findings ?? []).toHaveLength(0);
  });
});

describe("GT-05/GT-06 OpenAICompatProvider", () => {
  function chatResponse(content: string): Response {
    return new Response(
      JSON.stringify({ choices: [{ message: { content } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }

  it("omits the probe key when null and keeps it when present", async () => {
    const bodies: string[] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as {
        messages: Array<{ role: string; content: unknown }>;
      };
      const lastMsg = body.messages[body.messages.length - 1]!;
      const userContent = lastMsg.content as Array<{ type: string; text?: string }>;
      bodies.push(userContent[0]!.text ?? "");
      return chatResponse(JSON.stringify({ plan: [], done: true }));
    };
    const provider = new OpenAICompatProvider({
      baseUrl: "http://127.0.0.1:9/v1",
      model: "test-model",
      fetchImpl,
    });
    await provider.decide(boundedInput());
    expect(bodies[0]).not.toContain("probe");

    await provider.decide(
      boundedInput({
        observation: {
          ...boundedInput().observation,
          probe: { screen: "menu", hint: { kind: "tap", at: { x: 0.5, y: 0.5 } } },
        },
      }),
    );
    expect(bodies[1]).toContain('"probe"');
    expect(bodies[1]).toContain('"screen":"menu"');
  });

  it("parses bounded proposedFindings, truncating strings and dropping invalid entries", async () => {
    const payload = {
      plan: [],
      done: true,
      proposedFindings: [
        {
          severity: "P1",
          confidence: "high",
          title: "T".repeat(300),
          expected: "E".repeat(500),
          observed: "O".repeat(700),
          observationId: "o".repeat(80),
          evidenceIds: ["a", "b", "c", "d", "e"],
        },
        { severity: "P9", title: "bad severity" },
        { severity: "P2", title: "" },
        { severity: "P2", title: "extra key", bogus: 1 },
        { severity: "P3", title: "valid two" },
        { severity: "P2", title: "valid three" },
        { severity: "P2", title: "valid four" },
        { severity: "P2", title: "valid five" },
        { severity: "P2", title: "valid six" },
      ],
    };
    const fetchImpl: typeof fetch = async () => chatResponse(JSON.stringify(payload));
    const provider = new OpenAICompatProvider({
      baseUrl: "http://127.0.0.1:9/v1",
      model: "test-model",
      fetchImpl,
    });
    const decision = await provider.decide(boundedInput());
    const findings = decision.proposedFindings ?? [];
    expect(findings).toHaveLength(5);
    const first = findings[0]!;
    expect(first.severity).toBe("P1");
    expect(first.title).toHaveLength(160);
    expect(first.expected).toHaveLength(400);
    expect(first.observed).toHaveLength(600);
    expect(first.observationId).toHaveLength(64);
    expect(first.evidenceIds).toEqual(["a", "b", "c", "d"]);
    const titles = findings.map((f) => f.title);
    expect(titles).not.toContain("bad severity");
    expect(titles).not.toContain("extra key");
    expect(titles).toContain("valid two");
    expect(titles).not.toContain("valid six");
  });

  it("consumes a budget attempt before every retry and rejects with budget_exhausted", async () => {
    const order: string[] = [];
    let fetches = 0;
    const fetchImpl: typeof fetch = async () => {
      fetches++;
      order.push("fetch");
      return new Response("busy", { status: 429, headers: { "retry-after": "0" } });
    };
    const gate = makeGate(1);
    const trackedGate: ModelBudgetGate = {
      consumeAttempt() {
        order.push("consume");
        return gate.consumeAttempt();
      },
    };
    const provider = new OpenAICompatProvider({
      baseUrl: "http://127.0.0.1:9/v1",
      model: "test-model",
      maxRetries: 2,
      maxRetryDelayMs: 0,
      fetchImpl,
    });
    const err = await captureProviderError(
      provider.decide(boundedInput({ modelBudget: trackedGate })),
    );
    expect(err.code).toBe("budget_exhausted");
    expect(err.message).toContain("Model budget exhausted");
    expect(fetches).toBe(1);
    expect(gate.consumed()).toBe(2);
    expect(order).toEqual(["consume", "fetch", "consume"]);
  });

  it("consumes an attempt for each server-error retry and maps time_limit", async () => {
    let fetches = 0;
    const fetchImpl: typeof fetch = async () => {
      fetches++;
      return new Response("oops", { status: 500 });
    };
    const gate = makeGate(2);
    const provider = new OpenAICompatProvider({
      baseUrl: "http://127.0.0.1:9/v1",
      model: "test-model",
      maxRetries: 2,
      maxRetryDelayMs: 0,
      fetchImpl,
    });
    const err = await captureProviderError(provider.decide(boundedInput({ modelBudget: gate })));
    expect(err.code).toBe("budget_exhausted");
    expect(fetches).toBe(2);
    expect(gate.consumed()).toBe(3);

    const timeGate = makeGate(0, "time_limit");
    const timeProvider = new OpenAICompatProvider({
      baseUrl: "http://127.0.0.1:9/v1",
      model: "test-model",
      maxRetries: 0,
      maxRetryDelayMs: 0,
      fetchImpl,
    });
    const timeErr = await captureProviderError(
      timeProvider.decide(boundedInput({ modelBudget: timeGate })),
    );
    expect(timeErr.code).toBe("time_limit");
    expect(fetches).toBe(2);
  });
});
