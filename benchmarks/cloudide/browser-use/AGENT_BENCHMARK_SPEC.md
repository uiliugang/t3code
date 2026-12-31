---
schema_version: "1.0.0"
suite: "browser-use-cloudide-benchmark"
role: "agent-executable-runbook"
subject_under_test: "t3code (ServerBrowser + PreviewAutomationBroker + SnapshotPipeline)"
manifest: "./manifest.json"
setup_script: "./setup.sh"
runner_script: "./run_benchmark.mjs"
cleanup_script: "./cleanup.sh"
---

# Browser Use benchmark - Agent execution specification

An AI coding agent dropped onto a bare Linux CloudIDE executes this four-stage state machine to benchmark **T3 Code Browser Use** alongside mainstream open-source browser automation tools (`@playwright/mcp`, `@playwright/cli`, `vercel-labs/agent-browser`, `chrome-devtools-mcp`, `cdp-use`, `browser-use`, `PinchTab`, `Lightpanda`, optional `Stagehand` and `Midscene`) with zero manual guesswork and zero risk to live user state.

## 1. Hard invariants (do not violate)

1. **Never touch live user data**: Do not read-write, start a server against, or delete `~/.t3/userdata`. All benchmark binaries, caches, profiles, and results live strictly under `$BENCH_HOME` (default `~/.cache/t3-bench/browser-use`).
2. **Never kill by global pattern**: Do not run `pkill -f chromium` or `pkill -f node`. Only stop child PIDs spawned by the runner.
3. **Shared browser binary fairness**: All headless Chromium arms (`t3code`, `playwright-mcp`, `playwright-cli`, `agent-browser`, `chrome-devtools-mcp`, `cdp-use`, `browser-use`, `pinchtab`) must point to the exact same `chrome-headless-shell 159.0.8154.112` binary reported in `$BENCH_HOME/env.sh`. Only `stagehand` (requires `Extensions.loadUnpacked`) and `lightpanda` (Zig engine) use different engines, and reports must keep them annotated.
4. **Zero external network during measurement**: All Layer 1 (`M1-M6`) and Layer 2 (`T1-T6`) runs target `127.0.0.1` via T3 Code's `scripts/metrics/browser/fixtures.ts`.
5. **No fabricated metrics**: If an arm fails readiness or crashes on CloudIDE (for example Alpine musl libc or missing LLM key), record `status: "skipped"` or `status: "failed"` with the exact stderr error.

## 2. State machine for autonomous execution

```mermaid
flowchart TD
    S0["Stage 0: Probe Host (setup.sh --probe-only)"] --> S1{"Check env_probe.json"}
    S1 -->|"Linux + apt + sudo"| S2A["Stage 1A: setup.sh (apt syslibs + shared Chromium)"]
    S1 -->|"Linux + apt + no sudo"| S2B["Stage 1B: setup.sh --force-rootless-libs (.deb -> LD_LIBRARY_PATH)"]
    S1 -->|"Alpine musl"| S2C["Stage 1C: setup.sh --arms lightpanda (report Chromium gap)"]
    S1 -->|"macOS"| S2D["Stage 1D: setup.sh (mac native libs + shared Chromium)"]
    S2A --> S3["Stage 2: source $BENCH_HOME/env.sh & verify --list-arms"]
    S2B --> S3
    S2C --> S3
    S2D --> S3
    S3 --> S4["Stage 3: Layer 1 Deterministic Bench (M1-M6, rounds=3)"]
    S4 --> S5{"Layer 2 Agent E2E requested?"}
    S5 -->|Yes| S6["Stage 4: Export layer2_plan.json & execute T1-T6 per arm"]
    S5 -->|No| S7["Stage 5: Publish summary.md & results.json"]
    S6 --> S7
    S7 --> S8{"User requested cleanup?"}
    S8 -->|Yes| S9["Optional Stage 6: cleanup.sh --scope tools --apply"]
    S8 -->|No| Done["End (retain $BENCH_HOME/results)"]
```

## 3. Exact execution commands

### Stage 0: Probe the bare CloudIDE host

```bash
export BENCH_HOME="${HOME}/.cache/t3-bench/browser-use"
export T3_REPO="/absolute/path/to/t3code"
bash ./setup.sh --bench-home "$BENCH_HOME" --t3-repo "$T3_REPO" --probe-only
```

Read `$BENCH_HOME/env_probe.json` and branch strictly on its fields:

- If `hardware.diskFreeMB < 2500`: reduce `--arms` to `t3code,playwright-mcp,agent-browser,chrome-devtools-mcp`.
- If `packageManagers.apk == true` and `packageManagers.apt == false`: Chromium glibc binaries will not start natively; run `--arms lightpanda` and report the Alpine musl constraint.
- If `sandboxDisableRecommended == true`: `setup.sh` automatically writes `T3CODE_SERVER_BROWSER_SANDBOX=0` and `--no-sandbox` into `$BENCH_HOME/env.sh`.

### Stage 1: Install isolated dependencies

```bash
# Default core comparison (includes t3code + 6 mainstream headless competitors)
bash ./setup.sh --bench-home "$BENCH_HOME" --t3-repo "$T3_REPO" --arms core

# Full catalog (adds PinchTab, Lightpanda, Stagehand, Midscene)
# bash ./setup.sh --bench-home "$BENCH_HOME" --t3-repo "$T3_REPO" --arms all
```

Check exit code against `manifest.json -> exitCodes`:

- `0`: proceed to Stage 2.
- `11`: verify `--t3-repo` points to a checked-out `t3code` repository containing `apps/server/benchmarks/browserMetricsDriver.ts`.
- `12`: inspect `ldd "$T3_BENCH_CHROMIUM" | grep 'not found'`. Re-run with `--force-rootless-libs` if `sudo` failed partway, or switch to a Debian/Ubuntu base image.

### Stage 2: Load environment and verify arm readiness

```bash
source "${BENCH_HOME}/env.sh"
node ./run_benchmark.mjs --list-arms --arms core --t3-repo "$T3_REPO" --bench-home "$BENCH_HOME"
```

Confirm `"t3code"` has `"ready": true` before proceeding.

### Stage 3: Run Layer 1 deterministic micro-benchmarks (M1-M6)

```bash
source "${BENCH_HOME}/env.sh"
OUT_DIR="${BENCH_HOME}/results/run-$(date -u +%Y%m%dT%H%M%SZ)"
node ./run_benchmark.mjs \
  --mode layer1 \
  --arms core \
  --rounds 3 \
  --t3-repo "$T3_REPO" \
  --bench-home "$BENCH_HOME" \
  --out "$OUT_DIR"
```

Artifacts produced in `$OUT_DIR`:

- `results.json`: machine-readable per-round and median metrics for every arm.
- `summary.md`: Markdown comparison table ready for direct reporting.
- `t3code_raw.json`: full 28-metric T3 Code driver output (compatible with `vp run report:browser compare`).

### Stage 4 (optional): Layer 2 end-to-end Agent benchmark (T1-T6)

When evaluating real LLM driving efficiency (tool call count, cumulative returned tokens, error rate, and pass rate):

1. Export the ground-truth contract:
   ```bash
   node ./run_benchmark.mjs --mode layer2-plan --arms core --t3-repo "$T3_REPO" --out "$OUT_DIR"
   ```
2. Launch the local fixture server in a dedicated background process (capture its PID and stop it after completion):
   ```bash
   node "${T3_REPO}/scripts/metrics/browser/fixtures.ts" --port 43123
   ```
3. Run tasks `T1` through `T6` sequentially for each arm using the **same LLM model and thinking budget**:
   - **T1 (`/m5-workflow`)**: switch to `Deployment` tab, fill Release Name, Owner Email, select `production`, type a 192-char Change Summary, click Validate Request, wait for `Validated OK`, check confirmation checkbox, submit, verify `RECEIPT-PRODUCTION-...`.
   - **T2 (`/m3-table`)**: filter `Degraded`, switch View Mode to `20`, click `Apply`, click `Next Page`, extract the first 5 rows on Page 2.
   - **T3 (`/m2-iframes`)**: fill and submit `Auth Frame` inside `#auth-frame`, verify parent `#parent-state` updates via `postMessage`, click `Approve Update`, accept `window.confirm`, verify `CONFIRMED:...`.
   - **T4 (`/t4-spa-error`)**: click `Sync Orders`, diagnose HTTP `503` failure, report `errorCode=INVENTORY_LOCK_TIMEOUT` and `traceId=tr-9042`.
   - **T5 (`/m4-hidpi`)**: emulate `prefers-color-scheme: dark`, resize viewport to `390x844`, verify `#card-a`/`#card-b`/`#card-c` bounding boxes do not overlap, capture screenshot.
   - **T6 (`/t6-crud`)**: sign in (`admin` / `demo123`), create a resource, click `Rename`, verify `v2` suffix, click `Delete`, accept `window.confirm`, verify `No resources` empty state.
4. Record per task: `passed (bool)`, `toolCalls`, `toolErrors`, `toolExecMs`, `returnedTokens`, and `returnedBytes`.

### Stage 5 (optional): Clean up benchmark dependencies

Always preview first, then apply only if the user opted in:

```bash
# Preview what will be deleted (safe default)
bash ./cleanup.sh --bench-home "$BENCH_HOME" --scope tools

# Execute cleanup while preserving $BENCH_HOME/results
bash ./cleanup.sh --bench-home "$BENCH_HOME" --scope tools --apply

# Full teardown including results (and optionally apt packages added by setup.sh)
# bash ./cleanup.sh --bench-home "$BENCH_HOME" --scope all --purge-apt --apply
```

## 4. Failure recovery decision table

| Symptom                                                          | Root cause on CloudIDE                                         | Recovery action                                                                                        |
| :--------------------------------------------------------------- | :------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------- |
| `error while loading shared libraries: libnss3.so`               | Minimal container lacks Chromium libs                          | Re-run `setup.sh --force-rootless-libs`, then `source "$BENCH_HOME/env.sh"`                            |
| `Running as root without --no-sandbox` or `No usable sandbox`    | Container root UID or Ubuntu AppArmor userns lock              | Verify `T3CODE_SERVER_BROWSER_SANDBOX=0` and `--no-sandbox` are exported from `env.sh`                 |
| `storage.googleapis.com` download timeout                        | CloudIDE egress proxy or restricted network                    | Export `HTTPS_PROXY` before running `setup.sh`, or pre-mount Chromium and pass `--chromium <path>`     |
| `t3code` arm fails with `node:sqlite` or TypeScript syntax error | System Node older than `22.16` / `26.15.1`                     | Invoke via `VP_HOME="$BENCH_HOME/vite-plus" "$T3_REPO/vp" env exec -- node ...`                        |
| `M4` screenshot renders blank text                               | Missing `fontconfig` or `fonts-liberation`                     | Install fonts via `setup.sh` or set `FONTCONFIG_PATH` to extracted rootless fonts                      |
| `stagehand` fails with `Extensions.loadUnpacked` error           | Stagehand requires full Chrome for Testing, not headless shell | Keep `stagehand` in `optional-heavy` tier or install full Chrome via `npx playwright install chromium` |
