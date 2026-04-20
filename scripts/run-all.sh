#!/usr/bin/env bash
set -euo pipefail

echo "→ extract"
pnpm run extract

echo "→ structure"
pnpm run structure

echo "→ download documents"
pnpm run download

echo "→ enrich"
pnpm run enrich

echo "→ report"
pnpm run report

echo ""
echo "DONE. Read REPORT.md first, then data/enriched.json."
