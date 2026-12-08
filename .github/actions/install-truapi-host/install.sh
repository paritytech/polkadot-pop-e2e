#!/usr/bin/env bash
# Installs the truapi-host CLI of the @parity/truapi version that packages/chain-tests pins, and adds it to PATH.
# The chain-tests action runs this script from its own checkout, which can be a subdirectory of the workspace.
set -euo pipefail

export TRUAPI_HOST_INSTALL_DIR="$RUNNER_TEMP/truapi-host"
export TRUAPI_HOST_BIN_DIR="$TRUAPI_HOST_INSTALL_DIR/bin"
TRUAPI_HOST_VERSION=$(PACKAGE_JSON="$(dirname "$0")/../../../packages/chain-tests/package.json" \
  node -p "require(require('path').resolve(process.env.PACKAGE_JSON)).devDependencies['@parity/truapi']")
export TRUAPI_HOST_VERSION
installer="$RUNNER_TEMP/truapi-host-installer.sh"
curl -fsSL --retry 3 --retry-all-errors -o "$installer" "https://raw.githubusercontent.com/paritytech/trinity-user-agents/refs/tags/@parity/truapi@${TRUAPI_HOST_VERSION}/scripts/truapi-host-installer.sh"
# The installer downloads the release archive with a single curl call and
# no retry. A rerun replaces any partial install, so retry the whole run.
for attempt in 1 2 3; do
  bash "$installer" && break
  if [ "$attempt" -eq 3 ]; then
    echo "::error::truapi-host install failed after $attempt attempts"
    exit 1
  fi
  echo "::warning::truapi-host install attempt $attempt failed, retrying in $((attempt * 10))s"
  sleep $((attempt * 10))
done
echo "$TRUAPI_HOST_BIN_DIR" >> "$GITHUB_PATH"
"$TRUAPI_HOST_BIN_DIR/truapi-host" --version
