import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import child_process from "node:child_process";
import {
  isGitRepository,
  createGitSnapshot,
  listGitSnapshots,
  rollbackGitSnapshot,
} from "../src/git-snapshot.js";

describe("Git Time Machine & Workspace Rollback (v5.0.0)", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-monitor-git-test-"));
    // Initialize temporary git repository
    child_process.spawnSync("git", ["init"], { cwd: tmpDir, stdio: "ignore" });
    child_process.spawnSync("git", ["config", "user.name", "TestUser"], {
      cwd: tmpDir,
      stdio: "ignore",
    });
    child_process.spawnSync("git", ["config", "user.email", "test@example.com"], {
      cwd: tmpDir,
      stdio: "ignore",
    });

    // Create and commit initial test file
    fs.writeFileSync(path.join(tmpDir, "app.ts"), "const original = true;\n", "utf8");
    child_process.spawnSync("git", ["add", "app.ts"], { cwd: tmpDir, stdio: "ignore" });
    child_process.spawnSync("git", ["commit", "-m", "Initial commit"], {
      cwd: tmpDir,
      stdio: "ignore",
    });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("detects git repository correctly", () => {
    expect(isGitRepository(tmpDir)).toBe(true);
    expect(isGitRepository(os.tmpdir())).toBe(false);
  });

  it("creates a git reference snapshot without modifying branch or HEAD", () => {
    const headBefore = child_process
      .spawnSync("git", ["rev-parse", "HEAD"], { cwd: tmpDir, encoding: "utf8" })
      .stdout.trim();

    const result = createGitSnapshot(tmpDir, "ses_snap_001");

    expect(result.success).toBe(true);
    expect(result.sessionId).toBe("ses_snap_001");
    expect(result.ref).toBe("refs/agent-monitor/snapshots/ses_snap_001");
    expect(result.commitHash).toBe(headBefore);

    const snapshots = listGitSnapshots(tmpDir);
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0].sessionId).toBe("ses_snap_001");
  });

  it("creates snapshot when workspace has dirty uncommitted changes", () => {
    fs.writeFileSync(
      path.join(tmpDir, "app.ts"),
      "const original = true;\nconst dirty = true;\n",
      "utf8",
    );

    const result = createGitSnapshot(tmpDir, "ses_dirty_002");
    expect(result.success).toBe(true);
    expect(result.isDirty).toBe(true);
    expect(result.commitHash).toBeDefined();

    const snapshots = listGitSnapshots(tmpDir);
    expect(snapshots.some((s) => s.sessionId === "ses_dirty_002")).toBe(true);
  });

  it("performs dry-run rollback accurately without touching disk", () => {
    // 1. Snapshot clean state
    createGitSnapshot(tmpDir, "ses_snap_clean");

    // 2. Agent mutates file and creates new file
    fs.writeFileSync(path.join(tmpDir, "app.ts"), "console.log('corrupted by agent');", "utf8");
    fs.writeFileSync(path.join(tmpDir, "unwanted.ts"), "agent artifact", "utf8");

    // 3. Dry-run rollback
    const preview = rollbackGitSnapshot(tmpDir, "ses_snap_clean", { dryRun: true });

    expect(preview.restored).toBe(false);
    expect(preview.dryRun).toBe(true);
    expect(preview.filesRestored).toContain("app.ts");
    expect(preview.filesRemoved).toContain("unwanted.ts");

    // Verify files on disk were untouched
    expect(fs.readFileSync(path.join(tmpDir, "app.ts"), "utf8")).toContain("corrupted by agent");
    expect(fs.existsSync(path.join(tmpDir, "unwanted.ts"))).toBe(true);
  });

  it("performs live rollback to restore original files and remove unwanted artifacts", () => {
    // 1. Snapshot clean state
    createGitSnapshot(tmpDir, "ses_snap_clean");

    // 2. Agent mutates file and creates new file
    fs.writeFileSync(path.join(tmpDir, "app.ts"), "console.log('corrupted by agent');", "utf8");
    fs.writeFileSync(path.join(tmpDir, "unwanted.ts"), "agent artifact", "utf8");

    // 3. Live rollback with force
    const rollback = rollbackGitSnapshot(tmpDir, "ses_snap_clean", { force: true });

    expect(rollback.restored).toBe(true);
    expect(rollback.filesRestored).toContain("app.ts");
    expect(rollback.filesRemoved).toContain("unwanted.ts");

    // Verify app.ts is restored to original content
    expect(fs.readFileSync(path.join(tmpDir, "app.ts"), "utf8")).toBe("const original = true;\n");
    // Verify unwanted.ts is deleted
    expect(fs.existsSync(path.join(tmpDir, "unwanted.ts"))).toBe(false);
  });
});
