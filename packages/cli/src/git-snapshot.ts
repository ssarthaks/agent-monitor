import child_process from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export interface GitSnapshotRecord {
  sessionId: string;
  commitHash: string;
  branch: string;
  ref: string;
  timestamp: number;
  isDirty: boolean;
  statusSnippet?: string;
}

export interface GitSnapshotResult {
  success: boolean;
  sessionId: string;
  commitHash?: string;
  ref?: string;
  timestamp?: number;
  isDirty?: boolean;
  reason?: string;
}

export interface GitRollbackResult {
  restored: boolean;
  sessionId: string;
  commitHash: string;
  branch?: string;
  filesRestored: string[];
  filesRemoved: string[];
  dryRun?: boolean;
}

export function isGitRepository(workspaceRoot: string): boolean {
  try {
    const res = child_process.spawnSync(
      "git",
      ["rev-parse", "--is-inside-work-tree"],
      {
        cwd: workspaceRoot,
        stdio: "pipe",
        encoding: "utf8",
      },
    );
    return res.status === 0 && res.stdout.trim() === "true";
  } catch {
    return false;
  }
}

function getSnapshotsFilePath(workspaceRoot: string): string {
  return path.join(workspaceRoot, ".agent-monitor", "snapshots.json");
}

export function listGitSnapshots(workspaceRoot: string): GitSnapshotRecord[] {
  const filePath = getSnapshotsFilePath(workspaceRoot);
  if (!fs.existsSync(filePath)) {
    return [];
  }
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const data = JSON.parse(raw);
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

function saveSnapshotRecord(
  workspaceRoot: string,
  record: GitSnapshotRecord,
): void {
  const snapshotsDir = path.join(workspaceRoot, ".agent-monitor");
  if (!fs.existsSync(snapshotsDir)) {
    fs.mkdirSync(snapshotsDir, { recursive: true });
  }
  const filePath = getSnapshotsFilePath(workspaceRoot);
  const current = listGitSnapshots(workspaceRoot);
  const filtered = current.filter((r) => r.sessionId !== record.sessionId);
  filtered.push(record);
  fs.writeFileSync(filePath, JSON.stringify(filtered, null, 2), "utf8");
}

/**
 * Creates a zero-overhead git reference snapshot before agent operations begin.
 * Uses `git stash create` and `git update-ref` so HEAD and working branch are untouched.
 */
export function createGitSnapshot(
  workspaceRoot: string,
  sessionId: string,
): GitSnapshotResult {
  if (!isGitRepository(workspaceRoot)) {
    return {
      success: false,
      sessionId,
      reason: "Not a git repository",
    };
  }

  try {
    // 1. Get current branch name
    const branchRes = child_process.spawnSync(
      "git",
      ["rev-parse", "--abbrev-ref", "HEAD"],
      { cwd: workspaceRoot, stdio: "pipe", encoding: "utf8" },
    );
    const branch =
      branchRes.status === 0 ? branchRes.stdout.trim() : "unknown";

    // 2. Check if working tree has modifications
    const statusRes = child_process.spawnSync(
      "git",
      ["status", "--porcelain"],
      { cwd: workspaceRoot, stdio: "pipe", encoding: "utf8" },
    );
    const statusOutput =
      statusRes.status === 0 ? statusRes.stdout.trim() : "";
    const isDirty = statusOutput.length > 0;

    let commitHash = "";

    if (isDirty) {
      // Create lightweight commit object of current state without modifying HEAD or index
      const stashRes = child_process.spawnSync(
        "git",
        ["stash", "create", `agent-monitor: snapshot for ${sessionId}`],
        { cwd: workspaceRoot, stdio: "pipe", encoding: "utf8" },
      );
      const stashHash =
        stashRes.status === 0 ? stashRes.stdout.trim() : "";
      if (stashHash && stashHash.length >= 40) {
        commitHash = stashHash;
      }
    }

    if (!commitHash) {
      const headRes = child_process.spawnSync(
        "git",
        ["rev-parse", "HEAD"],
        { cwd: workspaceRoot, stdio: "pipe", encoding: "utf8" },
      );
      commitHash = headRes.status === 0 ? headRes.stdout.trim() : "";
    }

    if (!commitHash) {
      return {
        success: false,
        sessionId,
        reason: "Failed to resolve git HEAD or snapshot commit",
      };
    }

    // 3. Create or update hidden git reference
    const ref = `refs/agent-monitor/snapshots/${sessionId}`;
    child_process.spawnSync("git", ["update-ref", ref, commitHash], {
      cwd: workspaceRoot,
      stdio: "pipe",
    });

    const record: GitSnapshotRecord = {
      sessionId,
      commitHash,
      branch,
      ref,
      timestamp: Date.now(),
      isDirty,
      statusSnippet: isDirty ? statusOutput.slice(0, 300) : undefined,
    };

    saveSnapshotRecord(workspaceRoot, record);

    return {
      success: true,
      sessionId,
      commitHash,
      ref,
      timestamp: record.timestamp,
      isDirty,
    };
  } catch (err: any) {
    return {
      success: false,
      sessionId,
      reason: err.message,
    };
  }
}

/**
 * Rolls back the workspace directory cleanly to a snapshot state.
 */
export function rollbackGitSnapshot(
  workspaceRoot: string,
  sessionId?: string,
  options: { dryRun?: boolean; force?: boolean } = {},
): GitRollbackResult {
  if (!isGitRepository(workspaceRoot)) {
    throw new Error(`Workspace is not a git repository: ${workspaceRoot}`);
  }

  const snapshots = listGitSnapshots(workspaceRoot);
  if (snapshots.length === 0) {
    throw new Error("No git snapshots found in .agent-monitor/snapshots.json");
  }

  let target: GitSnapshotRecord | undefined;
  if (sessionId) {
    target = snapshots.find((s) => s.sessionId === sessionId);
    if (!target) {
      throw new Error(`Snapshot not found for session: ${sessionId}`);
    }
  } else {
    // Sort descending by timestamp, pick latest
    target = [...snapshots].sort((a, b) => b.timestamp - a.timestamp)[0];
  }

  const commitHash = target.commitHash;

  // Verify commit exists in repository
  const verifyRes = child_process.spawnSync(
    "git",
    ["cat-file", "-e", commitHash],
    { cwd: workspaceRoot, stdio: "pipe" },
  );
  if (verifyRes.status !== 0) {
    throw new Error(
      `Snapshot commit ${commitHash} does not exist in local git history`,
    );
  }

  // Inspect differences between current tree and snapshot commit
  const diffRes = child_process.spawnSync(
    "git",
    ["diff", "--name-status", commitHash],
    { cwd: workspaceRoot, stdio: "pipe", encoding: "utf8" },
  );
  const diffLines =
    diffRes.status === 0 && diffRes.stdout.trim()
      ? diffRes.stdout.trim().split("\n")
      : [];

  const filesRestored: string[] = [];
  for (const line of diffLines) {
    const parts = line.split("\t");
    if (parts.length >= 2) {
      filesRestored.push(parts[1].trim());
    }
  }

  // Untracked files that may have been created
  const statusRes = child_process.spawnSync(
    "git",
    ["status", "--porcelain"],
    { cwd: workspaceRoot, stdio: "pipe", encoding: "utf8" },
  );
  const statusLines =
    statusRes.status === 0 && statusRes.stdout.trim()
      ? statusRes.stdout.trim().split("\n")
      : [];

  const filesRemoved: string[] = [];
  for (const line of statusLines) {
    if (line.startsWith("??")) {
      const relPath = line.substring(3).trim();
      // Do not remove agent-monitor metadata
      if (!relPath.startsWith(".agent-monitor")) {
        filesRemoved.push(relPath);
      }
    }
  }

  if (options.dryRun) {
    return {
      restored: false,
      sessionId: target.sessionId,
      commitHash,
      branch: target.branch,
      filesRestored,
      filesRemoved,
      dryRun: true,
    };
  }

  // Safe restoration: restore files from target commit to working directory
  child_process.spawnSync("git", ["checkout", commitHash, "--", "."], {
    cwd: workspaceRoot,
    stdio: "pipe",
  });

  // Remove untracked files if force is requested
  if (options.force) {
    for (const file of filesRemoved) {
      try {
        const fullPath = path.join(workspaceRoot, file);
        if (fs.existsSync(fullPath)) {
          const stat = fs.statSync(fullPath);
          if (stat.isDirectory()) {
            fs.rmSync(fullPath, { recursive: true, force: true });
          } else {
            fs.unlinkSync(fullPath);
          }
        }
      } catch {
        // ignore removal error
      }
    }
  }

  return {
    restored: true,
    sessionId: target.sessionId,
    commitHash,
    branch: target.branch,
    filesRestored,
    filesRemoved: options.force ? filesRemoved : [],
    dryRun: false,
  };
}
