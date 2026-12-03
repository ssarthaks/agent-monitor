#!/usr/bin/env bash
# Renders scripts/og/og-image.html to landing/og-image.png (1200x630) with headless Chrome.
# Usage: scripts/og/render-og.sh   (set CHROME=/path/to/chrome to override the binary)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SRC="$ROOT/scripts/og/og-image.html"
OUT="$ROOT/landing/og-image.png"

if [[ -z "${CHROME:-}" ]]; then
  for candidate in \
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
    "$(command -v google-chrome || true)" \
    "$(command -v chromium || true)" \
    "$(command -v chromium-browser || true)"; do
    if [[ -n "$candidate" && -x "$candidate" ]]; then
      CHROME="$candidate"
      break
    fi
  done
fi

if [[ -z "${CHROME:-}" ]]; then
  echo "Chrome/Chromium not found. Set CHROME=/path/to/chrome." >&2
  exit 1
fi

"$CHROME" \
  --headless \
  --disable-gpu \
  --hide-scrollbars \
  --force-device-scale-factor=1 \
  --window-size=1200,630 \
  --virtual-time-budget=5000 \
  --screenshot="$OUT" \
  "file://$SRC"

echo "Wrote $OUT"
