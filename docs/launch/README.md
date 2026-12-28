# Launch Kit (v4.2.0)

> **For the 5.0.0 launch, use [v5.0.0.md](v5.0.0.md)** (announcement, GitHub description, post drafts and pre-launch checklist). This file is the 4.2.0 kit; its directory and SEO checklists still apply.

Drafts and checklists for launching Agent Monitor. Nothing in this folder is posted automatically. Each step is done by the maintainer.

- [`posts.md`](posts.md) — Show HN submission + first comment, X thread, LinkedIn post
- [`mcp-proxy-deep-dive.md`](mcp-proxy-deep-dive.md) — Show HN, LinkedIn and community drafts for the v5.0.0 MCP proxy post
- [`../blog/why-system-prompts-arent-a-security-boundary.md`](../blog/why-system-prompts-arent-a-security-boundary.md) — technical deep-dive

---

## 1. Blockers before announcing

- [ ] **Publish v4.2.0 to npm.** The site, README and `llms.txt` advertise `setup --auto` and `policy preset`, which first ship in 4.2.0 (npm currently serves 4.1.1). Bump every `package.json` (and the inter-package `^4.1.1` dependency ranges) to 4.2.0, rebuild the dashboard bundle (`npm run build:web`) and packages (`npm run build`), then run `npm run publish:packages`.
- [ ] **Enable private vulnerability reporting** so the link in `SECURITY.md` works:
  `gh api -X PUT repos/ssarthaks/agent-monitor/private-vulnerability-reporting`
  (or Settings → Code security → Private vulnerability reporting → Enable).
- [ ] **Deploy the landing page** (`landing/`) to Vercel and confirm these URLs return 200:
  `/`, `/og-image.png`, `/llms.txt`, `/llms-full.txt`, `/robots.txt`, `/sitemap.xml`, `/favicon.ico`.
- [ ] **Test the waitlist form once** on production and confirm the submission arrives in Formspree (form `maejwwrg`). Formspree may ask you to confirm the form on the first submission.

## 2. Verify social cards and structured data

- [ ] [Rich Results Test](https://search.google.com/test/rich-results?url=https%3A%2F%2Fagent-monitor.sarthaksharma.com.np%2F) — `SoftwareApplication` should parse with no errors.
- [ ] [Schema Markup Validator](https://validator.schema.org/) — paste the URL.
- [ ] [LinkedIn Post Inspector](https://www.linkedin.com/post-inspector/) — also refreshes LinkedIn's cached preview.
- [ ] Paste the URL into an X post draft, Slack and Discord to confirm the large 1200×630 card renders.

## 3. Google Search Console

1. Open [Search Console](https://search.google.com/search-console) → property `agent-monitor.sarthaksharma.com.np` (already verified via the `google-site-verification` meta tag).
2. **Sitemaps** → submit `https://agent-monitor.sarthaksharma.com.np/sitemap.xml` (or resubmit it).
3. **URL Inspection** → enter `https://agent-monitor.sarthaksharma.com.np/` → **Test live URL** → check that the canonical is the main domain and the page is indexable → **Request indexing**.
4. A few days later, check **Pages** (indexing) and **Enhancements** for the software-app structured data.
5. Optional: add the site to [Bing Webmaster Tools](https://www.bing.com/webmasters) (it can import from Search Console).

## 4. Awesome lists and directories

Open each PR from your own fork, following that list's CONTRIBUTING rules. Entries below already match each list's format (checked 2026-12-03).

### punkpeye/awesome-mcp-servers → `🔒 Security`

**Prerequisite:** the list only merges entries that have a [Glama](https://glama.ai/mcp/servers) listing **and** a backlink to it (for example the score badge in our README). Submit the repo to Glama first, then add the badge to the README and mention it in the PR description. Keep the section in alphabetical order.

```markdown
- [ssarthaks/agent-monitor](https://github.com/ssarthaks/agent-monitor) [![ssarthaks/agent-monitor MCP server](https://glama.ai/mcp/servers/ssarthaks/agent-monitor/badges/score.svg)](https://glama.ai/mcp/servers/ssarthaks/agent-monitor) 📇 🏠 🍎 🪟 🐧 - Local-first stdio proxy and runtime guardrail for any MCP server: 14-stage fail-closed boundary with deterministic DENY > ASK > ALLOW policy, SHA-256 tool-schema fingerprinting (rug-pull detection), workspace path containment, secret redaction, human approvals and a hash-chained SQLite audit log.
```

PR title: `Add ssarthaks/agent-monitor (Security)`

### Puliczek/awesome-mcp-security → `Tools and code › Runtime protection & audit`

New entries go at the top of the section, dated `(DD.MM.YYYY)`:

```markdown
- (DD.MM.YYYY) [Agent Monitor](https://github.com/ssarthaks/agent-monitor) - Local-first MCP stdio proxy and runtime control plane: deterministic DENY > ASK > ALLOW policy, SHA-256 tool fingerprinting against rug-pulls, workspace path containment, secret redaction, human approval gates and a tamper-evident SHA-256 audit log in SQLite. MIT.
```

### ottosulin/awesome-ai-security → `Defense & Security Controls › MCP Security`

(`Agent Runtime Security & Sandboxing` also fits. Pick one, not both.)

```markdown
* [Agent Monitor](https://github.com/ssarthaks/agent-monitor) - _Local-first runtime control plane and MCP security proxy for AI coding agents. Deterministic DENY > ASK > ALLOW policy, tool-schema fingerprinting against rug-pulls, path containment, secret redaction and a hash-chained audit log; maps its controls to the OWASP Agentic Top 10._
```

### Other options

- **wong2/awesome-mcp-servers** — active, but a smaller audience. Check its README for its current submission process before opening a PR.
- **appcypher/awesome-mcp-servers** — archived. Skip it.
- **Official MCP Registry** (`modelcontextprotocol/registry`) — lists MCP *servers* published with a `server.json`. Agent Monitor is a proxy that wraps servers rather than a server with its own tools, so it is not a natural fit today. Revisit if Agent Monitor ever exposes its own MCP tools (for example policy checks or audit queries).

## 5. Launch sequence

1. Merge the release PRs, publish 4.2.0 and deploy (section 1).
2. Publish the deep-dive on your blog or dev.to, with a canonical link back to the site.
3. Submit **Show HN** (see `posts.md`) on a weekday morning US Eastern time, and post the first comment right away.
4. Post the X thread and the LinkedIn post linking to the deep-dive.
5. Open the awesome-list PRs.
