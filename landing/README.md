# Agent Monitor — Landing Page

The website of **Agent Monitor**: plain HTML, CSS and JavaScript, with no framework, no CDN and no build step.

## What is on the home page

- **The checkpoint** (`#simulator`): send a command or a file path to the gate and see it allowed, held or turned away.
- **Why a prompt isn't enough** (`#why`): a README with a hidden instruction.
- **Your rules** (`#policy`): switches and presets, the answers they give, and the config file to copy.
- **The 14 checks** (`#pipeline`), **secrets** (`#secrets`) and **the log** (`#preview`), each with something to try.
- **Limits** (`#architecture`), the **OWASP mapping** (`#owasp`), **setup** (`#quickstart`), **guides** and the **waitlist** (`#pro`, a Formspree form that also works without JavaScript).

The answers are real. `engine.js` is Agent Monitor's own rule engine, risk rules, path checks, redactor and log chain, bundled for the browser. After changing those in `packages/`, rebuild it:

```bash
scripts/landing-engine/build.sh
```

## Files

| File | Purpose |
| :--- | :--- |
| `site.css`, `site.js` | Every page: colors, header with dropdowns, phone menu, footer, guide text, copy buttons. |
| `home.css`, `home.js` | Only the home page and its demos. |
| `engine.js` | Generated, see above. Don't edit it by hand. |
| `icons.svg` | The icons (Lucide), used as `/icons.svg#name`. |

---

## SEO & Discovery Assets

| File | Purpose |
| :--- | :--- |
| `og-image.png` | 1200×630 Open Graph / Twitter card. Rendered from `scripts/og/og-image.html` — re-run `scripts/og/render-og.sh` after changing it. |
| `logo.png`, `logo-with-text.png` | Brand mark (header and footer) and wordmark, derived from the originals at the repo root. |
| `favicon.ico`, `favicon-16x16.png`, `favicon-32x32.png`, `apple-touch-icon.png` | Favicons generated from `logo.png`. |
| `llms.txt`, `llms-full.txt` | Summaries for LLM crawlers and AI coding assistants ([llmstxt.org](https://llmstxt.org)). |
| `mcp-proxy/`, `setup/`, `policy-file/`, `owasp-agentic-top-10/`, `kill-switch-audit-log/` | Guide pages, one `index.html` each, served as `/mcp-proxy` and so on. They use `site.css` and repeat the header and footer of `index.html`, so change those in every page. When facts change, update the visible date, the JSON-LD dates and `sitemap.xml`. |
| `robots.txt`, `sitemap.xml` | Crawler rules (Googlebot, Bingbot, OAI-SearchBot, ClaudeBot) and the sitemap. |

The `<head>` of `index.html` carries the canonical URL, Open Graph / Twitter tags and `SoftwareApplication` JSON-LD. When the version or test count changes, update them together with `og-image.png` and `llms*.txt`.

---

## How to View Locally

```bash
npx serve landing
```

---

## Deployment

The pages use addresses from the root of the site (`/site.css`), so serve `landing/` as the root:
- **Vercel / Cloudflare Pages / Netlify**: Point root directory to `landing/`.
