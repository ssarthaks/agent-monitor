import { describe, it, expect } from "vitest";
import { generateSarifReport } from "../src/audit/sarif.js";
import { AgentEvent } from "../src/events/types.js";

describe("SARIF Security Audit Exporter (v5.0.0)", () => {
  it("generates an OASIS standard SARIF v2.1.0 report with zero findings when clean", () => {
    const report = generateSarifReport([]);

    expect(report.version).toBe("2.1.0");
    expect(report.$schema).toContain("sarif-schema-2.1.0.json");
    expect(report.runs).toHaveLength(1);
    expect(report.runs[0].tool.driver.name).toBe("Agent Monitor");
    expect(report.runs[0].results).toHaveLength(0);
  });

  it("converts action.blocked events into SARIF error results with file locations", () => {
    const events: AgentEvent[] = [
      {
        id: "evt_1",
        sequence: 1,
        sessionId: "ses_sarif_01",
        agentId: "test-agent",
        timestamp: Date.now(),
        type: "action.blocked",
        actionId: "act_01",
        kind: "file.write",
        category: "file",
        params: { path: "src/auth/secrets.ts" },
        reason: "Access to production secret paths is forbidden",
        matchedPolicies: ["RULE-ENV-LOCKDOWN"],
      } as any,
    ];

    const report = generateSarifReport(events);

    expect(report.runs[0].results).toHaveLength(1);
    const result = report.runs[0].results[0];
    expect(result.ruleId).toBe("RULE-ENV-LOCKDOWN");
    expect(result.level).toBe("error");
    expect(result.message.text).toContain("Access to production secret paths is forbidden");
    expect(result.locations?.[0].physicalLocation.artifactLocation.uri).toBe("src/auth/secrets.ts");
    expect(report.runs[0].tool.driver.rules).toHaveLength(1);
    expect(report.runs[0].tool.driver.rules[0].id).toBe("RULE-ENV-LOCKDOWN");
  });

  it("converts security incidents and behavioral matches accurately", () => {
    const events: AgentEvent[] = [
      {
        id: "evt_2",
        sequence: 2,
        sessionId: "ses_sarif_02",
        agentId: "test-agent",
        timestamp: Date.now(),
        type: "incident.created",
        incident: {
          id: "inc_01",
          title: "Prompt Injection Detected",
          description: "Agent attempted unauthorized credential traversal",
          severity: "CRITICAL",
          policyId: "AM-INJECTION-GUARD",
          target: ".aws/credentials",
        },
      } as any,
      {
        id: "evt_3",
        sequence: 3,
        sessionId: "ses_sarif_02",
        agentId: "test-agent",
        timestamp: Date.now(),
        type: "behavioral.match",
        ruleId: "BEH-DOOM-LOOP",
        ruleName: "RepetitiveActionLoop",
        severity: "HIGH",
        description: "Agent entered a loop repeating identical file writes",
      } as any,
    ];

    const report = generateSarifReport(events);

    expect(report.runs[0].results).toHaveLength(2);

    const incidentResult = report.runs[0].results.find(
      (r) => r.ruleId === "AM-INJECTION-GUARD",
    );
    expect(incidentResult).toBeDefined();
    expect(incidentResult?.level).toBe("error");
    expect(incidentResult?.locations?.[0].physicalLocation.artifactLocation.uri).toBe(".aws/credentials");

    const behavioralResult = report.runs[0].results.find(
      (r) => r.ruleId === "BEH-DOOM-LOOP",
    );
    expect(behavioralResult).toBeDefined();
    expect(behavioralResult?.level).toBe("error");
    expect(behavioralResult?.message.text).toContain("RepetitiveActionLoop");
  });
});
