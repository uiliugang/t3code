#!/usr/bin/env bash
# CloudIDE-ready dependency bootstrapper for the Agent Memory benchmark suite.
# Installs each Python memory framework into its own isolated uv venv under $BENCH_HOME/venvs/<arm>
# to eliminate pydantic/numpy/lancedb dependency conflicts.
# Never modifies ~/.t3/userdata or global user shell profiles.

set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
BENCH_HOME="${BENCH_HOME:-${HOME}/.cache/t3-bench/memory}"
T3_REPO="${T3_REPO:-}"
TRACK_SPEC="track-a"
PROBE_ONLY=0
SKIP_MODELS=0
DRY_RUN=0

usage() {
  cat <<'EOF'
Usage: setup.sh [options]

Options:
  --bench-home <dir>     Isolated install root (default: ~/.cache/t3-bench/memory)
  --t3-repo <dir>        Path to local t3code repository (required for t3code-lexical/hybrid)
  --arms <spec>          track-a | track-b | all | comma-separated arm ids
                         track-a: t3code-lexical,t3code-hybrid,legacy-memory-md,bm25-fts5,dense-rag-e5,openclaw-style
                         track-b: mem0-local,graphiti-relate,cognee-local,letta-local,langmem-local
                         all:     track-a + track-b + hindsight-local
  --probe-only           Inspect host capabilities and emit env_probe.json
  --skip-models          Skip pre-downloading ONNX embedding models (multilingual-e5-small)
  --dry-run              Print planned actions without installing anything
  -h, --help             Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --bench-home) BENCH_HOME="$2"; shift 2 ;;
    --t3-repo) T3_REPO="$2"; shift 2 ;;
    --arms) TRACK_SPEC="$2"; shift 2 ;;
    --probe-only) PROBE_ONLY=1; shift ;;
    --skip-models) SKIP_MODELS=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "[memory-setup] Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

if [[ -z "$T3_REPO" ]] && [[ -f "./apps/server/src/assistant/BotMemoryService.ts" ]]; then
  T3_REPO="$(pwd)"
fi

log() { printf '[memory-setup] %s\n' "$*" >&2; }
warn() { printf '[memory-setup][WARN] %s\n' "$*" >&2; }
run_cmd() {
  if [[ "$DRY_RUN" -eq 1 ]]; then
    printf '[dry-run] %s\n' "$*" >&2
    return 0
  fi
  "$@"
}

if [[ "$DRY_RUN" -eq 0 ]]; then
  mkdir -p "$BENCH_HOME"/{bin,venvs,models,t3-state,logs,results,tmp}
fi

OS_NAME="$(uname -s | tr '[:upper:]' '[:lower:]')"
ARCH_RAW="$(uname -m)"
NODE_VER="$(node -v 2>/dev/null || echo none)"
PY_VER="$(python3 -c 'import sys; print(f"{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}")' 2>/dev/null || echo none)"
SQLITE_FTS5="$(python3 -c 'import sqlite3; c=sqlite3.connect(":memory:"); c.execute("CREATE VIRTUAL TABLE t USING fts5(x)"); print("true")' 2>/dev/null || echo false)"
UV_VER="$(uv --version 2>/dev/null || echo none)"
FREE_MB="$(df -Pm "${BENCH_HOME}" 2>/dev/null | awk 'NR==2{print $4}' || df -Pm "${HOME}" 2>/dev/null | awk 'NR==2{print $4}' || echo 0)"
CPU_CORES="$(nproc 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo 1)"
HAS_OPENAI_KEY=false; [[ -n "${OPENAI_API_KEY:-}" ]] && HAS_OPENAI_KEY=true
HAS_LLM_KEY=false; [[ -n "${LLM_API_KEY:-}" || -n "${OPENAI_API_KEY:-}" ]] && HAS_LLM_KEY=true
if [[ -z "${HF_ENDPOINT:-}" ]]; then
  if curl -fsSI --max-time 5 https://huggingface.co >/dev/null 2>&1; then
    HF_MIRROR="https://huggingface.co"
  else
    HF_MIRROR="https://hf-mirror.com"
    export HF_ENDPOINT="$HF_MIRROR"
  fi
else
  HF_MIRROR="$HF_ENDPOINT"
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
  "runtimes": {
    "node": "$(json_escape "${NODE_VER}")",
    "python3": "$(json_escape "${PY_VER}")",
    "sqlite3Fts5": ${SQLITE_FTS5},
    "uv": "$(json_escape "${UV_VER}")"
  },
  "credentials": {
    "hasOpenAiApiKey": ${HAS_OPENAI_KEY},
    "hasAnyLlmApiKey": ${HAS_LLM_KEY}
  },
  "network": {
    "hfEndpoint": "$(json_escape "${HF_MIRROR}")"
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
  log "Environment probe written to ${BENCH_HOME}/env_probe.json (os=${OS_NAME}/${ARCH_RAW}, node=${NODE_VER}, py=${PY_VER}, fts5=${SQLITE_FTS5}, llmKey=${HAS_LLM_KEY}, freeMB=${FREE_MB})"
else
  log "[dry-run] Would write environment probe to ${BENCH_HOME}/env_probe.json"
fi

if [[ "$PROBE_ONLY" -eq 1 ]]; then
  printf '%s\n' "$PROBE_JSON"
  exit 0
fi

case "$TRACK_SPEC" in
  track-a)
    ARMS_LIST="t3code-lexical,t3code-hybrid,legacy-memory-md,bm25-fts5,dense-rag-e5,openclaw-style"
    ;;
  track-b)
    ARMS_LIST="mem0-local,graphiti-relate,cognee-local,letta-local,langmem-local"
    ;;
  all)
    ARMS_LIST="t3code-lexical,t3code-hybrid,legacy-memory-md,bm25-fts5,dense-rag-e5,openclaw-style,mem0-local,graphiti-relate,cognee-local,letta-local,langmem-local,hindsight-local"
    ;;
  *)
    ARMS_LIST="$TRACK_SPEC"
    ;;
esac

has_arm() {
  [[ ",${ARMS_LIST}," == *",$1,"* ]]
}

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

VP_HOME="${BENCH_HOME}/vite-plus"
export VP_HOME
T3_STATE_DIR="${BENCH_HOME}/t3-state"

# ---------------------------------------------------------------------------
# Step 1: T3 Code Bot Memory prerequisites (Node 26 via ./vp + optional local ONNX runtime)
# ---------------------------------------------------------------------------
if has_arm "t3code-lexical" || has_arm "t3code-hybrid"; then
  if [[ -z "$T3_REPO" ]] || [[ ! -f "${T3_REPO}/apps/server/src/assistant/BotMemoryService.ts" ]]; then
    echo "[memory-setup] T3 Code arm selected but --t3-repo is missing or invalid: '${T3_REPO}'" >&2
    exit 11
  fi
  if [[ ! -d "${T3_REPO}/node_modules" ]]; then
    log "Installing T3 Code workspace dependencies via ./vp i (VP_HOME=${VP_HOME})..."
    run_cmd bash -c 'cd -- "$1" && VP_HOME="$2" ./vp i' _ "$T3_REPO" "$VP_HOME"
  fi
fi

if has_arm "t3code-hybrid"; then
  RUNTIME_DIR="${T3_STATE_DIR}/bot/embedding-runtime"
  if [[ ! -f "${RUNTIME_DIR}/node_modules/@huggingface/transformers/dist/transformers.node.mjs" ]]; then
    log "Pre-installing @huggingface/transformers into isolated T3 state dir (${RUNTIME_DIR})..."
    run_cmd mkdir -p "$RUNTIME_DIR"
    run_cmd npm install --no-audit --no-fund --prefix "$RUNTIME_DIR" @huggingface/transformers
  fi
fi

# ---------------------------------------------------------------------------
# Step 2: Isolated uv virtualenvs per Python framework (zero dependency clashes)
# ---------------------------------------------------------------------------
install_py_venv() {
  local venv_name="$1"; shift
  local py_ver="$1"; shift
  local venv_dir="${BENCH_HOME}/venvs/${venv_name}"
  ensure_uv
  log "Setting up isolated Python ${py_ver} venv '${venv_name}' at ${venv_dir}: $*"
  run_cmd "$UV_BIN" venv --python "$py_ver" "$venv_dir"
  run_cmd "$UV_BIN" pip install --python "${venv_dir}/bin/python" "$@"
}

if has_arm "dense-rag-e5" || has_arm "openclaw-style"; then
  install_py_venv "dense-rag" "3.12" "fastembed" "numpy"
  if [[ "$SKIP_MODELS" -eq 0 ]] && [[ "$DRY_RUN" -eq 0 ]]; then
    log "Pre-warming intfloat/multilingual-e5-small cache into ${BENCH_HOME}/models/fastembed..."
    FASTEMBED_CACHE_PATH="${BENCH_HOME}/models/fastembed" HF_ENDPOINT="${HF_MIRROR}" \
      "${BENCH_HOME}/venvs/dense-rag/bin/python" -c '
from fastembed import TextEmbedding
from fastembed.common.model_description import ModelSource, PoolingType
try:
    m = TextEmbedding("intfloat/multilingual-e5-small")
except ValueError:
    TextEmbedding.add_custom_model(model="intfloat/multilingual-e5-small", pooling=PoolingType.MEAN, normalization=True, sources=ModelSource(hf="intfloat/multilingual-e5-small"), dim=384, model_file="onnx/model.onnx")
    m = TextEmbedding("intfloat/multilingual-e5-small")
print("warmup dim=", len(next(iter(m.embed(["query: warmup"])))))
' || warn "FastEmbed model warmup failed (check network/HF_ENDPOINT)."
  fi
fi

has_arm "mem0-local" && install_py_venv "mem0" "3.12" "mem0ai" "lancedb" "pyarrow==20.0.0"
has_arm "graphiti-relate" && install_py_venv "graphiti" "3.12" "graphiti-core[relate]"
has_arm "cognee-local" && install_py_venv "cognee" "3.12" "cognee" "pyarrow==20.0.0"
has_arm "letta-local" && install_py_venv "letta" "3.12" "letta"
has_arm "langmem-local" && install_py_venv "langmem" "3.12" "langmem" "langgraph" "orjson"
has_arm "hindsight-local" && install_py_venv "hindsight" "3.12" "hindsight-all"

# ---------------------------------------------------------------------------
# Step 3: Emit reusable env.sh and install-ledger.json
# ---------------------------------------------------------------------------
BENCH_PY_CANDIDATE="${BENCH_HOME}/venvs/dense-rag/bin/python"
if [[ ! -x "$BENCH_PY_CANDIDATE" ]]; then
  for alt_py in "${BENCH_HOME}"/venvs/*/bin/python; do
    if [[ -x "$alt_py" ]]; then
      BENCH_PY_CANDIDATE="$alt_py"
      break
    fi
  done
fi
if [[ ! -x "$BENCH_PY_CANDIDATE" ]]; then
  BENCH_PY_CANDIDATE="$(command -v python3 || echo python3)"
fi

if [[ "$DRY_RUN" -eq 0 ]]; then
  {
    printf '%s\n' '# Auto-generated by memory/setup.sh. Source before running run_benchmark.py.'
    printf 'export BENCH_HOME=%q\n' "$BENCH_HOME"
    printf 'export T3_REPO=%q\n' "$T3_REPO"
    printf 'export T3_BENCH_MEMORY_STATE_DIR=%q\n' "$T3_STATE_DIR"
    printf 'export VP_HOME=%q\n' "$VP_HOME"
    printf 'export FASTEMBED_CACHE_PATH=%q\n' "${BENCH_HOME}/models/fastembed"
    printf 'export HF_HOME=%q\n' "${BENCH_HOME}/models/huggingface"
    printf 'export HF_ENDPOINT=%q\n' "$HF_MIRROR"
    printf 'export BENCH_PYTHON=%q\n' "$BENCH_PY_CANDIDATE"
    printf 'export OPENBLAS_NUM_THREADS="1"\n'
    printf 'export OMP_NUM_THREADS="1"\n'
    printf 'export PATH=%q:"${PATH}"\n' "${BENCH_HOME}/bin"
  } > "${BENCH_HOME}/env.sh"

  cat > "${BENCH_HOME}/install-ledger.json" <<EOF
{
  "schemaVersion": "1.0.0",
  "suite": "agent-memory",
  "createdAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "benchHome": "$(json_escape "${BENCH_HOME}")",
  "t3Repo": "$(json_escape "${T3_REPO}")",
  "t3IsolatedStateDir": "$(json_escape "${T3_STATE_DIR}")",
  "requestedArms": "$(json_escape "${ARMS_LIST}")"
}
EOF
else
  log "[dry-run] Would write ${BENCH_HOME}/env.sh and ${BENCH_HOME}/install-ledger.json"
fi

log "Setup complete. Source environment with: source '${BENCH_HOME}/env.sh'"
log "Next: \"\$BENCH_PYTHON\" '${SCRIPT_DIR}/run_benchmark.py' --arms '${ARMS_LIST}' --t3-repo '${T3_REPO}' --out '${BENCH_HOME}/results/latest'"
