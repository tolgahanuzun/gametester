import fs from "node:fs";
import path from "node:path";
import {
  chromium,
  type APIResponse,
  type Browser,
  type BrowserContext,
  type CDPSession,
  type Page,
} from "playwright";
import type { Action } from "../../contracts/action.js";
import { StaleObservationError } from "../../contracts/action.js";
import type { Profile } from "../../contracts/manifest.js";
import type { Observation, Postcondition, PostconditionResult } from "../../contracts/observation.js";
import { INTERACTIVE_SELECTOR } from "../../contracts/observation.js";
import type { ResolvedTarget } from "../../target/resolver.js";
import { evaluateEgress } from "../../security/egress.js";
import { sanitizeForLog, redactUrl } from "../../security/redaction.js";
import { sanitizeUntrustedText } from "../../security/policy.js";
import { pngToModelJpeg, ScreenshotManager } from "../../evidence/screenshots.js";
import { writeFileAtomic } from "../../util/atomic-file.js";
import type { BrowserDriver, ObserveOptions } from "../driver.js";
import { TargetUnreachableError, UnsafeNavigationError } from "../driver.js";
import { normalizeToCss, viewportBox, type CssPoint } from "./coordinates.js";
import { DesktopInput, sleep } from "./input-desktop.js";
import { TouchCdpInput } from "./input-touch-cdp.js";
import { evaluatePostcondition, pixelDiffRatio, waitForReady } from "./readiness.js";
import {
  TelemetryCollector,
  installPerfProbe,
  samplePerf,
  type PerfSamplePayload,
  type TelemetryEvent,
} from "./telemetry.js";

export interface ChromiumDriverOptions {
  runId: string;
  profile: Profile;
  target: ResolvedTarget;
  runDir: string;
  quotaBytes: number;
  perfSampling?: boolean;
  perfSampleIntervalMs?: number;
  headless?: boolean;
  /** Optional local storageState JSON path to restore game progress on resume. */
  storageStatePath?: string;
  checkpointStorage?: Array<{name:string;value:string}>;

  allowReload?: boolean;
  /** Encode a model-sized frame only when a vision model is expected (default true for direct driver use). */
  captureModelFrame?: boolean;
  launchTimeoutMs?: number;
  readyTimeoutMs?: number;
  /** Replay virtual clock: preserve recorded timing via Playwright clock fast-forward. */
  replayVirtualClock?: boolean;
  /** Recorded wall time for the first session, when available. */
  replayStartTimeMs?: number;
}

interface DomSnapshot {
  title: string;
  url: string;
  textSummary: string;
  interactiveCount: number;
  probe: unknown;
}

const MAX_REDIRECTS = 5;

const WEBGL_LOST_INIT_SCRIPT = `(() => {
  let lost = 0;
  try { window.__GAME_QA_WEBGL_LOST__ = 0; } catch {}
  window.addEventListener("webglcontextlost", () => {
    lost += 1;
    try { window.__GAME_QA_WEBGL_LOST__ = lost; } catch {}
  }, true);
})();`;

function createAbortError(reason?: unknown): Error {
  const err = new Error(
    typeof reason === "string" && reason.length > 0 ? `Aborted: ${reason}` : "Operation aborted",
  );
  err.name = "AbortError";
  return err;
}

/** Race a driver operation against an AbortSignal (hard deadline propagation). */
function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(createAbortError(signal.reason));
  }
  const { promise: raced, resolve, reject } = Promise.withResolvers<T>();
  const onAbort = () => {
    promise.catch(() => {});
    reject(createAbortError(signal.reason));
  };
  signal.addEventListener("abort", onAbort, { once: true });
  promise.then(
    (value) => {
      signal.removeEventListener("abort", onAbort);
      resolve(value);
    },
    (err) => {
      signal.removeEventListener("abort", onAbort);
      reject(err);
    },
  );
  return raced;
}

const DOM_SNAPSHOT_FN = (selector: string): DomSnapshot => {
  const w = window as unknown as { __GAME_QA_PROBE__?: unknown };
  let probe: unknown = null;
  try {
    const p = w.__GAME_QA_PROBE__;
    if (p !== null && p !== undefined) {
      const json = JSON.stringify(p);
      if (json.length <= 16000) probe = JSON.parse(json) as unknown;
    }
  } catch {
    probe = null;
  }
  // Method syntax keeps this serialized browser callback self-contained under
  // both tsc and tsx/esbuild (which decorates named local functions).
  const visibility = {
    box(box: DOMRect) {
      return box.width > 0 && box.height > 0 && box.bottom > 0 && box.right > 0 &&
        box.top < window.innerHeight && box.left < window.innerWidth;
    },
    element(el: Element) {
      const style = getComputedStyle(el);
      return style.visibility !== "hidden" && style.visibility !== "collapse" && style.display !== "none" &&
        style.opacity !== "0" && el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true, contentVisibilityAuto: true }) &&
        this.box(el.getBoundingClientRect());
    },
  };
  // Bounded, viewport-visible text rather than a hidden scene or whole document.
  const parts: string[] = [];
  if (document.body) {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    let length = 0;
    for (let i = 0; i < 1200 && length < 2000; i++) {
      const node = walker.nextNode();
      if (!node) break;
      const parent = node.parentElement;
      const text = node.textContent?.trim();
      if (!parent || !text || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/i.test(parent.tagName)) continue;
      if (parent.closest("[hidden], [aria-hidden='true']") || !visibility.element(parent)) continue;
      range.selectNodeContents(node);
      if (!visibility.box(range.getBoundingClientRect())) continue;
      const part = text.slice(0, 2000 - length);
      parts.push(part);
      length += part.length + 1;
    }
  }
  const bodyText = parts.join("\n");
  const interactive = [...document.querySelectorAll(selector)].slice(0, 1200).filter(el => visibility.element(el)).length;
  return {
    title: document.title ?? "",
    url: window.location.href,
    textSummary: bodyText.slice(0, 2000),
    interactiveCount: interactive,
    probe,
  };
};

import { BOARD_CAPTURE, type RenderedBoard } from "../../intelligence/runtime.js";
import type { VisibleDom } from "../../intelligence/map/index.js";

export class ChromiumDriver implements BrowserDriver {
  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  private page: Page | null = null;
  private cdp: CDPSession | null = null;
  private desktop: DesktopInput | null = null;
  private touch: TouchCdpInput | null = null;
  private readonly telemetryQueue: TelemetryEvent[] = [];
  private readonly telemetry: TelemetryCollector;
  private readonly screenshots: ScreenshotManager;
  private readonly pixelSamples = new Map<string, Uint8Array>();
  private seq = 0;
  private latestObservationId: string | null = null;
  private perfTimer: NodeJS.Timeout | null = null;
  private storageTimer: NodeJS.Timeout | null = null;
  private storageCheckpoint: Promise<void> | null = null;
  private storageFinalization: Promise<void> | null = null;
  private replayClockPaused = false;
  private perfLast: PerfSamplePayload | null = null;
  private starting = false;
  private latestFramePng: Buffer | null = null;
  private latestModelFrameDataUrl: string | null = null;
  private lastObserveTiming: { captureMs: number; encodeMs: number; frameBytes: number } | null = null;
  private webglLostSeen = 0;

  constructor(private readonly options: ChromiumDriverOptions) {
    this.telemetry = new TelemetryCollector((event) => this.telemetryQueue.push(event));
    this.screenshots = new ScreenshotManager(options.runDir, options.quotaBytes);
  }

  get profile(): Profile {
    return this.options.profile;
  }

  get screenshotStats(): { totalBytes: number; droppedCount: number; savedCount: number } {
    return {
      totalBytes: this.screenshots.totalBytes,
      droppedCount: this.screenshots.droppedCount,
      savedCount: this.screenshots.savedCount,
    };
  }

  get pageUrl(): string {
    return this.page?.url() ?? "about:blank";
  }

  getStats(): { screenshotsSaved: number; screenshotsDropped: number; artifactBytes: number } {
    return {
      screenshotsSaved: this.screenshots.savedCount,
      screenshotsDropped: this.screenshots.droppedCount,
      artifactBytes: this.screenshots.totalBytes,
    };
  }

  /** Model-sized JPEG frame derived from the same capture as the archived evidence. */
  getLatestFrameDataUrl(maxBytes = 2_000_000): string | null {
    const frame = this.latestModelFrameDataUrl;
    if (!frame || frame.length > maxBytes) return null;
    return frame;
  }

  getLatestObserveTiming(): { captureMs: number; encodeMs: number; frameBytes: number } | null {
    return this.lastObserveTiming;
  }

  /** Bounding box of a visible element in CSS pixels (best-effort, returns null if missing). */
  async locatorBox(selector: string): Promise<{ x: number; y: number; width: number; height: number } | null> {
    if (!this.page) return null;
    try {
      const box = await this.page.locator(selector).first().boundingBox({ timeout: 500 });
      return box && box.width > 0 && box.height > 0 ? box : null;
    } catch {
      return null;
    }
  }

  /** Capture the current viewport as a lossless PNG buffer in CSS-pixel geometry. */
  async capturePng(): Promise<Buffer | null> {
    if (!this.page) return null;
    try {
      return await this.page.screenshot({ type: "png", scale: "css", timeout: 2000 });
    } catch {
      return null;
    }
  }

  /** Higher-quality same-frame recovery JPEG; computed only on demand. */
  getLatestRecoveryFrameDataUrl(maxBytes = 2_000_000): string | null {
    if (!this.latestFramePng) return null;
    const jpeg = pngToModelJpeg(this.latestFramePng, 92);
    if (!jpeg || jpeg.byteLength * 4 / 3 + 64 > maxBytes) return null;
    return `data:image/jpeg;base64,${jpeg.toString("base64")}`;
  }

  /** Full-resolution CSS-pixel PNG for lossless evidence/debugging, not model requests. */
  getLatestFullFrameDataUrl(maxBytes = 2_000_000): string | null {
    const png = this.latestFramePng;
    if (!png || png.byteLength > maxBytes) return null;
    return `data:image/png;base64,${png.toString("base64")}`;
  }

  private requirePage(): Page {
    if (!this.page) throw new Error("Driver not started");
    return this.page;
  }

  private assertSafeLocation(): void {
    const page = this.requirePage();
    const url = page.url();
    if (!url || url === "about:blank") return;
    const u = new URL(url);
    if (u.protocol === "data:" || u.protocol === "blob:" || u.protocol === "about:") return;
    if (!this.options.target.egress.allowedOrigins.includes(u.origin)) {
      throw new UnsafeNavigationError(redactUrl(url));
    }
  }

  async start(signal?: AbortSignal): Promise<void> {
    if (this.starting) return;
    this.starting = true;
    const { profile, target } = this.options;
    const artifactsRoot = `${this.options.runDir}`;
    fs.mkdirSync(artifactsRoot, { recursive: true });

    // Chromium sandbox stays enabled by default. CI (or a restricted container)
    // must explicitly opt in via GAMEPLAY_QA_CHROMIUM_NO_SANDBOX=1.
    const noSandbox = process.env.GAMEPLAY_QA_CHROMIUM_NO_SANDBOX === "1";
    const locale = profile.locale ?? "en-US";
    const browser = await chromium.launch({
      timeout: this.options.launchTimeoutMs,
      headless: this.options.headless ?? true,
      chromiumSandbox: !noSandbox,
      args: [
        ...(noSandbox ? ["--no-sandbox"] : []),
        ...(profile.audioMuted !== false ? ["--mute-audio"] : []),
        `--lang=${locale}`,
        "--autoplay-policy=no-user-gesture-required",
        "--enable-unsafe-swiftshader",
        "--disable-background-timer-throttling",
        "--disable-renderer-backgrounding",
        "--disable-backgrounding-occluded-windows",
        "--no-first-run",
      ],
    });
    this.browser = browser;

    let resumeStorageState: unknown = this.options.checkpointStorage ? {
      cookies:[],origins:[{origin:new URL(target.url).origin,localStorage:this.options.checkpointStorage}],
    } : undefined;
    if (typeof this.options.storageStatePath === "string" && fs.existsSync(this.options.storageStatePath)) {
      try {
        const raw = JSON.parse(fs.readFileSync(this.options.storageStatePath, "utf-8")) as {
          cookies?: unknown[];
          origins?: Array<{ origin: string; localStorage: Array<{ name: string; value: string }> }>;
        };
        const currentOrigin = new URL(target.url).origin;
        if (Array.isArray(raw.origins)) {
          raw.origins = raw.origins.map((o) =>
            /^http:\/\/127\.0\.0\.1:\d+$/i.test(o.origin) ? { ...o, origin: currentOrigin } : o,
          );
        }
        resumeStorageState = raw;
      } catch {
        /* ignore malformed storageState */
      }
    }
    const context = await browser.newContext({
      viewport: profile.viewport,
      deviceScaleFactor: profile.deviceScaleFactor,
      isMobile: profile.isMobile,
      hasTouch: profile.hasTouch,
      userAgent: profile.userAgent,
      acceptDownloads: false,
      serviceWorkers: "block",
      locale,
      ...(resumeStorageState ? { storageState: resumeStorageState as Parameters<Browser["newContext"]>[0] extends { storageState?: infer S } ? S : never } : {}),
    });
    this.context = context;

    // Every HTTP(S) request is fetched manually hop by hop with maxRedirects: 0
    // so redirect targets are egress-checked BEFORE Chromium can touch them.
    await context.route("**/*", async (route) => {
      const req = route.request();
      const originalUrl = req.url();
      let parsedUrl: URL | null = null;
      try {
        parsedUrl = new URL(originalUrl);
      } catch {
        parsedUrl = null;
      }
      if (!parsedUrl || (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:")) {
        await route.continue().catch(() => {});
        return;
      }

      let currentUrl = originalUrl;
      let method = req.method().toUpperCase();
      let headers: Record<string, string> = {};
      let postData: Buffer | null = null;
      try {
        headers = await req.allHeaders();
      } catch {
        headers = {};
      }
      if (method !== "GET" && method !== "HEAD") {
        try {
          postData = req.postDataBuffer();
        } catch {
          postData = null;
        }
      }
      delete headers["host"];
      delete headers["content-length"];
      const dropBodyHeaders = () => {
        delete headers["content-length"];
        delete headers["content-type"];
        delete headers["transfer-encoding"];
      };

      const block = async (blockedUrl: string, reason: string): Promise<void> => {
        this.telemetry.markBlocked(originalUrl);
        this.telemetry.push({
          type: "network.blocked_by_policy",
          url: redactUrl(blockedUrl),
          reason,
        });
        await route.abort("blockedbyclient").catch(() => {});
      };

      let redirects = 0;
      try {
        for (let hop = 0; ; hop++) {
          const decision = await evaluateEgress(target.egress, currentUrl);
          if (!decision.allowed) {
            const baseReason = decision.reason ?? "blocked";
            await block(currentUrl, hop === 0 ? baseReason : `redirect_${baseReason}`);
            return;
          }

          let response: APIResponse;
          if (hop === 0) {
            response = await route.fetch({ maxRedirects: 0 });
          } else {
            response = await route.fetch({
              url: currentUrl,
              maxRedirects: 0,
              method,
              headers,
              ...(postData ? { postData } : {}),
            });
          }

          const status = response.status();
          const isRedirect =
            status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
          if (!isRedirect) {
            await route.fulfill({ response });
            return;
          }
          const location = response.headers()["location"];
          if (!location) {
            await block(currentUrl, "invalid_redirect");
            return;
          }
          redirects++;
          if (redirects > MAX_REDIRECTS) {
            await block(currentUrl, "too_many_redirects");
            return;
          }
          let nextUrl: string;
          try {
            nextUrl = new URL(location, currentUrl).toString();
          } catch {
            await block(currentUrl, "invalid_redirect");
            return;
          }
          if (status === 303 || ((status === 301 || status === 302) && method === "POST")) {
            method = "GET";
            postData = null;
            dropBodyHeaders();
          }
          currentUrl = nextUrl;
        }
      } catch {
        await route.abort("failed").catch(() => {});
      }
    });

    if (typeof context.routeWebSocket === "function") {
      await context
        .routeWebSocket(/.*/, (ws) => {
          const url = ws.url();
          try {
            const u = new URL(url);
            const allowed = target.egress.allowedOrigins.includes(u.origin);
            if (!allowed) {
              this.telemetry.push({
                type: "network.blocked_by_policy",
                url: redactUrl(url),
                reason: `ws_origin_not_allowed:${u.origin}`,
              });
              ws.close({ code: 1008, reason: "blocked_by_policy" });
              return;
            }
          } catch {
            ws.close({ code: 1008, reason: "blocked_by_policy" });
            return;
          }
          ws.connectToServer();
        })
        .catch(() => {});
    }

    await context.addInitScript({ content: WEBGL_LOST_INIT_SCRIPT });
    if (this.options.perfSampling) {
      await installPerfProbe(context);
    }

    const page = await raceAbort(context.newPage(), signal);
    this.page = page;
    if (this.options.replayVirtualClock) {
      await page.clock.install(this.options.replayStartTimeMs === undefined ? undefined : { time: this.options.replayStartTimeMs });
    }
    // Isolate popups opened by the game (the main page is already assigned).
    context.on("page", (p) => {
      if (p !== this.page) void p.close().catch(() => {});
    });
    this.telemetry.attach(page);
    page.on("dialog", (d) => {
      void d.dismiss().catch(() => {});
    });
    this.desktop = new DesktopInput(page);

    if (this.options.runDir) {
      this.storageTimer = setInterval(() => {
        if (this.storageCheckpoint || this.storageFinalization) return;
        this.storageCheckpoint = this.saveStorageState().catch(() => {}).finally(() => {
          this.storageCheckpoint = null;
        });
      }, 30_000);
      this.storageTimer.unref?.();
    }
    this.cdp = await context.newCDPSession(page);
    if (profile.hasTouch || profile.isMobile) {
      this.touch = new TouchCdpInput(page, this.cdp);
    }

    try {
      await raceAbort(
        page.goto(target.url, { waitUntil: "domcontentloaded", timeout: 20000 }),
        signal,
      );
    } catch (e) {
      await this.close();
      if (signal?.aborted || (e instanceof Error && e.name === "AbortError")) {
        throw createAbortError(signal?.reason);
      }
      throw new TargetUnreachableError(
        `Failed to open target ${redactUrl(target.url)}: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    const readiness = await waitForReady(page, this.options.readyTimeoutMs ?? 8000, signal);
    if (!readiness.ready) {
      await this.close();
      if (signal?.aborted) throw createAbortError(signal.reason);
      throw new TargetUnreachableError(`Target not ready: ${readiness.detail}`);
    }
    this.assertSafeLocation();

    if (this.options.perfSampling) {
      const interval = Math.max(200, this.options.perfSampleIntervalMs ?? 1000);
      this.perfTimer = setInterval(() => {
        void this.samplePerf()
          .then((sample) => {
            if (sample) this.perfLast = sample;
          })
          .catch(() => {});
      }, interval);
      this.perfTimer.unref?.();
    }
    this.starting = false;
  }

  async captureAnalysis(signal: AbortSignal) {
    const page = this.requirePage();
    this.assertSafeLocation();
    // Wait for initial network/assets and splash/loading screens to settle.
    await raceAbort(page.waitForLoadState("networkidle", { timeout: 4000 }).catch(() => {}), signal);
    const sleep = (ms: number) =>
      raceAbort(new Promise<void>((resolve) => setTimeout(resolve, ms)), signal);

    let bestJpeg = await raceAbort(page.screenshot({ type: "jpeg", quality: 75, timeout: 15000 }), signal);
    let prevLen = bestJpeg.byteLength;
    let stableCount = 0;

    // Poll up to ~9.6s so splash screens (Playgama, Unity, Godot, loaders) finish transitioning.
    for (let i = 0; i < 8; i++) {
      await sleep(1200);
      if (signal.aborted) break;
      const next = await raceAbort(page.screenshot({ type: "jpeg", quality: 75, timeout: 15000 }), signal);
      const diffRatio = Math.abs(next.byteLength - prevLen) / Math.max(1, prevLen);
      if (next.byteLength >= bestJpeg.byteLength * 0.92 || diffRatio > 0.08) {
        bestJpeg = next;
      }
      if (diffRatio < 0.03) {
        stableCount++;
        // Require at least ~3.6s elapsed AND 2 consecutive stable frames, and not a tiny blank/splash frame
        if (i >= 2 && stableCount >= 2 && next.byteLength > 20_000) break;
      } else {
        stableCount = 0;
      }
      prevLen = next.byteLength;
    }

    // Try clicking a visible Play/Start button if present so we can see past a title gate when possible
    const clickedStart = await raceAbort(
      page.evaluate(() => {
        const candidates = Array.from(
          document.querySelectorAll<HTMLElement>('button,[role="button"],input[type="button"],input[type="submit"],a'),
        ).filter((el) => el.getClientRects().length && getComputedStyle(el).visibility === "visible");
        const startRe = /^(play|start|oyna|başla|basla|continue|devam|tap to play)$/i;
        const match = candidates.find((el) => startRe.test((el.innerText || el.getAttribute("aria-label") || "").trim()));
        if (match) {
          match.click();
          return true;
        }
        return false;
      }).catch(() => false),
      signal,
    );
    if (clickedStart) {
      await sleep(1800);
    }

    const info = await raceAbort(page.evaluate(() => ({
      title: document.title.slice(0, 200),
      viewport: { width: innerWidth, height: innerHeight },
      canvasCount: document.querySelectorAll("canvas").length,
      text: document.body.innerText.slice(0, 1500),
      buttons: Array.from(document.querySelectorAll<HTMLElement>('button,[role="button"],input[type="button"],input[type="submit"]'))
        .filter(b => b.getClientRects().length && getComputedStyle(b).visibility === "visible")
        .slice(0, 20)
        .map(b => (b.innerText || b.getAttribute("aria-label") || b.getAttribute("value") || "").slice(0, 80)),
    })), signal);
    const finalJpeg = await raceAbort(page.screenshot({ type: "jpeg", quality: 80, timeout: 15000 }), signal);
    const chosen = finalJpeg.byteLength >= bestJpeg.byteLength * 0.85 ? finalJpeg : bestJpeg;
    return { info, screenshotDataUrl: "data:image/jpeg;base64," + chosen.toString("base64") };
  }

  async observe(options: ObserveOptions = {}, signal?: AbortSignal): Promise<Observation> {
    const page = this.requirePage();
    this.assertSafeLocation();
    this.seq++;
    const observationId = `obs_${String(this.seq).padStart(6, "0")}`;
    const snap = await raceAbort(page.evaluate(DOM_SNAPSHOT_FN, INTERACTIVE_SELECTOR), signal);
    const viewportCss = page.viewportSize() ?? this.options.profile.viewport;
    // Single browser capture per observation: the archived thumbnail, hashes,
    // pixel sample and model-sized frame are all derived from this same PNG,
    // so model input can never refer to a different frame than the evidence.
    const captureModelFrame = this.options.captureModelFrame !== false;
    const captureStarted = performance.now();
    const pngBuffer = await raceAbort(page.screenshot({ type: "png", scale: "css" }), signal);
    const captureMs = performance.now() - captureStarted;
    this.latestFramePng = captureModelFrame ? pngBuffer : null;
    const encodeStarted = performance.now();
    const saved = this.screenshots.savePng(pngBuffer, {
      observationId,
      seq: this.seq,
      critical: options.critical,
      includeModelFrame: captureModelFrame,
    });
    const encodeMs = performance.now() - encodeStarted;
    this.lastObserveTiming = {
      captureMs: Math.round(captureMs),
      encodeMs: Math.round(encodeMs),
      frameBytes: saved.modelFrame?.dataUrl.length ?? 0,
    };
    this.latestModelFrameDataUrl = saved.modelFrame?.dataUrl ?? null;
    const webglLost = await raceAbort(
      page
        .evaluate(() => {
          const w = window as unknown as { __GAME_QA_WEBGL_LOST__?: number };
          return typeof w.__GAME_QA_WEBGL_LOST__ === "number" ? w.__GAME_QA_WEBGL_LOST__ : 0;
        })
        .catch(() => 0),
      signal,
    );
    if (webglLost > this.webglLostSeen) {
      this.telemetry.push({ type: "webgl.context_lost", count: webglLost - this.webglLostSeen });
    }
    this.webglLostSeen = webglLost;
    this.pixelSamples.set(observationId, saved.pixelSample);
    if (this.pixelSamples.size > 12) {
      const oldest = this.pixelSamples.keys().next().value;
      if (oldest !== undefined) this.pixelSamples.delete(oldest);
    }
    const observation: Observation = {
      observationId,
      runId: this.options.runId,
      seq: this.seq,
      capturedAt: new Date().toISOString(),
      viewportCss: { width: viewportCss.width, height: viewportCss.height },
      imagePixels: saved.imagePixels,
      screenshotRelPath: saved.thumb?.relPath ?? saved.canonicalRelPath ?? null,
      fullPngRelPath: saved.full?.relPath ?? null,
      url: redactUrl(snap.url),
      title: sanitizeForLog(snap.title, 200),
      textSummary: sanitizeUntrustedText(snap.textSummary, 2000),
      interactiveCount: snap.interactiveCount,
      visualHash: saved.visualHash,
      visualHashMasked: saved.visualHashMasked,
      duplicateOfPrevious: saved.duplicate,
      canonicalScreenshotRelPath: saved.canonicalRelPath,
      probe: snap.probe ?? null,
    };
    this.latestObservationId = observationId;
    return observation;
  }

  async enterCheckpointLevel(selector:string,signal?:AbortSignal):Promise<boolean> {
    this.assertSafeLocation();
    const button=this.requirePage().locator(selector);
    if (await button.count()!==1 || !await button.isVisible() || !await button.isEnabled()) return false;
    await raceAbort(button.click({timeout:3000}),signal);
    return true;
  }

  async checkpointStorage(allowlist: readonly string[]) {
    const ownOrigin=new URL(this.options.target.url).origin;
    const state=await this.context?.storageState();
    return (state?.origins.find((origin)=>origin.origin===ownOrigin)?.localStorage ?? [])
      .filter((entry)=>allowlist.includes(entry.name))
      .sort((a,b)=>a.name.localeCompare(b.name));
  }

  async visibleBoard(config: VisibleDom, observationId: string, assisted: boolean, signal?: AbortSignal): Promise<RenderedBoard | null> {
    if (observationId !== this.latestObservationId) return null;
    this.assertSafeLocation();
    return raceAbort(this.requirePage().evaluate(BOARD_CAPTURE, { config, assisted }), signal);
  }

  async perform(action: Action, before: Observation, signal?: AbortSignal): Promise<void> {
    if (action.observationId !== this.latestObservationId) {
      throw new StaleObservationError(action.observationId, this.latestObservationId);
    }
    const page = this.requirePage();
    const desktop = this.desktop;
    if (!desktop) throw new Error("Driver not started");
    const box = viewportBox(before.viewportCss);
    const useTouch = this.options.profile.hasTouch || this.options.profile.isMobile;

    try {
      switch (action.kind) {
        case "tap": {
          const at = normalizeToCss(action.at, box);
          if (useTouch && this.touch) await this.touch.tap(at, signal);
          else await desktop.tap(at, signal);
          await sleep(120, signal);
          break;
        }
        case "drag": {
          const from = normalizeToCss(action.from, box);
          const to = normalizeToCss(action.to, box);
          if (useTouch && this.touch) await this.touch.drag(from, to, action.durationMs, signal);
          else await desktop.drag(from, to, action.durationMs, signal);
          await sleep(150, signal);
          break;
        }
        case "press": {
          await desktop.press(action.key, action.durationMs, signal);
          await sleep(100, signal);
          break;
        }
        case "wait": {
          await sleep(action.durationMs, signal);
          break;
        }
        case "reload": {
          if (!this.options.allowReload) {
            throw new Error("Reload is not allowed by this scenario");
          }
          await this.releaseInputs();
          await raceAbort(
            page.reload({ waitUntil: "domcontentloaded", timeout: 20000 }),
            signal,
          );
          const readiness = await waitForReady(page, this.options.readyTimeoutMs ?? 8000, signal);
          if (!readiness.ready) throw new TargetUnreachableError(`Target not ready after reload: ${readiness.detail}`);
          await sleep(100, signal);
          break;
        }
      }
      this.assertSafeLocation();
    } catch (err) {
      await this.releaseInputs().catch(() => {});
      throw err;
    }
  }

  /** Pause the replay virtual clock at the current fake time (baseline = initial observation). */
  async pauseReplayClock(signal?: AbortSignal): Promise<void> {
    if (!this.options.replayVirtualClock || !this.page || this.replayClockPaused) return;
    const now = await this.currentReplayClockMs(signal);
    try {
      await raceAbort(this.page.clock.pauseAt(now), signal);
    } catch (err) {
      // Between reading Date.now() and the pause RPC, a running mock clock
      // can advance past the sample. Playwright pauses it before rejecting
      // that stale timestamp. Retry once at its now-paused current time.
      if (!(err instanceof Error) || !err.message.includes("Cannot fast-forward to the past")) throw err;
      await raceAbort(this.page.clock.pauseAt(await this.currentReplayClockMs(signal)), signal);
    }
    this.replayClockPaused = true;
  }

  /** Resume the replay virtual clock so page load/readiness runs naturally. */
  async resumeReplayClock(signal?: AbortSignal): Promise<void> {
    if (!this.options.replayVirtualClock || !this.page || !this.replayClockPaused) return;
    await raceAbort(this.page.clock.resume(), signal);
    this.replayClockPaused = false;
  }

  /** Current replay virtual-clock timestamp (ms). */
  async currentReplayClockMs(signal?: AbortSignal): Promise<number> {
    if (!this.page) return 0;
    return await raceAbort(this.page.evaluate(() => Date.now()), signal);
  }

  /** Restore a recorded session's calendar time before its page reload. */
  async setReplayClockTime(timeMs: number): Promise<void> {
    if (!this.options.replayVirtualClock || !this.page) return;
    await this.page.clock.setSystemTime(timeMs);
  }

  /** Advance virtual page time in small steps (preserves timers/animations without real-hour waits). */
  async advanceReplayClock(ms: number): Promise<void> {
    if (!this.options.replayVirtualClock || !this.page) return;
    let remaining = Math.max(0, Math.round(ms));
    while (remaining > 0) {
      const chunk = Math.min(remaining, 50);
      await this.page.clock.fastForward(chunk);
      remaining -= chunk;
    }
  }

  /** Reload for an exported-route resume boundary (fresh page, persisted storage). */
  async reloadForSessionBoundary(signal?: AbortSignal): Promise<void> {
    const page = this.requirePage();
    if (this.options.replayVirtualClock) await this.resumeReplayClock();
    await this.releaseInputs();
    await raceAbort(
      page.reload({ waitUntil: "domcontentloaded", timeout: 20000 }),
      signal,
    );
    const readiness = await waitForReady(page, this.options.readyTimeoutMs ?? 8000, signal);
    if (!readiness.ready) {
      throw new TargetUnreachableError(`Target not ready after replay session reload: ${readiness.detail}`);
    }
    await sleep(100, signal);
    this.assertSafeLocation();
  }

  /** Compare the same samples used by pixel guards, independent of screenshot dedup. */
  actionPixelEvidence(before: Observation, after: Observation): { pixelRatio: number | null; boardPixelRatio: number | null } {
    const a = this.pixelSamples.get(before.observationId);
    const b = this.pixelSamples.get(after.observationId);
    if (!a || !b || a.length !== 1024 || b.length !== 1024 ||
        before.imagePixels.width !== after.imagePixels.width ||
        before.imagePixels.height !== after.imagePixels.height) return { pixelRatio: null, boardPixelRatio: null };
    return {
      pixelRatio: pixelDiffRatio(a, b),
      boardPixelRatio: pixelDiffRatio(a.subarray(5 * 32, 29 * 32), b.subarray(5 * 32, 29 * 32)),
    };
  }

  async checkPostcondition(
    pc: Postcondition,
    before: Observation,
    after: Observation,
    signal?: AbortSignal,
  ): Promise<PostconditionResult> {
    const page = this.requirePage();
    return evaluatePostcondition(
      page,
      pc,
      {
        before,
        after,
        pixelSampleBefore: this.pixelSamples.get(before.observationId) ?? null,
        pixelSampleAfter: this.pixelSamples.get(after.observationId) ?? null,
        consoleErrorCount: this.telemetry.consoleErrorCount,
        waitMs: 1200,
      },
      signal,
    );
  }

  async samplePerf(): Promise<PerfSamplePayload | null> {
    if (!this.options.perfSampling) return null;
    const page = this.page;
    if (!page) return null;
    const sample = await samplePerf(page);
    this.perfLast = sample;
    return sample;
  }

  drainTelemetry(): TelemetryEvent[] {
    if (this.telemetryQueue.length === 0) return [];
    return this.telemetryQueue.splice(0, this.telemetryQueue.length);
  }

  async releaseInputs(): Promise<void> {
    await this.desktop?.release().catch(() => {});
    await this.touch?.release().catch(() => {});
  }

  async pauseExecution(paused: boolean): Promise<void> {
    if (!this.cdp || !this.page || this.page.isClosed()) return;
    try {
      await this.cdp.send("Emulation.setScriptExecutionDisabled", { value: paused });
    } catch {
      /* ignore if CDP session closed or unsupported */
    }
  }

  private async saveStorageState(finalSignal?: AbortSignal): Promise<void> {
    const context = this.context;
    if (!context || !this.options.runDir) return;
    const storage = await context.storageState();
    // An in-flight periodic checkpoint must not overwrite the final snapshot.
    // Likewise, an expired final capture must not write after terminal status.
    if (finalSignal ? finalSignal.aborted : this.storageFinalization !== null) return;
    writeFileAtomic(path.join(this.options.runDir, "storage-state.json"), JSON.stringify(storage));
  }

  /** Persist resumable state before the runner publishes terminal status. */
  finalizeStorage(): Promise<void> {
    if (this.storageFinalization) return this.storageFinalization;
    if (this.storageTimer) {
      clearInterval(this.storageTimer);
      this.storageTimer = null;
    }
    const signal = AbortSignal.timeout(5000);
    this.storageFinalization = (async () => {
      await raceAbort(this.storageCheckpoint ?? Promise.resolve(), signal);
      await raceAbort(this.releaseInputs().catch(() => {}), signal);
      await raceAbort(this.saveStorageState(signal), signal);
    })();
    return this.storageFinalization;
  }

  async close(): Promise<void> {
    if (this.perfTimer) {
      clearInterval(this.perfTimer);
      this.perfTimer = null;
    }
    // Direct driver consumers still get a final snapshot. The runner already
    // awaited this same operation; do not recapture or rewrite after terminal.
    await this.finalizeStorage().catch(() => {});
    const context = this.context;
    const browser = this.browser;
    this.page = null;
    this.context = null;
    this.browser = null;
    this.cdp = null;
    this.desktop = null;
    this.touch = null;
    this.latestFramePng = null;
    await context?.close().catch(() => {});
    await browser?.close().catch(() => {});
  }
}
