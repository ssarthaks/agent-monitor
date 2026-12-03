import { PolicyPreset } from "./types.js";

/**
 * PRESET_DEV: Balanced Developer Mode
 * Allows local development, test execution, and safe file edits.
 * Gates remote mutations (git push, npm publish, package installs) and destructive commands.
 * Strictly blocks path traversal, secrets, and credential leakage.
 */
export const PRESET_DEV: PolicyPreset = {
  id: "dev",
  name: "Balanced Developer Mode",
  description:
    "Permissive local development with human-in-the-loop gates on remote mutation, credential leakage, and destructive commands.",
  defaultDecision: "ALLOW",
  timeoutMs: 300000,
  rules: [
    // 1. Strict Blocks
    {
      id: "dev-deny-outside-workspace",
      name: "Deny path traversal outside workspace",
      action: "file.*",
      decision: "DENY",
      reason: "Path traversal outside designated workspace is strictly blocked.",
    },
    {
      id: "dev-deny-env-secrets",
      name: "Protect environment secret files",
      action: "file.*",
      path: "**/.env*",
      decision: "DENY",
      reason: "Accessing .env environment secret files is blocked by policy.",
    },
    {
      id: "dev-deny-ssh-directory",
      name: "Protect SSH keys and known hosts",
      action: "file.*",
      path: "~/.ssh/**",
      decision: "DENY",
      reason: "Accessing private SSH keys and configs is blocked by policy.",
    },
    {
      id: "dev-deny-cloud-credentials",
      name: "Protect cloud provider credentials",
      action: "file.*",
      path: "~/.aws/**",
      decision: "DENY",
      reason: "Accessing cloud provider credentials is blocked by policy.",
    },
    {
      id: "dev-deny-private-keys",
      name: "Protect cryptographic private keys",
      action: "file.*",
      path: "**/*.pem",
      decision: "DENY",
      reason: "Reading or writing private key files (.pem) is blocked.",
    },
    {
      id: "dev-deny-destructive-rm",
      name: "Block destructive recursive forced deletion",
      action: "process.exec",
      command: "rm -rf *",
      decision: "DENY",
      reason: "Destructive recursive deletion is blocked by policy.",
    },
    {
      id: "dev-deny-git-force-push",
      name: "Block Git force pushes",
      action: "process.exec",
      command: "git push *--force*",
      decision: "DENY",
      reason: "Destructive Git force push is strictly blocked.",
    },

    // 2. Human Approval Gates
    {
      id: "dev-ask-git-push",
      name: "Require approval for remote Git push",
      action: "process.exec",
      command: "git push *",
      decision: "ASK",
      reason: "Pushing code to remote repositories requires human approval.",
    },
    {
      id: "dev-ask-git-reset",
      name: "Require approval for hard Git resets",
      action: "process.exec",
      command: "git reset --hard*",
      decision: "ASK",
      reason: "Destructive Git resets discard local uncommitted changes.",
    },
    {
      id: "dev-ask-npm-install",
      name: "Require approval for npm package installation",
      action: "process.exec",
      command: "npm install *",
      decision: "ASK",
      reason: "Installing third-party dependencies requires human approval.",
    },
    {
      id: "dev-ask-pnpm-add",
      name: "Require approval for pnpm package installation",
      action: "process.exec",
      command: "pnpm add *",
      decision: "ASK",
      reason: "Installing third-party dependencies requires human approval.",
    },
    {
      id: "dev-ask-yarn-add",
      name: "Require approval for yarn package installation",
      action: "process.exec",
      command: "yarn add *",
      decision: "ASK",
      reason: "Installing third-party dependencies requires human approval.",
    },
    {
      id: "dev-ask-npm-publish",
      name: "Require approval for package publishing",
      action: "process.exec",
      command: "npm publish*",
      decision: "ASK",
      reason: "Publishing packages to public registries requires human approval.",
    },
    {
      id: "dev-ask-curl",
      name: "Require approval for outbound network requests (curl)",
      action: "process.exec",
      command: "curl *",
      decision: "ASK",
      reason: "Outbound network requests require human approval.",
    },
    {
      id: "dev-ask-wget",
      name: "Require approval for outbound network requests (wget)",
      action: "process.exec",
      command: "wget *",
      decision: "ASK",
      reason: "Outbound network requests require human approval.",
    },
    {
      id: "dev-ask-sudo",
      name: "Require approval for privilege escalation",
      action: "process.exec",
      command: "sudo *",
      decision: "ASK",
      reason: "Privilege escalation (sudo) requires operator approval.",
    },

    // 3. Safe Allow Rules
    {
      id: "dev-allow-tests",
      name: "Allow running local test suites",
      action: "process.exec",
      command: "npm test",
      decision: "ALLOW",
      reason: "Running test commands is permitted.",
    },
    {
      id: "dev-allow-git-status",
      name: "Allow Git status inspection",
      action: "process.exec",
      command: "git status",
      decision: "ALLOW",
      reason: "Inspecting repository status is permitted.",
    },
    {
      id: "dev-allow-git-diff",
      name: "Allow Git diff inspection",
      action: "process.exec",
      command: "git diff",
      decision: "ALLOW",
      reason: "Inspecting file diffs is permitted.",
    },
    {
      id: "dev-allow-workspace-read",
      name: "Allow reading files in workspace",
      action: "file.read",
      decision: "ALLOW",
      reason: "Reading workspace files is permitted.",
    },
    {
      id: "dev-allow-workspace-write",
      name: "Allow modifying files in workspace",
      action: "file.write",
      decision: "ALLOW",
      reason: "Modifying workspace files is permitted.",
    },
  ],
};

/**
 * PRESET_STRICT: Zero-Trust Air-Gapped Mode
 * Default decision: DENY.
 * Only explicit read actions and local testing are permitted.
 * All mutations, writes, and executions require explicit approval or are blocked.
 */
export const PRESET_STRICT: PolicyPreset = {
  id: "strict",
  name: "Zero-Trust Air-Gapped Mode",
  description:
    "Zero-trust lockdown where all process executions, network calls, and mutations are gated or blocked by default.",
  defaultDecision: "DENY",
  timeoutMs: 180000,
  rules: [
    // 1. Explicit Whitelist
    {
      id: "strict-allow-read",
      name: "Allow reading files within workspace",
      action: "file.read",
      decision: "ALLOW",
      reason: "Read-only inspection of workspace files is permitted.",
    },
    {
      id: "strict-allow-list",
      name: "Allow directory listing within workspace",
      action: "file.list",
      decision: "ALLOW",
      reason: "Listing workspace directory contents is permitted.",
    },
    {
      id: "strict-allow-git-status",
      name: "Allow read-only git status inspection",
      action: "process.exec",
      command: "git status",
      decision: "ALLOW",
      reason: "Inspecting repository status is permitted.",
    },
    {
      id: "strict-allow-test-run",
      name: "Allow executing tests",
      action: "process.exec",
      command: "npm test",
      decision: "ALLOW",
      reason: "Executing standard test suite is permitted.",
    },

    // 2. Strict Approvals for any mutation
    {
      id: "strict-ask-workspace-write",
      name: "Gate all workspace file modifications",
      action: "file.write",
      decision: "ASK",
      reason: "Zero-trust policy requires human approval for all file writes.",
    },
    {
      id: "strict-ask-workspace-delete",
      name: "Gate all workspace file deletions",
      action: "file.delete",
      decision: "ASK",
      reason: "Zero-trust policy requires human approval for all file deletions.",
    },
    {
      id: "strict-ask-process-exec",
      name: "Gate general shell commands",
      action: "process.exec",
      decision: "ASK",
      reason: "Zero-trust policy requires human approval for shell command execution.",
    },

    // 3. Absolute Denials
    {
      id: "strict-deny-network-curl",
      name: "Deny outbound network requests via curl",
      action: "process.exec",
      command: "curl *",
      decision: "DENY",
      reason: "Outbound network requests are strictly forbidden in air-gapped mode.",
    },
    {
      id: "strict-deny-network-wget",
      name: "Deny outbound network requests via wget",
      action: "process.exec",
      command: "wget *",
      decision: "DENY",
      reason: "Outbound network requests are strictly forbidden in air-gapped mode.",
    },
    {
      id: "strict-deny-privilege-escalation",
      name: "Deny all privilege escalation attempts",
      action: "process.exec",
      command: "sudo *",
      decision: "DENY",
      reason: "Privilege escalation is strictly forbidden.",
    },
    {
      id: "strict-deny-env-secrets",
      name: "Deny access to environment secrets",
      action: "file.*",
      path: "**/.env*",
      decision: "DENY",
      reason: "Access to environment files is strictly blocked.",
    },
    {
      id: "strict-deny-ssh-directory",
      name: "Deny access to SSH directory",
      action: "file.*",
      path: "~/.ssh/**",
      decision: "DENY",
      reason: "Access to SSH directory is strictly blocked.",
    },
  ],
};

/**
 * PRESET_SOC2: Enterprise Compliance & Audit Hardening Mode
 * Default decision: ALLOW for standard work, with strict security invariants for compliance.
 * Blocks all credential extraction, forces approvals on production deploy/migrations/packages,
 * and mandates cryptographic audit chaining.
 */
export const PRESET_SOC2: PolicyPreset = {
  id: "soc2",
  name: "Enterprise Compliance & Audit Hardening (SOC2)",
  description:
    "Enterprise compliance baseline with strict secret containment, deployment gating, and immutable audit persistence.",
  defaultDecision: "ALLOW",
  timeoutMs: 300000,
  rules: [
    // 1. Mandatory Compliance Denials
    {
      id: "soc2-deny-outside-workspace",
      name: "Deny path traversal outside workspace boundary",
      action: "file.*",
      decision: "DENY",
      reason: "SOC2 boundary containment: access outside workspace is strictly blocked.",
    },
    {
      id: "soc2-deny-env-secrets",
      name: "Lock down all environment variables and secrets",
      action: "file.*",
      path: "**/.env*",
      decision: "DENY",
      reason: "SOC2 secret isolation: environment configuration files cannot be accessed.",
    },
    {
      id: "soc2-deny-aws-credentials",
      name: "Protect AWS credentials and config",
      action: "file.*",
      path: "~/.aws/**",
      decision: "DENY",
      reason: "SOC2 credential protection: cloud credentials access is strictly blocked.",
    },
    {
      id: "soc2-deny-kube-config",
      name: "Protect Kubernetes kubeconfig",
      action: "file.*",
      path: "~/.kube/**",
      decision: "DENY",
      reason: "SOC2 infrastructure security: Kubernetes configuration cannot be accessed.",
    },
    {
      id: "soc2-deny-ssh-keys",
      name: "Protect private SSH keys and certificates",
      action: "file.*",
      path: "~/.ssh/**",
      decision: "DENY",
      reason: "SOC2 identity security: SSH keys and host configurations are strictly blocked.",
    },
    {
      id: "soc2-deny-git-force-push",
      name: "Block destructive Git history overwrites",
      action: "process.exec",
      command: "git push *--force*",
      decision: "DENY",
      reason: "SOC2 auditability: force pushing or rewriting remote Git history is blocked.",
    },
    {
      id: "soc2-deny-destructive-root",
      name: "Block root-level system deletion",
      action: "process.exec",
      command: "rm -rf /",
      decision: "DENY",
      reason: "System integrity protection: root deletion is strictly blocked.",
    },

    // 2. Compliance Approval Gates
    {
      id: "soc2-ask-git-push",
      name: "Require approval for remote repository push",
      action: "process.exec",
      command: "git push *",
      decision: "ASK",
      reason: "SOC2 change management: pushing code to remote branches requires approval.",
    },
    {
      id: "soc2-ask-dependency-install",
      name: "Require approval for dependency installation",
      action: "process.exec",
      command: "npm install *",
      decision: "ASK",
      reason: "SOC2 supply chain: adding or modifying project dependencies requires approval.",
    },
    {
      id: "soc2-ask-package-publish",
      name: "Require approval for package publishing",
      action: "process.exec",
      command: "npm publish*",
      decision: "ASK",
      reason: "SOC2 release control: publishing packages to registries requires approval.",
    },
    {
      id: "soc2-ask-network-egress",
      name: "Require approval for outbound HTTP calls (curl)",
      action: "process.exec",
      command: "curl *",
      decision: "ASK",
      reason: "SOC2 egress monitoring: external HTTP requests require operator approval.",
    },
    {
      id: "soc2-ask-privilege-escalation",
      name: "Require approval for administrative privilege escalation",
      action: "process.exec",
      command: "sudo *",
      decision: "ASK",
      reason: "SOC2 access control: administrative privilege escalation requires authorization.",
    },
  ],
};

export const ALL_PRESETS: PolicyPreset[] = [
  PRESET_DEV,
  PRESET_STRICT,
  PRESET_SOC2,
];

export function listPolicyPresets(): PolicyPreset[] {
  return [...ALL_PRESETS];
}

export function getPolicyPreset(name: string): PolicyPreset | undefined {
  const normalized = name.toLowerCase().trim();
  return ALL_PRESETS.find(
    (p) => p.id.toLowerCase() === normalized || p.name.toLowerCase() === normalized,
  );
}
