import path from "node:path";
import readline from "node:readline";
import pc from "picocolors";
import {
  listGitSnapshots,
  rollbackGitSnapshot,
  isGitRepository,
} from "../git-snapshot.js";

export interface RollbackCliOptions {
  sessionId?: string;
  workspace?: string;
  dryRun?: boolean;
  force?: boolean;
  list?: boolean;
}

export async function runRollbackCommand(
  sessionId?: string,
  options: RollbackCliOptions = {},
): Promise<void> {
  const workspaceRoot = path.resolve(options.workspace || process.cwd());

  if (!isGitRepository(workspaceRoot)) {
    console.error(
      pc.red(
        `\n❌ Error: Target workspace is not a git repository: ${workspaceRoot}\n`,
      ),
    );
    process.exit(1);
  }

  // 1. List snapshots
  if (options.list) {
    const snapshots = listGitSnapshots(workspaceRoot);
    console.log(
      pc.bold(
        "\nAGENT MONITOR — Git Time Machine Snapshots (refs/agent-monitor/snapshots)\n",
      ),
    );
    if (snapshots.length === 0) {
      console.log(
        pc.dim(
          "  No pre-session snapshots found in .agent-monitor/snapshots.json\n",
        ),
      );
      return;
    }

    console.log(
      `  ${pc.bold("Session ID".padEnd(28))} ${pc.bold("Branch".padEnd(16))} ${pc.bold("Commit Hash".padEnd(14))} ${pc.bold("Date")}`,
    );
    console.log(`  ${pc.dim("─".repeat(74))}`);

    for (const snap of [...snapshots].sort((a, b) => b.timestamp - a.timestamp)) {
      const timeStr = new Date(snap.timestamp).toLocaleString();
      const dirtyTag = snap.isDirty ? pc.yellow(" (uncommitted changes)") : "";
      console.log(
        `  ${pc.cyan(snap.sessionId.padEnd(28))} ${pc.dim(snap.branch.padEnd(16))} ${pc.green(snap.commitHash.substring(0, 10).padEnd(14))} ${pc.dim(timeStr)}${dirtyTag}`,
      );
    }
    console.log();
    return;
  }

  const targetSessionId = sessionId || options.sessionId;

  // 2. Dry run preview
  const preview = rollbackGitSnapshot(workspaceRoot, targetSessionId, {
    dryRun: true,
  });

  console.log(
    pc.bold("\nAGENT MONITOR — Git Workspace Rollback (1-Click Undo)\n"),
  );
  console.log(`  ${pc.bold("Target Session:")} ${pc.cyan(preview.sessionId)}`);
  console.log(
    `  ${pc.bold("Snapshot Commit:")} ${pc.green(preview.commitHash)} (${preview.branch || "HEAD"})`,
  );
  console.log();

  if (preview.filesRestored.length === 0 && preview.filesRemoved.length === 0) {
    console.log(
      pc.green(
        "✓ Workspace is already identical to the snapshot state. No changes required.\n",
      ),
    );
    return;
  }

  console.log(pc.bold("  Files to be restored to pre-session state:"));
  for (const file of preview.filesRestored) {
    console.log(`    ${pc.yellow("↻")} ${file}`);
  }

  if (preview.filesRemoved.length > 0) {
    console.log(pc.bold("\n  New untracked files created by agent:"));
    for (const file of preview.filesRemoved) {
      console.log(`    ${pc.red("✖")} ${file} ${options.force ? pc.dim("(will delete)") : pc.dim("(kept without --force)")}`);
    }
  }

  console.log();

  if (options.dryRun) {
    console.log(
      pc.cyan(
        "ℹ Dry-run mode: no files were changed. Run without --dry-run to apply rollback.\n",
      ),
    );
    return;
  }

  // 3. Confirmation check if not forced and in interactive terminal
  if (!options.force && process.stdin.isTTY) {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });

    const confirmed = await new Promise<boolean>((resolve) => {
      rl.question(
        pc.bold(
          pc.yellow(
            "⚠️  Are you sure you want to revert workspace files to this snapshot? [y/N]: ",
          ),
        ),
        (ans) => {
          rl.close();
          const t = ans.trim().toLowerCase();
          resolve(t === "y" || t === "yes");
        },
      );
    });

    if (!confirmed) {
      console.log(pc.dim("\nRollback cancelled.\n"));
      return;
    }
  }

  // 4. Perform rollback
  const result = rollbackGitSnapshot(workspaceRoot, targetSessionId, {
    force: options.force,
  });

  console.log(
    pc.green(
      `✓ Successfully rolled back ${result.filesRestored.length} files to snapshot ${preview.commitHash.substring(0, 8)}!\n`,
    ),
  );
  if (result.filesRemoved.length > 0) {
    console.log(
      pc.dim(`  Removed ${result.filesRemoved.length} untracked agent files.\n`),
    );
  }
}
