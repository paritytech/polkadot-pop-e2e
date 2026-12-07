#!/usr/bin/env bash
# Spawn, wait for and delete an instance on the deployed env-manager
# (paritytech/testenv-manager), through NetBird's API key.
#
#   environments/env-manager.sh spawn <environment> [definition.yaml]   prints the instance id;
#                                     the file replaces the definition merged on testenv's main
#   environments/env-manager.sh wait <instance id>    prints its stack descriptor URL once it runs
#   environments/env-manager.sh logs <instance id> <dir>  saves its detail, its events and its pods' logs
#   environments/env-manager.sh delete <instance id>
#
# ENV_MANAGER_API_KEY is the key. The instance is owned by this workflow run.
set -euo pipefail

api="${ENV_MANAGER_URL:-https://env-manager.netbird.parity.io}/api/v1"
owner="github:${GITHUB_REPOSITORY:-local}/${GITHUB_WORKFLOW:-}#${GITHUB_RUN_ID:-0}"
# Prints the last attempt's body only: with -o, curl truncates the file before a retry,
# where on stdout it would append the retry's body to the failed attempt's.
em() {
  local out status=0
  out=$(mktemp)
  curl -sS --fail-with-body --max-time 60 --retry 3 -o "$out" \
    -H "X-API-Key: $ENV_MANAGER_API_KEY" -H "X-EM-Owner: $owner" \
    -H 'Content-Type: application/json' "$@" || status=$?
  cat "$out"
  rm -f "$out"
  return "$status"
}

case "${1:-}" in
  spawn)
    definition=null
    [ -z "${3:-}" ] || definition=$(yq -o=json "$3")
    description="$owner $2 attempt ${GITHUB_RUN_ATTEMPT:-1}"
    # A fresh bite: a published one can predate a runtime upgrade on the live network.
    # The Idempotency-Key makes a retried POST return the instance an earlier attempt created.
    key=$(uuidgen)
    response=$(em -X POST "$api/instance/$2" -H "Idempotency-Key: $key" \
      -d "$(jq -n --arg description "$description" --argjson definition "$definition" \
        '{description: $description, bite: "fresh", definition: $definition}')") ||
      { echo "::error::env-manager rejected the spawn of $2: $response" >&2; exit 1; }
    jq -er .instance_id <<<"$response"
    ;;
  wait)
    status=""
    while :; do
      detail=$(em --retry 20 --retry-delay 15 --retry-connrefused "$api/instance/$2") ||
        { echo "::error::can't read $2: $detail" >&2; exit 1; }
      previous=$status
      status=$(jq -r .status <<<"$detail")
      [ "$status" = "$previous" ] || echo "$2: $status" >&2
      case "$status" in
        running) break ;;
        failed)
          echo "::error::$2 failed: $(jq -r '.failure.reason // "env-manager did not report a reason"' <<<"$detail")" >&2
          exit 1 ;;
      esac
      sleep 30
    done
    url=$(jq -er .stack_url <<<"$detail") || { echo "::error::$2 runs but doesn't publish a stack descriptor" >&2; exit 1; }
    # A new instance's hostname has taken over five minutes to resolve after it runs.
    curl -sS --fail --max-time 10 --retry 90 --retry-delay 10 --retry-all-errors -o /dev/null "$url"
    echo "$url"
    ;;
  logs)
    mkdir -p "$3"
    # The definition is testenv's, which is private, and the logs are uploaded.
    em "$api/instance/$2" | jq 'del(.definition)' > "$3/instance.json"
    em "$api/instance/$2/events" > "$3/events.json" || echo "no events for $2" >&2
    # Nodes and satellites run in pods; runtimes and genesis patches have no log.
    jq -r '.components[].component | select(test("/nodes/|^satellites/"))' "$3/instance.json" |
      while read -r component; do
        em "$api/instance/$2/logs/$component?tail=5000" > "$3/${component//\//_}.log" ||
          echo "no log for $component" >&2
      done
    ;;
  delete)
    em -X DELETE "$api/instance/$2" -d '{"retention_mode": "delete"}' | jq -c .
    ;;
  *)
    echo "usage: $0 spawn <environment> [definition.yaml] | wait <instance id> | logs <instance id> <dir> | delete <instance id>" >&2
    exit 2 ;;
esac
