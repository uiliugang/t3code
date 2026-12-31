#!/usr/bin/env bash
# CloudIDE-ready dependency bootstrapper for the Browser Use benchmark suite.
# Isolates all downloaded runtimes, browsers, rootless shared libs, and packages under $BENCH_HOME.
# Never modifies ~/.t3/userdata or global user shell profiles.

set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
BENCH_HOME="${BENCH_HOME:-${HOME}/.cache/t3-bench/browser-use}"
T3_REPO="${T3_REPO:-}"
ARMS_SPEC="core"
PROBE_ONLY=0
SKIP_SYSDEPS=0
FORCE_ROOTLESS_LIBS=0
DRY_RUN=0

CHROMIUM_VERSION="159.0.8154.112"

usage() {
  cat <<'EOF'
Usage: setup.sh [options]

Options:
  --bench-home <dir>        Isolated install root (default: ~/.cache/t3-bench/browser-use)
  --t3-repo <dir>           Path to local t3code repository (required for t3code arm)
  --arms <spec>             core | all | comma-separated arm ids
                            (t3code,playwright-mcp,playwright-cli,agent-browser,
                             chrome-devtools-mcp,cdp-use,browser-use,pinchtab,
                             lightpanda,stagehand,midscene)
  --probe-only              Only inspect host capabilities and emit env_probe.json
  --skip-sysdeps            Skip OS shared library / font installation
  --force-rootless-libs     Use apt-get download + dpkg-deb into $BENCH_HOME/syslibs
                            even if sudo is present
  --dry-run                 Print planned actions without installing anything
  -h, --help                Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --bench-home) BENCH_HOME="$2"; shift 2 ;;
    --t3-repo) T3_REPO="$2"; shift 2 ;;
    --arms) ARMS_SPEC="$2"; shift 2 ;;
    --probe-only) PROBE_ONLY=1; shift ;;
    --skip-sysdeps) SKIP_SYSDEPS=1; shift ;;
    --force-rootless-libs) FORCE_ROOTLESS_LIBS=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "[setup] Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

# Auto-detect t3code repo if invoked from inside one.
if [[ -z "$T3_REPO" ]] && [[ -f "./apps/server/benchmarks/browserMetricsDriver.ts" ]]; then
  T3_REPO="$(pwd)"
fi

log() { printf '[browser-setup] %s\n' "$*" >&2; }
warn() { printf '[browser-setup][WARN] %s\n' "$*" >&2; }

run_cmd() {
  if [[ "$DRY_RUN" -eq 1 ]]; then
    printf '[dry-run] %s\n' "$*" >&2
    return 0
  fi
  "$@"
}

if [[ "$DRY_RUN" -eq 0 ]]; then
  mkdir -p "$BENCH_HOME"/{bin,browsers,npm-global,venvs,syslibs,logs,results,tmp}
fi

OS_NAME="$(uname -s | tr '[:upper:]' '[:lower:]')"
ARCH_RAW="$(uname -m)"
case "$OS_NAME:$ARCH_RAW" in
  linux:x86_64|linux:amd64) CHROME_PLAT="linux64"; LP_TARGET="x86_64-linux" ;;
  linux:aarch64|linux:arm64) CHROME_PLAT="linux-arm64"; LP_TARGET="aarch64-linux" ;;
  darwin:arm64) CHROME_PLAT="mac-arm64"; LP_TARGET="aarch64-macos" ;;
  darwin:x86_64) CHROME_PLAT="mac-x64"; LP_TARGET="x86_64-macos" ;;
  *) echo "[browser-setup] Unsupported platform: ${OS_NAME}:${ARCH_RAW}" >&2; exit 10 ;;
esac

UID_VAL="$(id -u)"
HAS_SUDO=0
if [[ "$UID_VAL" -eq 0 ]]; then
  HAS_SUDO=1
elif command -v sudo >/dev/null 2>&1 && sudo -n true >/dev/null 2>&1; then
  HAS_SUDO=1
fi

HAS_APT=0; command -v apt-get >/dev/null 2>&1 && HAS_APT=1
HAS_DPKG=0; command -v dpkg-deb >/dev/null 2>&1 && HAS_DPKG=1
HAS_YUM=0; command -v yum >/dev/null 2>&1 && HAS_YUM=1
HAS_DNF=0; command -v dnf >/dev/null 2>&1 && HAS_DNF=1
HAS_RPM2CPIO=0; command -v rpm2cpio >/dev/null 2>&1 && command -v cpio >/dev/null 2>&1 && HAS_RPM2CPIO=1
HAS_APK=0; command -v apk >/dev/null 2>&1 && HAS_APK=1
HAS_DOCKER=0; command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1 && HAS_DOCKER=1
HAS_CURL=0; command -v curl >/dev/null 2>&1 && HAS_CURL=1
HAS_UNZIP=0; command -v unzip >/dev/null 2>&1 && HAS_UNZIP=1
HAS_FONT=0
if command -v fc-match >/dev/null 2>&1 && [[ -n "$(fc-match --format='%{file}' sans-serif 2>/dev/null || true)" ]]; then
  HAS_FONT=1
fi

USERNS_RESTRICTED=0
if [[ "$OS_NAME" == "linux" ]] && [[ -r /proc/sys/kernel/apparmor_restrict_unprivileged_userns ]]; then
  [[ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null || echo 0)" == "1" ]] && USERNS_RESTRICTED=1
fi

SANDBOX_NEED_DISABLE=0
if [[ "$OS_NAME" == "linux" ]]; then
  if [[ "$UID_VAL" -eq 0 ]] || [[ "$USERNS_RESTRICTED" -eq 1 ]] || [[ -f "/.dockerenv" ]] || grep -qaE 'container|kubepods|lxc' /proc/1/cgroup 2>/dev/null; then
    SANDBOX_NEED_DISABLE=1
  fi
fi

NODE_VER="$(node -v 2>/dev/null || echo none)"
PY_VER="$(python3 -c 'import sys; print(f"{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}")' 2>/dev/null || echo none)"
UV_VER="$(uv --version 2>/dev/null || echo none)"
FREE_MB="$(df -Pm "${BENCH_HOME}" 2>/dev/null | awk 'NR==2{print $4}' || df -Pm "${HOME}" 2>/dev/null | awk 'NR==2{print $4}' || echo 0)"
CPU_CORES="$(nproc 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo 1)"

DISTRO_ID="unknown"
if [[ -r /etc/os-release ]]; then
  DISTRO_ID="$(. /etc/os-release && echo "${ID:-unknown}-${VERSION_ID:-0}")"
fi

json_escape() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="${s//$'\n'/\\n}"
  s="${s//$'\r'/\\r}"
  s="${s//$'\t'/\\t}"
  printf '%s' "$s"
}

PROBE_JSON="$(cat <<EOF
{
  "timestamp": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "benchHome": "$(json_escape "${BENCH_HOME}")",
  "t3Repo": "$(json_escape "${T3_REPO}")",
  "os": "$(json_escape "${OS_NAME}")",
  "arch": "$(json_escape "${ARCH_RAW}")",
  "distro": "$(json_escape "${DISTRO_ID}")",
  "chromePlatform": "$(json_escape "${CHROME_PLAT}")",
  "uid": ${UID_VAL},
  "passwordlessSudoOrRoot": $( [[ "$HAS_SUDO" -eq 1 ]] && echo true || echo false ),
  "packageManagers": {
    "apt": $( [[ "$HAS_APT" -eq 1 ]] && echo true || echo false ),
    "dpkgDeb": $( [[ "$HAS_DPKG" -eq 1 ]] && echo true || echo false ),
    "dnf": $( [[ "$HAS_DNF" -eq 1 ]] && echo true || echo false ),
    "apk": $( [[ "$HAS_APK" -eq 1 ]] && echo true || echo false )
  },
  "dockerDaemonReady": $( [[ "$HAS_DOCKER" -eq 1 ]] && echo true || echo false ),
  "usernsRestricted": $( [[ "$USERNS_RESTRICTED" -eq 1 ]] && echo true || echo false ),
  "sandboxDisableRecommended": $( [[ "$SANDBOX_NEED_DISABLE" -eq 1 ]] && echo true || echo false ),
  "systemFontAvailable": $( [[ "$HAS_FONT" -eq 1 ]] && echo true || echo false ),
  "runtimes": {
    "node": "$(json_escape "${NODE_VER}")",
    "python3": "$(json_escape "${PY_VER}")",
    "uv": "$(json_escape "${UV_VER}")"
  },
  "hardware": {
    "cpus": ${CPU_CORES},
    "diskFreeMB": ${FREE_MB}
  }
}
EOF
)"

if [[ "$DRY_RUN" -eq 0 ]]; then
  printf '%s\n' "$PROBE_JSON" > "${BENCH_HOME}/env_probe.json"
  log "Environment probe written to ${BENCH_HOME}/env_probe.json (os=${OS_NAME}/${ARCH_RAW}, distro=${DISTRO_ID}, uid=${UID_VAL}, sudo=${HAS_SUDO}, node=${NODE_VER}, python=${PY_VER}, freeMB=${FREE_MB})"
else
  log "[dry-run] Would write environment probe to ${BENCH_HOME}/env_probe.json"
fi

if [[ "$PROBE_ONLY" -eq 1 ]]; then
  printf '%s\n' "$PROBE_JSON"
  exit 0
fi

if [[ "$HAS_CURL" -ne 1 ]]; then
  echo "[browser-setup] Missing curl; cannot bootstrap dependencies." >&2
  exit 10
fi

# Expand arm preset
case "$ARMS_SPEC" in
  core)
    ARMS_LIST="t3code,playwright-mcp,playwright-cli,agent-browser,chrome-devtools-mcp,cdp-use,browser-use"
    ;;
  all)
    ARMS_LIST="t3code,playwright-mcp,playwright-cli,agent-browser,chrome-devtools-mcp,cdp-use,browser-use,pinchtab,lightpanda,stagehand,midscene"
    ;;
  *)
    ARMS_LIST="$ARMS_SPEC"
    ;;
esac

has_arm() {
  [[ ",${ARMS_LIST}," == *",$1,"* ]]
}

# Ledger tracking for opt-in cleanup.sh
APT_INSTALLED_FILE="${BENCH_HOME}/apt_newly_installed.txt"
[[ "$DRY_RUN" -eq 0 ]] && : > "$APT_INSTALLED_FILE"

# ---------------------------------------------------------------------------
# Step 1: Linux shared libraries & fonts (root/sudo OR rootless .deb unpack)
# Matches exact Debian/Ubuntu library list in apps/server/src/preview/PreviewBrowserHost.ts
# ---------------------------------------------------------------------------
install_linux_sysdeps() {
  [[ "$OS_NAME" == "linux" ]] || return 0
  [[ "$SKIP_SYSDEPS" -eq 0 ]] || { log "Skipping OS shared libs (--skip-sysdeps)"; return 0; }

  if [[ "$HAS_APK" -eq 1 ]] && [[ "$HAS_APT" -ne 1 ]]; then
    warn "Alpine (musl libc) detected: Chrome-for-Testing glibc binaries cannot run natively without glibc compatibility layer or Docker. Prefer Lightpanda or a Debian/Ubuntu container."
    return 0
  fi

  local pkg_groups=(
    "libnss3"
    "libglib2.0-0t64|libglib2.0-0"
    "libatk1.0-0t64|libatk1.0-0"
    "libatk-bridge2.0-0t64|libatk-bridge2.0-0"
    "libatspi2.0-0t64|libatspi2.0-0"
    "libdbus-1-3"
    "libx11-6"
    "libxcb1"
    "libxcomposite1"
    "libxdamage1"
    "libxext6"
    "libxfixes3"
    "libxrandr2"
    "libxkbcommon0"
    "libgbm1"
    "libasound2t64|libasound2"
    "libexpat1"
    "libcairo2"
    "libpango-1.0-0"
    "libcups2"
    "libdrm2"
    "libnspr4"
    "fontconfig"
    "fonts-liberation"
    "unzip"
  )

  if [[ "$HAS_APT" -eq 1 ]] && [[ "$HAS_SUDO" -eq 1 ]] && [[ "$FORCE_ROOTLESS_LIBS" -eq 0 ]]; then
    log "Installing Linux Chromium shared libs via apt-get (tracking newly added packages for optional cleanup)..."
    local sudo_cmd=()
    [[ "$UID_VAL" -ne 0 ]] && sudo_cmd=(sudo -n)
    run_cmd "${sudo_cmd[@]}" apt-get update -qq
    local to_install=()
    for grp in "${pkg_groups[@]}"; do
      IFS='|' read -r -a alts <<< "$grp"
      local chosen=""
      for cand in "${alts[@]}"; do
        if apt-cache policy "$cand" 2>/dev/null | grep -qE 'Candidate:\s+[^(\s]'; then
          chosen="$cand"
          break
        fi
      done
      [[ -z "$chosen" ]] && chosen="${alts[0]}"
      if ! dpkg -s "$chosen" >/dev/null 2>&1; then
        to_install+=("$chosen")
      fi
    done
    if [[ "${#to_install[@]}" -gt 0 ]]; then
      run_cmd "${sudo_cmd[@]}" env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "${to_install[@]}"
      printf '%s\n' "${to_install[@]}" >> "$APT_INSTALLED_FILE"
    else
      log "All required apt packages are already present."
    fi
  elif [[ "$HAS_APT" -eq 1 ]] && [[ "$HAS_DPKG" -eq 1 ]]; then
    log "No sudo/root access (or --force-rootless-libs): unpacking .deb shared libs into ${BENCH_HOME}/syslibs ..."
    local deb_dir="${BENCH_HOME}/tmp/debs"
    run_cmd mkdir -p "$deb_dir" "${BENCH_HOME}/syslibs"
    if [[ "$DRY_RUN" -eq 0 ]]; then
      (
        cd "$deb_dir"
        for grp in "${pkg_groups[@]}"; do
          IFS='|' read -r -a alts <<< "$grp"
          for cand in "${alts[@]}"; do
            if apt-get download "$cand" >/dev/null 2>&1; then
              break
            fi
          done
        done
        shopt -s nullglob
        for deb in *.deb; do
          dpkg-deb -x "$deb" "${BENCH_HOME}/syslibs"
        done
      )
      rm -rf "$deb_dir"
    fi
  elif [[ "$HAS_YUM" -eq 1 || "$HAS_DNF" -eq 1 ]] && [[ "$HAS_RPM2CPIO" -eq 1 ]]; then
    log "RPM-based Linux (CentOS/RHEL) detected: extracting missing Chromium RPM shared libs into ${BENCH_HOME}/syslibs (zero system RPM mutations)..."
    local rpm_pkgs=(nss nspr atk at-spi2-atk at-spi2-core cups-libs libdrm mesa-libgbm alsa-lib libxkbcommon pango cairo libX11 libxcb libXcomposite libXdamage libXext libXfixes libXrandr dbus-libs expat libatomic)
    local rpm_dir="${BENCH_HOME}/tmp/rpms"
    run_cmd mkdir -p "$rpm_dir" "${BENCH_HOME}/syslibs"
    if [[ "$DRY_RUN" -eq 0 ]]; then
      (
        cd "$rpm_dir"
        if command -v yumdownloader >/dev/null 2>&1; then
          yumdownloader --destdir="$rpm_dir" "${rpm_pkgs[@]}" >/dev/null 2>&1 || true
        elif [[ "$HAS_DNF" -eq 1 ]]; then
          dnf download --destdir="$rpm_dir" "${rpm_pkgs[@]}" >/dev/null 2>&1 || true
        else
          yum install -y --downloadonly --downloaddir="$rpm_dir" "${rpm_pkgs[@]}" >/dev/null 2>&1 || true
        fi
        shopt -s nullglob
        for rpm_file in *.rpm; do
          rpm2cpio "$rpm_file" | (cd "${BENCH_HOME}/syslibs" && cpio -idmu --quiet 2>/dev/null || true)
        done
      )
      rm -rf "$rpm_dir"
    fi
  else
    warn "Neither apt-get nor yum/dnf+rpm2cpio path is available; relying on preinstalled system libraries."
  fi
}

install_linux_sysdeps

# Build LD_LIBRARY_PATH if rootless libs were extracted
ROOTLESS_LD_PATH=""
if [[ -d "${BENCH_HOME}/syslibs" ]]; then
  while IFS= read -r libdir; do
    [[ -n "$libdir" ]] && ROOTLESS_LD_PATH="${ROOTLESS_LD_PATH:+${ROOTLESS_LD_PATH}:}${libdir}"
  done < <(find "${BENCH_HOME}/syslibs" -type f -name '*.so*' -exec dirname {} \; 2>/dev/null | sort -u)
fi
if [[ -n "$ROOTLESS_LD_PATH" ]]; then
  export LD_LIBRARY_PATH="${ROOTLESS_LD_PATH}${LD_LIBRARY_PATH:+:${LD_LIBRARY_PATH}}"
fi

# ---------------------------------------------------------------------------
# Step 2: Shared pinned chrome-headless-shell 159.0.8154.112 (SHA-256 verified)
# ---------------------------------------------------------------------------
case "$CHROME_PLAT" in
  linux64)
    CHROME_URL="https://storage.googleapis.com/chrome-for-testing-public/${CHROMIUM_VERSION}/linux64/chrome-headless-shell-linux64.zip"
    CHROME_SHA256="698e182d4e1144476a76e1453057a7cd8b4a5532270ff8813942df620b02a802"
    ;;
  linux-arm64)
    CHROME_URL="https://storage.googleapis.com/chrome-for-testing-public/${CHROMIUM_VERSION}/linux-arm64/chrome-headless-shell-linux-arm64.zip"
    CHROME_SHA256="c9133d3f2ab193c266b6b5611e65d30813c8168896e15d00440df4030757bd00"
    ;;
  mac-arm64)
    CHROME_URL="https://storage.googleapis.com/chrome-for-testing-public/${CHROMIUM_VERSION}/mac-arm64/chrome-headless-shell-mac-arm64.zip"
    CHROME_SHA256="8f64b835cbc04ab0a6f6cf014fcf5b1acd97bc386045e96d5e3d8fddc9714a54"
    ;;
  mac-x64)
    CHROME_URL="https://storage.googleapis.com/chrome-for-testing-public/${CHROMIUM_VERSION}/mac-x64/chrome-headless-shell-mac-x64.zip"
    CHROME_SHA256="07deeee4d25bd2e561f7c5c215dd777e0d691f2088956f73d473323a8d3075a8"
    ;;
esac

CHROME_DIR="${BENCH_HOME}/browsers/chrome-headless-shell/${CHROME_PLAT}/${CHROMIUM_VERSION}"
CHROME_BIN="${CHROME_DIR}/chrome-headless-shell"

verify_sha256() {
  local file="$1" expected="$2"
  local actual=""
  if command -v sha256sum >/dev/null 2>&1; then
    actual="$(sha256sum "$file" | awk '{print $1}')"
  elif command -v shasum >/dev/null 2>&1; then
    actual="$(shasum -a 256 "$file" | awk '{print $1}')"
  else
    warn "No sha256sum/shasum tool; skipping checksum verification."
    return 0
  fi
  if [[ "$actual" != "$expected" ]]; then
    echo "[browser-setup] SHA-256 mismatch for ${file}: expected ${expected}, got ${actual}" >&2
    return 1
  fi
}

if [[ ! -x "$CHROME_BIN" ]]; then
  # Reuse an already-downloaded T3 chrome-headless-shell if exact version exists (read-only copy/symlink avoided: copy or reference directly)
  EXISTING_T3_BIN="${HOME}/.t3/tools/chrome-headless-shell/${CHROME_PLAT}/${CHROMIUM_VERSION}/chrome-headless-shell"
  if [[ -x "$EXISTING_T3_BIN" ]]; then
    log "Found pinned chrome-headless-shell ${CHROMIUM_VERSION} at ${EXISTING_T3_BIN}; referencing read-only."
    CHROME_BIN="$EXISTING_T3_BIN"
  else
    log "Downloading pinned chrome-headless-shell ${CHROMIUM_VERSION} (${CHROME_PLAT})..."
    local_zip="${BENCH_HOME}/tmp/chrome-headless-shell-${CHROME_PLAT}.zip"
    run_cmd curl -fL --retry 3 --connect-timeout 20 --max-time 600 "$CHROME_URL" -o "$local_zip"
    if [[ "$DRY_RUN" -eq 0 ]]; then
      verify_sha256 "$local_zip" "$CHROME_SHA256"
      rm -rf "$CHROME_DIR"
      mkdir -p "$CHROME_DIR"
      if command -v unzip >/dev/null 2>&1; then
        unzip -q "$local_zip" -d "${BENCH_HOME}/tmp/chrome-extract"
      else
        python3 -m zipfile -e "$local_zip" "${BENCH_HOME}/tmp/chrome-extract"
      fi
      mv "${BENCH_HOME}/tmp/chrome-extract/chrome-headless-shell-${CHROME_PLAT}/"* "$CHROME_DIR/"
      rm -rf "${BENCH_HOME}/tmp/chrome-extract" "$local_zip"
      chmod +x "$CHROME_BIN"
    fi
  fi
fi

# Verify Chromium binary can execute (--version) and check missing shared libs
if [[ "$DRY_RUN" -eq 0 ]] && [[ -x "$CHROME_BIN" ]]; then
  if ! "$CHROME_BIN" --version >/dev/null 2>&1; then
    warn "chrome-headless-shell failed --version check. Missing libraries:"
    ldd "$CHROME_BIN" 2>/dev/null | grep 'not found' >&2 || true
    exit 12
  fi
  log "Verified Chromium: $("$CHROME_BIN" --version 2>/dev/null | head -n1)"
fi

# ---------------------------------------------------------------------------
# Step 3: Isolated Node (via T3's ./vp or existing Node >= 22) and uv
# ---------------------------------------------------------------------------
VP_HOME="${BENCH_HOME}/vite-plus"
export VP_HOME
T3_NODE_BIN=""

if has_arm "t3code"; then
  if [[ -z "$T3_REPO" ]] || [[ ! -f "${T3_REPO}/apps/server/benchmarks/browserMetricsDriver.ts" ]]; then
    echo "[browser-setup] t3code arm selected but --t3-repo is missing or invalid: '${T3_REPO}'" >&2
    exit 11
  fi
  if [[ ! -d "${T3_REPO}/node_modules" ]]; then
    log "Installing T3 Code workspace dependencies via ./vp i (VP_HOME=${VP_HOME})..."
    run_cmd bash -c 'cd -- "$1" && VP_HOME="$2" ./vp i' _ "$T3_REPO" "$VP_HOME"
  fi
  if [[ "$DRY_RUN" -eq 0 ]]; then
    if [[ -x "${T3_REPO}/vp" ]]; then
      T3_NODE_BIN="$(cd "$T3_REPO" && VP_HOME="$VP_HOME" ./vp env exec -- node -p 'process.execPath' 2>/dev/null || command -v node || true)"
    fi
  fi
fi
[[ -z "$T3_NODE_BIN" ]] && T3_NODE_BIN="$(command -v node || true)"

ensure_uv() {
  if command -v uv >/dev/null 2>&1; then
    UV_BIN="$(command -v uv)"
    return 0
  fi
  if [[ -x "${BENCH_HOME}/bin/uv" ]]; then
    UV_BIN="${BENCH_HOME}/bin/uv"
    return 0
  fi
  log "Installing isolated uv binary into ${BENCH_HOME}/bin ..."
  run_cmd env UV_INSTALL_DIR="${BENCH_HOME}/bin" UV_NO_MODIFY_PATH=1 sh -c 'curl -LsSf https://astral.sh/uv/install.sh | sh'
  UV_BIN="${BENCH_HOME}/bin/uv"
}

# ---------------------------------------------------------------------------
# Step 4: Install Node-based competitors into isolated $BENCH_HOME/npm-global
# ---------------------------------------------------------------------------
NPM_PKGS=()
has_arm "playwright-mcp" && NPM_PKGS+=("@playwright/mcp@latest")
has_arm "playwright-cli" && NPM_PKGS+=("@playwright/cli@latest")
has_arm "agent-browser" && NPM_PKGS+=("agent-browser@latest")
has_arm "chrome-devtools-mcp" && NPM_PKGS+=("chrome-devtools-mcp@latest")
has_arm "stagehand" && NPM_PKGS+=("@browserbasehq/stagehand@latest")
has_arm "midscene" && NPM_PKGS+=("@midscene/web@latest")

if [[ "${#NPM_PKGS[@]}" -gt 0 ]]; then
  if ! command -v npm >/dev/null 2>&1; then
    warn "npm not found in PATH; skipping Node competitor packages: ${NPM_PKGS[*]}"
  else
    log "Installing Node browser arms into isolated prefix ${BENCH_HOME}/npm-global: ${NPM_PKGS[*]}"
    run_cmd npm install --no-audit --no-fund --prefix "${BENCH_HOME}/npm-global" "${NPM_PKGS[@]}"
  fi
fi

# ---------------------------------------------------------------------------
# Step 5: Install Python competitors into isolated uv venv ($BENCH_HOME/venvs/browser-use)
# ---------------------------------------------------------------------------
if has_arm "cdp-use" || has_arm "browser-use"; then
  ensure_uv
  PY_VENV="${BENCH_HOME}/venvs/browser-use"
  PY_PKGS=()
  has_arm "cdp-use" && PY_PKGS+=("cdp-use")
  has_arm "browser-use" && PY_PKGS+=("browser-use")
  log "Creating isolated Python 3.12 venv at ${PY_VENV} for: ${PY_PKGS[*]}"
  run_cmd "$UV_BIN" venv --python 3.12 "$PY_VENV"
  run_cmd "$UV_BIN" pip install --python "${PY_VENV}/bin/python" "${PY_PKGS[@]}"
fi

# ---------------------------------------------------------------------------
# Step 6: Optional native binaries (Lightpanda Zig / PinchTab Go)
# ---------------------------------------------------------------------------
if has_arm "lightpanda"; then
  LP_BIN="${BENCH_HOME}/bin/lightpanda"
  if [[ ! -x "$LP_BIN" ]]; then
    LP_URL="https://github.com/lightpanda-io/browser/releases/download/nightly/lightpanda-${LP_TARGET}"
    log "Downloading Lightpanda nightly binary (${LP_TARGET})..."
    run_cmd curl -fL --retry 2 --connect-timeout 20 --max-time 300 "$LP_URL" -o "$LP_BIN" || warn "Lightpanda download failed; arm will be marked unavailable."
    [[ -f "$LP_BIN" ]] && run_cmd chmod +x "$LP_BIN"
  fi
fi

if has_arm "pinchtab"; then
  PT_BIN="${BENCH_HOME}/bin/pinchtab"
  if [[ ! -x "$PT_BIN" ]]; then
    if command -v go >/dev/null 2>&1; then
      log "Installing PinchTab into ${BENCH_HOME}/bin via go install..."
      run_cmd env GOBIN="${BENCH_HOME}/bin" go install github.com/pinchtab/pinchtab/cmd/pinchtab@latest || warn "PinchTab go install failed; arm will be marked unavailable."
    else
      warn "Go toolchain not installed; download PinchTab release binary manually into ${PT_BIN} if needed."
    fi
  fi
fi

# ---------------------------------------------------------------------------
# Step 7: Emit reusable env.sh and install-ledger.json
# ---------------------------------------------------------------------------
if [[ "$DRY_RUN" -eq 0 ]]; then
  PATH_PREFIX="${BENCH_HOME}/bin:${BENCH_HOME}/npm-global/node_modules/.bin"
  if [[ -n "$T3_NODE_BIN" ]] && [[ -x "$T3_NODE_BIN" ]]; then
    PATH_PREFIX="$(dirname "$T3_NODE_BIN"):${PATH_PREFIX}"
  fi
  {
    printf '%s\n' '# Auto-generated by browser-use/setup.sh. Source before running run_benchmark.mjs.'
    printf 'export BENCH_HOME=%q\n' "$BENCH_HOME"
    printf 'export T3_REPO=%q\n' "$T3_REPO"
    printf 'export T3_BENCH_CHROMIUM=%q\n' "$CHROME_BIN"
    printf 'export T3_BENCH_NODE=%q\n' "$T3_NODE_BIN"
    printf 'export AGENT_BROWSER_EXECUTABLE_PATH=%q\n' "$CHROME_BIN"
    printf 'export PLAYWRIGHT_BROWSERS_PATH=%q\n' "${BENCH_HOME}/browsers/ms-playwright"
    printf 'export VP_HOME=%q\n' "$VP_HOME"
    printf 'export PATH=%q:"${PATH}"\n' "$PATH_PREFIX"
    if [[ -n "$ROOTLESS_LD_PATH" ]]; then
      printf 'export LD_LIBRARY_PATH=%q"${LD_LIBRARY_PATH:+:${LD_LIBRARY_PATH}}"\n' "$ROOTLESS_LD_PATH"
    fi
    if [[ "$SANDBOX_NEED_DISABLE" -eq 1 ]]; then
      printf 'export T3CODE_SERVER_BROWSER_SANDBOX="0"\n'
      printf 'export AGENT_BROWSER_ARGS="--no-sandbox,--disable-dev-shm-usage"\n'
    fi
  } > "${BENCH_HOME}/env.sh"

  APT_JSON="$(awk 'NF{printf "%s\"%s\"", (c++?",":""), $0}' "$APT_INSTALLED_FILE" 2>/dev/null || true)"
  cat > "${BENCH_HOME}/install-ledger.json" <<EOF
{
  "schemaVersion": "1.0.0",
  "suite": "browser-use",
  "createdAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "benchHome": "$(json_escape "${BENCH_HOME}")",
  "t3Repo": "$(json_escape "${T3_REPO}")",
  "chromiumExecutable": "$(json_escape "${CHROME_BIN}")",
  "sandboxDisabled": $( [[ "$SANDBOX_NEED_DISABLE" -eq 1 ]] && echo true || echo false ),
  "rootlessSyslibsDir": $( [[ -n "$ROOTLESS_LD_PATH" ]] && printf '"%s/syslibs"' "$(json_escape "$BENCH_HOME")" || echo null ),
  "aptPackagesInstalled": [${APT_JSON}],
  "requestedArms": "$(json_escape "${ARMS_LIST}")"
}
EOF
else
  log "[dry-run] Would write ${BENCH_HOME}/env.sh and ${BENCH_HOME}/install-ledger.json"
fi

log "Setup complete. Source environment with: source '${BENCH_HOME}/env.sh'"
log "Next: node '${SCRIPT_DIR}/run_benchmark.mjs' --arms '${ARMS_LIST}' --rounds 3 --out '${BENCH_HOME}/results/latest'"
