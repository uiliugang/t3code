---
schema_version: "1.0.0"
suite: "agent-memory-cloudide-benchmark"
role: "agent-executable-runbook"
subject_under_test: "t3code Bot Memory (T3 Lexical mode=off & T3 Hybrid mode=local_onnx)"
manifest: "./manifest.json"
setup_script: "./setup.sh"
runner_script: "./run_benchmark.py"
cleanup_script: "./cleanup.sh"
---

# Agent Memory benchmark - Agent execution specification

An AI coding agent dropped onto a bare Linux CloudIDE executes this deterministic state machine to benchmark **T3 Code Bot Memory** (`t3code-lexical` and `t3code-hybrid`) head-to-head against mainstream memory baselines and frameworks (`BM25 / FTS5`, `Dense RAG`, `OpenClaw-style`, `Legacy 4KB MEMORY.md`, plus Track B frameworks `Mem0`, `Zep / Graphiti`, `Cognee`, `Letta`, `LangMem`, and optional `Hindsight`).

## 1. Hard invariants (do not violate)

1. **Strict cost-track separation**: Never merge Track A (`$0` write-time LLM extraction) and Track B (write-time LLM/graph extraction) into one unlabelled ranking table. Always report `writeLlmCalls`, `ingestMs`, and `queryLatencyP50Ms / P95` alongside accuracy and governance metrics.
2. **Never touch live user state**: `t3_bot_memory_adapter.mjs` runs exclusively against in-memory SQLite plus `$BENCH_HOME/t3-state` for isolated ONNX model caches. Never read-write or delete `~/.t3/userdata`.
3. **One isolated virtualenv per Python framework**: Do not install `mem0ai`, `graphiti-core`, `cognee`, `letta`, and `langmem` into one shared venv; they pin incompatible versions of `pydantic`, `openai`, and `numpy`. Always let `setup.sh` create `$BENCH_HOME/venvs/<arm>`.
4. **Zero-Docker embedded backends on CloudIDE**: Use `graphiti-core[relate]` (`RelateDriver`, not the deprecated Kuzu driver), `mem0ai` with local LanceDB path, and `cognee` with local SQLite + LanceDB + Ladybug so CloudIDE machines without a Docker daemon can run Track B natively.
5. **No fabricated results**: If `OPENAI_API_KEY` (or a local OpenAI-compatible base URL such as Ollama) is absent, skip Track B arms and preserve the explicit `skipped` reason in `results.json`.

## 2. State machine for autonomous execution

```mermaid
flowchart TD
    S0["Stage 0: Probe Host (setup.sh --probe-only)"] --> S1{"Check env_probe.json"}
    S1 -->|"No LLM API Key"| S2A["Stage 1A: setup.sh --arms track-a"]
    S1 -->|"Has LLM API Key / Ollama"| S2B["Stage 1B: setup.sh --arms all (or track-a + selected Track B)"]
    S2A --> S3["Stage 2: source $BENCH_HOME/env.sh & verify --list-arms"]
    S2B --> S3
    S3 --> S4["Stage 3: Run Unified Corpus (Track A / Track B)"]
    S4 --> S5["Stage 4: Run Scale Stress (--scale-noise 2000 or 10000)"]
    S5 --> S6["Stage 5: Run T3 Repo Offline Eval (evals/bot-memory)"]
    S6 --> S7{"User requested cleanup?"}
    S7 -->|Yes| S8["Optional Stage 6: cleanup.sh --scope venvs --apply"]
    S7 -->|No| Done["End (retain $BENCH_HOME/results)"]
```

## 3. Exact execution commands

### Stage 0: Probe the bare CloudIDE host

```bash
export BENCH_HOME="${HOME}/.cache/t3-bench/memory"
export T3_REPO="/absolute/path/to/t3code"
bash ./setup.sh --bench-home "$BENCH_HOME" --t3-repo "$T3_REPO" --probe-only
```

Inspect `$BENCH_HOME/env_probe.json`:

- If `credentials.hasAnyLlmApiKey == false`: run Track A only (`--arms track-a`).
- If HuggingFace is slow or blocked on CloudIDE: export `HF_ENDPOINT=https://hf-mirror.com` before running `setup.sh`.
- If `hardware.diskFreeMB < 3000`: pass `--arms t3code-lexical,legacy-memory-md,bm25-fts5,openclaw-style --skip-models` for a zero-download fast baseline.

### Stage 1: Install isolated dependencies

```bash
# Track A ($0 write LLM: T3 Lexical + T3 Hybrid + BM25 + Dense RAG + OpenClaw-style + Legacy 4KB)
bash ./setup.sh --bench-home "$BENCH_HOME" --t3-repo "$T3_REPO" --arms track-a

# Optional Track B (only when OPENAI_API_KEY or OpenAI-compatible Ollama endpoint is configured)
# bash ./setup.sh --bench-home "$BENCH_HOME" --t3-repo "$T3_REPO" --arms mem0-local,graphiti-relate,cognee-local
```

### Stage 2: Verify arm readiness

```bash
source "${BENCH_HOME}/env.sh"
"$BENCH_PYTHON" ./run_benchmark.py --list-arms --arms all --t3-repo "$T3_REPO" --bench-home "$BENCH_HOME"
```

Verify `t3code-lexical` (and `t3code-hybrid` if models were installed) report `"ready": true`.

### Stage 3: Execute unified corpus benchmark

```bash
source "${BENCH_HOME}/env.sh"
OUT_DIR="${BENCH_HOME}/results/run-$(date -u +%Y%m%dT%H%M%SZ)"
"$BENCH_PYTHON" ./run_benchmark.py \
  --arms track-a \
  --t3-repo "$T3_REPO" \
  --bench-home "$BENCH_HOME" \
  --out "$OUT_DIR"
```

Outputs in `$OUT_DIR`:

- `results.json`: per-arm raw query traces, latencies (P50 / P95), ingest timings, write LLM call counts, and governance probe breakdowns.
- `summary.md`: Track-separated comparison tables covering Recall@5, MRR, OOD Recall@5, Abstention, Scope Leakage, 4-Layer Scope Hierarchy (`env > repo > tag > global`), Knowledge Update, 365-day Pinned Survival, 12-rule Secret Redaction, and 5-pair Write Conflict Guard.

### Stage 4: Execute scale latency stress test

```bash
source "${BENCH_HOME}/env.sh"
"$BENCH_PYTHON" ./run_benchmark.py \
  --arms t3code-lexical,bm25-fts5,openclaw-style \
  --scale-noise 2000 \
  --t3-repo "$T3_REPO" \
  --bench-home "$BENCH_HOME" \
  --out "${OUT_DIR}-scale2k"
```

For full 10,000-row stress testing matching `docs/benchmarks/bot-memory-benchmark.md`, pass `--scale-noise 10000`.

### Stage 5: Run T3 Code's built-in repository offline eval (cross-check)

```bash
(cd "$T3_REPO/evals" && pnpm bot-memory --out "${OUT_DIR}/t3-repo-eval")
```

### Stage 6 (optional): Clean up benchmark dependencies

```bash
# Safe dry-run preview (default)
bash ./cleanup.sh --bench-home "$BENCH_HOME" --scope venvs

# Delete Python venvs and temp caches while preserving downloaded models & results
bash ./cleanup.sh --bench-home "$BENCH_HOME" --scope venvs --apply

# Full teardown including cached ONNX models and results
# bash ./cleanup.sh --bench-home "$BENCH_HOME" --scope all --apply
```

## 4. Failure recovery decision table

| Symptom                                                 | Root cause on CloudIDE                                | Recovery action                                                                                                              |
| :------------------------------------------------------ | :---------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------- |
| `T3 local_onnx embedding error` or HuggingFace timeout  | Restricted outbound access to `huggingface.co`        | Export `HF_ENDPOINT=https://hf-mirror.com` and re-run `setup.sh --arms t3code-hybrid`; or benchmark `t3code-lexical` offline |
| `t3code-lexical` fails with `SyntaxError` on TypeScript | System Node older than `22.16`                        | Run via `VP_HOME="$BENCH_HOME/vite-plus" "$T3_REPO/vp" env exec -- node ...` (auto-selected by `run_benchmark.py`)           |
| `graphiti-core` complains about missing Kuzu or Neo4j   | Installed legacy extra instead of embedded driver     | Ensure `setup.sh` installed `graphiti-core[relate]` and uses `RelateDriver`                                                  |
| `hindsight-all` OOM kill (exit 137)                     | Embedded PostgreSQL + pgvector exceeded container RAM | Skip `hindsight-local` on containers with < 4 GB RAM and document the OOM boundary                                           |
| Track B arms return `skipped`                           | No `OPENAI_API_KEY` / `LLM_API_KEY` in environment    | Expected behavior; either supply key / local Ollama `OPENAI_BASE_URL` or publish Track A results alone                       |
