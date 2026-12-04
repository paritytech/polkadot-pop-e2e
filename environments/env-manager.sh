#!/usr/bin/env bash
# Spawn, wait for and delete an instance on the deployed env-manager
# (paritytech/testenv-manager), through NetBird's API key.
#
#   environments/env-manager.sh spawn <environment> [definition.yaml]   prints the instance id;
#                                     the file replaces the definition merged on testenv's main
#   environments/env-manager.sh wait <instance id>    prints its stack descriptor URL once it runs
#   environments/env-manager.sh logs <instance id> <dir>  saves its detail and its pods' logs
#   environments/env-manager.sh delete <instance id>
#
# ENV_MANAGER_API_KEY is the key. The instance is owned by this workflow run.
set -euo pipefail

api="${ENV_MANAGER_URL:-https://env-manager.netbird.parity.io}/api/v1"
owner="github:${GITHUB_REPOSITORY:-local}/${GITHUB_WORKFLOW:-}#${GITHUB_RUN_ID:-0}"
# Sent once: a retried spawn whose first attempt went through creates a second instance.
em() {
  curl -sS --fail-with-body --max-time 300 \
    -H "X-API-Key: $ENV_MANAGER_API_KEY" -H "X-EM-Owner: $owner" \
    -H 'Content-Type: application/json' "$@"
}
em_retry() {
  em --max-time 60 --retry 3 "$@"
}

case "${1:-}" in
  spawn)
    definition=null
    [ -z "${3:-}" ] || definition=$(yq -o=json "$3")
    description="$owner $2 attempt ${GITHUB_RUN_ATTEMPT:-1}"
    # A fresh bite: a published one can predate a runtime upgrade on the live network.
    response=$(em -X POST "$api/instance/$2" \
      -d "$(jq -n --arg description "$description" --argjson definition "$definition" \
        '{description: $description, bite: "fresh", definition: $definition}')") &&
      { jq -er .instance_id <<<"$response"; exit; }
    status=$?
    # env-manager can create the instance and still not answer. After a timeout in CI, where
    # the description is unique to this job, look for it before failing.
    id=""
    if [ "$status" = 28 ] && [ -n "${GITHUB_RUN_ID:-}" ]; then
      id=$(em_retry "$api/instances" | jq -r --arg d "$description" 'map(select(.description == $d))[0].id // empty') || id=""
    fi
    [ -n "$id" ] || { echo "::error::env-manager rejected the spawn of $2 (curl exit $status): $response" >&2; exit 1; }
    echo "::warning::env-manager didn't answer the spawn of $2, which created $id" >&2
    echo "$id"
    ;;
  wait)
    status=""
    while :; do
      detail=$(em_retry --retry 20 --retry-delay 15 --retry-connrefused "$api/instance/$2") ||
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
    em_retry "$api/instance/$2" | jq 'del(.definition)' > "$3/instance.json"
    # Nodes and satellites run in pods; runtimes and genesis patches have no log.
    jq -r '.components[].component | select(test("/nodes/|^satellites/"))' "$3/instance.json" |
      while read -r component; do
        em_retry "$api/instance/$2/logs/$component?tail=5000" > "$3/${component//\//_}.log" ||
          echo "no log for $component" >&2
      done
    ;;
  delete)
    while [ "$(em_retry "$api/instance/$2" | jq -r .status)" = pending ]; do sleep 30; done
    em_retry -X DELETE "$api/instance/$2" -d '{"retention_mode": "delete"}' | jq -c .
    ;;
  *)
    echo "usage: $0 spawn <environment> [definition.yaml] | wait <instance id> | logs <instance id> <dir> | delete <instance id>" >&2
    exit 2 ;;
esac
