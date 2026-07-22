#!/bin/zsh
set -euo pipefail

REPO="/Users/ilnurkasumov/Desktop/AI office/AI продавец"
cd "$REPO"

# Sync only Obsidian knowledge changes
if git diff --quiet -- knowledge && git diff --cached --quiet -- knowledge; then
  exit 0
fi

git add knowledge

if git diff --cached --quiet; then
  exit 0
fi

git commit -m "obsidian auto-sync $(date '+%Y-%m-%d %H:%M:%S')" >/dev/null 2>&1 || exit 0
git push origin main >/dev/null 2>&1 || exit 0
