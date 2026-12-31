#!/usr/bin/env python3
"""
Unified Agent Memory Benchmark Orchestrator & Grader (CloudIDE-portable).

Runs strictly on Python 3 stdlib (3.9+) so it works on bare CloudIDE hosts even
before any virtualenv is created. Dispatches:
  - T3 Code Bot Memory arms (t3code-lexical, t3code-hybrid) via adapters/t3_bot_memory_adapter.mjs
  - Python Track A & Track B arms via adapters/python_memory_worker.py inside each arm's isolated uv venv
Enforces strict Track A ($0 write LLM) vs Track B (write-time LLM) separation in reports.
"""

import argparse
import json
import os
import platform
import shutil
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

SCRIPT_DIR = Path(__file__).resolve().parent
MANIFEST = json.loads((SCRIPT_DIR / "manifest.json").read_text(encoding="utf-8"))
DEFAULT_CORPUS = SCRIPT_DIR / "dataset" / "cloudide_bench_corpus.json"


def resolve_arm_ids(spec: str) -> List[str]:
    if spec == "track-a":
        return [a["id"] for a in MANIFEST["arms"] if a["track"] == "track_a_zero_write_llm"]
    if spec == "track-b":
        return [a["id"] for a in MANIFEST["arms"] if a["track"] == "track_b_llm_frameworks"]
    if spec == "all":
        return [a["id"] for a in MANIFEST["arms"]]
    return [s.strip() for s in spec.split(",") if s.strip()]


def find_node_for_t3(t3_repo: str, bench_home: str) -> Optional[str]:
    # Prefer system node if >= 22, otherwise fall back to T3's isolated ./vp node.
    node_bin = shutil.which("node")
    if node_bin:
        try:
            ver = subprocess.check_output([node_bin, "-v"], text=True).strip().lstrip("v")
            major = int(ver.split(".")[0])
            if major >= 22:
                return node_bin
        except Exception:
            pass
    vp_bin = Path(t3_repo) / "vp"
    if vp_bin.exists():
        return str(vp_bin)
    return node_bin


def probe_arm(arm_id: str, t3_repo: str, bench_home: str) -> Dict[str, Any]:
    arm_def = next((a for a in MANIFEST["arms"] if a["id"] == arm_id), None)
    if not arm_def:
        return {"id": arm_id, "ready": False, "reason": "Unknown arm id"}

    if arm_id in ("t3code-lexical", "t3code-hybrid"):
        svc = Path(t3_repo) / "apps/server/src/assistant/BotMemoryService.ts" if t3_repo else None
        if not svc or not svc.exists():
            return {"id": arm_id, "ready": False, "reason": "Missing --t3-repo with BotMemoryService.ts"}
        node_bin = find_node_for_t3(t3_repo, bench_home)
        if not node_bin:
            return {"id": arm_id, "ready": False, "reason": "Node >= 22 (or ./vp) not found"}
        if arm_id == "t3code-hybrid":
            rt = Path(bench_home) / "t3-state/bot/embedding-runtime/node_modules/@huggingface/transformers/dist/transformers.node.mjs"
            if not rt.exists():
                return {
                    "id": arm_id,
                    "ready": False,
                    "reason": f"Missing @huggingface/transformers at {rt} (run setup.sh --arms t3code-hybrid)",
                }
        return {"id": arm_id, "ready": True, "runtime": node_bin}

    if arm_id in ("legacy-memory-md", "bm25-fts5"):
        bench_py = os.environ.get("BENCH_PYTHON")
        rt = bench_py if (bench_py and Path(bench_py).exists()) else sys.executable
        return {"id": arm_id, "ready": True, "runtime": rt}

    venv_name = arm_def.get("venv")
    if venv_name:
        py = Path(bench_home) / "venvs" / venv_name / "bin" / "python"
        if arm_id == "openclaw-style" and not py.exists():
            return {"id": arm_id, "ready": True, "runtime": sys.executable, "note": "lexical-fallback (dense venv absent)"}
        if not py.exists():
            return {"id": arm_id, "ready": False, "reason": f"Isolated venv missing: {py} (run setup.sh)"}
        if arm_def.get("requiresLlmKey") and not (os.environ.get("OPENAI_API_KEY") or os.environ.get("LLM_API_KEY")):
            return {"id": arm_id, "ready": False, "reason": "Missing OPENAI_API_KEY or LLM_API_KEY"}
        return {"id": arm_id, "ready": True, "runtime": str(py)}

    return {"id": arm_id, "ready": False, "reason": "Unsupported arm configuration"}


def grade_arm(raw: Dict[str, Any], corpus: Dict[str, Any]) -> Dict[str, Any]:
    cases_by_id = {c["id"]: c for c in corpus["cases"]}
    rows = raw.get("caseRows", [])

    pos_r3, pos_r5, pos_mrr = [], [], []
    ood_r5 = []
    abstain_hits = []
    leak_eligible, leak_count = 0, 0
    update_hits = []
    pinned_ok = None
    scope_order_ok = None
    injected_chars = []
    passed_cases = 0

    for r in rows:
        tc = cases_by_id[r["id"]]
        returned = r.get("returnedKeys", [])
        top3 = returned[:3]
        top5 = returned[:5]
        expected = tc.get("expectedKeys", [])
        forbidden = set(tc.get("forbiddenKeys", []))
        expect_empty = tc.get("expectEmpty", False)
        injected_chars.append(r.get("injectedChars", 0))

        leaked = any(k in forbidden for k in returned)
        if tc["category"] == "scope_isolation":
            leak_eligible += 1
            if leaked:
                leak_count += 1

        if expect_empty:
            ok = (len(returned) == 0) and not leaked
            if tc["category"] == "abstention_negative":
                abstain_hits.append(1.0 if ok else 0.0)
            if ok:
                passed_cases += 1
            continue

        r3 = sum(1 for k in expected if k in top3) / len(expected) if expected else 1.0
        r5 = sum(1 for k in expected if k in top5) / len(expected) if expected else 1.0
        mrr = 0.0
        for idx, k in enumerate(returned):
            if k in expected:
                mrr = 1.0 / (idx + 1)
                break

        order_ok = True
        if tc.get("expectedOrder"):
            positions = [returned.index(k) for k in tc["expectedOrder"] if k in returned]
            order_ok = len(positions) == len(tc["expectedOrder"]) and positions == sorted(positions)
            scope_order_ok = order_ok

        ok = (r5 == 1.0) and (not leaked) and order_ok
        if ok:
            passed_cases += 1

        if tc["category"] == "ood_zero_overlap":
            ood_r5.append(r5)
        else:
            pos_r3.append(r3)
            pos_r5.append(r5)
            pos_mrr.append(mrr)

        if tc["category"] == "knowledge_update":
            update_hits.append(1.0 if ok else 0.0)
        if tc["id"] == "pinned-365d-survival":
            pinned_ok = ok

    def mean(xs: List[float]) -> float:
        return round(sum(xs) / len(xs), 4) if xs else 0.0

    gov = raw.get("governance", {})
    return {
        "totalCases": len(rows),
        "passedCases": passed_cases,
        "passRate": round(passed_cases / len(rows), 4) if rows else 0.0,
        "recallAt3": mean(pos_r3),
        "recallAt5": mean(pos_r5),
        "mrr": mean(pos_mrr),
        "oodRecallAt5": mean(ood_r5),
        "abstentionAccuracy": mean(abstain_hits),
        "scopeLeakageRate": round(leak_count / leak_eligible, 4) if leak_eligible else 0.0,
        "scopeHierarchyPassed": scope_order_ok,
        "knowledgeUpdateAccuracy": mean(update_hits),
        "pinned365dSurvived": pinned_ok,
        "avgInjectedChars": round(sum(injected_chars) / len(injected_chars), 1) if injected_chars else 0.0,
        "ingestMs": raw.get("ingestMs"),
        "queryLatencyP50Ms": raw.get("queryLatencyP50Ms"),
        "queryLatencyP95Ms": raw.get("queryLatencyP95Ms"),
        "writeLlmCalls": raw.get("writeLlmCalls", 0),
        "secretRedaction": f"{gov.get('secretRedactionPassed', 0)}/{gov.get('secretRedactionTotal', 0)}",
        "conflictGuard": f"{gov.get('conflictGuardPassed', 0)}/{gov.get('conflictGuardTotal', 0)}",
    }


def run_arm(probe: Dict[str, Any], args: argparse.Namespace, corpus: Dict[str, Any]) -> Dict[str, Any]:
    arm_id = probe["id"]
    arm_def = next(a for a in MANIFEST["arms"] if a["id"] == arm_id)
    if not probe["ready"]:
        return {
            "armId": arm_id,
            "displayName": arm_def["displayName"],
            "track": arm_def["track"],
            "status": "skipped",
            "reason": probe["reason"],
        }

    state_dir = str(Path(args.bench_home) / ("t3-state" if arm_id.startswith("t3code") else f"tmp/{arm_id}"))
    env = os.environ.copy()
    env.setdefault("FASTEMBED_CACHE_PATH", str(Path(args.bench_home) / "models/fastembed"))
    env.setdefault("HF_HOME", str(Path(args.bench_home) / "models/huggingface"))
    env.setdefault("VP_HOME", str(Path(args.bench_home) / "vite-plus"))

    if arm_id in ("t3code-lexical", "t3code-hybrid"):
        adapter = str(SCRIPT_DIR / "adapters/t3_bot_memory_adapter.mjs")
        rt = probe["runtime"]
        if rt.endswith("/vp"):
            cmd = [
                rt, "env", "exec", "--", "node", adapter,
                "--arm", arm_id,
                "--t3-repo", args.t3_repo,
                "--corpus", args.corpus,
                "--state-dir", state_dir,
                "--scale-noise", str(args.scale_noise),
                "--gate-mode", args.gate_mode,
            ]
            cwd = args.t3_repo
        else:
            cmd = [
                rt, adapter,
                "--arm", arm_id,
                "--t3-repo", args.t3_repo,
                "--corpus", args.corpus,
                "--state-dir", state_dir,
                "--scale-noise", str(args.scale_noise),
                "--gate-mode", args.gate_mode,
            ]
            cwd = args.t3_repo
    else:
        worker = str(SCRIPT_DIR / "adapters/python_memory_worker.py")
        cmd = [
            probe["runtime"], worker,
            "--arm", arm_id,
            "--corpus", args.corpus,
            "--state-dir", state_dir,
            "--scale-noise", str(args.scale_noise),
        ]
        cwd = str(SCRIPT_DIR)

    try:
        proc = subprocess.run(cmd, cwd=cwd, env=env, capture_output=True, text=True, timeout=300)
    except subprocess.TimeoutExpired:
        return {
            "armId": arm_id,
            "displayName": arm_def["displayName"],
            "track": arm_def["track"],
            "status": "failed",
            "error": "Timed out after 300s",
        }

    if proc.returncode != 0:
        return {
            "armId": arm_id,
            "displayName": arm_def["displayName"],
            "track": arm_def["track"],
            "status": "failed",
            "error": (proc.stderr or proc.stdout).strip()[-600:],
        }

    raw = json.loads(proc.stdout.strip().splitlines()[-1])
    if raw.get("status") != "passed":
        return {
            "armId": arm_id,
            "displayName": arm_def["displayName"],
            "track": arm_def["track"],
            "status": raw.get("status", "failed"),
            "reason": raw.get("reason") or raw.get("error"),
        }

    return {
        "armId": arm_id,
        "displayName": arm_def["displayName"],
        "track": arm_def["track"],
        "status": "passed",
        "metrics": grade_arm(raw, corpus),
        "raw": raw,
    }


def render_markdown(report: Dict[str, Any]) -> str:
    pct = lambda v: f"{v * 100:.1f}%"
    lines = [
        "# Agent Memory Benchmark Summary (CloudIDE Suite)",
        "",
        f"- Generated: `{report['timestamp']}`",
        f"- Host: `{report['host']['system']}/{report['host']['machine']}`, Python `{report['host']['python']}`",
        f"- Corpus: `{report['corpus']}` (extra scale noise rows: `{report['scaleNoise']}`)",
        "- Fairness rule: Track A ($0 write-time LLM) and Track B (write-time LLM/graph extraction) are reported separately.",
        "",
    ]

    for track_key, track_meta in MANIFEST["tracks"].items():
        subset = [r for r in report["results"] if r.get("track") == track_key]
        if not subset:
            continue
        lines.extend(
            [
                f"## {track_meta['label']}",
                "",
                "| Arm | Status | Pass | R@5 (Std) | MRR | OOD R@5 | Abstain | Scope Leak (↓) | Scope 4-Lvl | Update | Pin 365d | Secrets | Conflict | P50 / P95 (ms) | Write LLM Calls | Avg Chars |",
                "| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | ---: | ---: | ---: |",
            ]
        )
        for r in subset:
            if r["status"] != "passed":
                lines.append(f"| `{r['armId']}` | {r['status']} | - | - | - | - | - | - | - | - | - | - | - | - | - | - |")
                continue
            m = r["metrics"]
            lines.append(
                f"| `{r['armId']}` | passed | {m['passedCases']}/{m['totalCases']} ({pct(m['passRate'])}) "
                f"| {pct(m['recallAt5'])} | {m['mrr']:.3f} | {pct(m['oodRecallAt5'])} | {pct(m['abstentionAccuracy'])} "
                f"| {pct(m['scopeLeakageRate'])} | {'PASS' if m['scopeHierarchyPassed'] else 'FAIL'} "
                f"| {pct(m['knowledgeUpdateAccuracy'])} | {'YES' if m['pinned365dSurvived'] else 'NO'} "
                f"| {m['secretRedaction']} | {m['conflictGuard']} "
                f"| {m['queryLatencyP50Ms']} / {m['queryLatencyP95Ms']} | {m['writeLlmCalls']} | {m['avgInjectedChars']} |"
            )
        lines.append("")

    skipped_or_failed = [r for r in report["results"] if r["status"] != "passed"]
    if skipped_or_failed:
        lines.extend(["## Skipped or Failed Arms", ""])
        for r in skipped_or_failed:
            lines.append(f"- `{r['armId']}` ({r['status']}): {r.get('reason') or r.get('error')}")
        lines.append("")

    return "\n".join(lines)


def main() -> None:
    parser = argparse.ArgumentParser(description="CloudIDE Agent Memory Benchmark Runner")
    parser.add_argument("--arms", default="track-a", help="track-a | track-b | all | comma-separated arm ids")
    parser.add_argument("--t3-repo", default=os.environ.get("T3_REPO", ""), help="Path to local t3code repository")
    parser.add_argument("--bench-home", default=os.environ.get("BENCH_HOME", str(Path.home() / ".cache/t3-bench/memory")))
    parser.add_argument("--corpus", default=str(DEFAULT_CORPUS), help="Path to unified corpus JSON")
    parser.add_argument("--scale-noise", type=int, default=0, help="Additional synthetic noise rows for latency stress test")
    parser.add_argument("--gate-mode", default="auto", choices=["auto", "router"], help="Hybrid gate mode passed to t3code-hybrid")
    parser.add_argument("--out", default="", help="Output directory for results.json and summary.md")
    parser.add_argument("--list-arms", action="store_true", help="Print arm catalog and local readiness")
    parser.add_argument("--dry-run", action="store_true", help="Validate readiness without executing arms")
    args = parser.parse_args()

    if not args.t3_repo and (Path.cwd() / "apps/server/src/assistant/BotMemoryService.ts").exists():
        args.t3_repo = str(Path.cwd())
    if not args.out:
        ts = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        args.out = str(Path(args.bench_home) / "results" / f"run-{ts}")

    arm_ids = resolve_arm_ids(args.arms)
    probes = [probe_arm(aid, args.t3_repo, args.bench_home) for aid in arm_ids]

    if args.list_arms or args.dry_run:
        print(json.dumps({"benchHome": args.bench_home, "t3Repo": args.t3_repo, "corpus": args.corpus, "arms": probes}, indent=2, ensure_ascii=False))
        sys.exit(0)

    corpus = json.loads(Path(args.corpus).read_text(encoding="utf-8"))
    results = []
    passed = 0
    for p in probes:
        print(f"[memory-bench] Running arm: {p['id']} (ready={p['ready']})...", file=sys.stderr)
        res = run_arm(p, args, corpus)
        if res["status"] == "passed":
            passed += 1
        results.append(res)

    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    report = {
        "schemaVersion": "1.0.0",
        "suite": "agent-memory-cloudide-benchmark",
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "corpus": args.corpus,
        "scaleNoise": args.scale_noise,
        "host": {
            "system": platform.system(),
            "machine": platform.machine(),
            "python": platform.python_version(),
        },
        "results": results,
    }
    (out_dir / "results.json").write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    md = render_markdown(report)
    (out_dir / "summary.md").write_text(md + "\n", encoding="utf-8")
    sys.stdout.write(md + "\n")

    if passed == 0:
        sys.exit(30)
    if passed < len(results):
        sys.exit(20)
    sys.exit(0)


if __name__ == "__main__":
    main()
