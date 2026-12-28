#!/usr/bin/env bash
# The version of Claude Code that the pinned action installs, so that test_claude.py tries that one.
set -euo pipefail
cd "$(dirname "$0")/../workflows"
sha=$(grep -oE 'claude-code-action/base-action@[0-9a-f]{40}' claude-code-review.yml | cut -d@ -f2)
curl -fsSL "https://raw.githubusercontent.com/anthropics/claude-code-action/$sha/base-action/action.yml" | sed -nE 's/^ *CLAUDE_CODE_VERSION="([0-9.]+)"$/\1/p' | grep .
