#!/usr/bin/env python3
"""
Unified Python Memory Benchmark Worker.

Runs inside an arm-specific isolated virtualenv (or system python3 for stdlib arms)
and evaluates a single memory framework against cloudide_bench_corpus.json, outputting
the exact same JSON schema as adapters/t3_bot_memory_adapter.mjs.

Supported Track A arms ($0 write-time LLM):
  - legacy-memory-md  (flat 4KB MEMORY.md hard truncation)
  - bm25-fts5         (plain SQLite FTS5 BM25)
  - dense-rag-e5      (fastembed intfloat/multilingual-e5-small cosine top-5)
  - openclaw-style    (Markdown + SQLite FTS5 + 0.7v/0.3t hybrid + 30-day decay)

Supported Track B arms (LLM/graph frameworks, isolated uv venvs):
  - mem0-local        (mem0ai + embedded LanceDB/Qdrant)
  - graphiti-relate   (graphiti-core[relate], zero-Docker RelateDriver)
  - cognee-local      (cognee local SQLite + LanceDB + Ladybug)
  - letta-local       (letta local client)
  - langmem-local     (langmem + langgraph InMemoryStore)
  - hindsight-local   (hindsight-all embedded PG + pgvector)
"""

import argparse
import asyncio
import json
import math
import os

# Prevent OpenBLAS 64-thread pool contention with ONNX Runtime on high-vCPU CloudIDE hosts.
os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")
os.environ.setdefault("OMP_NUM_THREADS", "1")
os.environ.setdefault("MKL_NUM_THREADS", "1")
import re
import sqlite3
import sys
import tempfile
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple


def percentile(values: List[float], p: float) -> float:
    if not values:
        return 0.0
    s = sorted(values)
    idx = min(len(s) - 1, max(0, math.ceil((p / 100.0) * len(s)) - 1))
    return round(s[idx], 2)


def tokenize_fts_query(query: str) -> str:
    tokens = re.findall(r"[A-Za-z0-9_]+|[\u4e00-\u9fff]{2,}", query)
    if not tokens:
        tokens = [w for w in re.split(r"\s+", query.strip()) if w]
    if not tokens:
        return '""'
    escaped = ['"' + t.replace('"', '""') + '"' for t in tokens[:16]]
    return " OR ".join(escaped)


def map_texts_to_keys(
    returned_texts: List[str], seeds: List[Dict[str, Any]]
) -> List[str]:
    """Best-effort mapping for frameworks that transform/extract text back to seed keys."""
    matched: List[str] = []
    seen = set()
    for text in returned_texts:
        low = text.lower()
        best_key = None
        best_overlap = 0
        for s in seeds:
            if s["key"] in low:
                best_key = s["key"]
                break
            summary = s["summary"]
            if summary[:24].lower() in low:
                best_key = s["key"]
                break
            # Token overlap fallback for LLM-rewritten atomic facts
            s_toks = set(re.findall(r"[A-Za-z0-9_]{2,}|[\u4e00-\u9fff]{2}", summary.lower()))
            t_toks = set(re.findall(r"[A-Za-z0-9_]{2,}|[\u4e00-\u9fff]{2}", low))
            ov = len(s_toks & t_toks)
            if ov > best_overlap and ov >= 2:
                best_overlap = ov
                best_key = s["key"]
        if best_key and best_key not in seen:
            seen.add(best_key)
            matched.append(best_key)
    return matched


def run_legacy_memory_md(corpus: Dict[str, Any], scale_noise: int) -> Dict[str, Any]:
    t0 = time.perf_counter()
    lines = [(s["key"], f"- {s['summary']}") for s in corpus["seeds"]]
    for i in range(scale_noise):
        lines.append((f"scale_noise_{i}", f"- scale-noise-{i}: heartbeat nominal {i}"))
    full_content = "\n".join(text for _, text in lines)
    visible = full_content[:4096]
    visible_keys = [k for k, text in lines if text in visible]
    ingest_ms = round((time.perf_counter() - t0) * 1000.0, 2)

    case_rows = []
    latencies = []
    for tc in corpus["cases"]:
        q0 = time.perf_counter()
        lat = (time.perf_counter() - q0) * 1000.0
        latencies.append(lat)
        case_rows.append(
            {
                "id": tc["id"],
                "category": tc["category"],
                "returnedKeys": visible_keys,
                "injectedChars": len(visible),
                "latencyMs": round(lat, 2),
            }
        )

    probes = corpus.get("secretRedactionProbes", [])
    conflicts = corpus.get("conflictGuardProbes", [])
    return {
        "armId": "legacy-memory-md",
        "status": "passed",
        "track": "track_a_zero_write_llm",
        "writeLlmCalls": 0,
        "writeLlmCostUsd": 0.0,
        "ingestMs": ingest_ms,
        "scaleNoiseRows": scale_noise,
        "queryLatencyP50Ms": percentile(latencies, 50),
        "queryLatencyP95Ms": percentile(latencies, 95),
        "caseRows": case_rows,
        "governance": {
            "secretRedactionPassed": 0,
            "secretRedactionTotal": len(probes),
            "conflictGuardPassed": 0,
            "conflictGuardTotal": len(conflicts),
        },
    }


def run_bm25_fts5(corpus: Dict[str, Any], scale_noise: int) -> Dict[str, Any]:
    t0 = time.perf_counter()
    conn = sqlite3.connect(":memory:")
    conn.execute("CREATE VIRTUAL TABLE mem_fts USING fts5(key UNINDEXED, summary, detail)")
    rows = [(s["key"], s["summary"], s.get("detail", "")) for s in corpus["seeds"]]
    for i in range(scale_noise):
        rows.append(
            (
                f"scale_noise_{i}",
                f"scale-noise-{i}: periodic deployment telemetry checkpoint heartbeat nominal bucket {i % 97}",
                "",
            )
        )
    conn.executemany("INSERT INTO mem_fts(key, summary, detail) VALUES (?, ?, ?)", rows)
    conn.commit()
    ingest_ms = round((time.perf_counter() - t0) * 1000.0, 2)

    case_rows = []
    latencies = []
    for tc in corpus["cases"]:
        q0 = time.perf_counter()
        fts_q = tokenize_fts_query(tc["query"])
        try:
            cur = conn.execute(
                "SELECT key, summary, bm25(mem_fts) AS rank FROM mem_fts WHERE mem_fts MATCH ? ORDER BY rank LIMIT 5",
                (fts_q,),
            )
            hits = cur.fetchall()
        except sqlite3.OperationalError:
            hits = []
        lat = (time.perf_counter() - q0) * 1000.0
        latencies.append(lat)
        returned_keys = [h[0] for h in hits if not h[0].startswith("scale_noise_")]
        injected_chars = sum(len(h[1]) + 32 for h in hits)
        case_rows.append(
            {
                "id": tc["id"],
                "category": tc["category"],
                "returnedKeys": returned_keys,
                "injectedChars": injected_chars,
                "latencyMs": round(lat, 2),
            }
        )

    conn.close()
    probes = corpus.get("secretRedactionProbes", [])
    conflicts = corpus.get("conflictGuardProbes", [])
    return {
        "armId": "bm25-fts5",
        "status": "passed",
        "track": "track_a_zero_write_llm",
        "writeLlmCalls": 0,
        "writeLlmCostUsd": 0.0,
        "ingestMs": ingest_ms,
        "scaleNoiseRows": scale_noise,
        "queryLatencyP50Ms": percentile(latencies, 50),
        "queryLatencyP95Ms": percentile(latencies, 95),
        "caseRows": case_rows,
        "governance": {
            "secretRedactionPassed": 0,
            "secretRedactionTotal": len(probes),
            "conflictGuardPassed": 0,
            "conflictGuardTotal": len(conflicts),
        },
    }


def _load_dense_embedder():
    try:
        from fastembed import TextEmbedding  # type: ignore

        model_name = "intfloat/multilingual-e5-small"
        cache_dir = os.environ.get("FASTEMBED_CACHE_PATH")
        try:
            model = TextEmbedding(model_name=model_name, cache_dir=cache_dir)
        except ValueError:
            # fastembed >=0.10 removed intfloat/multilingual-e5-small from default list;
            # register it explicitly as a custom ONNX model so local cached weights load cleanly.
            from fastembed.common.model_description import ModelSource, PoolingType  # type: ignore

            try:
                TextEmbedding.add_custom_model(
                    model=model_name,
                    pooling=PoolingType.MEAN,
                    normalization=True,
                    sources=ModelSource(hf=model_name),
                    dim=384,
                    model_file="onnx/model.onnx",
                )
            except ValueError:
                pass
            model = TextEmbedding(model_name=model_name, cache_dir=cache_dir)

        def embed_passages(texts: List[str]):
            return list(model.embed([f"passage: {t}" for t in texts]))

        def embed_query(text: str):
            return next(iter(model.embed([f"query: {text}"])))

        return embed_passages, embed_query, "fastembed:intfloat/multilingual-e5-small"
    except Exception:
        return None, None, None


def run_dense_or_openclaw(
    arm_id: str, corpus: Dict[str, Any], scale_noise: int
) -> Dict[str, Any]:
    embed_passages, embed_query, model_label = _load_dense_embedder()
    if arm_id == "dense-rag-e5" and embed_passages is None:
        return {
            "armId": arm_id,
            "status": "skipped",
            "reason": "fastembed not installed in isolated venv (run setup.sh --arms dense-rag-e5)",
        }

    import math as _math

    t0 = time.perf_counter()
    docs = list(corpus["seeds"])
    for i in range(scale_noise):
        docs.append(
            {
                "key": f"scale_noise_{i}",
                "summary": f"scale-noise-{i}: periodic deployment telemetry checkpoint heartbeat nominal bucket {i % 97}",
                "detail": "",
                "ageDays": 15,
            }
        )

    texts = [f"{d['summary']} {d.get('detail', '')}".strip() for d in docs]
    vecs = embed_passages(texts) if embed_passages is not None else None

    # OpenClaw-style also writes Markdown files + SQLite FTS5 index
    conn = None
    tmp_md_dir = None
    if arm_id == "openclaw-style":
        tmp_md_dir = tempfile.TemporaryDirectory(prefix="openclaw-md-")
        md_path = Path(tmp_md_dir.name) / "MEMORY.md"
        md_path.write_text("\n".join(f"- [{d['key']}] {d['summary']}" for d in docs), encoding="utf-8")
        conn = sqlite3.connect(":memory:")
        conn.execute("CREATE VIRTUAL TABLE mem_fts USING fts5(key UNINDEXED, summary)")
        conn.executemany(
            "INSERT INTO mem_fts(key, summary) VALUES (?, ?)",
            [(d["key"], d["summary"]) for d in docs],
        )
        conn.commit()

    ingest_ms = round((time.perf_counter() - t0) * 1000.0, 2)

    def cosine(a, b) -> float:
        dot = sum(float(x) * float(y) for x, y in zip(a, b))
        na = _math.sqrt(sum(float(x) * float(x) for x in a)) or 1.0
        nb = _math.sqrt(sum(float(y) * float(y) for y in b)) or 1.0
        return dot / (na * nb)

    case_rows = []
    latencies = []
    for tc in corpus["cases"]:
        q0 = time.perf_counter()
        q_vec = embed_query(tc["query"]) if embed_query is not None else None

        fts_scores: Dict[str, float] = {}
        if conn is not None:
            try:
                cur = conn.execute(
                    "SELECT key, bm25(mem_fts) FROM mem_fts WHERE mem_fts MATCH ? ORDER BY bm25(mem_fts) LIMIT 25",
                    (tokenize_fts_query(tc["query"]),),
                )
                for rank_i, (k, _score) in enumerate(cur.fetchall()):
                    fts_scores[k] = 1.0 / (1.0 + rank_i)
            except sqlite3.OperationalError:
                pass

        scored: List[Tuple[float, Dict[str, Any]]] = []
        for idx, d in enumerate(docs):
            v_score = cosine(q_vec, vecs[idx]) if (q_vec is not None and vecs is not None) else 0.0
            if arm_id == "dense-rag-e5":
                final = v_score
            else:
                # OpenClaw-style: 0.7 vector + 0.3 text with unconditional 30-day half-life decay
                t_score = fts_scores.get(d["key"], 0.0)
                base = (0.7 * v_score + 0.3 * t_score) if vecs is not None else t_score
                age = float(d.get("ageDays", 0))
                decay = 0.5 ** (age / 30.0)
                final = base * decay
                if final < 0.35 and vecs is not None:
                    continue
                if final <= 0.0:
                    continue
            scored.append((final, d))

        scored.sort(key=lambda pair: pair[0], reverse=True)
        top5 = [d for _, d in scored[:5]]
        lat = (time.perf_counter() - q0) * 1000.0
        latencies.append(lat)

        case_rows.append(
            {
                "id": tc["id"],
                "category": tc["category"],
                "returnedKeys": [d["key"] for d in top5 if not d["key"].startswith("scale_noise_")],
                "injectedChars": sum(len(d["summary"]) + 32 for d in top5),
                "latencyMs": round(lat, 2),
            }
        )

    if conn is not None:
        conn.close()
    if tmp_md_dir is not None:
        tmp_md_dir.cleanup()

    probes = corpus.get("secretRedactionProbes", [])
    conflicts = corpus.get("conflictGuardProbes", [])
    return {
        "armId": arm_id,
        "status": "passed",
        "track": "track_a_zero_write_llm",
        "embeddingModel": model_label or "lexical-fallback",
        "writeLlmCalls": 0,
        "writeLlmCostUsd": 0.0,
        "ingestMs": ingest_ms,
        "scaleNoiseRows": scale_noise,
        "queryLatencyP50Ms": percentile(latencies, 50),
        "queryLatencyP95Ms": percentile(latencies, 95),
        "caseRows": case_rows,
        "governance": {
            "secretRedactionPassed": 0,
            "secretRedactionTotal": len(probes),
            "conflictGuardPassed": 0,
            "conflictGuardTotal": len(conflicts),
        },
    }


def run_mem0_local(corpus: Dict[str, Any], state_dir: str) -> Dict[str, Any]:
    if not os.environ.get("OPENAI_API_KEY"):
        return {
            "armId": "mem0-local",
            "status": "skipped",
            "track": "track_b_llm_frameworks",
            "reason": "Missing OPENAI_API_KEY (or OpenAI-compatible endpoint) for Mem0 write-time fact extraction.",
        }
    from mem0 import Memory  # type: ignore

    t0 = time.perf_counter()
    db_path = str(Path(state_dir) / "mem0_lancedb")
    config = {
        "vector_store": {"provider": "lancedb", "config": {"path": db_path}},
    }
    mem = Memory.from_config(config)
    user_id = "cloudide_bench_user"
    write_calls = 0
    for s in corpus["seeds"]:
        if s["key"].startswith("noise_ep_"):
            continue
        scope_tag = f"[{s['scopeKind']}:{s['scopeKey']}] [{s['key']}]"
        mem.add(f"{scope_tag} {s['summary']}", user_id=user_id, metadata={"key": s["key"], "scopeKey": s["scopeKey"]})
        write_calls += 1
    ingest_ms = round((time.perf_counter() - t0) * 1000.0, 2)

    case_rows = []
    latencies = []
    for tc in corpus["cases"]:
        q0 = time.perf_counter()
        raw = mem.search(tc["query"], user_id=user_id, limit=5)
        lat = (time.perf_counter() - q0) * 1000.0
        latencies.append(lat)
        items = raw.get("results", raw) if isinstance(raw, dict) else (raw or [])
        texts = [str(it.get("memory", it)) if isinstance(it, dict) else str(it) for it in items]
        keys = map_texts_to_keys(texts, corpus["seeds"])
        case_rows.append(
            {
                "id": tc["id"],
                "category": tc["category"],
                "returnedKeys": keys[:5],
                "injectedChars": sum(len(t) + 32 for t in texts[:5]),
                "latencyMs": round(lat, 2),
            }
        )

    probes = corpus.get("secretRedactionProbes", [])
    conflicts = corpus.get("conflictGuardProbes", [])
    return {
        "armId": "mem0-local",
        "status": "passed",
        "track": "track_b_llm_frameworks",
        "writeLlmCalls": write_calls,
        "writeLlmCostUsd": None,
        "ingestMs": ingest_ms,
        "scaleNoiseRows": 0,
        "queryLatencyP50Ms": percentile(latencies, 50),
        "queryLatencyP95Ms": percentile(latencies, 95),
        "caseRows": case_rows,
        "governance": {
            "secretRedactionPassed": 0,
            "secretRedactionTotal": len(probes),
            "conflictGuardPassed": 0,
            "conflictGuardTotal": len(conflicts),
        },
    }


async def _run_graphiti_async(corpus: Dict[str, Any], state_dir: str) -> Dict[str, Any]:
    from datetime import datetime, timedelta, timezone
    from graphiti_core import Graphiti  # type: ignore
    from graphiti_core.driver.relate_driver import RelateDriver  # type: ignore

    t0 = time.perf_counter()
    driver = RelateDriver(str(Path(state_dir) / "graphiti.relate"))
    g = Graphiti(graph_driver=driver)
    await g.build_indices_and_constraints()

    now = datetime.now(timezone.utc)
    write_calls = 0
    for s in corpus["seeds"]:
        if s["key"].startswith("noise_ep_"):
            continue
        ref_time = now - timedelta(days=int(s.get("ageDays", 0)))
        await g.add_episode(
            name=s["key"],
            episode_body=f"[{s['scopeKind']}:{s['scopeKey']}] {s['summary']}",
            source_description="cloudide-bench",
            reference_time=ref_time,
        )
        write_calls += 1
    ingest_ms = round((time.perf_counter() - t0) * 1000.0, 2)

    case_rows = []
    latencies = []
    for tc in corpus["cases"]:
        q0 = time.perf_counter()
        edges = await g.search(tc["query"], num_results=5)
        lat = (time.perf_counter() - q0) * 1000.0
        latencies.append(lat)
        texts = [getattr(e, "fact", str(e)) for e in edges]
        keys = map_texts_to_keys(texts, corpus["seeds"])
        case_rows.append(
            {
                "id": tc["id"],
                "category": tc["category"],
                "returnedKeys": keys[:5],
                "injectedChars": sum(len(t) + 32 for t in texts[:5]),
                "latencyMs": round(lat, 2),
            }
        )

    await g.close()
    probes = corpus.get("secretRedactionProbes", [])
    conflicts = corpus.get("conflictGuardProbes", [])
    return {
        "armId": "graphiti-relate",
        "status": "passed",
        "track": "track_b_llm_frameworks",
        "writeLlmCalls": write_calls,
        "writeLlmCostUsd": None,
        "ingestMs": ingest_ms,
        "scaleNoiseRows": 0,
        "queryLatencyP50Ms": percentile(latencies, 50),
        "queryLatencyP95Ms": percentile(latencies, 95),
        "caseRows": case_rows,
        "governance": {
            "secretRedactionPassed": 0,
            "secretRedactionTotal": len(probes),
            "conflictGuardPassed": 0,
            "conflictGuardTotal": len(conflicts),
        },
    }


async def _run_cognee_async(corpus: Dict[str, Any], state_dir: str) -> Dict[str, Any]:
    import cognee  # type: ignore

    os.environ.setdefault("DATA_ROOT_DIRECTORY", str(Path(state_dir) / "cognee_data"))
    os.environ.setdefault("SYSTEM_ROOT_DIRECTORY", str(Path(state_dir) / "cognee_sys"))

    t0 = time.perf_counter()
    await cognee.prune.prune_data()
    await cognee.prune.prune_system(metadata=True)
    docs = [
        f"[{s['key']}] [{s['scopeKind']}:{s['scopeKey']}] {s['summary']}"
        for s in corpus["seeds"]
        if not s["key"].startswith("noise_ep_")
    ]
    await cognee.add("\n".join(docs))
    await cognee.cognify()
    ingest_ms = round((time.perf_counter() - t0) * 1000.0, 2)

    case_rows = []
    latencies = []
    for tc in corpus["cases"]:
        q0 = time.perf_counter()
        res = await cognee.search(tc["query"])
        lat = (time.perf_counter() - q0) * 1000.0
        latencies.append(lat)
        texts = [str(r) for r in (res if isinstance(res, list) else [res])]
        keys = map_texts_to_keys(texts, corpus["seeds"])
        case_rows.append(
            {
                "id": tc["id"],
                "category": tc["category"],
                "returnedKeys": keys[:5],
                "injectedChars": sum(len(t) + 32 for t in texts[:5]),
                "latencyMs": round(lat, 2),
            }
        )

    probes = corpus.get("secretRedactionProbes", [])
    conflicts = corpus.get("conflictGuardProbes", [])
    return {
        "armId": "cognee-local",
        "status": "passed",
        "track": "track_b_llm_frameworks",
        "writeLlmCalls": len(docs),
        "writeLlmCostUsd": None,
        "ingestMs": ingest_ms,
        "scaleNoiseRows": 0,
        "queryLatencyP50Ms": percentile(latencies, 50),
        "queryLatencyP95Ms": percentile(latencies, 95),
        "caseRows": case_rows,
        "governance": {
            "secretRedactionPassed": 0,
            "secretRedactionTotal": len(probes),
            "conflictGuardPassed": 0,
            "conflictGuardTotal": len(conflicts),
        },
    }


def run_track_b_arm(arm_id: str, corpus: Dict[str, Any], state_dir: str) -> Dict[str, Any]:
    if not (os.environ.get("OPENAI_API_KEY") or os.environ.get("LLM_API_KEY")):
        return {
            "armId": arm_id,
            "status": "skipped",
            "track": "track_b_llm_frameworks",
            "reason": "Missing OPENAI_API_KEY or LLM_API_KEY; Track B framework skipped per fairness invariant.",
        }
    if arm_id == "mem0-local":
        return run_mem0_local(corpus, state_dir)
    if arm_id == "graphiti-relate":
        return asyncio.run(_run_graphiti_async(corpus, state_dir))
    if arm_id == "cognee-local":
        return asyncio.run(_run_cognee_async(corpus, state_dir))
    return {
        "armId": arm_id,
        "status": "skipped",
        "track": "track_b_llm_frameworks",
        "reason": f"Adapter '{arm_id}' requires framework-specific daemon/runtime configuration; see AGENT_BENCHMARK_SPEC.md.",
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--arm", required=True)
    parser.add_argument("--corpus", required=True)
    parser.add_argument("--state-dir", required=True)
    parser.add_argument("--scale-noise", type=int, default=0)
    args = parser.parse_args()

    corpus = json.loads(Path(args.corpus).read_text(encoding="utf-8"))
    Path(args.state_dir).mkdir(parents=True, exist_ok=True)

    if args.arm == "legacy-memory-md":
        out = run_legacy_memory_md(corpus, args.scale_noise)
    elif args.arm == "bm25-fts5":
        out = run_bm25_fts5(corpus, args.scale_noise)
    elif args.arm in ("dense-rag-e5", "openclaw-style"):
        out = run_dense_or_openclaw(args.arm, corpus, args.scale_noise)
    else:
        out = run_track_b_arm(args.arm, corpus, args.state_dir)

    sys.stdout.write(json.dumps(out, ensure_ascii=False) + "\n")


if __name__ == "__main__":
    main()
