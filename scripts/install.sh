#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORKFLOW_DIR="${T3CODE_WORKFLOWS:-$HOME/.t3/workflows}"

mkdir -p "$WORKFLOW_DIR"
cp "$SCRIPT_DIR/../workflows/grokbot-loop.ts" "$WORKFLOW_DIR/grokbot-loop.ts"

echo "Installed workflow to: $WORKFLOW_DIR/grokbot-loop.ts"
echo ""
echo "Next steps:"
echo "1. Ensure 'Settings -> Labs -> Workflows' is enabled in T3 Code."
echo "2. Register your Grok Bot webhook in T3 Workflow store (never commit secrets to Git):"
echo '   t3 workflow store set grokbot/webhook/<bot-name> '\''{"url":"https://...","authHeader":"Bearer <key>"}'\'''
echo "3. Verify with: t3 workflow store list grokbot/webhook/"
