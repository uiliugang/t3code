# T3 Code 增强版

[![Fork macOS, Linux and Android release](https://github.com/uiliugang/t3code/actions/workflows/fork-release.yml/badge.svg)](https://github.com/uiliugang/t3code/actions/workflows/fork-release.yml)

基于 [pingdotgg/t3code](https://github.com/pingdotgg/t3code) 的个人增强分支，面向中文使用、多仓库协同开发和美团内部研发流程。在上游 Web、Electron 桌面端和 React Native 移动端架构之上，扩展 Bot 持久主控助理与分作用域结构化记忆、托管 SSH 桥接、外部浏览器桥接与自动化优化、需求管理与美团研发集成、Skills 声明式管理、统一 MCP 子智能体编排、跨机线程转移及移动端体验对齐。

代理运行在你自己的电脑或远程服务器上，客户端通过同一环境管理项目、对话、终端、代码变更和任务。本项目不提供模型服务，请使用已有代理订阅或自行配置的 API 服务。

本分支仓库：[uiliugang/t3code](https://github.com/uiliugang/t3code)。完整安装步骤、配置参数与日常操作请查阅 **[完整使用手册](./docs/USAGE.md)**。

## 核心能力与相对上游增强

| 方向                     | 本分支核心能力与增强                                                                                                                                                                                                                       |
| :----------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 多代理与模型 BYOK        | 接入 Codex（Responses / Chat Completions 双协议）、Claude BYOK、Cursor / Grok Build、OpenCode、Antigravity、Pi 与 ACP Registry；支持自定义模型 ID、目录同步、工具调用检测、`Cmd/Ctrl` 多选与拖拽排序。                                     |
| Bot 持久助理与结构化记忆 | 独立无项目主控会话（`scratch/bot`），支持自定义宠物与名称、独立监督模型、`@` 按需或全量监督、任务掌控台、看门狗巡检与微信接入；内置 SQLite 4 层作用域记忆、FTS5 + CJK + 2 字符工程词检索、自迭代闭环与可选离线 `local_onnx` 混合语义召回。 |
| 浏览器预览与外部桥接     | 内置预览浏览器与 `preview_*` 自动化引擎，并支持连接外部 Chromium CDP 浏览器及 Zen/Firefox 桥接扩展（含 Zen WAL 热导入与自动同步 Cookie）。                                                                                                 |
| 多仓库工作区与 Git       | 将 1-16 个仓库组成工作区并创建独立 Worktree、配置主仓库与脚本范围；支持批量导入本地文件夹、默认限制 Worktree 基于 `main`/`master`、合并后安全快进本地主分支与按组清理重建。                                                                |
| 远程访问与跨机协作       | 支持局域网直连、Tailscale、T3 Connect、服务端托管内网 SSH 单端口桥接、跨环境关联，以及携带上下文、附件与工作区变更的跨机线程转移。                                                                                                         |
| 需求管理与美团研发集成   | 统一浏览 MEP ONES 与 GitHub Issues（看板/列表）、分支需求关联及 CI 通过后自动合并收口；通过 **Settings → Labs** 按环境启用美团代码平台、OIDC 统一授权、CLI 管理、大象推送与 MCM 收口。                                                     |
| Skills、MCP 与子智能体   | 声明式 Skills 管理（去重拉取、目录链接、冲突备份与版本恢复）；**Settings → Tools** 统一管理 MCP 服务器与 OAuth Gateway；默认统一 MCP `delegate_task` 子智能体编排与自动化工作流。                                                          |
| 用量统计与多端体验       | 按实例授权统计多提供商 Token、费用、输出速度与 HTTP 额度卡片；仅保留英文与简体中文、GoLand 配色、隐私展示模式、悬浮快捷栏、独立弹窗与 Android 专项打磨（含专属 Bot Tab）；支持配置导入导出及 Stable / Nightly 双通道发行。                 |

## 快速开始

- **下载构建包**：前往 [Releases](https://github.com/uiliugang/t3code/releases/latest) 获取 macOS Apple Silicon DMG、Linux AppImage/DEB、CLI 与 Android APK；macOS 与 Linux 桌面端可先退出应用后一键安装或更新：

```bash
curl -fsSL https://raw.githubusercontent.com/uiliugang/t3code/main/scripts/install-desktop.sh | sh
```

- **从源码运行**（macOS / Linux，需要 Git）：

```bash
git clone https://github.com/uiliugang/t3code.git
cd t3code
./vp i
./vp run dev          # 启动 Web 与服务端（桌面端运行 ./vp run dev:desktop）
```

> macOS 首次打开拦截放行、SHA256 校验、CLI/Android 安装与升级注意事项、代理认证、Bot/微信/美团集成与 BYOK 配置等全部操作细节见 **[完整使用手册](./docs/USAGE.md)**。

## 基准测试（Benchmarks）

### Browser Use 自动化基准

在公开评测集 **WebArena Verified `1.2.3`**（Reddit / Postmill 20 题分层抽样，固定 `gemini-4-neon medium` + `chrome-headless-shell 159.0.8154.112`，PR #729）与同机确定性基准（Layer 1 `M1-M6` / Layer 2 `T1-T6` / `M6` 5 类敏感凭据脱敏审计，PR #715）下的实测对比。完整 12 组横向明细与复现方法见 **[Browser Use 基准测试报告](./docs/benchmarks/browser-use-benchmark.md)**。

| 方案与版本（WebArena Verified `1.2.3`，20 题）             | 官方通过率 (Hard) |            总调用 / 报错 |           累计返回 Token / 体积 | 工具执行总耗时 (Batch A / B) |     非 HTTP 工具开销（或 HAR 等待） |
| :--------------------------------------------------------- | :---------------: | -----------------------: | ------------------------------: | ---------------------------: | ----------------------------------: |
| `t3code v2.0`（PR #715，`v0.2.9-nightly` @ `c3b80782eba`） | **18/20** (17/17) |                  150 / 3 |              115,235 / 253.1 KB |        136.2 s (82.8 / 53.4) |                              15.9 s |
| **`t3code v2.2`（PR #729，空闲双容器 20 题）**             |  17/20¹ (16/17)   | **120 / 4**（快照 0 错） | **84,344 / 186.9 KB**（-26.8%） |       158.4 s² (81.7 / 76.7) |                 **9.5 s**（-40.3%） |
| `t3code v2.2`（单容器串行验证³）                           |  17/20¹ (16/17)   |    129 / 7³（快照 0 错） | **85,676 / 189.7 KB**（-25.7%） |  **A: 69.4 s** / B: 138.9 s³ | -（HAR 等待 A 71.6 s / B 121.7 s³） |
| `@playwright/mcp` `0.0.88`                                 |  17/20¹ (16/17)   |                  128 / 2 |              219,937 / 513.9 KB |        159.2 s (79.4 / 79.8) |                              42.4 s |
| `agent-browser` `0.45.1`（Rust+CDP）                       |  17/20¹ (16/17)   |                  207 / 5 |               61,112 / 126.2 KB |    **133.4 s** (69.7 / 63.7) |                           **3.3 s** |
| `browser-use` `1.0.12`（`browser-harness 0.1.16` MCP）     |  17/20¹ (16/17)   |               **54 / 4** |            **45,304 / 93.5 KB** |        164.5 s (81.9 / 82.6) |                              37.6 s |

- **v2.2 快照压缩与超时优化（PR #729）**：5 个 Postmill 真实页面同页确定性快照压缩 **-23.7% ~ -42.0%**（`/submit/books` 96 项 `<select>` 折叠 `-42.0%`）；20 题累计返回 Token 降至 `84,344-85,676`（较 `@playwright/mcp` 省 **61.0%-61.7%**，Batch B 单容器 `-42.1%`），快照 `0` 超时 `0` 报错，非 HTTP 工具开销降至 **`9.5 s`（-40.3%）**；空闲单容器 Batch A **`69.4 s`**（较 v2.0 `82.8 s` 快 **16.2%**，快过 `agent-browser` `69.7 s` / `@playwright/mcp` `79.4 s` / `browser-use` `81.9 s`）。
- **本地微基准与安全护栏（PR #715）**：Layer 1 点击 `55.1 ms`、200 字多 iframe Fill `6.2 ms`、1,500 节点增量 Diff `300 tok`（相对全量压缩 `99.1%`）、桌面端 2× HiDPI 内联截图 `118.8 ms / 31.9 KB JPEG`（体积 `-83.9%`，无头 `51.5 ms / 30.2 KB`）；Layer 2 `T1-T6` **6/6** 仅 `23 次调用 / 20,701 tok`（较 `@playwright/mcp` 省 56.6% 调用与 52.6% Token）；M6 5 类敏感凭据主动脱敏泄露 **`0/5`**（对比 `@playwright/mcp` `4/5`、`zcode-cdp` `5/5`）。

> ¹ `#723`/`#726` 目标资源不存在，全部方案均正确返回 `NOT_FOUND_ERROR`，但 `webarena-verified 1.2.3` 将两题标注为 `retrieve` 导致全员仅失分于 `task_type_mismatch`；`#409` 为单轮语义理解分歧；Batch B 写任务 `t3code v2.2` 空闲态 10/10 满分 0 报错。  
> ² Apple Silicon 经 Colima QEMU 运行 `amd64` Postmill 镜像时工具耗时 73%-97% 为服务端 HTTP 等待，非 HTTP 工具开销由 `15.9 s` 降至 **`9.5 s`（-40.3%）**。  
> ³ 单容器串行复测中 Batch B 期间宿主机遭遇无关 6 进程离线 embedding 作业满载（`load 43.8`），导致 Postmill HTTP 等待由 `53.9 s` 升至 `121.7 s`；详见报告第 6.3 节透明说明。

### Bot Memory 记忆基准

基于已合入 `origin/main` 的 **PR #714 + PR #724 + PR #735**（`80849b02c22` / `3fb42241bf1`；其中 `T3 Lexical` 在 `PerLTQA-zh` 与 Coding 集沿用 PR #724 基线 `d363399157f`），在 `LongMemEval-S`（分层 100 题，本地 `Qwen2.5-7B-Instruct-Q4_K_M` + 官方 `evaluate_qa.py` Judge）、`PerLTQA-zh`（300 题 / 2,179 行）与 Coding 工程治理对抗集上的五路同台实测对比。完整架构、分项数据与外部框架（`Zep`、`Mem0`、`Letta`、`OpenClaw`）公开参照口径见 **[Bot Memory 基准测试报告](./docs/benchmarks/bot-memory-benchmark.md)**。

| 方案                          | `LongMemEval-S` R@5 / Turn@5 / P50 | `PerLTQA-zh` QA-300 R@5 / MRR / P50 | 方案 B E2E QA 总体 / `_abs` 拒答 | 方案 B 单题输入 Token（vs 106K） | 跨 Scope 泄漏 / 负样本拒识 | 工程治理（10k 2 字符词 / 12 类脱敏 / 写时 LLM） |
| :---------------------------- | :--------------------------------: | :---------------------------------: | :------------------------------: | :------------------------------: | :------------------------: | :---------------------------------------------- |
| **`T3 Hybrid (local_onnx)`**  |  **95.0%** / **80.0%** / 13.3 ms   |   **91.0%** / **0.771** / 9.2 ms    |        **75.0%** / 80.0%         |         852 (**-99.2%**)         |     **0.0%** / **5/5**     | **5/5**（全量无截断）/ **12/12** / **`$0`**     |
| **`T3 Lexical (mode="off")`** |       83.6% / 70.0% / 6.6 ms       |       76.3% / 0.642 / 8.8 ms        |          69.0% / 80.0%           |           913 (-99.1%)           |     **0.0%** / **5/5**     | **5/5**（3.23 ms）/ **12/12** / **`$0`**        |
| `BM25 / Plain FTS5`           |       89.3% / 72.9% / 0.1 ms       |        4.3% / 0.039 / 0.1 ms        |                -                 |                -                 |        18.8% / 4/5         | 0/5 / 0/12 / `$0`                               |
| `Dense RAG Only (e5-small)`   |       93.6% / 75.7% / 3.2 ms       |       84.0% / 0.669 / 3.4 ms        |          66.0% / 70.0%           |         **796** (-99.3%)         |        43.8% / 0/5         | 5/5 (5.86 ms) / 0/12 / `$0`                     |
| `OpenClaw-style (30d 衰减)`   |       72.9% / 62.9% / 4.4 ms       |       70.0% / 0.618 / 3.6 ms        |          64.0% / 83.3%           |           862 (-99.2%)           |        31.3% / 0/5         | 0/5（40d 衰减灭失）/ 0/12 / `$0`                |
| `Full-Context (8K 窗口)`      |                 -                  |                  -                  |        40.0% / **86.7%**         |          8,032 (-92.4%)          |             -              | 截断率 100%，总延迟 10.37 s / `$0`              |

- **零写时 LLM 成本 + 五路第一端到端 QA**：`T3 Hybrid` 以 **`75.0%`** 总体 QA（正样本 `72.9%`、`single-session-preference` `46.7%` 反超 `Dense RAG` `40.0%`、`_abs` 拒答 `80.0%`）领先 `Dense RAG` +9.0 pts、领先 `OpenClaw-style` +11.0 pts；单题输入压缩 **99.2%**，端到端均耗时 **`1,626 ms`**（全场最快），且无需外置向量/图数据库或写时 LLM 抽取费用（`$0`）。
- **中文短词、无截断毫秒级延迟与工程治理闭环**：`PerLTQA-zh` 2,179 行全量 0 截断扫描仅需 `9.2 ms`（`QA-300` R@5 `91.0%` 超 `Dense RAG` +7.0 pts，纯 2 字中文词 AnyHit@5 **`100.0%`**）；对比旧版 4 KB 截断 `MEMORY.md`，仓内 `evals/bot-memory` 离线集通过率由 `0/31 (0.0%)` 升至 **`31/31 (100.0%)`**、平均注入上下文由 `4,060` 字符降至 **`118` 字符（-97.1%）**，跨 `repo/tag/env` 泄漏由 `100.0%` 降至 **`0.0%`**，同时满足严格 `env > repo > tag > global` 优先级、写时与 Dream 冲突防误合并 **100%**、12 类密钥脱敏 **100%** 及 365 天置顶铁律 **100%** 存活。

### Cloud IDE 同机对照基准（T3 Fork vs 官方版 vs 主流竞品）

在无图形界面的 Linux Cloud IDE 容器（CentOS 7、`glibc 2.28`、64 vCPU / 48 GiB RAM）下以严格并发 = 1 串行实测 **T3 Fork（`uiliugang/t3code`）**、**T3 官方版（`pingdotgg/t3code@b2add2d6`）**与主流开源竞品。完整明细、Before/After 修复验证与可复现便携套件见 **[Cloud IDE 实测报告](./docs/benchmarks/cloudide-benchmark-report.md)** 与 **[Cloud IDE 便携测试套件](./benchmarks/cloudide/README.md)**。

| 方案（Cloud IDE，严格并发 = 1）   | Browser Use L1 点击 / M5 工作流 / M3 Diff / M6 泄露                            | Browser Use L2（`deepseek-v4.1-flash`, T1-T6）                                | Bot Memory 标准 17 题 / 2k 压测 P95                                                                                                      |
| :-------------------------------- | :----------------------------------------------------------------------------- | :---------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------- |
| **`T3 Fork`（本分支修复后）**     | **76.1 ms** / **479.6 ms**（批量 **406.8 ms**）/ **524 B (279 tok)** / **0/5** | 严格 **5/6**（DOM 6/6），**52 次 / 0 报错 / 4.18 s / 43,577 tok**             | Hybrid **16/17 (94.1%)**，Lexical **13/17**；2k P95 **11.97 ms**（Lexical）/ **38.66 ms**（Hybrid router）；脱敏 **12/12**、冲突 **5/5** |
| `T3 官方版`（`pingdotgg/t3code`） | 281.5 ms / 3,304.8 ms / N/A / **0/5**                                          | 严格 4/6（DOM 6/6），85 次 / 5 报错 / 2.85 s / 209,245 tok                    | N/A（无内置 Bot Memory）                                                                                                                 |
| `@playwright/mcp` `0.0.86`        | 542.5 ms / 2,201.9 ms / N/A / 4/5                                              | 严格 4/6（DOM 6/6），57 次 / 1 报错 / 13.16 s / 47,689 tok                    | -                                                                                                                                        |
| `agent-browser` `0.45.1`          | 61.8 ms / 465.1 ms / 913 B (465 tok) / 0/5（HTML 4/5）                         | 严格 4/6（DOM 6/6），93 次 / 3 报错 / 5.41 s / 55,901 tok                     | -                                                                                                                                        |
| `chrome-devtools-mcp` `1.17.0`    | 245.0 ms / 1,920.7 ms / N/A / 1/5                                              | 严格 4/6（DOM 6/6），63 次 / 3 报错 / 8.12 s / **32,318 tok**（清单 38.3 KB） | -                                                                                                                                        |
| Memory 开源基线（同机离线）       | -                                                                              | -                                                                             | `dense-rag-e5` 9/17（泄漏 100% / 拒识 0%）、`bm25-fts5` 8/17、`openclaw-style` 6/17                                                      |

- **相对 T3 官方版实测收益**：Browser Use Layer 1 点击快 **68.95%+**、10 步工作流快 **85.49%**、M4 图像体积缩 **83.79%**；Layer 2（`deepseek-v4.1-flash`）总调用减少 **-38.8%**（52 vs 85）、报错清零（0 vs 5）、累计返回 Token 降低 **-79.2%**（43.6K vs 209.2K）；Bot Memory 为本分支独有能力，标准集与 2k 压测均达 **16/17（94.12%）** 且 0% Scope 泄漏、100% 拒识。
- **基于本轮实测落地的修复**：修复 `SnapshotPipeline` 根节点 `[active]` 焦点漂移导致 M3 差量快照回退全量树（**49,876 B -> 524 B，-98.95%**）、修复 Hybrid `router` 小语料 `q7` 作用域倒置（**15/17 -> 16/17**），并通过内存文本预处理缓存将 2,030 条规模查询 P95 压降 **17.5%-27.8%**。

## 文档与开发

- **使用与基准**：[完整使用手册](./docs/USAGE.md) · [Browser Use 基准报告](./docs/benchmarks/browser-use-benchmark.md) · [Bot Memory 基准报告](./docs/benchmarks/bot-memory-benchmark.md) · [Cloud IDE 对照实测报告](./docs/benchmarks/cloudide-benchmark-report.md) · [Cloud IDE 便携测试套件](./benchmarks/cloudide/README.md)
- **专题文档**：[文档总索引](./docs/README.md) · [英文用户指南](./docs/user/README.md) · [Bot 持久助理](./docs/user/bot.md) · [多仓库项目](./docs/user/multi-repo-projects.md) · [远程访问与 SSH 桥接](./docs/user/remote-access.md) · [内置浏览器](./docs/user/browser.md)
- **架构与开发**：[架构概览](./docs/internals/01_architecture.md) · [开发指南](./docs/operations/00_development.md) · [AGENTS.md](./AGENTS.md) · [CONTRIBUTING.md](./CONTRIBUTING.md)

修改代码前请阅读 [AGENTS.md](./AGENTS.md) 和 [CONTRIBUTING.md](./CONTRIBUTING.md)，提交前运行 `vp run check:changed`。本项目沿用上游 [LICENSE](./LICENSE)，感谢 T3 Code 及其贡献者。
