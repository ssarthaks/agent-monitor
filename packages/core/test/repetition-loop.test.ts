import { describe, it, expect } from "vitest";
import {
  BehavioralEngine,
  computeActionSignature,
  REPETITIVE_ACTION_LOOP_RULE,
} from "../src/index.js";

describe("Doom-Loop & Repetition Breaker (v4.3.0)", () => {
  it("computes accurate, normalized action signatures", () => {
    expect(
      computeActionSignature({
        kind: "process.exec",
        params: { command: "  npm test  " },
      }),
    ).toBe("exec:npm test");

    expect(
      computeActionSignature({
        kind: "file.write",
        params: { path: "src/broken.ts", content: "test" },
      }),
    ).toBe("file.write:src/broken.ts");
  });

  it("detects 3 consecutive identical operations and triggers doom-loop match", () => {
    const engine = new BehavioralEngine([REPETITIVE_ACTION_LOOP_RULE]);
    const sessionId = "ses_loop_test";

    // 1st attempt: no match
    let matches = engine.evaluate(sessionId, {
      actionId: "act_1",
      kind: "process.exec",
      params: { command: "npm test" },
    });
    expect(matches.length).toBe(0);
    engine.recordAction(sessionId, {
      actionId: "act_1",
      kind: "process.exec",
      params: { command: "npm test" },
    });

    // 2nd attempt: no match
    matches = engine.evaluate(sessionId, {
      actionId: "act_2",
      kind: "process.exec",
      params: { command: "npm test" },
    });
    expect(matches.length).toBe(0);
    engine.recordAction(sessionId, {
      actionId: "act_2",
      kind: "process.exec",
      params: { command: "npm test" },
    });

    // 3rd consecutive attempt: DOOM LOOP TRIGGERED!
    matches = engine.evaluate(sessionId, {
      actionId: "act_3",
      kind: "process.exec",
      params: { command: "npm test" },
    });
    expect(matches.length).toBe(1);
    expect(matches[0].ruleId).toBe("SEC_REPETITIVE_FAILURE_LOOP");
    expect(matches[0].severity).toBe("HIGH");
    expect(matches[0].reason).toContain("3 times consecutively");
    expect(matches[0].priorActionIds).toEqual(["act_1", "act_2"]);
  });

  it("does not trigger if actions are interspersed with other commands", () => {
    const engine = new BehavioralEngine([REPETITIVE_ACTION_LOOP_RULE]);
    const sessionId = "ses_interspersed_test";

    engine.recordAction(sessionId, {
      actionId: "act_1",
      kind: "process.exec",
      params: { command: "npm test" },
    });

    engine.recordAction(sessionId, {
      actionId: "act_2",
      kind: "process.exec",
      params: { command: "git status" },
    });

    const matches = engine.evaluate(sessionId, {
      actionId: "act_3",
      kind: "process.exec",
      params: { command: "npm test" },
    });
    expect(matches.length).toBe(0);
  });
});
