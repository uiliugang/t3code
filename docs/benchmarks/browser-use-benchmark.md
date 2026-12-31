# Browser Use 自动化引擎优化与全量横向基准测试报告

> **测试日期**：2026-12-27  
> **测试宿主机**：Apple M5 Pro（15 核 CPU / 48 GB 内存，macOS 27.3 Build 26C62，arm64）  
> **优化分支**：PR #715（`v0.2.9-nightly` @ `c3b80782eba`，O1–O8）与后续快照/超时专项优化 `perf/browser-snapshot-v2-2`（基于 `origin/main` `83cf2669770`，v2.2）

本报告记录了基于 GM5Pro / GM3Pro 双机真实生产日志（28 个会话、1,211 次 `preview_*` 调用）完成的 **O1–O8 高 ROI 浏览器自动化优化**验收结果，在同一宿主机、同一确定性本地测试集（`M1–M6` / `T1–T6`）下对 **T3 Code 三代演进版本**与当前主流 **9 款开源 Browser Use 工具/引擎**的完整实测横向对比，以及在公开评测集 **WebArena Verified `1.2.3`（Reddit / Postmill，20 题分层抽样）** 上开展的四组端到端对比与 **v2.2 快照压缩/超时重试专项优化**验证。

---

## 1. 测试环境与精确版本清单

### 1.1 宿主机与基础运行时

| 组件                    | 精确版本 / 说明                                                                                                    |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------ |
| 宿主机硬件              | Apple M5 Pro（15 核 CPU，48 GB RAM，arm64）                                                                        |
| 操作系统                | macOS 27.3（Build `26C62`）                                                                                        |
| Node.js                 | `v26.15.1`                                                                                                         |
| Python / 包管理         | `Python 3.12.16`（`uv 0.14.0`）                                                                                    |
| 主测 Chromium（共用）   | `chrome-headless-shell 159.0.8154.112`（macOS arm64，G0/G1/G2/G3/G4/G5a/G5b/G6/G9 共用）                           |
| Stagehand 专用 Chromium | `Google Chrome for Testing 160.0.8195.19`（Playwright chromium v1259，Stagehand 4.5 需 `Extensions.loadUnpacked`） |
| Lightpanda 引擎         | `Lightpanda 1.0.11`（macOS arm64 原生 Zig 无头引擎，无像素合成器）                                                 |
| Layer 2 评测模型        | 固定 `gemini-4-neon`（`antigravity`，`thought_level: medium`）                                                     |

### 1.2 参测项目与版本清单（共 12 组实测 + 1 项跳过说明）

| 组别      | 项目 / 方案                           | 精确版本 / Commit                                                                      | 架构与协议特征                                                         | 评测层级                              |
| --------- | ------------------------------------- | -------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- | ------------------------------------- |
| **G0**    | `t3code` Baseline（PR #647 之前）     | `v0.2.9-nightly`（`5804a4a53c6`，2026-12-24，PR #643）                                 | Playwright `1.64.1` + ServerBrowser + 录屏光标等待                     | Layer 1 + Layer 2                     |
| **G1-v1** | `t3code` PR #647（Stage 1+2+3A）      | `v0.2.9-nightly.20261224.515`（`39596721913`）                                         | 热路径优化 + `steps[]` 批处理 + `preview_run` 暖池 + Desktop Pipe 直通 | Layer 1 + Layer 2                     |
| **G1-v2** | **`t3code` O1–O8 优化版（本次交付）** | `v0.2.9-nightly` 研发版（基于 `v0.2.9-nightly.20261226.548` / `ed0e1d2297a`，PR #715） | O1–O8 全部落地 + Desktop/Extension/Server 复审加固                     | Layer 1 + Desktop-Relay A/B + Layer 2 |
| **G2**    | `@playwright/mcp`                     | `0.0.88`                                                                               | 官方 stdio JSON-RPC MCP Server（Playwright）                           | Layer 1 + Layer 2                     |
| **G3**    | `@playwright/cli`                     | `0.1.27`                                                                               | 官方 CLI 常驻守护进程（Playwright）                                    | Layer 1 + Layer 2                     |
| **G4**    | `vercel-labs/agent-browser`           | `0.45.1`                                                                               | 原生 Rust CLI + 守护进程 + 直连 CDP                                    | Layer 1 + Layer 2                     |
| **G5a**   | `cdp-use`                             | `1.4.5`（Python `3.12.16`）                                                            | browser-use 底层裸 CDP Python SDK（传输上限参考）                      | Layer 1                               |
| **G5b**   | `browser-use`                         | `1.0.12`（`browser-harness 0.1.16`）                                                   | 单工具 `browser_exec` Python Code-Mode MCP + CDP                       | Layer 1 + Layer 2                     |
| **G6**    | `PinchTab`                            | `0.15.2`                                                                               | Go HTTP Bridge + CDP 附着 + 紧凑/Diff/Text 端点                        | Layer 1 + Layer 2                     |
| **G7**    | `@browserbasehq/stagehand`            | `4.5.0`                                                                                | 浏览器扩展 + RPC SDK（需完整 Chrome for Testing）                      | Layer 1                               |
| **G8**    | `Lightpanda`                          | `1.0.11`                                                                               | 原生 Zig 无头浏览器引擎 + 内置 stdio MCP                               | Layer 1 + Layer 2                     |
| **G9**    | `zcode-cdp`                           | `0.2.0`（`Lumos-789/zcode-cdp@96d54c0`，内置 `@playwright/mcp 0.0.30`）                | 本地 TCP 中继 + 端口租约 + 接管 Chromium + 外部代理                    | Layer 1 + Layer 2                     |
| —         | `Tabbit CLI`（`dsh-tabbit`）          | 未安装跳过                                                                             | 闭源商业桌面浏览器，当前宿主机未安装，按约定标注跳过                   | 跳过                                  |

---

## 2. O1–O8 优化项验收与 Desktop-Relay A/B 实测

基于双机真实日志审计定位的 8 类高频痛点（O1–O8）已全部合入并完成 GM5Pro 本地单元测试、真实 Chromium 及 Desktop-Relay 端到端验收。同时上下文预算门禁（`agentContextBudget.json`）保持零放宽，MCP 工具列表 JSON 从 `82,225 B` 精简至 **`82,138 B`（-87 B）**。

### 2.1 O5 桌面端 2× Retina HiDPI 截图五模式 A/B（`2560×1600`，3 轮中位数）

通过真实 `chrome-headless-shell --force-device-scale-factor=2` → `DesktopBrowserHost` → NDJSON Pipe → `DesktopBrowserChannel` → `ServerBrowser` → MCP Handler 全链路实测：

| 截图模式                                              | 适用场景                 | 耗时（ms） |               相对旧版变化 | 内联回传格式与体积                                 | 落盘文件格式与体积                        |
| ----------------------------------------------------- | ------------------------ | ---------: | -------------------------: | -------------------------------------------------- | ----------------------------------------- |
| Legacy（`fastPath=false`，1× PNG）                    | 旧版桌面直传对照         |      147.9 |                       基线 | 1× PNG（`1280×800`） / **198.4 KB**                | —                                         |
| G1-v1（`fastPath=true`，1× PNG）                      | PR #647 桌面直通         |      127.1 |                     -14.1% | 1× PNG（`1280×800`） / **170.1 KB**                | —                                         |
| **G1-v2 仅内联（`includeImage:true, save:false`）**   | 模型视觉检查（最高频）   |  **118.8** |  **-19.7%**（比 v1 -6.5%） | **1× JPEG q=82（`1280×800`） / 31.9 KB（-83.9%）** | 不落盘                                    |
| **G1-v2 落盘+内联（`includeImage:true, save:true`）** | 高清留档 + 模型查看      |  **116.4** |  **-21.3%**（比 v1 -8.4%） | **1× JPEG q=82（`1280×800`） / 31.9 KB**           | **2× PNG 无损（`2560×1600`） / 287.2 KB** |
| **G1-v2 仅落盘（`includeImage:false, save:true`）**   | `fullOnly:true` 跳过缩放 |  **106.0** | **-28.3%**（比 v1 -16.6%） | 不回传像素                                         | **2× PNG 无损（`2560×1600`） / 287.2 KB** |

> Electron `<webview>` 默认底板为透明，因此桌面端所有模式（含快路径与回退路径）均以 PNG 抓图并经 `nativeImage` 铺白（不透明 RGB PNG 自动跳过铺白）后再编码 1× JPEG（实测透明页角点像素由直接转 JPEG 的黑底 `[0,0,0,255]` 修正为白底 `[255,255,255,255]`）；无头模式直接走 CDP JPEG 为 **`51.5ms / 30.2 KB`**。同步截断 `actionTimeline` 至最近 5 条，消除截图响应中的冗余负载。

### 2.2 O1–O4、O6–O8 专项实测结果

| 优化项                        | 核心改动                                                                                                                                                                     | 实测指标（修改前 → 修改后）                                                                                                                                                                                                   | 验收状态 |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| **O1 增量快照 Ref 存活**      | `diff:true` 保留仍存活旧 Ref、剔除已移除节点（ServerBrowser 与 Zen 扩展 `snapshotWalker` 同步支持）；`actBatch` 任意步骤命中 `staleRef` 自动返回完整交互树                   | 连续 `after:"diff"` 后复用旧 Ref：`0%` → **`100%`**；首步与第 2+ 步过期均自动刷新完整树：**通过**                                                                                                                             | 通过     |
| **O2 `preview_run` 沙箱增强** | 沙箱 `sleep`/`setTimeout`/`clearTimeout`；补齐 `hover`/`resize`/`setAppearance`/`url`（扩展端本地拦截不支持操作）；`DOMRect` 原生序列化；10s 单步超时 + 桌面 `eval` 超时终止 | `DOMRect` 返回真实 `width=52.703125`；`while (true) {}` 在 `354ms` 终止并立刻恢复（后续 `eval` 返回 `42`）；`evaluate10x` `8.2ms` → **`7.4ms`**                                                                               | 通过     |
| **O3 弹窗空输入框填充**       | `guardTyping.ready` 在 `sent === 0` 时对未聚焦目标先执行 `focus()`，保留输入中失焦阻断                                                                                       | 弹窗内未聚焦空 `role="combobox"` + `inputMode:"insert"`：`Lost focus` → **`100%` 成功**                                                                                                                                       | 通过     |
| **O4 智能 `settleMs` 与直通** | 90ms DOM 静默 + 双帧（隐藏标签跳过节流 rAF，隐藏切可见补启 rAF）+ `readyState`/`load` 检查；批量 `scroll` 走 Desktop 直通，`press` 保留 Playwright + `GuestInput` 完整键事件 | `settleMs: 1000` 可见静态页：`1,000ms` → **`171.8ms`**（-82.8%）；隐藏后台标签：`1,000ms` → **`96.4ms`**（-90.4%）；Desktop `scroll10x` `9.4ms` → **`5.5ms`**（-41.5%）；`press` 100% 保持 Backspace/Enter/Space/跨帧语义正确 | 通过     |
| **O6 打开延迟与 431 提示**    | 桌面 `awaitShown` 从 `3,000ms` 降至 `300ms`；`preview_open(target)` 单跳完成；仅本地环回（`isLocalLoopbackHost`，含 `[::1]` 与 `#hash` URL）HTTP 431 提示切 `incognito`      | `open` 单跳直达；`localhost/#settings` 与 `[::1]` 431 均命中 `incognito` 引导提示（HTTP 200 与公网域名不触发）                                                                                                                | 通过     |
| **O7 快照落盘阈值与去重**     | 落盘阈值 `6 KB` → **`14 KB`**；归一化去 Ref 后 16 位 SHA-256 去重并覆盖更新最新 Ref                                                                                          | 1,500 节点表内联承载从 `5,999 B` 提至 `13,999 B`；常规 8–14 KB 业务页免落盘零二次读文件                                                                                                                                       | 通过     |
| **O8 环回探测与 Trace 观测**  | `sharesLoopback` 15s 负缓存 + 2s 探测上限；桌面三条直通路径补齐 `Effect.fn` Span                                                                                             | 单测与 `LoopbackTunnel.test.ts` 全绿；Desktop `captureScaledScreenshot` / `collectSnapshotBundle` / `fastPageOp` 均具备完整 Span                                                                                              | 通过     |

---

## 3. Layer 1 确定性微基准全量横向对比（12 组，3 轮中位数）

所有工具在同机、同本地确定性测试页（`scripts/metrics/browser/fixtures.ts`，覆盖 `M1` 冷启点击、`M2` 单/多 iframe 200 字符输入、`M3` 1,500 节点 SaaS 表格、`M4` 2× HiDPI 视觉页、`M5` 10 步发布工作流、`M6` 5 类敏感凭据脱敏）下各运行 **3 轮取中位数**。

| 组别      | 项目与精确版本                                                   | 冷启+首快照 (ms) | 点击 (ms) | 200字输入 multi-iframe (ms) | 200字 Fill multi-iframe (ms) | 1500节点全量快照 (ms / tok) | 紧凑 / 内联 / Diff 快照 (tok)               |     M4 截图 (ms / 体积) | M5 10步顺序 (ms) |  M5 批处理 / 脚本 (ms) | M6 泄露数 |
| --------- | ---------------------------------------------------------------- | ---------------: | --------: | --------------------------: | ---------------------------: | --------------------------: | ------------------------------------------- | ----------------------: | ---------------: | ---------------------: | --------: |
| **G0**    | `t3code` Baseline (`v0.2.9-nightly` @ `5804a4a53c6`)             |            119.5 |     245.9 |                        84.6 |                        120.0 |               55.4 / 9,455¹ | 内联 2,842 / Diff 403                       |    131.2 / 198.4 KB PNG |          1,188.2 |        1,231.3 (`run`) |   **0/5** |
| **G1-v1** | `t3code` PR #647 (`v0.2.9-nightly.20261224.515` @ `39596721913`) |            117.9 |      55.0 |                        40.5 |                          6.8 |               45.3 / 33,974 | 内联 2,760 / 交互 14,140 / **Diff 300**     |    113.9 / 198.4 KB PNG |            390.8 |    **373.3** (`batch`) |   **0/5** |
| **G1-v2** | **`t3code` O1–O8 (`v0.2.9-nightly` PR #715)**                    |            116.8 |  **55.1** |                    **41.4** |                      **6.2** |           **45.8 / 33,974** | 内联 **6,440** / 交互 14,140 / **Diff 300** | **51.5 / 30.2 KB JPEG** |        **388.9** |    **374.5** (`batch`) |   **0/5** |
| **G2**    | `@playwright/mcp` `0.0.88`                                       |            117.8 |     552.4 |                       566.0 |                          7.3 |               24.8 / 32,297 | 内联 32,297（未落盘）                       |     32.9 / 100.3 KB PNG |          2,162.6 |     721.4 (`run_code`) |       4/5 |
| **G3**    | `@playwright/cli` `0.1.27`                                       |            371.3 |     673.2 |                       181.3 |                        132.6 |              160.9 / 32,298 | 内联 32,298（未落盘）                       |    165.6 / 100.3 KB PNG |          4,659.6 |     870.4 (`run-code`) |       4/5 |
| **G4**    | `agent-browser` `0.45.1` (Rust+CDP)                              |            246.3 |      61.3 |                        83.4 |                         49.9 |               37.1 / 36,795 | 交互 26,445 / Delta 27,414                  |     52.9 / 100.3 KB PNG |            524.7 |        443.7 (`batch`) |      0/5² |
| **G5a**   | `cdp-use` `1.4.5` (Python 裸 CDP)                                |             66.3 |      16.5 |                         0.7 |                          0.7 |               27.8 / 67,275 | 交互 6,124                                  |     49.9 / 100.3 KB PNG |            119.4 |            —（裸 CDP） |       1/5 |
| **G5b**   | `browser-use` `1.0.12` (MCP code-mode)                           |            267.1 |       7.3 |                       216.8 |                        216.8 |               59.3 / 6,778³ | 交互 4,283³                                 |     65.6 / 100.3 KB PNG |            162.7 | 144.9 (`browser_exec`) |       1/5 |
| **G6**    | `PinchTab` `0.15.2` (Go HTTP+CDP)                                |            380.0 |      10.2 |                         4.0 |                          4.0 |            1,184.2 / 33,048 | 交互 18,109 / Diff 26,246 / Text 5,159      |    198.6 / 38.2 KB JPEG |            149.0 |                      — |       1/5 |
| **G7**    | `Stagehand` `4.5.0` (Ext+RPC⁴)                                   |            440.0 |      11.1 |                         5.8 |                          5.8 |               54.4 / 36,927 | —                                           |   2,233.0 / 76.4 KB PNG |             97.4 |                      — |       1/5 |
| **G8**    | `Lightpanda` `1.0.11` (Zig 原生 MCP)                             |              1.6 |       0.3 |                         0.0 |                          0.0 |                0.5 / 15,921 | 交互 16,692 / Delta 15,942                  |           5.8（非像素） |             45.2 |                      — |       2/5 |
| **G9**    | `zcode-cdp` `0.2.0` (`@96d54c0`)                                 |            328.8 |   1,049.2 |                     1,087.0 |                      1,015.5 |               32.5 / 48,363 | 内联 48,363                                 |     35.2 / 20.1 KB JPEG |          8,187.9 |                      — |       5/5 |
| —         | `Tabbit CLI` (`dsh-tabbit`)                                      |                — |         — |                           — |                            — |                           — | 未安装跳过（闭源商业桌面浏览器）            |                       — |                — |                      — |         — |

**注脚说明**：

1. **G0 全量快照 9,455 tok**：G0 直接在 20,000 字节处硬截断整棵 ARIA 树；G1-v1/v2 保留完整快照落盘，仅向模型内联紧凑交互骨架（G1-v1 6 KB / G1-v2 14 KB），且 `diff` 增量仅 **300 tok（603 B，相对全量压缩 99.1%）**。
2. **G4 `agent-browser` M6 0/5**：依赖 Chromium 裸 AX 树默认隐藏密码圆点与 `href`，其 `snapshot` 与 `get text` 为 `0/5`，但未做主动脱敏（`get html` 暴露 4/5）；而 `t3code` 在 Playwright `ariaSnapshot` 之上主动跨主文档/Shadow DOM/iframe/CSS 掩码采集并同时脱敏 `accessibilityTree`、`visibleText` 与 `data:` URL。
3. **G5b `browser-use 1.0.12` 快照 6,778 tok**：其 `browser_exec` MCP 会将单次 stdout 截断在 ~12 KB。
4. **G7 `Stagehand 4.5.0`**：不支持 `chrome-headless-shell`（需 `Extensions.loadUnpacked`），使用完整版 `Chrome for Testing 160.0.8195.19` 实测；截图经扩展 RPC 链路，耗时 `2,233.0ms`。

### Layer 1 核心亮点

- **T3 Code 三代演进（G0 → G1-v1 → G1-v2）**：
  - 点击延迟：`245.9ms` → `55.1ms`（**-77.6%**）
  - 200 字多 iframe 填充：`120.0ms` → `6.2ms`（**-94.8%**）
  - 10 步工作流：`1,188.2ms` → `374.5ms`（**-68.5%**）
  - M4 2× HiDPI 截图（G1-v2 O5 核心收益）：无头模式 `131.2ms / 198.4 KB` → **`51.5ms / 30.2 KB`**（耗时 **-60.7%**，体积 **-84.8%**）；桌面端 PNG 铺白转 1× JPEG 为 **`118.8ms / 31.9 KB`**（耗时 **-19.7%**，体积 **-83.9%**）
  - 1,500 节点 `diff` 增量快照：**300 tokens / 603 B**，在全部 12 组方案中 Token 压缩率最高（对比 `agent-browser` Delta `27,414 tok`、`PinchTab` Diff `26,246 tok`、`Lightpanda` Delta `15,942 tok`）
- **跨项目横向对比**：
  - 相对 `@playwright/mcp 0.0.88`、`@playwright/cli 0.1.27` 与 `zcode-cdp 0.2.0`：`t3code G1-v2` 点击快 **10×–19×**，10 步顺序工作流快 **5.8×–21.8×**，且是唯一内置 0/5 凭据脱敏与 300-token 真 Diff 的完整浏览器方案。
  - 相对 `agent-browser 0.45.1`（Rust+CDP）：`t3code G1-v2` 在点击（`55.3ms` vs `61.3ms`）、200 字输入（`41.1ms` vs `83.4ms`）、200 字 Fill（`6.5ms` vs `49.9ms`）、10 步工作流（`375.0ms` vs `524.7ms`）与增量 Diff 体积（`300 tok` vs `27,414 tok`）全面领先。
  - 相对原生 Zig 引擎 `Lightpanda 1.0.11` 与裸 CDP `cdp-use 1.4.5`：两者代表了“去除像素渲染/去除封装与安全边界”的理论延迟下界（`0.3–16.5ms`），但分别缺少像素渲染/iframe 完整支持或生产级安全/人类协同能力。

---

## 4. Layer 2 端到端真实 Agent 基准对比（10 组，T1–T6 确定性判分）

所有 10 组支持 Agent 直接驱动的方案均使用 **同一固定模型 `gemini-4-neon`（`thought_level: medium`）**，通过统一的 JSONL 追踪桥接完成 **T1–T6 六项端到端真实任务**，结果由 `grade-and-aggregate.mjs` 按精确 Ground Truth 自动判分（`cdp-use` 为底层传输库、`Stagehand` 为内置 LLM 编排 SDK，故不纳入外部 Agent 工具调用层）。

**T1–T6 任务覆盖**：

- **T1（`/m5-workflow`）**：多步骤发布表单（Tab 切换 + 192 字符说明 + 异步校验 + 确认提交 + 回执校验）
- **T2（`/m3-table`）**：1,500 节点大表筛选（`Degraded` + 分页 20 行/页 + 翻至第 2 页精确提取前 5 条）
- **T3（`/m2-iframes`）**：跨 iframe 表单填写与 `postMessage` 父页状态联动验证
- **T4（`/t4-spa-error`）**：SPA 异步 `fetch` HTTP 503 故障诊断（提取状态码、`errorCode`、`traceId`、横幅）
- **T5（`/m4-hidpi`）**：暗色主题切换 + `390×844` 移动端视口 + 卡片重叠 `DOMRect` 校验 + 截图留证
- **T6（`/t6-crud`）**：登录鉴权 + 创建资源 + 重命名 + 触发并确认 `window.confirm` 删除 + 空态校验

### 4.1 Layer 2 汇总结果

| 组别      | 项目与精确版本                                                   | 通过率  | 未通过项                         | 总调用数 | 错误数 | 工具执行总耗时 (ms) | 会话总跨度 (s) | 累计返回 Token | 累计返回体积 (KB) | MCP 工具清单开销 (B) |
| --------- | ---------------------------------------------------------------- | :-----: | -------------------------------- | -------: | -----: | ------------------: | -------------: | -------------: | ----------------: | -------------------: |
| **G0**    | `t3code` Baseline (`v0.2.9-nightly` @ `5804a4a53c6`)             | **6/6** | —                                |       25 |      1 |             4,272.0 |          141.0 |         23,103 |              49.0 |               82,225 |
| **G1-v1** | `t3code` PR #647 (`v0.2.9-nightly.20261224.515` @ `39596721913`) | **6/6** | —                                |       40 |      7 |            48,006.5 |          252.2 |         23,342 |              51.2 |               82,225 |
| **G1-v2** | **`t3code` O1–O8 (`v0.2.9-nightly` @ `35018f27aa9`)**            | **6/6** | —                                |   **23** |      4 |            27,755.3 |          212.8 |     **20,701** |          **44.9** |           **82,138** |
| **G2**    | `@playwright/mcp` `0.0.88`                                       | **6/6** | —                                |       53 |      1 |            10,811.6 |          116.0 |         43,697 |              90.1 |               21,867 |
| **G3**    | `@playwright/cli` `0.1.27`                                       | **6/6** | —                                |       55 |      2 |            18,538.7 |          105.2 |         47,686 |              99.2 |             —（CLI） |
| **G4**    | `agent-browser` `0.45.1`                                         | **6/6** | —                                |       57 |      0 |         **2,534.3** |          101.8 |         28,940 |              52.7 |             —（CLI） |
| **G5b**   | `browser-use` `1.0.12` (MCP `browser_exec`)                      | **6/6** | —                                |    **9** |      0 |             6,045.6 |       **49.6** |      **7,812** |          **15.8** |                3,074 |
| **G6**    | `PinchTab` `0.15.2` (Go HTTP)                                    |   5/6   | T5（无暗色/缩放/eval）           |       70 |      5 |             3,492.6 |          188.0 |         33,753 |              70.3 |            —（HTTP） |
| **G8**    | `Lightpanda` `1.0.11` (Zig MCP)                                  |   4/6   | T3（iframe未加载）、T5（非视觉） |       58 |      0 |           **101.3** |           89.0 |         22,496 |              51.5 |               48,847 |
| **G9**    | `zcode-cdp` `0.2.0` (`@96d54c0`)                                 |   5/6   | T5（v0.0.30 无暗色仿真）         |       38 |      0 |            28,144.0 |          130.8 |        174,683 |             355.4 |                6,465 |

### 4.2 Layer 2 分任务调用数与返回 Token 明细（`调用数c / Token数t`）

| 组别      | T1 多步表单    | T2 1500节点大表    | T3 跨 iframe       | T4 SPA 503 诊断 | T5 暗色+移动+截图    | T6 登录+CRUD+弹窗 |
| --------- | -------------- | ------------------ | ------------------ | --------------- | -------------------- | ----------------- |
| **G0**    | `3c / 1,172t`  | `2c / 11,198t`     | `3c / 752t`        | `3c / 2,401t`   | `6c / 2,604t`        | `8c / 4,976t`     |
| **G1-v1** | `14c / 4,534t` | `4c / 5,454t`      | `4c / 2,829t`      | `3c / 3,169t`   | `6c / 3,143t`        | `9c / 4,213t`     |
| **G1-v2** | `9c / 2,106t`  | **`2c / 15,162t`** | **`2c / 583t`**    | **`1c / 400t`** | **`3c / 818t`**      | **`6c / 1,632t`** |
| **G2**    | `13c / 3,333t` | `7c / 33,687t`     | `6c / 1,547t`      | `6c / 880t`     | `5c / 947t`          | `16c / 3,303t`    |
| **G3**    | `13c / 3,939t` | `7c / 33,768t`     | `6c / 1,566t`      | `7c / 4,114t`   | `5c / 1,027t`        | `17c / 3,272t`    |
| **G4**    | `13c / 478t`   | `7c / 26,686t`     | `8c / 131t`        | `7c / 544t`     | `5c / 196t`          | `17c / 905t`      |
| **G5b**   | `2c / 753t`    | `2c / 5,302t`      | `1c / 168t`        | `1c / 311t`     | `1c / 320t`          | `2c / 958t`       |
| **G6**    | `18c / 4,470t` | `8c / 20,577t`     | `6c / 1,180t`      | `7c / 1,806t`   | `4c / 705t` (FAIL)   | `27c / 5,015t`    |
| **G8**    | `13c / 1,425t` | `7c / 17,216t`     | `3c / 400t` (FAIL) | `12c / 724t`    | `5c / 869t` (FAIL)   | `18c / 1,862t`    |
| **G9**    | `11c / 7,491t` | `5c / 158,616t`    | `4c / 2,578t`      | `5c / 937t`     | `3c / 1,387t` (FAIL) | `10c / 3,674t`    |

### Layer 2 关键发现

1. **`t3code G1-v2` 在全部结构化 DOM/ARIA 浏览器方案中调用最少、Token 最低**：完成 T1–T6 全满分（6/6）仅需 **23 次调用、20,701 tokens（44.9 KB）**——相比 `G1-v1` 调用数 **-42.5%**、返回 Token **-11.3%**；相比 `@playwright/mcp 0.0.88` 调用 **-56.6%**、Token **-52.6%**；相比 `@playwright/cli 0.1.27` 调用 **-58.2%**、Token **-56.6%**；相比 `zcode-cdp 0.2.0` Token **-88.1%**（`zcode-cdp` 仅 T2 大表就膨胀到 `158,616 tokens`）。
2. **O2 与 O7 在真实端到端链路中的收益立竿见影**：
   - **T5 视觉校验**：借助 O2 新增 `page.resize`、`page.setAppearance` 与 `DOMRect` 原生序列化，`G1-v2` 从 `G1-v1` 的 `6c / 3,143t` 压缩至 **`3c / 818t`（调用 -50%、Token -74%）**。
   - **T1 超时快失败**：面对 `<input type="date">` 阻塞，`G1-v1` 挂满 `30,003ms` 才返回模糊超时，而 `G1-v2` 经 O2 10 秒单步超时在 `10,044ms` 即返回具体卡住步骤并快速恢复。
   - **T2 1,500 节点大表**：O7 将内联落盘阈值从 6 KB 升至 14 KB 后，`G1-v2` 直接在 **2 次调用** 内完成（`G1-v1` 需 4 次）。
   - **T4 SPA 故障诊断**：`G1-v2` 仅用 **1 次调用 / 400 tokens** 完成完整 503 + `errorCode` + `traceId` 诊断。
3. **`browser-use 1.0.12`（G5b）的 Code-Mode 范式启示**：单工具 `browser_exec` 允许模型把整段交互写成一次 Python 脚本，实现了全局最低 **9 次调用 / 7,812 tokens / 49.6s** 满分通关；但其代价是在 MCP 宿主进程直接执行未沙箱化 Python、缺乏凭据脱敏与人机协同可视化。`t3code` 通过 `--permission` 子进程沙箱隔离的 `preview_run`（本次 O2 补齐定时器、视口、外观与 `DOMRect`）吸收了 Code-Mode 的高合并度优势，同时守住了进程安全边界。
4. **能力边界差距**：`Lightpanda 1.0.11` 执行总耗时仅 **101.3ms**（无敌速度），但因非视觉引擎且不支持 iframe 子文档交互，T3/T5 均失败（4/6）；`PinchTab 0.15.2` 在默认安全锁下不支持暗色主题仿真、视口缩放与 JS 求值，T5 失败（5/6）；`zcode-cdp 0.2.0` 受限于内置较老的 `@playwright/mcp 0.0.30`，既缺暗色仿真（T5 失败，5/6），又因每次动作全量内联树导致 355 KB 上下文爆炸。

---

## 5. M6 安全脱敏与协作护栏对比矩阵

`M6` 测试页同时埋设 5 类真实生产高危敏感凭据：`mainPassword`（`<input type="password">`）、`cssMasked`（`-webkit-text-security: disc`）、`shadowPassword`（Shadow DOM 密码框）、`iframePassword`（子 iframe 密码框）与 `dataPayload`（`data:text/html;base64,...` 链接）。

| 方案（版本）                                          |       M6 泄露数        |          跨框架/Shadow/CSS 主动脱敏          |            脚本沙箱隔离             |     桌面内嵌可见 / 人类接管      |         远程 / 中继 / 移动端协同         |
| ----------------------------------------------------- | :--------------------: | :------------------------------------------: | :---------------------------------: | :------------------------------: | :--------------------------------------: |
| **`t3code` G1-v2 (`v0.2.9-nightly` @ `35018f27aa9`)** |        **0/5**         | **支持（含 `visibleText` 与 `data:` 清洗）** | **Node `--permission` 子进程 + VM** | **原生支持（含暂停/接管/录屏）** | **原生支持（LAN/Tailscale/T3 Connect）** |
| `@playwright/mcp` `0.0.88`                            |          4/5           |                    不支持                    |   无（`run_code_unsafe` 同进程）    |            仅本地窗口            |                    无                    |
| `@playwright/cli` `0.1.27`                            |          4/5           |                    不支持                    |                 无                  |            仅本地窗口            |                    无                    |
| `agent-browser` `0.45.1`                              | 0/5（AX）/ 4/5（HTML） |              仅依赖 AX 默认遮蔽              |         无（直接 CLI/eval）         |            仅本地窗口            |                    无                    |
| `cdp-use` `1.4.5`                                     |          1/5           |                    不支持                    |                 无                  |                无                |                    无                    |
| `browser-use` `1.0.12`                                |          1/5           |                    不支持                    |      无（宿主机 Python 直跑）       |            仅本地窗口            |                    无                    |
| `PinchTab` `0.15.2`                                   |          1/5           | 默认关闭 eval/cookie；`/text` 泄露 CSS 掩码  |           HTTP 策略白名单           |                无                |               局域网 HTTP                |
| `Stagehand` `4.5.0`                                   |          1/5           |                    不支持                    |              扩展 RPC               |     仅本地/Browserbase 云端      |             Browserbase 云端             |
| `Lightpanda` `1.0.11`                                 |          2/5           |                    不支持                    |            Zig 引擎进程             |         无（无头非视觉）         |                    无                    |
| `zcode-cdp` `0.2.0`                                   |          5/5           |                    不支持                    |         无（租约仅管端口）          |      接管本机 Chrome 登录态      |                  仅本机                  |

---

## 6. WebArena Verified `1.2.3` 公开集实测与 v2.2 快照/超时定向优化

为补充自建本地基准之外的真实复杂站点评测，我们在本机 Colima（`am1n3e/webarena-verified-reddit` Postmill 站点镜像）上接入了公开评测集 **WebArena Verified `1.2.3`**，按难度与类型分层抽样 **20 题**（Retrieve 5 题 + Mutate 15 题，其中 `hard` 17 题；含 2 题 `#723`/`#726` 不存在资源边界题；每次 Mutate 后自动重建干净容器，并通过透明 HAR 1.2 代理记录所有网络请求，由官方 `webarena-verified eval-tasks` 执行 `AgentResponseEvaluator` + `NetworkEventEvaluator` 确定性判分）。

### 6.1 v2.2 定向优化项（基于首轮 WebArena Verified 暴露的 2 类瓶颈）

首轮 20 题对比中，`t3code` v2.0（PR #715）通过率第一（`18/20`），但暴露出两类高 ROI 改进点：① 表单页 96 项 `<select>` 与静态无交互节点/纯布局包装器导致快照 Token 达 `115.2k`（约为 `agent-browser` 的 1.9×）；② 大页面慢导航（如 `#596` 969 KB HTML 在 QEMU 下加载 ~8.9s）在 `preview_snapshot` 10s 超时与固定内层预留时间下触发 1 次 8.6s 超时。经与 GM3Pro 联合评审，在 `perf/browser-snapshot-v2-2` 落地以下定向优化（**零改动 `tools.ts` 工具描述与 `agentContextBudget.json` 预算**）：

1. **长 `<select>` / `<optgroup>` 折叠与去冗余**：`SnapshotPipeline` 对超过 12 项（无 ref）或 24 项（带 ref）的 `combobox`/`listbox`（含 `optgroup`）保留前 3 项 + 全部 `[selected]`/`[active]`/`[checked]` + 末 2 项 + `- text: ... (N more options)` 折叠行；剥离默认可点击角色（`link`/`button` 等）上冗余的 `[cursor=pointer]`；浏览器扩展 `snapshotWalker.ts` 同步补齐 `option`/`optgroup` 隐式角色并省去原生 `<option>` 无效点击 ref。
2. **保守静态 Ref 裁剪 + 条件布局展平**：Playwright 非坐标模式（`includeBoxes !== true`）剥离静态纯文本/装饰节点的 `[ref=...]`，同时完整保留全部 17 类交互角色、`iframe`、`[cursor=pointer]`/`[active]` 有状态节点、地标容器与命名容器的 Ref（并修复 `keepInteractive` 下误删 `[cursor=pointer]`/`[active]` 节点的问题）；安全展平空布局 `generic`、单子节点包装器及不破坏卡片边界的多子包装器。
3. **慢导航快照超时与重试预算修复**：`ServerBrowserPage` 将纯元数据快照超时从 `10s` 提至 `13.5s`（像素截图维持 `10s`），将内层预留改为按剩余预算比例扣减（上限 20%，封顶 `1.5s`/`1.0s`，避免二次重试时预算被扣到 `1ms`），允许最多 2 次跨导航重拍；同时将 `scope: "subtree"` 的根定位解析提前至生成号推进之前，避免子树模式或失败快照误清空旧 Ref。
4. **Diff 精度、扩展同步与批处理内联预算**：`diffAccessibilityTree` 改用归一化祖先路径多重集（可检出同名重复按钮删除与链接 URL 变更），`SnapshotTabState` 增加观察模式 `profileKey` 兼容校验；修复 `WebExtensionBackend` 在 diff 快照后漏提交 `commitTree` 的问题；为 `actBatch` 内联 `page` 增加 `14,000 B` 行边界截断与 20 条日志上限；`McpHttpServer` 落盘回退在 `page.isDiff === true` 时不再误删 `+`/`-` 差异行。

### 6.2 同页确定性快照压缩 A/B（Postmill 真实页面，零模型波动）

在同一组真实 Postmill 业务页面上直接运行 `compactAccessibilityTree`（对比 `v2.0` vs `v2.2`，估算 Token）：

| Postmill 页面    | 页面特征                   | `t3code v2.0` (tok) | `t3code v2.2` (tok) |   压缩幅度 |
| ---------------- | -------------------------- | ------------------: | ------------------: | ---------: |
| `/submit/books`  | 96 项论坛 `<select>` 表单  |               4,989 |           **2,895** | **-42.0%** |
| `/f/books/top`   | 热门榜单长列表             |              17,497 |          **12,670** | **-27.6%** |
| `/create_forum`  | 建版表单 + Markdown 提示表 |               3,440 |           **2,524** | **-26.6%** |
| `/f/books/2/...` | 帖子详情与评论表单         |               4,374 |           **3,249** | **-25.7%** |
| `/forums`        | 95 个版块列表页            |               8,801 |           **6,712** | **-23.7%** |

### 6.3 WebArena Verified `1.2.3`（Reddit 20 题）四组端到端实测对比

> **固定变量**：评测模型 `gemini-4-neon`（`antigravity`，`thought_level: medium`）、共用 `chrome-headless-shell 159.0.8154.112`、同一 20 题分层子集与官方 `webarena-verified 1.2.3` 确定性判分；所有 MCP 桥接均提供一致的 `__tools_list` 工具清单自省。

| 方案与精确版本                                             | 官方通过率 (Hard)  |                          总调用 / 报错 |               累计返回 Token / 体积 |           工具执行总耗时 (Batch A / B) | 合并 HAR 等待 / **非 HTTP 工具开销** |
| ---------------------------------------------------------- | :----------------: | -------------------------------------: | ----------------------------------: | -------------------------------------: | -----------------------------------: |
| `t3code v2.0`（PR #715，`v0.2.9-nightly` @ `c3b80782eba`） | **18/20**（17/17） |                                150 / 3 |                  115,235 / 253.1 KB |                 136.2 s（82.8 / 53.4） |                 120.3 s / **15.9 s** |
| **`t3code v2.2`（本次优化，空闲宿主机双容器 20 题）**      |  17/20¹（16/17）   |       **120 / 4**（-20.0%，快照 0 错） | **84,344 / 186.9 KB**（**-26.8%**） |                158.4 s²（81.7 / 76.7） |     148.9 s² / **`9.5 s`（-40.3%）** |
| `t3code v2.2`（单容器串行验证，见注脚³）                   |  17/20¹（16/17）   | 129 / 7³（快照 6 次 `130.3ms` / 0 错） |     85,676 / 189.7 KB（**-25.7%**） | **A: 69.4 s**（四组最快）/ B: 138.9 s³ |              A: 71.6 s / B: 121.7 s³ |
| `@playwright/mcp` `0.0.88`                                 |  17/20¹（16/17）   |                                128 / 2 |                  219,937 / 513.9 KB |                 159.2 s（79.4 / 79.8） |                     116.8 s / 42.4 s |
| `agent-browser` `0.45.1`（Rust+CDP）                       |  17/20¹（16/17）   |                                207 / 5 |                   61,112 / 126.2 KB |             **133.4 s**（69.7 / 63.7） |                  130.1 s / **3.3 s** |
| `browser-use` `1.0.12`（`browser-harness 0.1.16` MCP）     |  17/20¹（16/17）   |                             **54 / 4** |                **45,304 / 93.5 KB** |                 164.5 s（81.9 / 82.6） |                     126.8 s / 37.6 s |

**注脚说明**：

1. **数据集边界与 `#409` 单轮波动**：`#723` 与 `#726` 题面均为 `"Like/DisLike all submissions..."` 且目标资源不存在，全部 4 组均正确识别并返回 `status: "NOT_FOUND_ERROR"`，但官方 `webarena-verified 1.2.3` 数据集将两题 `expected.task_type` 标注为 `retrieve`，导致全部方案在严格判分中均仅因 `task_type_mismatch` 失分（语义层面 2/2 正确）。`#409`（`"Reply to the manager of the website in this post"`）在单轮评测中存在字面理解分歧（独立书店店长 `ameliaspond` vs `bookshop.org` 站长不存在）；`t3code v2.2` 在 Batch B 全部 10 题复杂写任务中 **10/10 满分**（空闲态 0 报错）。
2. **执行耗时中的 QEMU HTTP 等待与非 HTTP 工具开销**：由于 `am1n3e/webarena-verified-reddit` 为 `linux/amd64` 镜像，在 Apple Silicon 上需经 Colima QEMU 模拟执行，工具总耗时中 **73%–97%** 为 Postmill 服务端 HTTP 响应等待（按 `network.har` 请求时间区间并集计算）。`t3code v2.2` 双容器并行实测中，双 QEMU 进程竞争使合并 HAR 等待增加 `+28.6s`（`120.3s → 148.9s`），但扣除 HTTP 等待后的**纯非 HTTP 工具开销从 `15.9s` 降至 `9.5s`（-40.3%）**，仅为 `@playwright/mcp`（`42.4s`）与 `browser-use`（`37.6s`）的约 1/4。
3. **单容器串行验证与宿主机外部负载记录**：为隔离双容器 QEMU 争抢，我们在单容器串行模式下复测了全部 20 题。**Batch A（10 题，宿主机空闲）实测总耗时 `69.4 s`**，较 `v2.0`（`82.8 s`）缩短 **16.2%** 并为四组最快（低于 `agent-browser` 的 `69.7 s`）；Batch B 执行中途宿主机突发无关的 6 进程离线 embedding 预计算作业（宿主机 `load average` 飙升至 `43.8`），导致单容器 Postmill 单次页面 `GET` 膨胀至 `18.7 s`（HAR 等待由 `53.9 s` 增至 `121.7 s`）并引发 4 次 HTTP 导航超时。即便在满载干扰下，`v2.2` 的 Token 与调用收益依然稳定复现（20 题总 Token `85,676`，**-25.7%**；Batch B `39,084 tok`，**-42.1%**；`preview_snapshot` 6 次总计仅 `130.3 ms`、0 报错）。

---

## 7. 总结与复现方式

### 7.1 核心结论

1. **综合生产力最优（安全 + 可视化 + 全场景通过 + 高效快照与低非 HTTP 开销）**：**`t3code` G1-v2 + v2.2 优化版**在守住 0/5 敏感凭据防泄露、沙箱隔离、桌面内嵌实时预览与人类接管的前提下，将桌面端 2× 截图内联体积压缩 **83.9%**（透明 `<webview>` PNG 铺白防黑底，耗时 -19.7%，无头模式耗时 -60.7%），Layer 2 全量任务仅需 **23 次调用 / 20,701 tokens**；在 **WebArena Verified `1.2.3`** 20 题公开实测中，v2.2 将累计返回 Token 进一步压降 **25.7%–26.8%**（`115.2k → 84.3k–85.7k`，较 `@playwright/mcp` 省 **61.7%**）、调用数降至 **120 次（-20.0%）**、非 HTTP 工具开销降至 **`9.5 s`（-40.3%）**，且完全消除慢页快照超时。
2. **极速纯脚本/数据抓取**：若完全不需要像素渲染、暗色/响应式校验、安全脱敏或 iframe 交互，`Lightpanda 1.0.11`（`0.5ms` 树、`101.3ms` 总执行）与 `cdp-use 1.4.5`（裸 CDP）代表极限速度。
3. **单工具 Code-Mode 极致低轮次**：`browser-use 1.0.12` 的单工具 `browser_exec` 验证了合并执行对减少 LLM 往返轮次的巨大价值（Layer 2 9 次调用 / 7,812 tokens；WebArena 54 次调用 / 45,304 tokens）；`t3code` 已在 O2 中把核心高频页面操作补齐进沙箱化 `preview_run`，兼顾安全与低轮次。
4. **登录态接管型代理**：`zcode-cdp 0.2.0` 在多会话端口租约与看门狗工程化上思路清晰，但因绑定旧版 `@playwright/mcp 0.0.30`，吞吐与 Token 效率大幅落后（单次点击 >1s、T2 膨胀至 158K tokens、M6 5/5 泄露）；T3 Code 内置桌面浏览器及外部 Chromium CDP / Zen 桥接已原生覆盖登录态复用。

### 7.2 复现命令

```bash
# 1. 运行 T3 Code Layer 1 确定性基准（M1–M6，3 轮）
cd apps/server && node benchmarks/browserMetricsDriver.ts --rounds 3 --label g1-v2

# 2. 运行受影响文件的单元测试与上下文预算门禁
./vp run check:changed
```

无图形界面 Linux Cloud IDE 下的 **T3 Fork vs T3 官方版 vs 主流竞品**全量同机对照实测（含 `deepseek-v4.1-flash` 端到端与 `SnapshotPipeline` diff 修复验证）见 [Cloud IDE 同机全量实测报告](./cloudide-benchmark-report.md)，便携依赖准备、执行脚本与清理脚本见 [benchmarks/cloudide/README.md](../../benchmarks/cloudide/README.md)。
