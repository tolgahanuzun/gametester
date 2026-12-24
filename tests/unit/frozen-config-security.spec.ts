import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentConfigValue } from "../../src/contracts/agent-config.js";
import { ManifestSchema, type Manifest } from "../../src/contracts/manifest.js";
import type { FrozenModelConfig } from "../../src/contracts/snapshot.js";
import {
  FrozenConfigError,
  credentialFingerprint,
  freezeModelConfig,
  frozenConfigFromSnapshot,
  resolveFrozenCredentials,
} from "../../src/security/frozen-model-config.js";
import { SecretStore } from "../../src/security/secret-store.js";
import { removeDir, tempDir } from "../helpers.js";

const dirs: string[] = [];
const originalEnv = new Map<string, string | undefined>();

afterEach(() => {
  for (const dir of dirs.splice(0)) removeDir(dir);
  for (const [name, value] of originalEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  originalEnv.clear();
});

function setup(): string {
  const dir = tempDir("gqa-frozen-unit-");
  dirs.push(dir);
  return dir;
}

function setEnv(name: string, value: string | undefined): void {
  if (!originalEnv.has(name)) originalEnv.set(name, process.env[name]);
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function manifestWith(model?: Record<string, unknown>): Manifest {
  return ManifestSchema.parse({
    version: 1,
    projectId: "frozen-unit",
    name: "Frozen Unit",
    targets: [{ id: "site", type: "static-dir", dir: "site" }],
    scenarios: [{ id: "explore", targetId: "site", mode: "explore" }],
    ...(model ? { model } : {}),
  });
}

function writeStudio(dir: string, config: Record<string, unknown>): void {
  fs.writeFileSync(path.join(dir, "agent-config.json"), JSON.stringify(config), "utf-8");
}

function editStudio(dir: string, mutate: (config: Record<string, unknown>) => void): void {
  const file = path.join(dir, "agent-config.json");
  const config = JSON.parse(fs.readFileSync(file, "utf-8")) as Record<string, unknown>;
  mutate(config);
  fs.writeFileSync(file, JSON.stringify(config), "utf-8");
}

function studioWithConnections(aUrl: string, bUrl: string): Record<string, unknown> {
  return {
    language: "en",
    provider: "openai-compat",
    baseUrl: aUrl,
    model: "model-A",
    allowExternalModel: true,
    connections: [
      { id: "c1", name: "C1", baseUrl: aUrl, allowExternalModel: true, apiKey: "secret-key-A" },
      { id: "c2", name: "C2", baseUrl: bUrl, allowExternalModel: true, apiKey: "secret-key-B" },
    ],
    modelProfiles: [
      { id: "p1", name: "P1", provider: "openai-compat", connectionId: "c1", model: "model-A", analysisEngine: "api", language: "en" },
      { id: "p2", name: "P2", provider: "openai-compat", connectionId: "c2", model: "model-B", analysisEngine: "api", language: "en" },
    ],
    activeProfileId: "p1",
    activeConnectionId: "c1",
  };
}

function expectCode(fn: () => unknown, code: string, rawSecret?: string): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(FrozenConfigError);
  expect((caught as FrozenConfigError).code).toBe(code);
  expect((caught as Error).message).not.toContain("Bearer");
  if (rawSecret) expect((caught as Error).message).not.toContain(rawSecret);
}

describe("frozen model config credential security", () => {
  it("credentialFingerprint uses a domain-separated SHA-256 hex digest and never returns the raw value", () => {
    const raw = "super-secret-key-123";
    const fingerprint = credentialFingerprint(raw);
    const plain = createHash("sha256").update(raw, "utf8").digest("hex");
    expect(fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(fingerprint).not.toBe(plain);
    expect(fingerprint).not.toContain(raw);
    expect(fingerprint).toBe(
      createHash("sha256")
        .update(Buffer.from(`gametester-credential-v1\u0000${raw}`, "utf8"))
        .digest("hex"),
    );
    expect(credentialFingerprint(raw)).toBe(fingerprint);
    expect(credentialFingerprint("other-secret")).not.toBe(fingerprint);
    expect(credentialFingerprint("")).toBeNull();
    expect(credentialFingerprint(undefined)).toBeNull();
  });

  it("freezes Studio connection identity and fingerprint without storing raw secrets", () => {
    const dir = setup();
    writeStudio(dir, studioWithConnections("http://127.0.0.1:4101/v1", "http://127.0.0.1:4102/v1"));
    const frozen = freezeModelConfig(manifestWith(), dir);
    expect(frozen).toMatchObject({
      provider: "openai-compat",
      model: "model-A",
      baseUrl: "http://127.0.0.1:4101/v1",
      allowExternalModel: true,
      externalTransferConsent: true,
      secretRef: "conn:c1",
      connectionId: "c1",
      profileId: "p1",
      source: "studio",
    });
    expect(frozen.credentialFingerprint).toBe(credentialFingerprint("secret-key-A"));
    const serialized = JSON.stringify(frozen);
    expect(serialized).not.toContain("secret-key-A");
    expect(serialized).not.toContain("secret-key-B");
    expect(resolveFrozenCredentials(frozen, dir)).toEqual({ apiKey: "secret-key-A" });
  });

  it("fails closed on connection endpoint/ref/consent/revocation without leaking secrets", () => {
    const dir = setup();
    writeStudio(dir, studioWithConnections("http://127.0.0.1:4101/v1", "http://127.0.0.1:4102/v1"));
    const frozen = freezeModelConfig(manifestWith(), dir);

    editStudio(dir, (config) => {
      const connections = config["connections"] as Array<Record<string, unknown>>;
      connections[0]!["baseUrl"] = "http://127.0.0.1:4102/v1";
    });
    expectCode(() => resolveFrozenCredentials(frozen, dir), "connection_changed", "secret-key-A");
    writeStudio(dir, studioWithConnections("http://127.0.0.1:4101/v1", "http://127.0.0.1:4102/v1"));

    const store = new SecretStore(dir);
    store.set("conn:c1", "secret-key-rotated");
    expectCode(() => resolveFrozenCredentials(frozen, dir), "credential_changed", "secret-key-rotated");
    store.set("conn:c1", "secret-key-A");

    editStudio(dir, (config) => {
      const connections = config["connections"] as Array<Record<string, unknown>>;
      connections[0]!["allowExternalModel"] = false;
    });
    expectCode(() => resolveFrozenCredentials(frozen, dir), "consent_revoked", "secret-key-A");
    writeStudio(dir, studioWithConnections("http://127.0.0.1:4101/v1", "http://127.0.0.1:4102/v1"));

    editStudio(dir, (config) => {
      const connections = config["connections"] as Array<Record<string, unknown>>;
      connections[0]!["secretRef"] = "conn:other";
    });
    expectCode(() => resolveFrozenCredentials(frozen, dir), "connection_changed", "secret-key-A");
    writeStudio(dir, studioWithConnections("http://127.0.0.1:4101/v1", "http://127.0.0.1:4102/v1"));

    editStudio(dir, (config) => {
      config["connections"] = [];
    });
    expectCode(() => resolveFrozenCredentials(frozen, dir), "connection_revoked", "secret-key-A");
    writeStudio(dir, studioWithConnections("http://127.0.0.1:4101/v1", "http://127.0.0.1:4102/v1"));

    store.delete("conn:c1");
    expectCode(() => resolveFrozenCredentials(frozen, dir), "credential_missing", "secret-key-A");
  });

  it("does not fail when active profile switches while the frozen connection and credential stay unchanged", () => {
    const dir = setup();
    writeStudio(dir, studioWithConnections("http://127.0.0.1:4101/v1", "http://127.0.0.1:4102/v1"));
    const frozen = freezeModelConfig(manifestWith(), dir);
    editStudio(dir, (config) => {
      config["activeProfileId"] = "p2";
      config["activeConnectionId"] = "c2";
      config["baseUrl"] = "http://127.0.0.1:4102/v1";
      config["model"] = "model-B";
    });
    expect(resolveFrozenCredentials(frozen, dir)).toEqual({ apiKey: "secret-key-A" });
  });

  it("revokes top-level Studio consent when no connection was frozen", () => {
    const dir = setup();
    writeStudio(dir, {
      language: "en",
      provider: "openai-compat",
      baseUrl: "https://models.example.com/v1",
      model: "m",
      allowExternalModel: true,
    });
    const frozen = freezeModelConfig(manifestWith(), dir);
    expect(frozen).toMatchObject({ source: "studio", connectionId: null, externalTransferConsent: true });
    expect(resolveFrozenCredentials(frozen, dir)).toEqual({ apiKey: undefined });
    editStudio(dir, (config) => {
      config["allowExternalModel"] = false;
    });
    expectCode(() => resolveFrozenCredentials(frozen, dir), "consent_revoked");
    fs.rmSync(path.join(dir, "agent-config.json"), { force: true });
    expectCode(() => resolveFrozenCredentials(frozen, dir), "consent_revoked");
  });

  it("explicit openai-compat never borrows Studio secret/connection/consent and only copies matching pricing without apiKeyEnv", () => {
    const dir = setup();
    writeStudio(dir, {
      language: "en",
      provider: "openai-compat",
      baseUrl: "http://127.0.0.1:4101/v1",
      model: "shared-model",
      allowExternalModel: true,
      apiKey: "studio-hidden-key",
      contextSize: 8192,
      inputPrice: 1,
      outputPrice: 2,
      cacheReadPrice: 0.5,
      connections: [
        { id: "c1", name: "C1", baseUrl: "http://127.0.0.1:4101/v1", allowExternalModel: true, apiKey: "studio-conn-key" },
      ],
      activeConnectionId: "c1",
    });
    const frozen = freezeModelConfig(
      manifestWith({
        provider: "openai-compat",
        baseUrl: "http://127.0.0.1:4101/v1/",
        model: "shared-model",
        allowExternalModel: false,
      }),
      dir,
    );
    expect(frozen).toMatchObject({
      provider: "openai-compat",
      baseUrl: "http://127.0.0.1:4101/v1/",
      allowExternalModel: false,
      externalTransferConsent: false,
      secretRef: null,
      connectionId: null,
      profileId: null,
      contextSize: 8192,
      inputPrice: 1,
      outputPrice: 2,
      cacheReadPrice: 0.5,
      credentialFingerprint: null,
      source: "manifest",
    });

    const withEnv = freezeModelConfig(
      manifestWith({
        provider: "openai-compat",
        baseUrl: "http://127.0.0.1:4101/v1",
        model: "shared-model",
        apiKeyEnv: "GQA_UNIT_ENV_MATCH",
        allowExternalModel: false,
      }),
      dir,
    );
    setEnv("GQA_UNIT_ENV_MATCH", "env-secret");
    const refreshed = freezeModelConfig(
      manifestWith({
        provider: "openai-compat",
        baseUrl: "http://127.0.0.1:4101/v1",
        model: "shared-model",
        apiKeyEnv: "GQA_UNIT_ENV_MATCH",
        allowExternalModel: false,
      }),
      dir,
    );
    expect(withEnv.inputPrice).toBeNull();
    expect(withEnv.contextSize).toBeNull();
    expect(refreshed.credentialFingerprint).toBe(credentialFingerprint("env-secret"));
    expect(JSON.stringify(refreshed)).not.toContain("env-secret");

    const different = freezeModelConfig(
      manifestWith({
        provider: "openai-compat",
        baseUrl: "http://127.0.0.1:4999/v1",
        model: "shared-model",
        allowExternalModel: false,
      }),
      dir,
    );
    expect(different.inputPrice).toBeNull();
    expect(different.outputPrice).toBeNull();
    expect(different.contextSize).toBeNull();
  });

  it("resolves manifest apiKeyEnv credentials and detects rotation and deletion", () => {
    const dir = setup();
    const envName = "GQA_UNIT_ENV_CRED";
    setEnv(envName, "env-key-one");
    const manifest = manifestWith({
      provider: "openai-compat",
      baseUrl: "http://127.0.0.1:4101/v1",
      model: "m",
      apiKeyEnv: envName,
      allowExternalModel: false,
    });
    const frozen = freezeModelConfig(manifest, dir);
    expect(frozen.credentialFingerprint).toBe(credentialFingerprint("env-key-one"));
    expect(resolveFrozenCredentials(frozen, dir)).toEqual({ apiKey: "env-key-one" });

    setEnv(envName, "env-key-two");
    expectCode(() => resolveFrozenCredentials(frozen, dir), "credential_changed", "env-key-two");
    setEnv(envName, undefined);
    expectCode(() => resolveFrozenCredentials(frozen, dir), "credential_missing", "env-key-one");
  });

  it("explicit OMP borrows Studio OMP details only on identity match and keeps manifest consent", () => {
    const dir = setup();
    writeStudio(dir, {
      language: "en",
      provider: "omp",
      baseUrl: "https://omp.example.com/v1",
      model: "omp-model",
      allowExternalModel: true,
      apiKey: "omp-studio-key",
      contextSize: 16384,
      inputPrice: 3,
      outputPrice: 4,
      cacheReadPrice: 0.25,
    });
    const matched = freezeModelConfig(
      manifestWith({
        provider: "omp",
        baseUrl: "https://omp.example.com/v1/",
        model: "omp-model",
        allowExternalModel: false,
      }),
      dir,
    );
    expect(matched).toMatchObject({
      provider: "omp",
      baseUrl: "https://omp.example.com/v1",
      model: "omp-model",
      allowExternalModel: false,
      externalTransferConsent: false,
      contextSize: 16384,
      inputPrice: 3,
      outputPrice: 4,
      secretRef: "default",
      source: "manifest",
    });
    expect(matched.credentialFingerprint).toBe(credentialFingerprint("omp-studio-key"));

    const omittedFields = freezeModelConfig(
      manifestWith({ provider: "omp", allowExternalModel: false }),
      dir,
    );
    expect(omittedFields.baseUrl).toBe("https://omp.example.com/v1");
    expect(omittedFields.model).toBe("omp-model");
    expect(omittedFields.allowExternalModel).toBe(false);

    const mismatchModel = freezeModelConfig(
      manifestWith({
        provider: "omp",
        baseUrl: "https://omp.example.com/v1",
        model: "other-model",
        allowExternalModel: false,
      }),
      dir,
    );
    expect(mismatchModel).toMatchObject({
      provider: "omp",
      baseUrl: "https://omp.example.com/v1",
      model: "other-model",
      allowExternalModel: false,
      externalTransferConsent: false,
      contextSize: null,
      inputPrice: null,
      outputPrice: null,
      secretRef: null,
      credentialFingerprint: null,
      connectionId: null,
      profileId: null,
    });

    const mismatchEndpoint = freezeModelConfig(
      manifestWith({
        provider: "omp",
        baseUrl: "https://other.example.com/v1",
        allowExternalModel: false,
      }),
      dir,
    );
    expect(mismatchEndpoint.baseUrl).toBe("https://other.example.com/v1");
    expect(mismatchEndpoint.model).toBe("");
    expect(mismatchEndpoint.inputPrice).toBeNull();
    expect(mismatchEndpoint.secretRef).toBeNull();
  });

  it("legacy snapshots keep credentialFingerprint null and fail closed when a credential is declared", () => {
    const dir = setup();
    writeStudio(dir, {
      language: "en",
      provider: "openai-compat",
      baseUrl: "https://paid.example.com/v1",
      model: "paid-model",
      inputPrice: 10,
      outputPrice: 20,
      allowExternalModel: true,
    });
    const noModel = frozenConfigFromSnapshot(manifestWith(), undefined);
    expect(noModel).toMatchObject({
      provider: "fake",
      source: "default",
      credentialFingerprint: null,
    });

    const envManifest = manifestWith({
      provider: "openai-compat",
      baseUrl: "http://127.0.0.1:4101/v1",
      model: "m",
      apiKeyEnv: "GQA_UNIT_LEGACY_ENV",
      allowExternalModel: false,
    });
    const legacyManifestFrozen = frozenConfigFromSnapshot(envManifest, undefined);
    expect(legacyManifestFrozen.credentialFingerprint).toBeNull();
    setEnv("GQA_UNIT_LEGACY_ENV", "legacy-env-key");
    expectCode(() => resolveFrozenCredentials(legacyManifestFrozen, dir), "credential_unverified", "legacy-env-key");
    setEnv("GQA_UNIT_LEGACY_ENV", undefined);
    expectCode(() => resolveFrozenCredentials(legacyManifestFrozen, dir), "credential_missing");

    new SecretStore(dir).set("legacy-ref", "legacy-store-key");
    const legacySnapshotModel = {
      ...legacyManifestFrozen,
      provider: "openai-compat",
      baseUrl: "http://127.0.0.1:4101/v1",
      model: "m",
      secretRef: "legacy-ref",
      apiKeyEnv: null,
      source: "studio",
      connectionId: null,
    } as FrozenModelConfig;
    delete (legacySnapshotModel as Partial<FrozenModelConfig>).credentialFingerprint;
    const fromSnapshot = frozenConfigFromSnapshot(envManifest, legacySnapshotModel);
    expect(fromSnapshot.credentialFingerprint).toBeNull();
    expect(JSON.stringify(fromSnapshot)).not.toContain("legacy-store-key");
    expectCode(() => resolveFrozenCredentials(fromSnapshot, dir), "credential_unverified", "legacy-store-key");
  });

  it("Studio fake selection freezes a null fingerprint and no credential reference", () => {
    const dir = setup();
    writeStudio(dir, {
      language: "en",
      provider: "fake",
      allowExternalModel: false,
      apiKey: "should-not-be-frozen",
    });
    const frozen = freezeModelConfig(manifestWith(), dir);
    expect(frozen).toMatchObject({
      provider: "fake",
      source: "studio",
      credentialFingerprint: null,
    });
    expect(JSON.stringify(frozen)).not.toContain("should-not-be-frozen");
  });
});
