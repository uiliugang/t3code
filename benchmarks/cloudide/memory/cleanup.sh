#!/usr/bin/env bash
# Optional dependency cleanup script for the Agent Memory benchmark suite.
# Safe by default: runs in --dry-run mode unless --apply is explicitly supplied.
# Never touches ~/.t3, ~/.ssh, or files outside a canonicalized $BENCH_HOME.

set -euo pipefail

BENCH_HOME="${BENCH_HOME:-${HOME}/.cache/t3-bench/memory}"
SCOPE="venvs"
APPLY=0

usage() {
  cat <<'EOF'
Usage: cleanup.sh [options]

Options:
  --bench-home <dir>  Isolated benchmark root (default: ~/.cache/t3-bench/memory)
  --scope <level>     cache  : remove tmp/logs only (keep venvs, models, results)
                      models : remove downloaded embedding models & T3 isolated embedding runtime
                      venvs  : remove isolated Python venvs, bin/uv, vite-plus, tmp, logs (keep models & results)
                      all    : remove entire $BENCH_HOME (including models & results)
  --apply             Actually delete files (default is dry-run preview)
  -h, --help          Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --bench-home) BENCH_HOME="$2"; shift 2 ;;
    --scope) SCOPE="$2"; shift 2 ;;
    --apply) APPLY=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "[memory-cleanup] Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

if [[ -z "$BENCH_HOME" ]]; then
  echo "[memory-cleanup] Refusing empty --bench-home path." >&2
  exit 2
fi

if [[ -L "$BENCH_HOME" ]]; then
  echo "[memory-cleanup] Refusing symlink --bench-home path: '${BENCH_HOME}'" >&2
  exit 2
fi

if [[ ! -d "$BENCH_HOME" ]]; then
  echo "[memory-cleanup] Nothing to clean: '${BENCH_HOME}' does not exist."
  exit 0
fi

RESOLVED_HOME="$(cd -P -- "${HOME}" && pwd -P)"
RESOLVED_BENCH="$(cd -P -- "${BENCH_HOME}" && pwd -P)"

is_unsafe_path() {
  local p="$1"
  case "$p" in
    "/"|"/root"|"/home"|"/Users"|"/tmp"|"/var"|"/usr"|"/etc"|"/opt"|"/bin"|"/sbin"|"/lib"|"/lib64"|"$RESOLVED_HOME")
      return 0 ;;
  esac
  for protected in "${RESOLVED_HOME}/.t3" "${RESOLVED_HOME}/.ssh"; do
    if [[ "$p" == "$protected" ]] || [[ "$p" == "${protected}/"* ]] || [[ "$protected" == "${p}/"* ]]; then
      return 0
    fi
  done
  return 1
}

if is_unsafe_path "$RESOLVED_BENCH"; then
  echo "[memory-cleanup] Refusing unsafe --bench-home path: '${BENCH_HOME}' (resolved: '${RESOLVED_BENCH}')" >&2
  exit 2
fi

TARGETS=()
case "$SCOPE" in
  cache)
    TARGETS=("${RESOLVED_BENCH}/tmp" "${RESOLVED_BENCH}/logs")
    ;;
  models)
    TARGETS=("${RESOLVED_BENCH}/models" "${RESOLVED_BENCH}/t3-state")
    ;;
  venvs)
    TARGETS=(
      "${RESOLVED_BENCH}/venvs"
      "${RESOLVED_BENCH}/bin"
      "${RESOLVED_BENCH}/vite-plus"
      "${RESOLVED_BENCH}/tmp"
      "${RESOLVED_BENCH}/logs"
    )
    ;;
  all)
    TARGETS=("${RESOLVED_BENCH}")
    ;;
  *)
    echo "[memory-cleanup] Invalid --scope '${SCOPE}' (expected cache|models|venvs|all)" >&2
    exit 2
    ;;
esac

echo "[memory-cleanup] Mode: $( [[ "$APPLY" -eq 1 ]] && echo 'APPLY (DESTRUCTIVE)' || echo 'DRY-RUN (preview only; pass --apply to delete)' )"
echo "[memory-cleanup] Bench home: ${RESOLVED_BENCH} | Scope: ${SCOPE}"

for target in "${TARGETS[@]}"; do
  if [[ -e "$target" ]]; then
    size="$(du -sh "$target" 2>/dev/null | awk '{print $1}' || echo '?')"
    if [[ "$APPLY" -eq 1 ]]; then
      echo "  [DELETE] ${target} (${size})"
      rm -rf "$target"
    else
      echo "  [WOULD DELETE] ${target} (${size})"
    fi
  fi
done

echo "[memory-cleanup] Done. Live T3 user data (~/.t3) was untouched."
