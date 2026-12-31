#!/usr/bin/env bash
# Optional dependency cleanup script for the Browser Use benchmark suite.
# Safe by default: runs in --dry-run mode unless --apply is explicitly supplied.
# Never touches ~/.t3, ~/.ssh, or files outside a canonicalized $BENCH_HOME.

set -euo pipefail

BENCH_HOME="${BENCH_HOME:-${HOME}/.cache/t3-bench/browser-use}"
SCOPE="tools"
APPLY=0
PURGE_APT=0

usage() {
  cat <<'EOF'
Usage: cleanup.sh [options]

Options:
  --bench-home <dir>   Isolated benchmark root (default: ~/.cache/t3-bench/browser-use)
  --scope <level>      cache   : remove tmp/logs/temp browser profiles only (keep tools & results)
                       tools   : remove downloaded browsers, npm-global, venvs, bin, vite-plus (keep results)
                       syslibs : remove rootless unpacked syslibs only
                       all     : remove entire $BENCH_HOME (including results)
  --purge-apt          Also apt-get remove packages recorded in apt_newly_installed.txt
                       (requires root/sudo; disabled by default)
  --apply              Actually delete files (default is dry-run preview)
  -h, --help           Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --bench-home) BENCH_HOME="$2"; shift 2 ;;
    --scope) SCOPE="$2"; shift 2 ;;
    --purge-apt) PURGE_APT=1; shift ;;
    --apply) APPLY=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "[browser-cleanup] Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

if [[ -z "$BENCH_HOME" ]]; then
  echo "[browser-cleanup] Refusing empty --bench-home path." >&2
  exit 2
fi

if [[ -L "$BENCH_HOME" ]]; then
  echo "[browser-cleanup] Refusing symlink --bench-home path: '${BENCH_HOME}'" >&2
  exit 2
fi

if [[ ! -d "$BENCH_HOME" ]]; then
  echo "[browser-cleanup] Nothing to clean: '${BENCH_HOME}' does not exist."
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
  echo "[browser-cleanup] Refusing unsafe --bench-home path: '${BENCH_HOME}' (resolved: '${RESOLVED_BENCH}')" >&2
  exit 2
fi

TARGETS=()
case "$SCOPE" in
  cache)
    TARGETS=("${RESOLVED_BENCH}/tmp" "${RESOLVED_BENCH}/logs")
    ;;
  syslibs)
    TARGETS=("${RESOLVED_BENCH}/syslibs")
    ;;
  tools)
    TARGETS=(
      "${RESOLVED_BENCH}/browsers"
      "${RESOLVED_BENCH}/npm-global"
      "${RESOLVED_BENCH}/venvs"
      "${RESOLVED_BENCH}/bin"
      "${RESOLVED_BENCH}/vite-plus"
      "${RESOLVED_BENCH}/syslibs"
      "${RESOLVED_BENCH}/tmp"
      "${RESOLVED_BENCH}/logs"
    )
    ;;
  all)
    TARGETS=("${RESOLVED_BENCH}")
    ;;
  *)
    echo "[browser-cleanup] Invalid --scope '${SCOPE}' (expected cache|tools|syslibs|all)" >&2
    exit 2
    ;;
esac

echo "[browser-cleanup] Mode: $( [[ "$APPLY" -eq 1 ]] && echo 'APPLY (DESTRUCTIVE)' || echo 'DRY-RUN (preview only; pass --apply to delete)' )"
echo "[browser-cleanup] Bench home: ${RESOLVED_BENCH} | Scope: ${SCOPE}"

# Read apt ledger before deleting $RESOLVED_BENCH so --scope all --purge-apt works reliably.
APT_PKGS=()
LEDGER="${RESOLVED_BENCH}/apt_newly_installed.txt"
if [[ "$PURGE_APT" -eq 1 ]] && [[ -s "$LEDGER" ]]; then
  while IFS= read -r pkg; do
    [[ -n "${pkg// }" ]] && APT_PKGS+=("$pkg")
  done < "$LEDGER"
fi

if [[ "$PURGE_APT" -eq 1 ]]; then
  if [[ "${#APT_PKGS[@]}" -gt 0 ]]; then
    if [[ "$APPLY" -eq 1 ]]; then
      echo "  [APT REMOVE] ${APT_PKGS[*]}"
      if [[ "$(id -u)" -eq 0 ]]; then
        DEBIAN_FRONTEND=noninteractive apt-get remove -y "${APT_PKGS[@]}"
      else
        sudo -n env DEBIAN_FRONTEND=noninteractive apt-get remove -y "${APT_PKGS[@]}"
      fi
    else
      echo "  [WOULD APT REMOVE] ${APT_PKGS[*]}"
    fi
  else
    echo "  [APT REMOVE] No newly installed apt packages recorded in ledger."
  fi
fi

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

echo "[browser-cleanup] Done. Live T3 user data (~/.t3) was untouched."
