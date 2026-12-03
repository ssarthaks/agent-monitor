import { AgentEvent, AgentSession } from "../events/types.js";

export interface SarifLog {
  $schema: string;
  version: string;
  runs: SarifRun[];
}

export interface SarifRun {
  tool: {
    driver: {
      name: string;
      version?: string;
      semanticVersion?: string;
      informationUri?: string;
      rules: SarifRule[];
    };
  };
  results: SarifResult[];
}

export interface SarifRule {
  id: string;
  name: string;
  shortDescription: { text: string };
  fullDescription?: { text: string };
  defaultConfiguration?: {
    level: "error" | "warning" | "note";
  };
}

export interface SarifResult {
  ruleId: string;
  level: "error" | "warning" | "note";
  message: { text: string };
  locations?: Array<{
    physicalLocation: {
      artifactLocation: { uri: string };
      region?: { startLine?: number; startColumn?: number };
    };
  }>;
  properties?: Record<string, any>;
}

/**
 * Converts Agent Monitor session events and security detections into
 * an OASIS standard SARIF v2.1.0 document for CI/CD gates and GitHub Security Scanning.
 */
export function generateSarifReport(
  events: AgentEvent[],
  session?: AgentSession | null,
): SarifLog {
  const rulesMap = new Map<string, SarifRule>();
  const results: SarifResult[] = [];

  for (const ev of events) {
    if (ev.type === "action.blocked") {
      const ruleId =
        (ev as any).policyId ||
        ((ev as any).matchedPolicies && (ev as any).matchedPolicies[0]) ||
        "AM-POLICY-BLOCKED";
      const ruleName = "PolicyActionBlocked";

      if (!rulesMap.has(ruleId)) {
        rulesMap.set(ruleId, {
          id: ruleId,
          name: ruleName,
          shortDescription: {
            text: "Autonomous agent action was blocked by security policy",
          },
          defaultConfiguration: { level: "error" },
        });
      }

      const filePath =
        (ev as any).params?.path ||
        (ev as any).params?.cwd ||
        "workspace";

      results.push({
        ruleId,
        level: "error",
        message: {
          text: `[${(ev as any).kind || "action"}] ${(ev as any).reason || "Action blocked by security policy"}`,
        },
        locations: [
          {
            physicalLocation: {
              artifactLocation: { uri: filePath },
            },
          },
        ],
        properties: {
          actionId: (ev as any).actionId,
          category: (ev as any).category,
          params: (ev as any).params,
          risk: (ev as any).risk,
        },
      });
    } else if (ev.type === "incident.created") {
      const incident = (ev as any).incident || {};
      const ruleId = incident.policyId || "AM-SECURITY-INCIDENT";
      const ruleName = "SecurityIncidentDetected";
      const severity = incident.severity || "HIGH";
      const level: "error" | "warning" | "note" =
        severity === "CRITICAL" || severity === "HIGH" ? "error" : "warning";

      if (!rulesMap.has(ruleId)) {
        rulesMap.set(ruleId, {
          id: ruleId,
          name: ruleName,
          shortDescription: {
            text: incident.title || "Security incident detected during session",
          },
          defaultConfiguration: { level },
        });
      }

      results.push({
        ruleId,
        level,
        message: {
          text: `${incident.title || "Incident"}: ${incident.description || ""}`,
        },
        locations: [
          {
            physicalLocation: {
              artifactLocation: { uri: incident.target || "workspace" },
            },
          },
        ],
        properties: {
          incidentId: incident.id,
          severity: incident.severity,
        },
      });
    } else if (ev.type === "behavioral.match") {
      const ruleId = (ev as any).ruleId || "AM-BEHAVIORAL-ANOMALY";
      const ruleName = (ev as any).ruleName || "BehavioralPatternMatch";
      const severity = (ev as any).severity || "MEDIUM";
      const level: "error" | "warning" | "note" =
        severity === "CRITICAL" || severity === "HIGH" ? "error" : "warning";

      if (!rulesMap.has(ruleId)) {
        rulesMap.set(ruleId, {
          id: ruleId,
          name: ruleName,
          shortDescription: {
            text: (ev as any).description || "Behavioral anomaly detected",
          },
          defaultConfiguration: { level },
        });
      }

      results.push({
        ruleId,
        level,
        message: {
          text: `[${(ev as any).ruleName || "Behavioral Guardrail"}] ${(ev as any).description || "Suspicious or repetitive behavior detected"}`,
        },
        locations: [
          {
            physicalLocation: {
              artifactLocation: { uri: "workspace" },
            },
          },
        ],
        properties: {
          matchedSequence: (ev as any).matchedSequence,
          severity: (ev as any).severity,
        },
      });
    }
  }

  return {
    $schema:
      "https://raw.githubusercontent.com/oasis-tcs/sarif-spec/master/Schemata/sarif-schema-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "Agent Monitor",
            semanticVersion: "5.0.0",
            informationUri: "https://agent-monitor.sarthaksharma.com.np",
            rules: Array.from(rulesMap.values()),
          },
        },
        results,
      },
    ],
  };
}
