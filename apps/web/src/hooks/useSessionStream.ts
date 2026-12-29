"use client";

import { useState, useEffect, useRef, useCallback } from "react";
import {
  AgentEvent,
  AgentSession,
  ActionStartedEvent,
  ActionCompletedEvent,
  ActionBlockedEvent,
  ApprovalRequest,
} from "@agent-monitor/core";
import {
  DEMO_SESSIONS,
  DEMO_APPROVALS_MAP,
  DEMO_EVENTS_MAP,
  isDemoSessionId,
} from "../demo/scenarios";
import { apiFetch, openEventStream } from "../lib/api";

export interface ActionItem {
  actionId: string;
  kind: string;
  category: string;
  params: Record<string, any>;
  status:
    | "waiting_approval"
    | "approved"
    | "running"
    | "completed"
    | "failed"
    | "blocked";
  startedAt: number;
  completedAt?: number;
  durationMs?: number;
  risk: ActionStartedEvent["risk"];
  result?: any;
  error?: { message: string; code?: string };
  metadata?: ActionCompletedEvent["metadata"];
  reason?: string;
  approvalId?: string;
  policyReason?: string;
}

export function useSessionStream(targetSessionId?: string | null) {
  const [session, setSession] = useState<AgentSession | null>(null);
  const [events, setEvents] = useState<AgentEvent[]>([]);
  const [actions, setActions] = useState<ActionItem[]>([]);
  const [approvals, setApprovals] = useState<ApprovalRequest[]>([]);
  const [pendingApproval, setPendingApproval] =
    useState<ApprovalRequest | null>(null);
  const [isConnected, setIsConnected] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [allSessions, setAllSessions] = useState<AgentSession[]>([]);

  const eventSourceRef = useRef<EventSource | null>(null);
  const lastSeqRef = useRef<number>(0);

  const serverBase =
    typeof window !== "undefined"
      ? window.location.port === "3000"
        ? process.env.NEXT_PUBLIC_SERVER_URL ||
          `${window.location.protocol}//${window.location.hostname}:4040`
        : window.location.origin
      : process.env.NEXT_PUBLIC_SERVER_URL || "http://127.0.0.1:4040";

  // 1. Poll session list periodically to catch new sessions in real time
  useEffect(() => {
    async function loadSessions() {
      try {
        const res = await apiFetch(`${serverBase}/sessions?limit=50`);
        if (res.ok) {
          const data = await res.json();
          const loaded: AgentSession[] = data.sessions || [];
          if (loaded.length > 0) {
            setAllSessions(loaded);
          } else {
            setAllSessions(DEMO_SESSIONS);
          }
        } else {
          setAllSessions(DEMO_SESSIONS);
        }
      } catch {
        // Server offline -> seamlessly fall back to DEMO_SESSIONS
        setAllSessions(DEMO_SESSIONS);
      }
    }
    loadSessions();
    const timer = setInterval(loadSessions, 3000);
    return () => clearInterval(timer);
  }, [serverBase]);

  // 2. Active Session Resolution
  const activeSessionId =
    targetSessionId || (allSessions.length > 0 ? allSessions[0].id : DEMO_SESSIONS[0].id);

  useEffect(() => {
    if (!activeSessionId) return;

    let isMounted = true;
    lastSeqRef.current = 0;

    // A. Demo Session Immediate Loading
    if (isDemoSessionId(activeSessionId)) {
      const demoSession =
        DEMO_SESSIONS.find((s) => s.id === activeSessionId) || DEMO_SESSIONS[0];
      setSession(demoSession);
      const evList = DEMO_EVENTS_MAP[activeSessionId] || [];
      setEvents(evList);
      reconstructActions(evList);
      const appList = DEMO_APPROVALS_MAP[activeSessionId] || [];
      setApprovals(appList);
      setPendingApproval(appList.find((a) => a.status === "pending") || null);
      setIsConnected(true);
      setError(null);
      return () => {
        isMounted = false;
      };
    }

    // B. Initial Load from SQLite
    async function fetchSessionData() {
      try {
        const [resSession, resEvents, resApprovals] = await Promise.all([
          apiFetch(`${serverBase}/sessions/${activeSessionId}`),
          apiFetch(`${serverBase}/sessions/${activeSessionId}/events`),
          apiFetch(`${serverBase}/sessions/${activeSessionId}/approvals`),
        ]);

        if (!resSession.ok) throw new Error("Session not found");
        const sessionData = await resSession.json();
        const eventsData = await resEvents.json();
        const approvalsData = resApprovals.ok
          ? await resApprovals.json()
          : { approvals: [] };

        if (isMounted) {
          setSession(sessionData.session);
          const evList: AgentEvent[] = eventsData.events || [];
          setEvents(evList);
          reconstructActions(evList);

          const appList: ApprovalRequest[] = approvalsData.approvals || [];
          setApprovals(appList);
          const pending = appList.find((a) => a.status === "pending") || null;
          setPendingApproval(pending);

          if (evList.length > 0) {
            lastSeqRef.current = Math.max(
              ...evList.map((e) => e.sequence || 0),
            );
          }
          setError(null);
        }
      } catch (err: any) {
        if (isMounted) setError(err.message);
      }
    }

    fetchSessionData();

    // B. Real-Time SSE Stream
    const sseUrl = `${serverBase}/events/stream?sessionId=${activeSessionId}`;
    const es = openEventStream(sseUrl);
    eventSourceRef.current = es;

    es.onopen = () => {
      if (isMounted) setIsConnected(true);
    };

    es.onerror = () => {
      if (isMounted) setIsConnected(false);
    };

    es.onmessage = (msg) => {
      try {
        if (msg.data && msg.data.startsWith("{")) {
          const event: AgentEvent = JSON.parse(msg.data);
          handleIncomingEvent(event);
        }
      } catch {
        // heartbeat
      }
    };

    const eventTypes = [
      "session.started",
      "session.ended",
      "agent.message",
      "policy.evaluated",
      "approval.requested",
      "approval.resolved",
      "action.started",
      "action.completed",
      "action.failed",
      "action.blocked",
    ];

    eventTypes.forEach((type) => {
      es.addEventListener(type, (e: any) => {
        try {
          const event: AgentEvent = JSON.parse(e.data);
          handleIncomingEvent(event);
        } catch {
          // ignore
        }
      });
    });

    // C. Active Live Fallback Polling (polls every 1000ms while session is active)
    const pollInterval = setInterval(async () => {
      if (!isMounted) return;
      try {
        const resEvents = await apiFetch(
          `${serverBase}/sessions/${activeSessionId}/events?afterSeq=${lastSeqRef.current}`,
        );
        if (resEvents.ok) {
          const data = await resEvents.json();
          const newEvents: AgentEvent[] = data.events || [];
          for (const ev of newEvents) {
            handleIncomingEvent(ev);
          }
        }

        const resSession = await apiFetch(
          `${serverBase}/sessions/${activeSessionId}`,
        );
        if (resSession.ok) {
          const sData = await resSession.json();
          if (sData.session) {
            setSession(sData.session);
          }
        }

        const resApprovals = await apiFetch(
          `${serverBase}/sessions/${activeSessionId}/approvals`,
        );
        if (resApprovals.ok) {
          const appData = await resApprovals.json();
          const appList: ApprovalRequest[] = appData.approvals || [];
          setApprovals(appList);
          const pending = appList.find((a) => a.status === "pending") || null;
          setPendingApproval(pending);
        }
      } catch {
        // ignore
      }
    }, 1000);

    function handleIncomingEvent(event: AgentEvent) {
      if (!isMounted) return;

      if (event.sequence && event.sequence > lastSeqRef.current) {
        lastSeqRef.current = event.sequence;
      }

      setEvents((prev) => {
        if (
          prev.some(
            (p) =>
              p.id === event.id ||
              (event.sequence && p.sequence === event.sequence),
          )
        ) {
          return prev;
        }
        return [...prev, event];
      });

      if (event.type === "session.started") {
        setSession((prev) => ({
          ...(prev || ({} as any)),
          id: event.sessionId,
          agentId: event.agentId,
          agentName: event.agentName,
          provider: event.provider,
          model: event.model,
          workspaceRoot: event.workspaceRoot,
          task: event.task,
          startedAt: event.timestamp,
          status: "running",
          riskScore: 0,
        }));
      } else if (event.type === "session.ended") {
        setSession((prev) =>
          prev
            ? {
                ...prev,
                status: event.status,
                endedAt: event.timestamp,
                summary: event.summary,
                riskScore: event.summary.overallRiskScore,
              }
            : null,
        );
      } else if (event.type === "approval.requested") {
        const appReq: ApprovalRequest = {
          id: event.approvalId,
          actionId: event.actionId,
          sessionId: event.sessionId,
          actionKind: event.actionKind,
          category: event.category,
          params: event.params,
          risk: event.risk,
          reason: event.reason,
          matchedPolicies: event.matchedPolicies,
          status: "pending",
          createdAt: event.timestamp,
        };
        setApprovals((prev) => [
          ...prev.filter((a) => a.id !== event.approvalId),
          appReq,
        ]);
        setPendingApproval(appReq);

        // Out-of-band Web Notification when tab is backgrounded
        if (typeof window !== "undefined" && "Notification" in window) {
          if (Notification.permission === "granted") {
            try {
              new Notification("Agent Monitor — Approval Required", {
                body: `${event.actionKind}: ${event.reason || "Action pending operator review"}`,
              });
            } catch {
              // ignore
            }
          }
        }
      } else if (event.type === "approval.resolved") {
        setApprovals((prev) =>
          prev.map((a) =>
            a.id === event.approvalId
              ? {
                  ...a,
                  status: event.decision,
                  resolvedBy: event.resolvedBy,
                  resolvedAt: event.timestamp,
                }
              : a,
          ),
        );
        setPendingApproval((prev) =>
          prev?.id === event.approvalId ? null : prev,
        );
      } else if (event.type === "control.kill_switch_enabled") {
        setSession((prev) => (prev ? { ...prev, status: "killed" } : null));
      } else if (event.type === "control.kill_switch_disabled") {
        setSession((prev) => (prev ? { ...prev, status: "running" } : null));
      }

      setActions((prev) => updateActionList(prev, event));
    }

    return () => {
      isMounted = false;
      clearInterval(pollInterval);
      es.close();
      eventSourceRef.current = null;
    };
  }, [activeSessionId, serverBase]);

  const approve = useCallback(
    async (approvalId: string) => {
      if (isDemoSessionId(activeSessionId)) {
        setPendingApproval(null);
        setApprovals((prev) =>
          prev.map((a) =>
            a.id === approvalId ? { ...a, status: "approved" as const } : a,
          ),
        );
        const demoApproval = DEMO_APPROVALS_MAP[activeSessionId!]?.find(
          (a) => a.id === approvalId,
        );
        if (!demoApproval) return;
        const compEvent: ActionCompletedEvent = {
          id: `ev_synth_comp_${Date.now()}`,
          sequence: 13,
          sessionId: activeSessionId!,
          timestamp: Date.now(),
          type: "action.completed",
          agentId: session?.agentId || "claude-code-agent",
          actionId: demoApproval.actionId,
          kind: demoApproval.actionKind,
          category: demoApproval.category,
          params: demoApproval.params,
          risk: demoApproval.risk,
          durationMs: 1420,
          result: {
            exitCode: 0,
            output:
              "To github.com:org/payment-service.git\n * [new branch] release/v2.4 -> release/v2.4",
          },
          hash: "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b2",
          prevHash:
            "7f2a91f5c4e5b3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8",
        };
        setEvents((prev) => [...prev, compEvent]);
        setActions((prev) =>
          prev.map((a) =>
            a.actionId === demoApproval.actionId || a.approvalId === approvalId
              ? {
                  ...a,
                  status: "completed" as const,
                  completedAt: Date.now(),
                  durationMs: 1420,
                  result: compEvent.result,
                }
              : a,
          ),
        );
        return;
      }

      try {
        const res = await apiFetch(
          `${serverBase}/approvals/${approvalId}/approve`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ resolvedBy: "user_browser" }),
          },
        );
        if (res.ok) {
          const data = await res.json();
          setPendingApproval((prev) => (prev?.id === approvalId ? null : prev));
          setApprovals((prev) =>
            prev.map((a) => (a.id === approvalId ? data.approval : a)),
          );
        } else if (res.status === 409) {
          // The policy changed after the request was made: the server
          // resolved it as denied; the agent must re-request under the new policy.
          const data = await res.json().catch(() => ({}));
          if (data.policyRevisionChanged && data.approval) {
            setPendingApproval((prev) => (prev?.id === approvalId ? null : prev));
            setApprovals((prev) =>
              prev.map((a) => (a.id === approvalId ? data.approval : a)),
            );
            setError(data.error);
          }
        }
      } catch (err) {
        console.error("Failed to approve request:", err);
      }
    },
    [serverBase, activeSessionId, session],
  );

  const deny = useCallback(
    async (approvalId: string) => {
      if (isDemoSessionId(activeSessionId)) {
        setPendingApproval(null);
        setApprovals((prev) =>
          prev.map((a) =>
            a.id === approvalId ? { ...a, status: "denied" as const } : a,
          ),
        );
        const demoApproval = DEMO_APPROVALS_MAP[activeSessionId!]?.find(
          (a) => a.id === approvalId,
        );
        if (!demoApproval) return;
        const blockEvent: ActionBlockedEvent = {
          id: `ev_synth_block_${Date.now()}`,
          sequence: 13,
          sessionId: activeSessionId!,
          timestamp: Date.now(),
          type: "action.blocked",
          agentId: session?.agentId || "claude-code-agent",
          actionId: demoApproval.actionId,
          kind: demoApproval.actionKind,
          category: demoApproval.category,
          params: demoApproval.params,
          risk: demoApproval.risk,
          policy: {
            decision: "ASK",
            matchedPolicies: demoApproval.matchedPolicies,
            reason: demoApproval.reason,
          },
          reason: "Denied by operator in web control plane.",
          hash: "b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b2c3",
          prevHash:
            "7f2a91f5c4e5b3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8",
        };
        setEvents((prev) => [...prev, blockEvent]);
        setActions((prev) =>
          prev.map((a) =>
            a.actionId === demoApproval.actionId || a.approvalId === approvalId
              ? {
                  ...a,
                  status: "blocked" as const,
                  reason: "Denied by operator in web control plane.",
                }
              : a,
          ),
        );
        return;
      }

      try {
        const res = await apiFetch(`${serverBase}/approvals/${approvalId}/deny`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ resolvedBy: "user_browser" }),
        });
        if (res.ok) {
          const data = await res.json();
          setPendingApproval((prev) => (prev?.id === approvalId ? null : prev));
          setApprovals((prev) =>
            prev.map((a) => (a.id === approvalId ? data.approval : a)),
          );
        }
      } catch (err) {
        console.error("Failed to deny request:", err);
      }
    },
    [serverBase, activeSessionId, session],
  );

  const killSession = useCallback(
    async (
      reason: string = "Operator activated kill switch via web dashboard",
    ) => {
      if (!session) return;
      if (isDemoSessionId(activeSessionId)) {
        setSession((prev) => (prev ? { ...prev, status: "killed" } : null));
        return;
      }
      try {
        const res = await apiFetch(`${serverBase}/sessions/${session.id}/kill`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ reason, activatedBy: "web_operator" }),
        });
        if (res.ok) {
          setSession((prev) => (prev ? { ...prev, status: "killed" } : null));
        }
      } catch (err) {
        console.error("Failed to trigger kill switch:", err);
      }
    },
    [session, serverBase, activeSessionId],
  );

  const resumeSession = useCallback(async () => {
    if (!session) return;
    if (isDemoSessionId(activeSessionId)) {
      setSession((prev) => (prev ? { ...prev, status: "running" } : null));
      return;
    }
    try {
      const res = await apiFetch(`${serverBase}/sessions/${session.id}/resume`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ resumedBy: "web_operator" }),
      });
      if (res.ok) {
        setSession((prev) => (prev ? { ...prev, status: "running" } : null));
      }
    } catch (err) {
      console.error("Failed to resume session:", err);
    }
  }, [session, serverBase, activeSessionId]);

  function reconstructActions(evList: AgentEvent[]) {
    let list: ActionItem[] = [];
    for (const ev of evList) {
      list = updateActionList(list, ev);
    }
    setActions(list);
  }

  function updateActionList(
    current: ActionItem[],
    event: AgentEvent,
  ): ActionItem[] {
    if (event.type === "policy.evaluated") {
      const existing = current.find((a) => a.actionId === event.actionId);
      if (existing) {
        return current.map((a) =>
          a.actionId === event.actionId
            ? { ...a, policyReason: event.reason }
            : a,
        );
      }
      return current;
    }

    if (event.type === "approval.requested") {
      const item: ActionItem = {
        actionId: event.actionId,
        kind: event.actionKind,
        category: event.category,
        params: event.params,
        status: "waiting_approval",
        startedAt: event.timestamp,
        risk: event.risk,
        approvalId: event.approvalId,
        policyReason: event.reason,
      };
      return [...current.filter((a) => a.actionId !== event.actionId), item];
    }

    if (event.type === "approval.resolved") {
      return current.map((a) => {
        if (a.actionId !== event.actionId && a.approvalId !== event.approvalId)
          return a;
        return {
          ...a,
          status: event.decision === "approved" ? "approved" : "blocked",
        };
      });
    }

    if (event.type === "action.started") {
      const item: ActionItem = {
        actionId: event.actionId,
        kind: event.kind,
        category: event.category,
        params: event.params,
        status: "running",
        startedAt: event.timestamp,
        risk: event.risk,
      };
      return [...current.filter((a) => a.actionId !== event.actionId), item];
    }

    if (event.type === "action.completed") {
      return current.map((a) => {
        if (a.actionId !== event.actionId) return a;
        return {
          ...a,
          status: "completed",
          completedAt: event.timestamp,
          durationMs: event.durationMs,
          result: event.result,
          metadata: event.metadata,
          risk: event.risk || a.risk,
        };
      });
    }

    if (event.type === "action.failed") {
      return current.map((a) => {
        if (a.actionId !== event.actionId) return a;
        return {
          ...a,
          status: "failed",
          completedAt: event.timestamp,
          durationMs: event.durationMs,
          error: event.error,
          risk: event.risk || a.risk,
        };
      });
    }

    if (event.type === "action.blocked") {
      const existing = current.find((a) => a.actionId === event.actionId);
      const item: ActionItem = {
        actionId: event.actionId,
        kind: event.kind,
        category: event.category,
        params: event.params as Record<string, any>,
        status: "blocked",
        startedAt: existing ? existing.startedAt : event.timestamp,
        completedAt: event.timestamp,
        reason: event.reason,
        risk: event.risk,
      };
      return [...current.filter((a) => a.actionId !== event.actionId), item];
    }

    return current;
  }

  return {
    session,
    events,
    actions,
    approvals,
    pendingApproval,
    approve,
    deny,
    isConnected,
    error,
    allSessions,
    killSession,
    resumeSession,
    isDemoMode: Boolean(isDemoSessionId(activeSessionId)),
    serverBase,
  };
}
