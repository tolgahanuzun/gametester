import fs from "node:fs";
import path from "node:path";
import type { Scenario } from "../contracts/manifest.js";
import { RouteSchema, type RouteStep } from "../contracts/manifest.js";
import type { PlayPolicy, PolicyContext, PolicyDecision } from "./policy.js";

export function resolveScenarioSteps(scenario: Scenario, baseDir: string): RouteStep[] {
  if (scenario.steps && scenario.steps.length > 0) return scenario.steps;
  if (scenario.route) {
    const routePath = path.isAbsolute(scenario.route)
      ? scenario.route
      : path.resolve(baseDir, scenario.route);
    const raw = JSON.parse(fs.readFileSync(routePath, "utf-8")) as unknown;
    const parsed = RouteSchema.safeParse(raw);
    if (!parsed.success) {
      throw new Error(
        `Invalid route file ${routePath}: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
      );
    }
    return parsed.data.steps;
  }
  return [];
}

/** Replays a known route step by step and hands postconditions to the runner. */
export class ReplayPolicy implements PlayPolicy {
  readonly name = "replay";
  private cursor = 0;
  private readonly boundaries: Set<number>;

  constructor(
    private readonly steps: RouteStep[],
    sessionBoundaries: readonly number[] = [],
  ) {
    this.boundaries = new Set(sessionBoundaries);
  }

  get totalSteps(): number {
    return this.steps.length;
  }

  async decide(_ctx: PolicyContext): Promise<PolicyDecision> {
    const stepIndex = this.cursor;
    const step = this.steps[stepIndex];
    if (!step) {
      return { plan: [], done: true, source: "replay" };
    }
    this.cursor++;
    return {
      plan: [
        {
          spec: step.action,
          postcondition: step.postcondition,
          ...(step.expectedVisualChange !== undefined ? { expectedVisualChange: step.expectedVisualChange } : {}),
          ...(step.timing ? { recordedTiming: step.timing } : {}),
          ...(this.boundaries.has(stepIndex) ? { reloadBefore: true } : {}),
          description: step.description ?? `step ${this.cursor}/${this.steps.length} ${step.action.kind}`,
          screenshot: step.screenshot,
        },
      ],
      source: "replay",
    };
  }
}

/** Smoke: optional known steps, otherwise a short settle wait. */
export class SmokePolicy implements PlayPolicy {
  readonly name = "smoke";
  private readonly replay: ReplayPolicy;
  private defaultDone = false;

  constructor(steps: RouteStep[]) {
    this.replay = new ReplayPolicy(steps);
  }

  async decide(ctx: PolicyContext): Promise<PolicyDecision> {
    if (this.replay.totalSteps > 0) return this.replay.decide(ctx);
    if (this.defaultDone) return { plan: [], done: true, source: "smoke" };
    this.defaultDone = true;
    return {
      plan: [{ spec: { kind: "wait", durationMs: 400 }, description: "smoke settle" }],
      source: "smoke",
    };
  }
}
