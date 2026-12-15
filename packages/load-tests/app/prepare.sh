#!/usr/bin/env bash
# Checks out the Jollity app at the commit the workspace pins its packages to and links it to the
# workspace's modules, so a bot's truapi-host runs the app's own lib (apps/jollity-app/lib).
# Usage: prepare.sh [destination], default packages/load-tests/.app
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
workspace=$(cd "$here/../../.." && pwd)
dest=${1:-$here/../.app}
commit=$(node -e 'const pin = require(process.argv[1]).pnpm.overrides["@jollity/protocol"]; console.log(pin.match(/#([0-9a-f]{40})/)[1])' "$workspace/package.json")

if [ "$(git -C "$dest" rev-parse HEAD 2>/dev/null)" != "$commit" ]; then
  rm -rf "$dest"
  git clone --quiet --filter=blob:none --no-checkout https://github.com/paritytech/individuality-apps "$dest"
  git -C "$dest" checkout --quiet "$commit"
fi

app=$dest/apps/jollity-app
modules=$app/node_modules
rm -rf "$modules"
mkdir -p "$modules"
# The workspace's hoisted modules, then the app packages at the pinned commit as the bots load them.
for entry in "$workspace"/node_modules/* "$workspace"/node_modules/@*/*; do
  name=${entry#"$workspace"/node_modules/}
  [ "$name" = ".pnpm" ] && continue
  case $name in @*/*) mkdir -p "$modules/${name%/*}" ;; @*) continue ;; esac
  ln -sfn "$entry" "$modules/$name"
done
for entry in "$workspace"/packages/load-tests/node_modules/@individuality/* "$workspace"/packages/load-tests/node_modules/@jollity/*; do
  name=${entry#"$workspace"/packages/load-tests/node_modules/}
  mkdir -p "$modules/${name%/*}"
  ln -sfn "$(readlink -f "$entry")" "$modules/$name"
done
ln -sfn "$dest/apps/jollity-worker" "$modules/@jollity/worker"
# The browser-only packages the lib imports for its screens and telemetry.
for stub in "$here"/stubs/*.mjs; do
  name=$(basename "$stub" .mjs | sed 's/__/\//')
  rm -rf "${modules:?}/$name"
  mkdir -p "$modules/$name"
  printf '{"name":"%s","type":"module","exports":{".":"./index.mjs","./*":"./index.mjs"}}\n' "$name" > "$modules/$name/package.json"
  cp "$stub" "$modules/$name/index.mjs"
done
# The lib is ESM, as Next bundles it; its package.json declares no type.
echo '{"type":"module"}' > "$app/lib/package.json"
echo "Jollity app $commit at $app"
