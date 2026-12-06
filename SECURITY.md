# Security Policy

Agent Monitor is a security boundary, so we treat bypasses of that boundary as vulnerabilities. Thank you for helping keep it trustworthy.

## Supported Versions

| Version | Supported |
| :--- | :--- |
| 5.0.x | ✅ |
| 4.2.x | ❌ Please upgrade: the security fixes in 5.0.0 are not backported ([upgrade guide](docs/upgrading-to-5.0.md)) |
| < 4.2 | ❌ |

Fixes are released as new patch versions of the `@agent-monitor/*` packages on npm.

## Reporting a Vulnerability

**Please do not open a public GitHub issue, discussion or pull request for security bugs.**

Report privately through GitHub's private vulnerability reporting:

1. Go to the [Security tab](https://github.com/ssarthaks/agent-monitor/security) of this repository.
2. Click **Report a vulnerability** ([direct link](https://github.com/ssarthaks/agent-monitor/security/advisories/new)).

Please include:

- The affected package(s) and version (`npx @agent-monitor/cli --version`)
- Which stage of the 14-stage control boundary is bypassed, if known
- A minimal reproduction: the tool call, command or MCP message, plus your `agent-monitor.config.json` (redact secrets)
- Expected vs. actual decision (`ALLOW` / `ASK` / `DENY`) and the impact

### What to expect

- We aim to acknowledge reports within **3 business days** and to share an initial assessment within **10 business days**.
- We will keep you updated on the fix, coordinate a disclosure date with you, and credit you in the advisory unless you prefer to stay anonymous.

## Scope

**In scope** — anything that lets an action bypass or weaken the runtime boundary, for example:

- Policy bypasses: an action that should be `DENY` or `ASK` is executed (e.g. via command wrappers, encoding or argument tricks)
- Workspace path containment escapes (traversal, symlinks, URI or Unicode normalization, drive/UNC paths)
- Approval bypasses, TOCTOU or context-hash binding flaws, kill-switch or quarantine bypasses
- MCP tool fingerprint (rug-pull) detection bypasses
- Secret redaction failures for supported credential types
- Audit-chain forgery that `agent-monitor audit verify` fails to detect
- Vulnerabilities in the local dashboard / REST / SSE server (e.g. unauthenticated remote access, XSS, CSRF)

**Out of scope:**

- Actions that never pass through Agent Monitor (tools not wrapped by `mcp proxy`, the runner or the SDK interceptor)
- Model memory / context poisoning and agent-to-agent messaging (OWASP ASI06, ASI07), which Agent Monitor does not claim to cover
- Attacks that require an already-compromised host, user account or `.agent-monitor/` directory, unless they defeat tamper detection
- Policies that are permissive by configuration (for example `policy.default: "ALLOW"` with no rules)
- Vulnerabilities in third-party MCP servers themselves
- Denial of service against your own local machine

## Safe Harbor

We will not pursue legal action against good-faith research that follows this policy, avoids privacy violations and data destruction, and is tested only against systems you own or have permission to test.
