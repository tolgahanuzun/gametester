import { hammingDistance } from "../evidence/screenshots.js";

export type StuckReason = "no_visual_change" | "action_loop";
export type StuckRecovery = "alternative_input" | "reload" | "give_up";

export interface StuckObservation {
  visualHash: string | null;
  visualHashMasked?: string | null;
}

export interface StuckState {
  stuck: boolean;
  reason: StuckReason | null;
  recovery: StuckRecovery | null;
  noChangeCount: number;
  loopCount: number;
  hashDistance: number | null;
}

export interface StuckDetectorOptions {
  noChangeThreshold?: number;
  loopThreshold?: number;
  /** Hamming distance <= this counts as visually identical. */
  hashThreshold?: number;
}

/**
 * Perceptual-hash based stuck detector. Uses the viewport-masked hash so
 * animated timer/header bands do not defeat the check. Recovery ladder:
 * alternative input -> reload (if allowed) -> give up (blocked/inconclusive).
 */
export class StuckDetector {
  private readonly noChangeThreshold: number;
  private readonly loopThreshold: number;
  private readonly hashThreshold: number;
  private lastHash: string | null = null;
  private lastActionSig: string | null = null;
  private noChangeCount = 0;
  private loopCount = 0;
  private recoveryStage = 0;

  constructor(options: StuckDetectorOptions = {}) {
    this.noChangeThreshold = options.noChangeThreshold ?? 3;
    this.loopThreshold = options.loopThreshold ?? 3;
    this.hashThreshold = options.hashThreshold ?? 3;
  }

  reset(): void {
    this.noChangeCount = 0;
    this.loopCount = 0;
  }

  record(observation: StuckObservation, lastActionSignature: string | null, allowReload: boolean): StuckState {
    const hash = observation.visualHashMasked ?? observation.visualHash;
    let hashDistance: number | null = null;
    if (hash && this.lastHash) {
      hashDistance = hammingDistance(hash, this.lastHash);
      if (hashDistance <= this.hashThreshold) this.noChangeCount++;
      else {
        this.noChangeCount = 0;
        this.recoveryStage = 0;
      }
    } else {
      // First observation is the baseline for future no-change comparisons.
      this.noChangeCount = hash ? 1 : 0;
    }

    if (
      hash &&
      this.lastHash &&
      hashDistance !== null &&
      hashDistance <= this.hashThreshold &&
      lastActionSignature &&
      lastActionSignature === this.lastActionSig
    ) {
      // Count both the previous identical step and the current one.
      this.loopCount = this.loopCount === 0 ? 2 : this.loopCount + 1;
    } else {
      this.loopCount = 0;
    }

    this.lastHash = hash ?? null;
    this.lastActionSig = lastActionSignature;

    let reason: StuckReason | null = null;
    if (this.loopCount >= this.loopThreshold) reason = "action_loop";
    else if (this.noChangeCount >= this.noChangeThreshold) reason = "no_visual_change";

    if (!reason) {
      return {
        stuck: false,
        reason: null,
        recovery: null,
        noChangeCount: this.noChangeCount,
        loopCount: this.loopCount,
        hashDistance,
      };
    }

    let recovery: StuckRecovery;
    if (this.recoveryStage === 0) recovery = "alternative_input";
    else if (this.recoveryStage === 1) recovery = allowReload ? "reload" : "give_up";
    else recovery = "give_up";
    this.recoveryStage++;
    this.noChangeCount = 0;
    this.loopCount = 0;

    return {
      stuck: true,
      reason,
      recovery,
      noChangeCount: 0,
      loopCount: 0,
      hashDistance,
    };
  }
}
