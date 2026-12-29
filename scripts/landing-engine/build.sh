#!/usr/bin/env bash
# Bundles the policy engine for the website into landing/engine.js. Run it after changing
# packages/core or packages/agent/src/tools/guardrails.ts, and commit the result.
set -euo pipefail
cd "$(dirname "$0")/../.."

shims=scripts/landing-engine/shims
npx esbuild scripts/landing-engine/entry.ts \
  --bundle --minify --format=iife --global-name=AgentMonitor --target=es2020 --charset=utf8 \
  --alias:node:crypto="./$shims/crypto.ts" \
  --alias:node:fs="./$shims/fs.ts" \
  --alias:node:os="./$shims/os.ts" \
  --alias:node:path="./$shims/path.ts" \
  --alias:node:url="./$shims/url.ts" \
  --banner:js="/* Agent Monitor's policy engine. Built by scripts/landing-engine/build.sh, don't edit. */" \
  --outfile=landing/engine.js
