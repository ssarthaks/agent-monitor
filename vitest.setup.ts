import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Keep the per-install API token (and anything else under AGENT_MONITOR_HOME)
// out of the developer's real ~/.agent-monitor. Spawned CLI processes inherit it.
if (!process.env.AGENT_MONITOR_HOME_FOR_TESTS) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agent-monitor-home-"));
  process.env.AGENT_MONITOR_HOME = home;
  process.env.AGENT_MONITOR_HOME_FOR_TESTS = home;
}
