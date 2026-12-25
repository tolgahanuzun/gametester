import { describe, expect, it } from "vitest";
import type { Observation } from "../../src/contracts/observation.js";
import { ExplorePolicy } from "../../src/policies/explore-policy.js";
import { emptyMemory, type PolicyContext } from "../../src/policies/policy.js";
import { OpenAICompatProvider, buildDecisionUserText } from "../../src/policies/providers/openai-compat.js";
import type { BoundedObservationContext, ModelDecision, ModelProvider } from "../../src/policies/providers/provider.js";

function observation(overrides: Partial<Observation> = {}): Observation {
  return {
    observationId: "obs_000001",
    runId: "run_ctx",
    seq: 1,
    capturedAt: "2026-01-01T00:00:00.000Z",
    viewportCss: { width: 1440, height: 900 },
    imagePixels: { width: 1440, height: 900 },
    screenshotRelPath: null,
    fullPngRelPath: null,
    url: "http://127.0.0.1:1234/index.html",
    title: "Game",
    textSummary: "Menu",
    interactiveCount: 2,
    visualHash: "0000000000000000",
    visualHashMasked: "0000000000000000",
    probe: null,
    ...overrides,
  };
}

function policyContext(overrides: Partial<PolicyContext> = {}): PolicyContext {
  return {
    runId: "run_ctx",
    runDir: process.cwd(),
    scenario: {
      id: "sc",
      targetId: "t",
      mode: "explore",
      profile: "desktop",
      preset: "explore",
      goal: "Reach level 2",
      allowReload: false,
      observationMode: "visual-only",
    },
    goal: "Reach level 2",
    allowReload: false,
    observation: observation(),
    memory: emptyMemory("Reach level 2"),
    stepIndex: 0,
    remainingActions: 10,
    maxActions: 20,
    observationMode: "visual-only",
    ...overrides,
  };
}

class CapturingProvider implements ModelProvider {
  readonly name = "capture";
  readonly wantsImage = true;
  readonly fixtureProvider = false;
  readonly inputs: BoundedObservationContext[] = [];
  constructor(private readonly responses: ModelDecision[]) {}
  async decide(input: BoundedObservationContext): Promise<ModelDecision> {
    this.inputs.push(input);
    return this.responses[Math.min(this.inputs.length - 1, this.responses.length - 1)] ?? { plan: [] };
  }
}

describe("compact bounded exploration context", () => {
  it("bounds memory and observation text instead of serializing full history", () => {
    const input: BoundedObservationContext = {
      runId: "r",
      goal: "goal",
      stepIndex: 50,
      maxSteps: 100,
      allowReload: false,
      allowedActions: ["tap", "wait"],
      observation: {
        observationId: "obs_1",
        seq: 50,
        url: "http://127.0.0.1/" + "u".repeat(500),
        title: "T".repeat(500),
        textSummary: "X".repeat(5000),
        probe: null,
        viewportCss: { width: 800, height: 600 },
      },
      memory: {
        currentScreen: "screen".repeat(200),
        knownControls: Array.from({ length: 30 }, (_, i) => `control-${i}-` + "c".repeat(200)),
        lastSteps: Array.from({ length: 40 }, (_, i) => `step-${i}-` + "s".repeat(300)),
        failedMoves: Array.from({ length: 30 }, (_, i) => `fail-${i}-` + "f".repeat(200)),
        findings: Array.from({ length: 30 }, (_, i) => `finding-${i}-` + "z".repeat(300)),
        learnedMechanics: "M".repeat(5000),
        levelStrategy: "L".repeat(5000),
        levelProgress: "P".repeat(5000),
      },
      screenshotDataUrl: null,
    };
    const text = buildDecisionUserText(input);
    // Expanded memory/context window keeps accumulated mechanics and recent steps
    // while still bounding unbounded history (no raw 5KB+ observation dumps or probes).
    expect(text.length).toBeLessThan(40_000);
    expect(text).toContain("step-39-");
    expect(text).toContain("fail-29-");
    expect(text).not.toContain("probe");
    expect(text).not.toContain("X".repeat(2000));
  });

  it("keeps visual-only black-box context free of source analysis and probes, while source-aware modes retain them", async () => {
    const visualProvider = new CapturingProvider([{ plan: [{ action: { kind: "wait", durationMs: 100 } }] }]);
    const visualPolicy = new ExplorePolicy({ provider: visualProvider, observationMode: "visual-only" });
    await visualPolicy.decide(policyContext({
      projectAnalysisSummary: "Secret source summary",
      observation: observation({ probe: { screen: "hidden" } }),
    }));
    expect(visualProvider.inputs[0]!.projectAnalysisSummary).toBeUndefined();
    expect(visualProvider.inputs[0]!.observation.probe).toBeNull();

    const assistedProvider = new CapturingProvider([{ plan: [{ action: { kind: "wait", durationMs: 100 } }] }]);
    const assistedPolicy = new ExplorePolicy({ provider: assistedProvider, observationMode: "assisted-readonly" });
    await assistedPolicy.decide(policyContext({
      scenario: { ...policyContext().scenario, observationMode: "assisted-readonly" },
      observationMode: "assisted-readonly",
      projectAnalysisSummary: "Authorized summary",
      observation: observation({ probe: { screen: "menu" } }),
    }));
    expect(assistedProvider.inputs[0]!.projectAnalysisSummary).toBe("Authorized summary");
    expect(assistedProvider.inputs[0]!.observation.probe).toEqual({ screen: "menu" });
  });

  it("uses the native-size JPEG and lazily requests a higher-quality JPEG after invalid output", async () => {
    const provider = new CapturingProvider([
      { plan: [], done: false, note: "invalid_model_output", confidence: 0 },
      { plan: [{ action: { kind: "wait", durationMs: 100 } }], confidence: 0.9 },
    ]);
    const policy = new ExplorePolicy({ provider });
    const base = policyContext({
      currentFrameDataUrl: "data:image/jpeg;base64,MODEL",
      recoveryFrameDataUrl: () => "data:image/jpeg;base64,HIGHQUALITY",
    });
    await policy.decide(base);
    expect(provider.inputs[0]!.screenshotDataUrl).toBe("data:image/jpeg;base64,MODEL");
    await policy.decide(base);
    expect(provider.inputs[1]!.screenshotDataUrl).toBe("data:image/jpeg;base64,HIGHQUALITY");
    await policy.decide(base);
    expect(provider.inputs[2]!.screenshotDataUrl).toBe("data:image/jpeg;base64,MODEL");
  });

  it("truncates unguarded multi-action plans to one action and keeps guarded sequences up to three", async () => {
    const unguarded = new CapturingProvider([{
      plan: [
        { action: { kind: "tap", at: { x: 0.2, y: 0.2 } } },
        { action: { kind: "tap", at: { x: 0.4, y: 0.4 } } },
      ],
    }]);
    const unguardedPolicy = new ExplorePolicy({ provider: unguarded });
    const d1 = await unguardedPolicy.decide(policyContext());
    expect(d1.plan).toHaveLength(1);

    const guarded = new CapturingProvider([{
      plan: [
        {
          action: { kind: "tap", at: { x: 0.2, y: 0.2 } },
          postcondition: { type: "probe", path: "screen", op: "eq", value: "level1" },
        },
        { action: { kind: "tap", at: { x: 0.4, y: 0.4 } } },
      ],
    }]);
    const guardedPolicy = new ExplorePolicy({ provider: guarded });
    const d2 = await guardedPolicy.decide(policyContext({ observationMode: "assisted-readonly" }));
    expect(d2.plan).toHaveLength(2);
    expect(d2.plan[0]!.postcondition).toEqual({ type: "probe", path: "screen", op: "eq", value: "level1" });
    const blackBox = await new ExplorePolicy({ provider: guarded }).decide(policyContext());
    expect(blackBox.plan).toHaveLength(1);
    expect(blackBox.plan[0]!.postcondition).toBeUndefined();

    const partialGuard = new CapturingProvider([{
      plan: [
        { action: { kind: "tap", at: { x: 0.2, y: 0.2 } } },
        { action: { kind: "tap", at: { x: 0.4, y: 0.4 } } },
        { action: { kind: "tap", at: { x: 0.6, y: 0.6 } } },
      ],
    }]);
    const partialPolicy = new ExplorePolicy({ provider: partialGuard });
    const d3 = await partialPolicy.decide(policyContext());
    expect(d3.plan).toHaveLength(1);
  });

  it("bounds OpenAI-compatible history, strips stale images and reports request bytes + estimate cost kind", async () => {
    const bodies: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { messages: Array<{ role: string; content: unknown }> };
      bodies.push(body);
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ plan: [], done: false }) } }],
          usage: { prompt_tokens: 50, completion_tokens: 10 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const provider = new OpenAICompatProvider({
      baseUrl: "http://127.0.0.1:9/v1",
      model: "m",
      inputPrice: 1,
      outputPrice: 2,
      fetchImpl,
    });
    for (let i = 0; i < 8; i++) {
      const decision = await provider.decide({
        runId: "run_hist",
        goal: "Reach level 2",
        stepIndex: i,
        maxSteps: 20,
        allowReload: false,
        allowedActions: ["tap", "wait"],
        observation: {
          observationId: `obs_${i}`,
          seq: i,
          url: "http://127.0.0.1/",
          title: "Game",
          textSummary: "Menu",
          probe: null,
          viewportCss: { width: 1440, height: 900 },
        },
        memory: { currentScreen: "menu", knownControls: [], lastSteps: [], findings: [] },
        screenshotDataUrl: "data:image/jpeg;base64,AAAA",
      });
      expect(decision.usage?.inputBytes).toBeGreaterThan(100);
      expect(decision.usage?.costKind).toBe("estimate");
    }
    const last = bodies[bodies.length - 1]!;
    expect(last.messages.length).toBeLessThanOrEqual(7);
    expect(JSON.stringify(last.messages[1])).toContain("Reach level 2");
    expect(JSON.stringify(last.messages).match(/image_url/g)?.length).toBe(2); // one image part, with URL key
    expect(last.messages[0]!.role).toBe("system");
    // Older user turns no longer carry image payloads.
    const oldUser = last.messages[2] as { role: string; content: Array<{ type: string; text?: string }> };
    expect(oldUser.role).toBe("user");
    expect(JSON.stringify(oldUser.content)).toContain("[screenshot omitted]");
    expect(JSON.stringify(oldUser.content)).not.toContain("image_url");
  });
});
