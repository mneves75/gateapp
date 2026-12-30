#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"

cmd="${1:-fast}"
shift || true

case "$cmd" in
  fast)
    pnpm run build
    pnpm run lint
    pnpm run typecheck
    pnpm run verify:formal
    pnpm run validate:example
    pnpm run leak-check
    ;;
  check)
    lane_args=()
    if [[ "${1:-}" == "--lane" && -n "${2:-}" ]]; then
      lane_args=(--parallel-lane --lane "$2")
    fi
    exec agent-test-lock "${lane_args[@]}" -- pnpm run check
    ;;
  cccc)
    exec cccc --no-cache --min 0 packages/gate/src packages/cli/src formal
    ;;
  serve-site)
    port="${1:-4173}"
    dir="$ROOT/site/public"
    if [[ ! -d "$dir" ]]; then
      dir="$ROOT/site"
    fi
    exec python3 -m http.server "$port" --bind 127.0.0.1 --directory "$dir"
    ;;
  *)
    echo "Usage: ./init.sh [fast|check [--lane 2|3]|cccc|serve-site [port]]" >&2
    exit 2
    ;;
esac
