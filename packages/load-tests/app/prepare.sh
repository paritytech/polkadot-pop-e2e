#!/usr/bin/env bash
# Checks out the Jollity app at the commit the workspace pins its packages to and installs the
# app's own dependencies from its lockfile, so a bot's truapi-host runs the app's lib
# (apps/jollity-app/lib) with the versions a phone runs.
# Usage: prepare.sh [destination], default packages/load-tests/.app
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
workspace=$(cd "$here/../../.." && pwd)
dest=${1:-$here/../.app}
commit=$(node -e 'const pin = require(process.argv[1]).pnpm.overrides["@jollity/protocol"]; console.log(pin.match(/#([0-9a-f]{40})/)[1])' "$workspace/package.json")

if [ "$(git -C "$dest" rev-parse HEAD 2>/dev/null)" != "$commit" ]; then
  # Cloned and checked out beside the destination, moved there only once whole: an interrupted
  # run leaves no checkout whose HEAD already reads as the pin.
  mkdir -p "$(dirname "$dest")"
  tmp=$(mktemp -d "$(dirname "$dest")/.app-clone.XXXXXX")
  trap 'rm -rf "$tmp"' EXIT
  git clone --quiet --filter=blob:none --no-checkout https://github.com/paritytech/individuality-apps "$tmp/app"
  git -C "$tmp/app" checkout --quiet "$commit"
  rm -rf "$dest"
  mv "$tmp/app" "$dest"
fi
(cd "$dest" && npm ci --ignore-scripts --no-audit --no-fund --workspace=@jollity/app --workspace=@jollity/worker --include-workspace-root)
echo "Jollity app $commit at $dest/apps/jollity-app"
