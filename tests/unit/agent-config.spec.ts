import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentConfigValue } from "../../src/contracts/agent-config.js";
import {
  AgentConfigError,
  publicAgentConfig,
  resolveEffectiveAgentConfig,
  saveAgentConfig,
} from "../../src/security/agent-config-store.js";
import { removeDir, tempDir } from "../helpers.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) removeDir(d);
});

function setup() {
  const dir = tempDir("gqa-agent-config-");
  dirs.push(dir);
  const file = path.join(dir, "agent-config.json");
  const dataDir = dir;
  return { dir, file, dataDir, save: (body: unknown) => saveAgentConfig(file, dataDir, body) };
}

const base = {
  language: "en" as const,
  provider: "openai-compat" as const,
  baseUrl: "http://127.0.0.1:11434/v1",
  model: "base-model",
  timeoutMs: 2000,
  maxRetries: 0,
  allowExternalModel: false,
  analysisEngine: "api" as const,
  contextSize: 8192,
  inputPrice: 0,
  outputPrice: 2.5,
};

const connections = [
  { id: "local", name: "Local", baseUrl: "http://127.0.0.1:11434/v1", allowExternalModel: false },
  { id: "cloud", name: "Cloud", baseUrl: "https://models.example.com/v1", allowExternalModel: true },
];

const profiles = [
  { id: "fast", name: "Fast", provider: "openai-compat" as const, connectionId: "local", model: "fast-model", analysisEngine: "api" as const },
  { id: "deep", name: "Deep", provider: "openai-compat" as const, connectionId: "cloud", model: "deep-model", analysisEngine: "api" as const },
];

function seeded(save: (body: unknown) => AgentConfigValue): AgentConfigValue {
  return save({
    ...base,
    apiKey: "top-secret",
    connections: [
      { ...connections[0]!, apiKey: "local-secret" },
      { ...connections[1]!, apiKey: "cloud-secret" },
    ],
    modelProfiles: profiles,
    activeProfileId: "fast",
    activeConnectionId: "local",
  });
}

describe("agent config store", () => {
  it("preserves active selections when fields are absent and clears them with null", () => {
    const { save, file, dataDir } = setup();
    const initial = seeded(save);
    expect(initial.activeProfileId).toBe("fast");
    expect(initial.activeConnectionId).toBe("local");

    const preserved = save({ ...base, connections, modelProfiles: profiles });
    expect(preserved.activeProfileId).toBe("fast");
    expect(preserved.activeConnectionId).toBe("local");
    expect(preserved.modelProfiles?.find((p) => p.id === "fast")?.connectionId).toBe("local");

    const cleared = save({
      ...base,
      connections,
      modelProfiles: profiles,
      activeProfileId: null,
      activeConnectionId: null,
    });
    expect(cleared.activeProfileId).toBeNull();
    expect(cleared.activeConnectionId).toBeNull();
    expect(JSON.parse(fs.readFileSync(file, "utf8")).activeProfileId).toBeNull();
    const effective = resolveEffectiveAgentConfig(cleared, undefined, dataDir);
    expect(effective.resolvedProfileId).toBeUndefined();
    expect(effective.resolvedConnectionId).toBeUndefined();
    expect(effective.language).toBe("en");

    seeded(save);
    const connectionCleared = save({
      ...base,
      connections,
      modelProfiles: profiles,
      activeConnectionId: null,
    });
    expect(connectionCleared.activeConnectionId).toBeNull();
    expect(connectionCleared.activeProfileId).toBe("fast");

    seeded(save);
    const profileCleared = save({
      ...base,
      connections,
      modelProfiles: profiles,
      activeProfileId: null,
    });
    expect(profileCleared.activeProfileId).toBeNull();
    expect(profileCleared.activeConnectionId).toBe("local");
  });

  it("assigns valid ids and rejects unknown active ids or profile connection bindings", () => {
    const { save, file } = setup();
    seeded(save);
    const assigned = save({
      ...base,
      connections,
      modelProfiles: profiles,
      activeProfileId: "deep",
      activeConnectionId: "cloud",
    });
    expect(assigned.activeProfileId).toBe("deep");
    expect(assigned.activeConnectionId).toBe("cloud");

    const before = fs.readFileSync(file, "utf8");
    for (const body of [
      { ...base, connections, modelProfiles: profiles, activeProfileId: "missing" },
      { ...base, connections, modelProfiles: profiles, activeConnectionId: "missing" },
      {
        ...base,
        connections,
        modelProfiles: [{ ...profiles[1]!, connectionId: "missing" }],
        activeProfileId: "deep",
      },
      {
        ...base,
        connections,
        modelProfiles: [{ id: "new", name: "New", provider: "openai-compat", connectionId: "missing", model: "m" }],
      },
    ]) {
      try {
        save(body);
        throw new Error("expected AgentConfigError");
      } catch (err) {
        expect(err).toBeInstanceOf(AgentConfigError);
        expect((err as AgentConfigError).code).toBe("invalid_config");
      }
    }
    expect(fs.readFileSync(file, "utf8")).toBe(before);
  });

  it("clears active refs when deleting active or inactive profiles", () => {
    const { save } = setup();
    seeded(save);

    const inactiveDeleted = save({
      ...base,
      connections,
      modelProfiles: [profiles[0]!],
    });
    expect(inactiveDeleted.activeProfileId).toBe("fast");
    expect(inactiveDeleted.modelProfiles?.map((p) => p.id)).toEqual(["fast"]);
    expect(inactiveDeleted.connections?.map((c) => c.id)).toEqual(["local", "cloud"]);

    const activeDeleted = save({
      ...base,
      connections,
      modelProfiles: [profiles[1]!],
    });
    expect(activeDeleted.activeProfileId).toBeNull();
    expect(activeDeleted.modelProfiles?.map((p) => p.id)).toEqual(["deep"]);
  });

  it("clears dependent bindings and active connection when a connection is deleted", () => {
    const { save, file, dataDir } = setup();
    seeded(save);

    const afterDelete = save({
      ...base,
      connections: [connections[1]!],
      modelProfiles: profiles,
    });
    expect(afterDelete.connections?.map((c) => c.id)).toEqual(["cloud"]);
    expect(afterDelete.modelProfiles?.find((p) => p.id === "fast")?.connectionId).toBeNull();
    expect(afterDelete.modelProfiles?.find((p) => p.id === "deep")?.connectionId).toBe("cloud");
    expect(afterDelete.activeConnectionId).toBeNull();
    expect(afterDelete.activeProfileId).toBe("fast");
    expect(afterDelete.language).toBe("en");
    expect(afterDelete.timeoutMs).toBe(2000);
    expect(afterDelete.maxRetries).toBe(0);
    expect(afterDelete.modelProfiles).toHaveLength(2);

    const storedText = fs.readFileSync(file, "utf8");
    expect(storedText).not.toContain("local-secret");
    expect(storedText).not.toContain("cloud-secret");
    expect(storedText).not.toContain("top-secret");
    const secrets = JSON.parse(fs.readFileSync(path.join(dataDir, "secrets.json"), "utf8"));
    expect(secrets.secrets["conn:cloud"]).toBe("cloud-secret");

    const fast = afterDelete.modelProfiles?.find((p) => p.id === "fast");
    expect(resolveEffectiveAgentConfig(afterDelete, fast?.id, dataDir).resolvedConnectionId).toBeUndefined();
    expect(resolveEffectiveAgentConfig(afterDelete, "deep", dataDir).resolvedConnectionId).toBe("cloud");
  });

  it("clears a profile connection binding with null and preserves it when absent", () => {
    const { save, dataDir } = setup();
    seeded(save);

    const preserved = save({ ...base, connections, modelProfiles: profiles, activeProfileId: "fast" });
    expect(preserved.modelProfiles?.find((p) => p.id === "fast")?.connectionId).toBe("local");
    expect(resolveEffectiveAgentConfig(preserved, "fast", dataDir).resolvedConnectionId).toBe("local");

    const cleared = save({
      ...base,
      connections,
      modelProfiles: [{ ...profiles[0]!, connectionId: null }, profiles[1]!],
      activeProfileId: "fast",
      activeConnectionId: "local",
    });
    expect(cleared.modelProfiles?.find((p) => p.id === "fast")?.connectionId).toBeNull();
    const effective = resolveEffectiveAgentConfig(cleared, "fast", dataDir);
    expect(effective.resolvedProfileId).toBe("fast");
    expect(effective.resolvedConnectionId).toBeUndefined();
    expect(effective.model).toBe("fast-model");
    expect(publicAgentConfig(cleared).modelProfiles).toBeDefined();
  });
});
