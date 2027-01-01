#!/usr/bin/env bash
# CI caches this directory using the hash of this script. Keep the fixture pins here.
set -euo pipefail

fixtures="$(cd "$(dirname "$0")" && pwd)/fixtures"
mkdir -p "$fixtures"

require_file() {
  if [[ ! -s "$1" ]]; then
    echo "Missing or empty SDK compatibility fixture: $1" >&2
    exit 1
  fi
}

runtime() {
  local tag="$1" dir="$fixtures/runtime-$2"
  local people=next_people_paseo_runtime.compact.compressed.wasm
  local asset_hub=next_asset_hub_paseo_runtime.compact.compressed.wasm
  if [[ ! -f "$dir/$people" || ! -f "$dir/$asset_hub" ]]; then
    gh release download "$tag" --repo paritytech/individuality-community \
      --pattern "$people" --pattern "$asset_hub" --dir "$dir" --skip-existing
  fi
  require_file "$dir/$people"
  require_file "$dir/$asset_hub"
}

sdk() {
  local dir="$fixtures/product-sdk-$1" commit="$2"
  if [[ ! -d "$dir" ]]; then
    # An interrupted download should be retried on the next run.
    mkdir -p "$dir.partial"
    curl --fail --silent --show-error --location --retry 3 \
      "https://codeload.github.com/paritytech/product-sdk/tar.gz/$commit" \
      | tar -xz -C "$dir.partial" --strip-components=1
    mv "$dir.partial" "$dir"
  fi

  # The source snapshots include the original metadata for all three Paseo chains.
  local packages="$dir/product-sdk/packages"
  require_file "$packages/sdk/package.json"
  for chain in individuality asset_hub bulletin; do
    require_file "$packages/descriptors/.papi/metadata/paseo_$chain.scale"
  done
}

runtime v0.3.1 0.3.1
runtime v0.3.4 0.3.4
runtime nightly-2026-10-29-3004007 nightly-3004007

# Commits for the corresponding @parity/product-sdk release tags.
sdk 0.28.0 7516281191185728bc6d9c3a438a99ae92320538
sdk 0.42.0 5427c8b2da721af493ebbc010334840efb71438b
