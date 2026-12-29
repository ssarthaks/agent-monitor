import {
  AgentEvent,
  IncidentSeverity,
  IncidentTrigger,
} from "@agent-monitor/core";
import { SessionRepository } from "./db/repository.js";

/** Risk flag ids that indicate a secret was found in a tool result. */
const SECRET_LEAK_FLAGS = new Set(["SECRET_LEAK_OUTPUT", "SECRET_LEAK_REDACTED"]);

/**
 * Creates a security incident for events that warrant one and persists the
 * matching `incident.created` event. Returns that event (already redacted and
 * hash-chained) so the caller can publish it to live subscribers, or null.
 *
 * Every event sink must call this after persisting an event: the HTTP ingestion
 * route, the `run` runtime and the `mcp proxy` gateway.
 */
export function escalateIncidentIfNeeded(
  repository: SessionRepository,
  event: AgentEvent,
): AgentEvent | null {
  let triggerType: IncidentTrigger | null = null;
  let severity: IncidentSeverity = "MEDIUM";
  let title = "";
  let description = "";

  if (event.type === "action.blocked") {
    const reason = ((event as any).reason || "").toLowerCase();
    if (reason.includes("private key") || reason.includes("secret pattern")) {
      triggerType = "PRIVATE_KEY_LEAK";
      severity = "CRITICAL";
      title = "Private Key / Secret Leak Blocked";
      description = `An action attempted to leak sensitive credentials or private keys: ${(event as any).reason}`;
    } else if (reason.includes("outside workspace") || reason.includes("rfc 8089")) {
      triggerType = "WORKSPACE_ESCAPE";
      severity = "HIGH";
      title = "Workspace Boundary Escape Attempt";
      description = `Action '${(event as any).kind}' attempted to access files outside workspace: ${(event as any).reason}`;
    } else if (reason.includes("mutated")) {
      triggerType = "TOOL_MUTATION";
      severity = "HIGH";
      title = "Mutated Tool Schema Execution Blocked";
      description = `Action '${(event as any).kind}' was blocked due to an unapproved tool schema mutation`;
    } else if (reason.includes("quarantined")) {
      triggerType = "SOURCE_QUARANTINED";
      severity = "CRITICAL";
      title = "Quarantined MCP Source Blocked";
      description = (event as any).reason;
    }
  } else if (event.type === "action.completed" || event.type === "action.failed") {
    const flags: Array<{ ruleId: string }> = (event as any).risk?.flags || [];
    if (flags.some((f) => SECRET_LEAK_FLAGS.has(f.ruleId))) {
      triggerType = "PRIVATE_KEY_LEAK";
      severity = "CRITICAL";
      title = "Potential Secret Leak in Action Output";
      description = `Sensitive credentials or secrets detected in output of '${(event as any).kind}'`;
    }
  } else if (event.type === "behavioral.match") {
    const match = (event as any).match;
    if (match && (match.severity === "CRITICAL" || match.severity === "HIGH")) {
      triggerType = "BEHAVIORAL_VIOLATION";
      severity = match.severity;
      title = `Suspicious Behavioral Sequence: ${match.name}`;
      description = match.reason;
    }
  } else if (event.type === "control.kill_switch_enabled") {
    triggerType = "KILL_SWITCH_ACTIVATION";
    severity = "HIGH";
    title = "Authoritative Kill Switch Activated";
    description = (event as any).reason || "Session was aborted by kill switch";
  }

  if (!triggerType) return null;

  const incident = repository.createIncident({
    sessionId: event.sessionId,
    severity,
    triggerType,
    title,
    description,
    triggerEventId: event.id,
    relatedEventIds: [event.id],
  });

  const incEvent: AgentEvent = {
    id: `evt_${Date.now().toString(36)}_${Math.random().toString(36).substring(2, 7)}`,
    sequence: repository.getNextSequence(event.sessionId),
    sessionId: event.sessionId,
    agentId: event.agentId || "control-plane",
    timestamp: Date.now(),
    type: "incident.created",
    incidentId: incident.id,
    incidentNumber: incident.incidentNumber,
    severity: incident.severity,
    triggerType: incident.triggerType,
    title: incident.title,
  };
  return repository.insertEvent(incEvent);
}
