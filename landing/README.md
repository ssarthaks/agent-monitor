# Agent Monitor — Landing Page

A modern, responsive, high-performance landing page showcasing **Agent Monitor**.

## Features Included

- **Hero & Value Proposition**: Clear developer positioning (*"Treat AI Agent Actions as Untrusted Syscalls"*).
- **Interactive Live Policy Simulator**: Lets visitors test commands (`rm -rf /`, `git push origin main`, `file.write ../../etc/passwd`, `npm install axios`) and observe real-time decisioning, risk scoring (0-100), and policy AST specificity.
- **Architectural Comparison**: Side-by-side comparison illustrating why prompt-layer safety fails and why runtime control boundaries are required.
- **14-Stage Universal Boundary Breakdown**: Complete interactive grid detailing every stage in the fail-closed pipeline.
- **Bento Feature Grid**: Highlights MCP transparent proxying, SQLite WAL kill switch, secret redaction, auto-Git exclusion, and SHA-256 audit ledger.
- **OWASP Agentic Top 10 (2026) Mapping**: Expandable ASI01–ASI10 table showing which stages address each risk, including honest *Partial* / *Out of scope* rows.
- **Product Preview**: Live SSE incident-feed mockup of the `localhost:4040` dashboard and real `agent-monitor audit verify` tamper-detection output.
- **Drop-in Quickstart**: Tabbed code switcher for CLI, Claude Desktop (`claude_desktop_config.json`), Cursor (`.cursor/mcp.json`) and TypeScript SDK, with copy-paste-valid JSON and one-click copy buttons.
- **Pro Waitlist**: Email + team-size form posting to Formspree (works without JavaScript; enhanced with inline success/error states).
- **Zero Build Requirement**: Pure HTML5, modern Tailwind CSS via CDN, and Lucide icons. Runs instantly in any browser.

---

## SEO & Discovery Assets

| File | Purpose |
| :--- | :--- |
| `og-image.png` | 1200×630 Open Graph / Twitter card. Rendered from `scripts/og/og-image.html` — re-run `scripts/og/render-og.sh` after changing it. |
| `logo.png`, `logo-with-text.png` | Brand mark (header) and wordmark (footer), derived from the originals at the repo root. |
| `favicon.ico`, `favicon-16x16.png`, `favicon-32x32.png`, `apple-touch-icon.png` | Favicons generated from `logo.png`. |
| `llms.txt`, `llms-full.txt` | Summaries for LLM crawlers and AI coding assistants ([llmstxt.org](https://llmstxt.org)). |
| `mcp-proxy/`, `setup/`, `policy-file/`, `owasp-agentic-top-10/`, `kill-switch-audit-log/` | Guide pages, one `index.html` each, served as `/mcp-proxy` and so on. They share `guide.css` and repeat the header and footer of `index.html`, so change those in every page. When facts change, update the visible date, the JSON-LD dates and `sitemap.xml`. |
| `robots.txt`, `sitemap.xml` | Crawler rules (Googlebot, Bingbot, OAI-SearchBot, ClaudeBot) and the sitemap. |

The `<head>` of `index.html` carries the canonical URL, Open Graph / Twitter tags and `SoftwareApplication` JSON-LD. When the version or test count changes, update them together with `og-image.png` and `llms*.txt`.

---

## How to View Locally

### On macOS
```bash
open landing/index.html
```

### Via lightweight static server
```bash
npx serve landing
```

---

## Deployment

Because `landing/index.html` is completely self-contained and static:
- **GitHub Pages**: Set source branch to `main` with `/landing` folder.
- **Vercel / Cloudflare Pages / Netlify**: Point root directory to `landing/`.
