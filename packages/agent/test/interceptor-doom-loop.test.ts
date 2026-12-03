import { describe, it, expect } from "vitest";
import { ActionInterceptor, EventSink, ApprovalManager } from "../src/index.js";
import { PolicyEngine, BehavioralEngine, AgentEvent } from "@agent-monitor/core";

describe("ActionInterceptor Doom-Loop Breaker Integration (v4.3.0)", () => {
  const createContext = (sessionId = "ses_doom_test") => ({
    sessionId,
    agentId: "test-agent",
    workspaceRoot: "/app",
  });

  it("escalates ALLOW to ASK when agent repeats identical action 3 times", async () => {
    const emittedEvents: AgentEvent[] = [];
    const sink: EventSink = {
      emit: async (e) => {
        emittedEvents.push(e);
      },
    };

    const policyEngine = new PolicyEngine({
      rules: [{ id: "allow-test", action: "file.read", decision: "ALLOW" }],
    });
    const behavioralEngine = new BehavioralEngine();
    const approvalManager = new ApprovalManager();

    const interceptor = new ActionInterceptor({
      sink,
      policyEngine,
      behavioralEngine,
      approvalManager,
    });

    let executionCount = 0;
    interceptor.registerTool({
      name: "read_file",
      actionKind: "file.read",
      category: "file",
      description: "Read file",
      parameters: { type: "object", properties: { path: { type: "string" } } },
      execute: async () => {
        executionCount++;
        return { content: "content" };
      },
    });

    const ctx = createContext();

    // 1st invocation: executes immediately (ALLOW)
    await interceptor.invoke("read_file", { path: "src/broken.ts" }, ctx);
    expect(executionCount).toBe(1);

    // 2nd invocation: executes immediately (ALLOW)
    await interceptor.invoke("read_file", { path: "src/broken.ts" }, ctx);
    expect(executionCount).toBe(2);

    // 3rd consecutive invocation: intercepted by doom-loop breaker!
    // Since it's escalated to ASK, it pauses waiting for approval.
    const promise3 = interceptor.invoke("read_file", { path: "src/broken.ts" }, ctx);

    // Give microtasks time to emit approval.requested and register in ApprovalManager
    await new Promise((r) => setTimeout(r, 20));

    // Check that approval.requested event was emitted with doom-loop reason
    const approvalReq = emittedEvents.find(
      (e) =>
        e.type === "approval.requested" &&
        (e as any).reason?.includes("Doom-Loop"),
    );
    expect(approvalReq).toBeDefined();

    // Resolve approval to allow tool to complete
    const approvalId = (approvalReq as any).approvalId;
    approvalManager.resolve(approvalId, "approved", "operator");

    await promise3;
    expect(executionCount).toBe(3);
  });
});
