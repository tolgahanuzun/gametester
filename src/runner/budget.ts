export interface BudgetConfig {
  maxWallMs: number;
  maxActions: number;
  /** Hard cap on validated model decisions. 0 disables model requests. */
  maxModelCalls: number;
  /** Hard cap on real provider request attempts (including retries). Defaults to maxModelCalls. */
  maxModelAttempts?: number;
  /** Optional hard USD cost cap. Requires known pricing + reported usage. */
  maxCostUsd?: number;
  /** Whether this provider's cost can be accounted reliably (default "none" = no cost cap configured). */
  costAccounting?: "known" | "unknown" | "none";
  maxArtifactBytes: number;
  maxIdleMs: number;
}

export interface BudgetSnapshot {
  elapsedWallMs: number;
  actionsCount: number;
  modelCallsCount: number;
  decisionCount: number;
  attemptCount: number;
  artifactBytes: number;
  idleMs: number;
  costKnownUsd: number;
  /** Reserved USD for in-flight provider attempts not yet settled. */
  costReservedUsd: number;
  /** Reserved USD from attempts whose actual cost could not be determined. */
  costUnresolvedUsd: number;
  costUnknown: boolean;
}

export type BudgetStopReason = "time_limit" | "budget_limit" | "cost_limit";

export type BudgetCheck =
  | { ok: true }
  | { ok: false; reason: BudgetStopReason; detail: string };

export interface BudgetTrackerOptions {
  now?: () => number;
}

/** Floating-point tolerance for USD cap comparisons. */
const COST_EPSILON_USD = 1e-9;

/**
 * Monotonic budget tracker: wall clock, actions, model decisions, provider
 * attempts (including retries), artifact bytes, idle time and optional cost.
 * Uses an injected monotonic clock (default performance.now).
 *
 * `maxModelCalls` caps validated decisions; `maxModelAttempts` caps real
 * provider request attempts independently (defaults to maxModelCalls for
 * backward compatibility with existing manifests).
 */
export class BudgetTracker {
  private readonly now: () => number;
  private startedAt: number;
  private lastActivityAt: number;
  private actionsCount = 0;
  private modelCallsCount = 0;
  private decisionCount = 0;
  private attemptCount = 0;
  private artifactBytes = 0;
  private costKnownUsd = 0;
  private costReservedUsd = 0;
  private costUnresolvedUsd = 0;
  private costUnknown = false;
  /** Unknown cost with no reservation; blocks any further paid request under a cap. */
  private costUnknownUnreserved = false;

  constructor(
    private readonly config: BudgetConfig,
    options: BudgetTrackerOptions = {},
  ) {
    this.now = options.now ?? (() => performance.now());
    this.startedAt = this.now();
    this.lastActivityAt = this.startedAt;
  }

  touch(): void {
    this.lastActivityAt = this.now();
  }

  /** Seed cumulative consumption when resuming from a previous run lineage. */
  seed(initial: {
    elapsedWallMs?: number;
    actionsCount?: number;
    decisions?: number;
    attempts?: number;
    artifactBytes?: number;
    costKnownUsd?: number;
    costReservedUsd?: number;
    unresolvedCostUsd?: number;
    costUnknown?: boolean;
    unknownUnreserved?: boolean;
  }): void {
    if (typeof initial.elapsedWallMs === "number" && initial.elapsedWallMs > 0) {
      this.startedAt = this.now() - initial.elapsedWallMs;
    }
    if (typeof initial.actionsCount === "number" && initial.actionsCount > 0) {
      this.actionsCount = initial.actionsCount;
    }
    if (typeof initial.decisions === "number" && initial.decisions > 0) {
      this.decisionCount = initial.decisions;
      this.modelCallsCount = initial.decisions;
    }
    if (typeof initial.attempts === "number" && initial.attempts > 0) {
      this.attemptCount = initial.attempts;
    }
    if (typeof initial.artifactBytes === "number" && initial.artifactBytes > 0) {
      this.artifactBytes = initial.artifactBytes;
    }
    if (typeof initial.costKnownUsd === "number" && initial.costKnownUsd > 0) {
      this.costKnownUsd = initial.costKnownUsd;
    }
    if (typeof initial.costReservedUsd === "number" && initial.costReservedUsd > 0) {
      this.costReservedUsd = initial.costReservedUsd;
    }
    if (typeof initial.unresolvedCostUsd === "number" && initial.unresolvedCostUsd > 0) {
      this.costUnresolvedUsd = initial.unresolvedCostUsd;
    }
    if (initial.costUnknown) this.costUnknown = true;
    if (initial.unknownUnreserved) {
      this.costUnknown = true;
      this.costUnknownUnreserved = true;
    }
  }

  recordAction(): void {
    this.actionsCount++;
    this.touch();
  }

  /** Legacy helper: one model call = one decision and one attempt. */
  recordModelCall(count = 1): void {
    this.modelCallsCount += count;
    this.decisionCount += count;
    this.attemptCount += count;
    this.touch();
  }

  /** Records one model decision (plan/done response), independent of HTTP retries. */
  recordDecision(count = 1): void {
    this.decisionCount += count;
    this.modelCallsCount = this.decisionCount;
    this.touch();
  }

  /** Records one real HTTP attempt (including 429/5xx retries). */
  recordAttempt(count = 1): void {
    this.attemptCount += count;
    this.touch();
  }

  /**
   * Records reported cost. A finite non-negative number adds to known cost;
   * null/undefined marks cost as unknown (never treated as $0).
   */
  recordCost(costUsd: number | null | undefined): void {
    if (typeof costUsd === "number" && Number.isFinite(costUsd) && costUsd >= 0) {
      this.costKnownUsd += costUsd;
    } else {
      this.costUnknown = true;
      this.costUnknownUnreserved = true;
    }
    this.touch();
  }

  /**
   * Settles one reserved provider attempt exactly once.
   *
   * - A known actual cost releases the reservation and adds to known cost. If
   *   the actual exceeds the reservation, the bound was violated and future
   *   paid requests are blocked.
   * - Unknown/non-finite actual cost never assumes $0: a reservation moves to
   *   `costUnresolvedUsd` (conservative possible spend); without a reservation
   *   the unknown cost is flagged as unreserved.
   */
  settleModelAttemptCost(
    reservedCostUsd: number | undefined,
    actualCostUsd: number | null | undefined,
  ): void {
    const hasReservation =
      typeof reservedCostUsd === "number" && Number.isFinite(reservedCostUsd) && reservedCostUsd >= 0;
    if (hasReservation) {
      this.costReservedUsd = Math.max(0, this.costReservedUsd - reservedCostUsd);
    }
    if (typeof actualCostUsd === "number" && Number.isFinite(actualCostUsd) && actualCostUsd >= 0) {
      this.costKnownUsd += actualCostUsd;
      if (hasReservation && actualCostUsd > reservedCostUsd + COST_EPSILON_USD) {
        this.costUnknownUnreserved = true;
      }
    } else {
      this.costUnknown = true;
      if (hasReservation) {
        this.costUnresolvedUsd += reservedCostUsd;
      } else {
        this.costUnknownUnreserved = true;
      }
    }
    this.touch();
  }

  /**
   * Checks the global budget and records one HTTP attempt atomically. Providers
   * call this BEFORE every fetch so retries cannot exceed the attempt budget.
   * An optional conservative cost estimate is checked against maxCostUsd.
   */
  tryConsumeModelAttempt(
    reservedCostUsd?: number,
  ): BudgetCheck | { ok: true; reservedCostUsd: number } {
    if (this.config.maxCostUsd === undefined) {
      const check = this.checkModelBudget();
      if (!check.ok) return check;
      this.recordAttempt();
      return { ok: true };
    }
    const core = this.checkModelBudgetCore();
    if (!core.ok) return core;
    const accounting = this.config.costAccounting ?? "none";
    if (accounting !== "known") {
      return {
        ok: false,
        reason: "cost_limit",
        detail: "cost_limit: cost cap configured but provider pricing/usage is unknown; hard cost cap unsupported",
      };
    }
    if (
      typeof reservedCostUsd !== "number" ||
      !Number.isFinite(reservedCostUsd) ||
      reservedCostUsd < 0
    ) {
      return {
        ok: false,
        reason: "cost_limit",
        detail: "cost_limit: hard cost cap requires a finite non-negative reservation amount before the request",
      };
    }
    const costCheck = this.checkCostBudget(reservedCostUsd);
    if (!costCheck.ok) return costCheck;
    this.recordAttempt();
    this.costReservedUsd += reservedCostUsd;
    return { ok: true, reservedCostUsd };
  }

  private modelAttemptsLimit(): number {
    return this.config.maxModelAttempts ?? this.config.maxModelCalls;
  }

  private checkCostBudget(proposedReservationUsd?: number): BudgetCheck {
    const cap = this.config.maxCostUsd;
    if (cap === undefined) return { ok: true };
    const accounting = this.config.costAccounting ?? "none";
    if (accounting !== "known") {
      return {
        ok: false,
        reason: "cost_limit",
        detail: "cost_limit: cost cap configured but provider pricing/usage is unknown; hard cost cap unsupported",
      };
    }
    if (this.costUnknownUnreserved) {
      return {
        ok: false,
        reason: "cost_limit",
        detail: "cost_limit: unknown cost was recorded without a reservation; refusing further paid requests",
      };
    }
    const committed = this.costKnownUsd + this.costReservedUsd + this.costUnresolvedUsd;
    if (proposedReservationUsd !== undefined) {
      if (
        typeof proposedReservationUsd !== "number" ||
        !Number.isFinite(proposedReservationUsd) ||
        proposedReservationUsd < 0
      ) {
        return {
          ok: false,
          reason: "cost_limit",
          detail: "cost_limit: proposed reservation must be a finite non-negative USD amount",
        };
      }
      if (committed + proposedReservationUsd > cap + COST_EPSILON_USD) {
        return {
          ok: false,
          reason: "cost_limit",
          detail: `cost_limit: committed cost ${committed.toFixed(6)} USD (known=${this.costKnownUsd.toFixed(6)}, reserved=${this.costReservedUsd.toFixed(6)}, unresolved=${this.costUnresolvedUsd.toFixed(6)}) + reservation ${proposedReservationUsd.toFixed(6)} USD > maxCostUsd ${cap}`,
        };
      }
      return { ok: true };
    }
    if (committed >= cap) {
      return {
        ok: false,
        reason: "cost_limit",
        detail: `cost_limit: committed cost ${committed.toFixed(6)} USD (known=${this.costKnownUsd.toFixed(6)}, reserved=${this.costReservedUsd.toFixed(6)}, unresolved=${this.costUnresolvedUsd.toFixed(6)}) >= maxCostUsd ${cap}`,
      };
    }
    return { ok: true };
  }

  /** Checks wall-time, model-decision/attempt budgets without the cost check. */
  private checkModelBudgetCore(): BudgetCheck {
    const elapsed = this.elapsedWallMs();
    if (elapsed >= this.config.maxWallMs) {
      return {
        ok: false,
        reason: "time_limit",
        detail: `wall time ${elapsed}ms >= maxWallMs ${this.config.maxWallMs}ms`,
      };
    }
    if (this.config.maxModelCalls <= 0) {
      return {
        ok: false,
        reason: "budget_limit",
        detail: "model calls disabled (maxModelCalls=0)",
      };
    }
    if (this.decisionCount >= this.config.maxModelCalls) {
      return {
        ok: false,
        reason: "budget_limit",
        detail: `model calls (decisions=${this.decisionCount}, attempts=${this.attemptCount}) >= maxModelCalls ${this.config.maxModelCalls}`,
      };
    }
    const attemptsLimit = this.modelAttemptsLimit();
    if (attemptsLimit <= 0 || this.attemptCount >= attemptsLimit) {
      const detail = this.config.maxModelAttempts === undefined
        ? `model calls (decisions=${this.decisionCount}, attempts=${this.attemptCount}) >= maxModelCalls ${this.config.maxModelCalls}`
        : `model attempts ${this.attemptCount} >= maxModelAttempts ${attemptsLimit} (decisions=${this.decisionCount})`;
      return { ok: false, reason: "budget_limit", detail };
    }
    return { ok: true };
  }

  /** Checks only the wall-time, model-decision/attempt and cost budgets before an HTTP attempt. */
  checkModelBudget(estimatedCostUsd?: number): BudgetCheck {
    const core = this.checkModelBudgetCore();
    if (!core.ok) return core;
    return this.checkCostBudget(estimatedCostUsd);
  }

  recordArtifactBytes(bytes: number): void {
    if (bytes > 0) this.artifactBytes += bytes;
    this.touch();
  }

  elapsedWallMs(): number {
    return Math.max(0, Math.round(this.now() - this.startedAt));
  }

  idleMs(): number {
    return Math.max(0, Math.round(this.now() - this.lastActivityAt));
  }

  snapshot(): BudgetSnapshot {
    return {
      elapsedWallMs: this.elapsedWallMs(),
      actionsCount: this.actionsCount,
      modelCallsCount: this.modelCallsCount,
      decisionCount: this.decisionCount,
      attemptCount: this.attemptCount,
      artifactBytes: this.artifactBytes,
      idleMs: this.idleMs(),
      costKnownUsd: this.costKnownUsd,
      costReservedUsd: this.costReservedUsd,
      costUnresolvedUsd: this.costUnresolvedUsd,
      costUnknown: this.costUnknown,
    };
  }

  get counts(): {
    actionsCount: number;
    modelCallsCount: number;
    decisionCount: number;
    attemptCount: number;
    artifactBytes: number;
    costKnownUsd: number;
    costReservedUsd: number;
    costUnresolvedUsd: number;
    costUnknown: boolean;
  } {
    return {
      actionsCount: this.actionsCount,
      modelCallsCount: this.modelCallsCount,
      decisionCount: this.decisionCount,
      attemptCount: this.attemptCount,
      artifactBytes: this.artifactBytes,
      costKnownUsd: this.costKnownUsd,
      costReservedUsd: this.costReservedUsd,
      costUnresolvedUsd: this.costUnresolvedUsd,
      costUnknown: this.costUnknown,
    };
  }

  remainingActions(): number {
    return Math.max(0, this.config.maxActions - this.actionsCount);
  }

  remainingModelCalls(): number {
    return Math.max(0, this.config.maxModelCalls - this.decisionCount);
  }

  remainingModelAttempts(): number {
    return Math.max(0, this.modelAttemptsLimit() - this.attemptCount);
  }

  check(): BudgetCheck {
    const elapsed = this.elapsedWallMs();
    if (elapsed >= this.config.maxWallMs) {
      return {
        ok: false,
        reason: "time_limit",
        detail: `wall time ${elapsed}ms >= maxWallMs ${this.config.maxWallMs}ms`,
      };
    }
    if (this.actionsCount >= this.config.maxActions) {
      return {
        ok: false,
        reason: "budget_limit",
        detail: `actions ${this.actionsCount} >= maxActions ${this.config.maxActions}`,
      };
    }
    if (this.config.maxModelCalls > 0 && this.decisionCount >= this.config.maxModelCalls) {
      return {
        ok: false,
        reason: "budget_limit",
        detail: `model calls (decisions=${this.decisionCount}, attempts=${this.attemptCount}) >= maxModelCalls ${this.config.maxModelCalls}`,
      };
    }
    if (
      this.config.maxModelAttempts !== undefined &&
      this.attemptCount >= this.config.maxModelAttempts
    ) {
      return {
        ok: false,
        reason: "budget_limit",
        detail: `model attempts ${this.attemptCount} >= maxModelAttempts ${this.config.maxModelAttempts} (decisions=${this.decisionCount})`,
      };
    }
    const costCheck = this.checkCostBudget();
    if (!costCheck.ok) return costCheck;
    if (this.artifactBytes >= this.config.maxArtifactBytes) {
      return {
        ok: false,
        reason: "budget_limit",
        detail: `artifact bytes ${this.artifactBytes} >= maxArtifactBytes ${this.config.maxArtifactBytes}`,
      };
    }
    if (this.idleMs() >= this.config.maxIdleMs) {
      return {
        ok: false,
        reason: "budget_limit",
        detail: `idle ${this.idleMs()}ms >= maxIdleMs ${this.config.maxIdleMs}ms`,
      };
    }
    return { ok: true };
  }
}
