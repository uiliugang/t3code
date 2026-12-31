# Cloud IDE 便携基准测试套件 (Browser Use 与 Agent Memory)

本目录提供面向无图形界面、默认缺失运行依赖的 Linux Cloud IDE 环境的完整隔离基准测试套件，覆盖 **T3 Code Fork (`uiliugang/t3code`)**、**T3 官方版 (`pingdotgg/t3code`)** 与主流开源 Browser Use、Agent Memory 竞品。

所有脚本严格将依赖、缓存、模型与输出隔离在 `$BENCH_HOME` (默认 `~/.cache/t3-bench/`) 下，不修改系统软件源或 `~/.t3/userdata`，并提供默认 `dry-run` 的可选清理脚本。

## 目录结构

| 路径                                                            | 用途                                                                                |
| :-------------------------------------------------------------- | :---------------------------------------------------------------------------------- |
| `benchmarks/cloudide/browser-use/AGENT_BENCHMARK_SPEC.md`       | Agent 可直接执行的 Browser Use 四阶段状态机规约                                     |
| `benchmarks/cloudide/browser-use/manifest.json`                 | 参测臂清单、退出码契约与指标定义                                                    |
| `benchmarks/cloudide/browser-use/setup.sh`                      | 宿主探测、rootless 共享库解压 (`rpm2cpio`/`dpkg-deb`)、共用 Chromium 与隔离工具安装 |
| `benchmarks/cloudide/browser-use/run_benchmark.mjs`             | Layer 1 (`M1-M6`) 确定性微基准执行器与 Layer 2 (`T1-T6`) 任务契约导出               |
| `benchmarks/cloudide/browser-use/cleanup.sh`                    | 可选清理脚本 (默认仅预览，加 `--apply` 执行)                                        |
| `benchmarks/cloudide/memory/AGENT_BENCHMARK_SPEC.md`            | Agent 可直接执行的 Agent Memory 五阶段状态机规约                                    |
| `benchmarks/cloudide/memory/manifest.json`                      | Track A / Track B 参测臂与指标契约                                                  |
| `benchmarks/cloudide/memory/setup.sh`                           | `uv` / Python 3.12 / SQLite FTS5 / ONNX 模型镜像预热与分臂虚拟环境初始化            |
| `benchmarks/cloudide/memory/run_benchmark.py`                   | 统一语料与 2,000 噪声规模压测驱动 (`OPENBLAS_NUM_THREADS=1`, 零外网)                |
| `benchmarks/cloudide/memory/adapters/`                          | 真实 T3 Bot Memory Node 适配器 (`t3_bot_memory_adapter.mjs`) 与 Python 竞品工作器   |
| `benchmarks/cloudide/memory/dataset/cloudide_bench_corpus.json` | 30 条种子记忆、17 题检索集、12 类高危凭证与 5 组写时冲突对抗语料                    |
| `benchmarks/cloudide/memory/cleanup.sh`                         | 可选清理脚本 (默认仅预览，加 `--apply` 执行)                                        |

## 快速执行

```bash
export T3_REPO="$(pwd)"

# 1. Browser Use: 探测 -> 安装隔离依赖 -> 串行跑 Layer 1 (M1-M6)
bash benchmarks/cloudide/browser-use/setup.sh --bench-home ~/.cache/t3-bench/browser-use --t3-repo "$T3_REPO" --arms core
source ~/.cache/t3-bench/browser-use/env.sh
node benchmarks/cloudide/browser-use/run_benchmark.mjs --mode layer1 --arms core --rounds 3 --t3-repo "$T3_REPO"

# 2. Agent Memory: 探测 -> 安装隔离依赖 -> 串行跑 Track A (标准 + 2k 噪声)
bash benchmarks/cloudide/memory/setup.sh --bench-home ~/.cache/t3-bench/memory --t3-repo "$T3_REPO" --arms track-a
source ~/.cache/t3-bench/memory/env.sh
"$BENCH_PYTHON" benchmarks/cloudide/memory/run_benchmark.py --arms track-a --scale-noise 2000 --t3-repo "$T3_REPO"

# 3. 可选清理 (先 dry-run 预览，确认后追加 --apply)
bash benchmarks/cloudide/browser-use/cleanup.sh --scope tools
bash benchmarks/cloudide/memory/cleanup.sh --scope venvs
```

## 关联实测报告

- Cloud IDE 全量实测与 T3 Fork vs 官方版对照报告: [docs/benchmarks/cloudide-benchmark-report.md](../../docs/benchmarks/cloudide-benchmark-report.md)
- Browser Use 桌面端与 WebArena 基准报告: [docs/benchmarks/browser-use-benchmark.md](../../docs/benchmarks/browser-use-benchmark.md)
- Bot Memory 公开集 (`LongMemEval-S` / `PerLTQA-zh`) 基准报告: [docs/benchmarks/bot-memory-benchmark.md](../../docs/benchmarks/bot-memory-benchmark.md)
