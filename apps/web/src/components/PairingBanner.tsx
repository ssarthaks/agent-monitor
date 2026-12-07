"use client";

import React, { useEffect, useState } from "react";
import { KeyRound } from "lucide-react";
import { AUTH_REQUIRED_EVENT, pairDashboard } from "@/lib/api";

/**
 * Shown when the local API answers 401: asks for the single-use pairing code
 * printed by `agent-monitor server` (or `agent-monitor auth pair`). Demo and
 * offline modes never trigger it.
 */
export function PairingBanner({ serverBase }: { serverBase: string }) {
  const [visible, setVisible] = useState(false);
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const show = () => setVisible(true);
    window.addEventListener(AUTH_REQUIRED_EVENT, show);
    return () => window.removeEventListener(AUTH_REQUIRED_EVENT, show);
  }, []);

  if (!visible) return null;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const result = await pairDashboard(serverBase, code);
    setBusy(false);
    if (result.ok) {
      // Reload so every view and the live stream reconnect with the new session.
      window.location.reload();
    } else {
      setError(result.error);
    }
  };

  return (
    <div
      role="region"
      aria-label="Pair this dashboard with Agent Monitor"
      className="border-b-2 border-[#D46A43] bg-[#FDF3EF] px-6 py-3"
    >
      <form onSubmit={submit} className="flex flex-wrap items-center gap-3 text-xs">
        <KeyRound className="w-4 h-4 text-[#D46A43]" aria-hidden="true" />
        <span className="text-[#2B2D42]">
          This dashboard is not paired with the Agent Monitor server. Enter the pairing code shown by{" "}
          <code className="font-mono font-semibold">agent-monitor server</code> or{" "}
          <code className="font-mono font-semibold">agent-monitor auth pair</code>.
        </span>
        <label htmlFor="pairing-code" className="sr-only">
          Pairing code
        </label>
        <input
          id="pairing-code"
          value={code}
          onChange={(e) => setCode(e.target.value)}
          placeholder="XXXXX-XXXXX"
          autoComplete="one-time-code"
          spellCheck={false}
          className="font-mono uppercase tracking-wider border border-[#D0D3DB] bg-white px-2 py-1 text-[#2B2D42] focus:outline-none focus:ring-2 focus:ring-[#D46A43]"
        />
        <button
          type="submit"
          disabled={busy || code.trim().length === 0}
          className="font-mono font-bold uppercase bg-[#2B2D42] text-white px-3 py-1 disabled:opacity-50 focus:outline-none focus:ring-2 focus:ring-[#D46A43]"
        >
          {busy ? "Pairing…" : "Pair"}
        </button>
        {error && (
          <span role="alert" className="text-[#B23B1E] font-semibold">
            {error}
          </span>
        )}
      </form>
    </div>
  );
}
