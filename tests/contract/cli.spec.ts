import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { removeDir, runBuiltCli, runCli, spawnCli, tempDir, waitForCondition } from "../helpers.js";
import { PlaytestService } from "../../src/runner/service.js";
import { startTestWorker, waitForTerminal, SAMPLE_MANIFEST } from "../helpers.js";
import { resolveUiBind } from "../../src/ui/server.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) removeDir(d);
});

function lastJson(stdout: string): Record<string, unknown> {
  const start = stdout.lastIndexOf("\n{");
  const text = start >= 0 ? stdout.slice(start + 1) : stdout;
  return JSON.parse(text) as Record<string, unknown>;
}

describe("CLI contract", () => {
  it("serves the UI on loopback by default and only enables LAN with an explicit flag", async () => {
    const pkg = JSON.parse(fs.readFileSync("package.json", "utf-8")) as { scripts?: Record<string, string> };
    expect(pkg.scripts?.["serve"]).toBeDefined();
    expect(pkg.scripts?.["serve"]).not.toContain("--allow-lan");
    expect(resolveUiBind()).toEqual({ host: "127.0.0.1", allowLan: false });
    expect(resolveUiBind({ allowLan: false })).toEqual({ host: "127.0.0.1", allowLan: false });
    expect(resolveUiBind({ allowLan: true })).toEqual({ host: "0.0.0.0", allowLan: true });
    expect(resolveUiBind({ host: "127.0.0.1", allowLan: true })).toEqual({ host: "127.0.0.1", allowLan: true });

    const dir = tempDir("gqa-cli-ui-");
    dirs.push(dir);
    const spawned = spawnCli(["--data-dir", dir, "ui", "--port", "0"]);
    try {
      await waitForCondition(() => spawned.getStdout().includes("\"url\""), 20000, "CLI UI startup");
      const info = JSON.parse(spawned.getStdout().trim()) as { url: string; host: string; port: number; lanUrls: string[] };
      expect(info.host).toBe("127.0.0.1");
      expect(info.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(info.port).toBeGreaterThan(0);
      expect(info.lanUrls).toEqual([]);
    } finally {
      spawned.child.kill();
      await spawned.exited;
    }

    const rejected = await runCli(["--data-dir", dir, "ui", "--port", "0", "--host", "0.0.0.0"]);
    expect(rejected.code).not.toBe(0);
  }, 30000);

  it("exposes the gameplay-qa bin with a working shebang on every platform", async () => {
    const pkg = JSON.parse(fs.readFileSync("package.json", "utf-8")) as {
      bin?: Record<string, string>;
      engines?: { node?: string };
    };
    expect(pkg.bin?.["gameplay-qa"]).toBe("./dist/cli/index.js");
    expect(pkg.engines?.node).toContain("24");
    const source = fs.readFileSync(path.join("src", "cli", "index.ts"), "utf-8");
    expect(source).toMatch(/^#!\/usr\/bin\/env node\r?\n/);
    const built = path.join("dist", "cli", "index.js");
    if (fs.existsSync(built)) {
      const builtSource = fs.readFileSync(built, "utf-8");
      expect(builtSource).toMatch(/^#!\/usr\/bin\/env node\r?\n/);
      const version = await runBuiltCli(["--version"]);
      expect(version.code).toBe(0);
      expect(version.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
    }
  }, 30000);

  it("validates valid and invalid manifests with exit codes", async () => {
    const good = await runCli(["project", "validate", SAMPLE_MANIFEST]);
    expect(good.code).toBe(0);
    const goodJson = JSON.parse(good.stdout) as Record<string, unknown>;
    expect(goodJson["valid"]).toBe(true);
    expect(goodJson["projectId"]).toBe("fixtures");

    const dir = tempDir("gqa-cli-");
    dirs.push(dir);
    const badManifest = path.join(dir, "bad.yaml");
    fs.writeFileSync(
      badManifest,
      "version: 1\nprojectId: bad\nname: Bad\ntargets:\n  - id: t1\n    type: static-dir\n    dir: ./missing\nscenarios:\n  - id: s1\n    targetId: nope\n    mode: smoke\n",
    );
    const bad = await runCli(["project", "validate", badManifest]);
    expect(bad.code).toBe(1);
    const badJson = JSON.parse(bad.stdout) as { valid: boolean; errors: unknown[] };
    expect(badJson.valid).toBe(false);
    expect(badJson.errors.length).toBeGreaterThan(0);
  }, 30000);

  it("runs register -> run --wait -> status -> report -> export through the CLI", async () => {
    const dir = tempDir("gqa-cli-");
    dirs.push(dir);
    const reg = await runCli(["--data-dir", dir, "project", "register", SAMPLE_MANIFEST]);
    expect(reg.code).toBe(0);
    const worker = startTestWorker(dir);
    try {
      const run = await runCli([
        "--data-dir",
        dir,
        "run",
        "--project",
        "fixtures",
        "--scenario",
        "dom-menu-smoke",
        "--idempotency-key",
        "cli-smoke-1",
        "--wait",
      ]);
      expect(run.code).toBe(0);
      const runJson = lastJson(run.stdout);
      expect(runJson["state"]).toBe("completed");
      expect(runJson["verdict"]).toBe("passed");
      expect(runJson["created"]).toBe(true);
      const runId = String(runJson["runId"]);

      const duplicate = await runCli([
        "--data-dir",
        dir,
        "run",
        "--project",
        "fixtures",
        "--scenario",
        "dom-menu-smoke",
        "--idempotency-key",
        "cli-smoke-1",
        "--wait",
      ]);
      expect(duplicate.code).toBe(0);
      const dupJson = lastJson(duplicate.stdout);
      expect(dupJson["runId"]).toBe(runId);
      expect(dupJson["created"]).toBe(false);

      const status = await runCli(["--data-dir", dir, "status", runId]);
      expect(status.code).toBe(0);
      expect(JSON.parse(status.stdout)["run"].state).toBe("completed");

      const report = await runCli(["--data-dir", dir, "report", runId]);
      expect(report.code).toBe(0);
      expect(report.stdout).toContain("## 1. Status / Build / Profile");
      expect(report.stdout).toContain("## 6. Limitations");

      const out = path.join(dir, "qa-result.zip");
      const exported = await runCli(["--data-dir", dir, "export", runId, "--output", out]);
      expect(exported.code).toBe(0);
      expect(fs.existsSync(out)).toBe(true);
      const expJson = lastJson(exported.stdout);
      expect(expJson["zipPath"]).toBe(out);
      expect(String(expJson["zipSha256"])).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      await worker.stop();
    }
  }, 60000);
});
