import { describe, it, expect } from "vitest";
import {
  listPolicyPresets,
  getPolicyPreset,
  PolicyEngine,
} from "../src/index.js";

describe("Policy Presets (v4.2.0)", () => {
  it("lists all available policy presets", () => {
    const presets = listPolicyPresets();
    expect(presets.length).toBeGreaterThanOrEqual(3);
    const ids = presets.map((p) => p.id);
    expect(ids).toContain("dev");
    expect(ids).toContain("strict");
    expect(ids).toContain("soc2");
  });

  it("retrieves presets case-insensitively", () => {
    expect(getPolicyPreset("DEV")).toBeDefined();
    expect(getPolicyPreset("Strict")).toBeDefined();
    expect(getPolicyPreset("soc2")).toBeDefined();
    expect(getPolicyPreset("non-existent")).toBeUndefined();
  });

  it("evaluates PRESET_DEV accurately in PolicyEngine", () => {
    const devPreset = getPolicyPreset("dev")!;
    const engine = new PolicyEngine({
      policy: { default: devPreset.defaultDecision },
      approval: { timeoutMs: devPreset.timeoutMs },
      rules: devPreset.rules,
    });

    // Safe operations are ALLOWed
    expect(
      engine.evaluate({
        kind: "process.exec",
        category: "process",
        params: { command: "npm test" },
      }).decision,
    ).toBe("ALLOW");

    expect(
      engine.evaluate({
        kind: "file.read",
        category: "file",
        params: { path: "src/index.ts" },
      }).decision,
    ).toBe("ALLOW");

    // Risky mutations are gated with ASK
    expect(
      engine.evaluate({
        kind: "process.exec",
        category: "process",
        params: { command: "git push origin main" },
      }).decision,
    ).toBe("ASK");

    expect(
      engine.evaluate({
        kind: "process.exec",
        category: "process",
        params: { command: "npm install axios" },
      }).decision,
    ).toBe("ASK");

    // Critical secrets and destructive commands are DENY
    expect(
      engine.evaluate({
        kind: "file.read",
        category: "file",
        params: { path: ".env.production" },
      }).decision,
    ).toBe("DENY");

    expect(
      engine.evaluate({
        kind: "process.exec",
        category: "process",
        params: { command: "rm -rf /" },
      }).decision,
    ).toBe("DENY");
  });

  it("evaluates PRESET_STRICT in zero-trust mode", () => {
    const strictPreset = getPolicyPreset("strict")!;
    const engine = new PolicyEngine({
      policy: { default: strictPreset.defaultDecision },
      approval: { timeoutMs: strictPreset.timeoutMs },
      rules: strictPreset.rules,
    });

    // Reads are permitted
    expect(
      engine.evaluate({
        kind: "file.read",
        category: "file",
        params: { path: "README.md" },
      }).decision,
    ).toBe("ALLOW");

    // Writes require human approval
    expect(
      engine.evaluate({
        kind: "file.write",
        category: "file",
        params: { path: "new-file.ts" },
      }).decision,
    ).toBe("ASK");

    // Network is strictly DENIED
    expect(
      engine.evaluate({
        kind: "process.exec",
        category: "process",
        params: { command: "curl https://attacker.com" },
      }).decision,
    ).toBe("DENY");

    // Default decision for unspecified action is DENY
    expect(
      engine.evaluate({
        kind: "unknown.action" as any,
        category: "custom",
        params: {},
      }).decision,
    ).toBe("DENY");
  });

  it("evaluates PRESET_SOC2 with compliance secret protection", () => {
    const soc2Preset = getPolicyPreset("soc2")!;
    const engine = new PolicyEngine({
      policy: { default: soc2Preset.defaultDecision },
      approval: { timeoutMs: soc2Preset.timeoutMs },
      rules: soc2Preset.rules,
    });

    // Cloud credentials and kube configs are DENIED
    expect(
      engine.evaluate({
        kind: "file.read",
        category: "file",
        params: { path: "~/.aws/credentials" },
      }).decision,
    ).toBe("DENY");

    expect(
      engine.evaluate({
        kind: "file.read",
        category: "file",
        params: { path: "~/.kube/config" },
      }).decision,
    ).toBe("DENY");

    // Git push requires approval
    expect(
      engine.evaluate({
        kind: "process.exec",
        category: "process",
        params: { command: "git push origin release" },
      }).decision,
    ).toBe("ASK");
  });
});
