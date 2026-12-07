import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentEvent, PolicyEngine } from "@agent-monitor/core";
import { ActionInterceptor, ApprovalManager, ToolDefinition } from "../src/index.js";

describe("post-approval revalidation is audited", () => {
  it("REGRESSION: a policy change during a pending approval records action.blocked", async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "am-post-approval-"));
    const events: AgentEvent[] = [];
    const policyEngine = new PolicyEngine({
      rules: [{ id: "ask-deploy", action: "process.exec", command: "deploy *", decision: "ASK" }],
    });
    const approvalManager = new ApprovalManager({
      onApprovalRequested: (approval) => {
        // Operator changes the policy, then approves the stale request.
        setTimeout(() => {
          policyEngine.setVersion(policyEngine.getVersion() + 1);
          approvalManager.resolve(approval.id, "approved", "test");
        }, 10);
      },
    });
    let executed = 0;
    const tool: ToolDefinition = {
      name: "deploy",
      actionKind: "process.exec",
      category: "process",
      description: "",
      parameters: {},
      execute: async () => {
        executed++;
        return { exitCode: 0 };
      },
    };
    const interceptor = new ActionInterceptor({
      sink: { emit: async (e) => void events.push(e) },
      policyEngine,
      approvalManager,
    });
    interceptor.registerTool(tool);

    await expect(
      interceptor.invoke("deploy", { command: "deploy prod" }, { sessionId: "s", agentId: "a", workspaceRoot: ws }),
    ).rejects.toThrow(/Policy version changed/);

    expect(executed).toBe(0);
    const blocked = events.find((e) => e.type === "action.blocked") as any;
    expect(blocked).toBeDefined();
    expect(blocked.policy.matchedPolicies).toContain("post-approval-revalidation");
    expect(blocked.reason).toMatch(/Policy version changed/);
  });
});
