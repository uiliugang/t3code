# 2026 年 12 月 31 日 Verified Runs 后续演进需求与验收说明

**只有一个开发名额时，建议先做 V1 或 M1。** P0（[PR #873](https://github.com/uiliugang/t3code/pull/873)）已经跑通单仓确定性验证闭环，但日常使用中最突出的两个缺口是「每张卡片仍需手工填验证命令」（V1 解决）和「前后端多仓项目无法直接验证」（M1 解决）。**PR #873 合入 `main` 后，多个 Agent 可以同时开工**，第一批可分别领取 V1、V2、V4、M1。

本文为每个编号锁定了**契约形状、RPC 与权限、状态机与边界裁决、三端交互、明确禁止事项与可核验验收场景**。凡本文已拍板的接口名、字段语义、原因码与权限边界，实现时直接遵守，不得另行发明同义字段或弱化安全检查；未显式规定的内部辅助函数、局部样式细节与组件拆分，由承接 Agent 按仓库规范自行实现。

## 1. 开发范围与并行分工

本次在 [uiliugang/t3code](https://github.com/uiliugang/t3code) 的 P0 Verified Runs 基线上拆分 9 个后续演进项（V1-V4、M1、F1-F4），按编号单独开发和验收。每个 Agent 只实现收到的编号。请先读 [AGENTS.md](../AGENTS.md) 和第 2 节，再精读第 3 至 5 节对应编号的完整规范。测试命令从仓库根目录执行，所有任务都按第 6、7 节验证和交付。

### 1.1 优先级与投入产出

优先级按「高频日常收益」与「技术依赖」排序。各编号在满足前置条件后均可单独选做，无需等上一级全部合入。

| 优先级                         | 可派发项                                                                                                           | 选择依据与代价                                                                           |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| P1 降低日常门槛并补齐交付闭环  | V1 `t3.json` 预设与 AI 草拟、V2 手机复用已审批规格启动、V3 零上下文独立 Verifier 盲审、V4 外部 Delivery 联动       | 直接放大 P0 使用频率。V1/V2 改动集中、风险低；V3 涉及只读隔离线程；V4 涉及外部交付状态机 |
| P1.5 激活多仓库前向预留        | M1 单 Agent 跨多仓 Task Folder 组合验证（L1 分仓 / L2 跨仓契约 / L3 联调 E2E）                                     | 覆盖前后端联调主力场景。P0 已预留契约与存储形状，但涉及多仓锁序、端口与服务生命周期      |
| P2 多 Agent 组装与高阶工厂能力 | F1 多 Agent 分仓并行组装门禁、F2 量化优化（Keep-or-Revert）、F3 多路赛马、F4 远端 Linked Environment Verified Runs | 面向复杂任务与跨机协作。F1 强依赖 M1；F2/F3 需严格预算封顶；F4 需跨环境独立审批隔离      |

### 1.2 并行批次与共享代码协调

下表按共享文件冲突面分组。同一行可以分给不同 Agent，每个编号使用独立分支和工作区。只要下表列出的共享文件已按职责切分，即可并行开工。

| 建议批次 | 可同时派发的编号 | 分工和衔接                                                                                                          |
| -------- | ---------------- | ------------------------------------------------------------------------------------------------------------------- |
| 第一批   | V1、V2、V4、M1   | V1 负责 `t3.json` 预设与 AI 草拟，V2 负责手机一键复用启动，V4 负责解除外部 `delivery` 拦截，M1 负责激活多仓验证能力 |
| 第二批   | V3、F4           | V3 接入 `VerificationService` 二阶段只读盲审，F4 打通跨 Linked Environment 的 RPC 路由、远端审批隔离与断线重连      |
| 第三批   | F1、F2、F3       | F1 基于 M1 扩展多 Agent 分仓写入与宿主组装门禁；F2 增加量化指标提取与回滚；F3 增加单任务多路并行验证轨道            |

如果只选了部分编号，直接以 `main` 现有实现为准，不要顺带实现其他编号。若已有其他 Agent 同时开发相关编号，按下表严格划分修改边界。

| 需要协调的编号    | 共享位置与边界约定                                                                                                                                                                                                                                                          |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| V1、V2、M1        | [verification.ts](../packages/contracts/src/verification.ts) 与 `VerificationInspectProjectResult`：保留 `eligible`、`reason`、`repository`、`approvedSpecs` 原语义不变；V1 仅追加可选 `presets` 与 `presetError`，M1 仅追加可选 `repositories` 与 `ineligibleRepositories` |
| V1、V3、M1、F2    | `VerificationSpec` 与 [hash.ts](../apps/server/src/verification/hash.ts)：任何纳入审批约束的新字段都必须以 `Schema.optionalKey` 追加并明确定义规范化与哈希规则；老单仓未携带新字段时的 `specHash` 必须与 P0 完全一致，避免已有审批大面积失效                                |
| V1、M1            | [VerificationForm.tsx](../apps/web/src/components/work-items/VerificationForm.tsx)：V1 负责顶部预设选择器与「AI 草拟」操作；M1 负责目标仓库勾选、只读开关与 Check/ProtectedPaths 的 `repoKey` 选择器                                                                        |
| V2、V4、M1        | [WorkItemsScreen.tsx](../apps/mobile/src/features/work-items/WorkItemsScreen.tsx) 与 [VerifiedRun.tsx](../apps/mobile/src/features/work-items/VerifiedRun.tsx)：V2 负责「选用已审批规格启动」卡片，V4 负责放开外部交付卡片入口，M1 负责按仓分组展示证据与检查结果           |
| V3、V4、M1、F1-F3 | [VerificationService.ts](../apps/server/src/verification/VerificationService.ts) 与 [VerificationStore.ts](../apps/server/src/verification/VerificationStore.ts)：统一通过短事务 + `(id, status, version)` CAS 推进状态，新增状态或模式前必须补齐崩溃恢复与取消分支         |
| V4、M1、F1        | [WorkItemService.ts](../apps/server/src/work-items/WorkItemService.ts) 与 [decide.ts](../apps/server/src/work-items/decide.ts)：统一保持共享写锁短事务，严禁在 SQLite 事务内执行 Git 或子进程 I/O                                                                           |
| 全部涉及文案编号  | [apps/web/src/i18n/translations](../apps/web/src/i18n/translations) 与 [apps/mobile/src/i18n/translations](../apps/mobile/src/i18n/translations)：在受影响应用目录运行 `vp run i18n:generate` 并补齐简体中文，严禁手改未在源码引用的散落键                                  |

### 1.3 可直接复制的派发指令模板

派发时提供本文仓库路径 `todo/261231-verified-runs-followup.md`、目标编号、基线分支（默认 `main`，须已合入 PR #873），以及正在并行修改同一模块的编号和分支。下面以 M1 为例：

> 请在 `uiliugang/t3code` 的 `main`（已合入 PR #873）基础上独立开发 `todo/261231-verified-runs-followup.md` 中的 **M1**。先完整阅读第 2 节 P0 已落地代码地图、4 项前向预留和 6 条架构红线，再严格按第 4 节 M1 的契约、锁序、三层 Check 拓扑、边界裁决与三端交互要求实现。核对第 1.2 节共享文件边界，确保老单仓行为与历史单仓数据 100% 向后兼容。按 M1 验收清单和第 6 节完成测试、真机/浏览器实测与双模型独立只读审查清零，按第 7 节提交 fork PR 并返回链接、验证提交和未测风险。不要自动合并。

## 2. 已有基线（P0 / PR #873）与不可违背边界

P0 已交付**单仓、单宿主、单执行器**的确定性 Pass/Fail 可验证执行闭环。所有后续编号均在此基线上演进，严禁推倒重来或破坏 P0 已建立的不变量。

### 2.1 P0 已落地代码地图与精确契约

| 层级             | 已落地源码位置                                                                                                                                                                                                                                                                                                                                                               | 已有实现与前向预留                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 共享契约与 RPC   | [verification.ts](../packages/contracts/src/verification.ts)、[workItem.ts](../packages/contracts/src/workItem.ts)、[rpc.ts](../packages/contracts/src/rpc.ts)、[environment.ts](../packages/contracts/src/environment.ts)                                                                                                                                                   | `VerificationSpec` 含 `digestVersion: 1`、`repositories`（`1..32` 项，`{ repoKey, repoIdentity, readOnly? }`）、`checks`（`1..8` 项，`repoKey: string \| null`、`cwd?`、`timeoutSeconds` `5..1800`、`outputGuards?`）、`protectedPaths`（`0..64` 项）、`protectBaselineTests`、`baselineTestPresetVersion: 1`、`requireChanges`、`budget`（默认 `5 / 15m / 60m / 3`）。已注册 12 个 `verification.*` RPC 与 `capabilities.verifiedRuns`                                    |
| SQLite 持久化    | [230_VerificationRuns.ts](../apps/server/src/persistence/Migrations/230_VerificationRuns.ts)、[VerificationStore.ts](../apps/server/src/verification/VerificationStore.ts)                                                                                                                                                                                                   | 4 张独立表：`verification_command_approvals`（主键 `project_id, repo_identities_hash, digest_version, spec_hash`）、`verification_runs`（每张 `work_item_id` 活跃唯一部分索引 `uq_verification_runs_active_per_work_item`）、`verification_attempts`（`UNIQUE(run_id, sequence)`）、`verification_resource_cleanups`（`temp_check_dir \| git_ref \| log_dir`）                                                                                                             |
| 纯领域与哈希     | [hash.ts](../apps/server/src/verification/hash.ts)、[scopeGuard.ts](../apps/server/src/verification/scopeGuard.ts)、[decide.ts](../apps/server/src/verification/decide.ts)                                                                                                                                                                                                   | `repoIdentitiesHash` 绑定按 `repoKey` 排序的 `(repoKey, repoIdentity)`；`specHash` 绑定规范化规格并排除 `check.name` 等纯展示字段；`scopeGuard` 基于原始 `git diff-tree -r --no-renames -z`；`decide` 严格隔离 4 类原因码（代码失败、范围/证据不可信、环境/基础设施阻断、授权/终止）                                                                                                                                                                                       |
| 审批安全边界     | [VerificationCommandApprovals.ts](../apps/server/src/verification/VerificationCommandApprovals.ts)、[VerificationCommandApprovalWrites.ts](../apps/server/src/verification/VerificationCommandApprovalWrites.ts)、[no-verification-approval-writes.ts](../oxlint-plugin-t3code/rules/no-verification-approval-writes.ts)                                                     | 写服务与只读校验物理拆离；Oxlint 规则静态限制只有 `ws.ts` 与服务装配层可导入 `VerificationCommandApprovalWrites`，禁止任何 MCP、Workflow 或 Agent 路径自批命令                                                                                                                                                                                                                                                                                                             |
| 状态机与隔离执行 | [VerificationService.ts](../apps/server/src/verification/VerificationService.ts)、[VerificationExecutor.ts](../apps/server/src/verification/VerificationExecutor.ts)、[VerificationChecks.ts](../apps/server/src/verification/VerificationChecks.ts)、[VerificationWorkspaceMaterializer.ts](../apps/server/src/verification/VerificationWorkspaceMaterializer.ts)           | 独立于 `WorkflowRuntime` / Labs 的轻量 SQLite 状态机 + 按需 `FiberMap`；状态枚举为 `queued -> preparing -> agent_running -> checkpoint_wait -> checking -> finalizing -> passed \| failed \| paused \| stopping -> cancelled`；`prepareCheckWorkspace` 已返回 `{ rootDir, repoDirsByKey }` 并封装 Effect `Scope` 清理与 `verification_resource_cleanups` 兜底                                                                                                              |
| 编排隔离与快照   | [managedExecutionThread.ts](../apps/server/src/orchestration-v2/managedExecutionThread.ts)、[Orchestrator.ts](../apps/server/src/orchestration-v2/Orchestrator.ts)、[CheckpointService.ts](../apps/server/src/orchestration-v2/CheckpointService.ts)                                                                                                                         | 验证线程在 9 处后台服务（Bot / Milestone / IdleCompaction / ThreadSettlement / ProviderRuntimeRecovery / UsageLimitRecovery 等）统一排除；非终态执行线程受 `Orchestrator` 写守卫保护且数据库查询失败时 fail-closed；`CheckpointService.captureVerificationManifest` / `verifyVerificationManifest` 复用 `withWorkspaceLeases` 锁序并拒绝 `captureIncomplete`、`conversationOnly`、gitlink 与嵌套仓；隐藏 ref 为 `refs/t3/verification/<runId>/<repoKeyHash>/attempt-<seq>` |
| 工作项与三端 UI  | [WorkItemService.ts](../apps/server/src/work-items/WorkItemService.ts)、[workItem.ts](../packages/client-runtime/src/workItem.ts)、[VerificationForm.tsx](../apps/web/src/components/work-items/VerificationForm.tsx)、[VerifiedRuns.tsx](../apps/web/src/components/work-items/VerifiedRuns.tsx)、[VerifiedRun.tsx](../apps/mobile/src/features/work-items/VerifiedRun.tsx) | 共享写锁短事务全路径互斥、`review(accept)` 真实 Git 漂移复核与 `verify_only` 重验闭环、`WorkItemSummary.hasVerificationEvidence` 防历史验证误拦截普通提交、Web/Desktop 完整配置与分页日志（单页最大 64 KiB）、Mobile 实时徽章/控制/日志尾部/重验/验收与中英文 i18n                                                                                                                                                                                                         |

### 2.2 所有后续需求必须坚守的 6 条架构红线

| 红线                        | 硬性约束                                                                                                                                                                                                          |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. 宿主权威，人类签批       | Agent 永远无权调用 `VerificationCommandApprovalWrites`、自行宣称通过或跳过人工 `Accept`。任何来自 `t3.json`、AI 草拟、PR 描述或远端的命令都必须由当前宿主机人类显式批准                                           |
| 2. 绝不塞回 WorkflowRuntime | `VerificationService` 继续独立于 `Settings -> Labs -> Workflows` 开关与用户 `.ts` 热重载；数据库无未终结记录与待清理资源时零常驻后台 fiber                                                                        |
| 3. 短事务与规范锁序         | 严禁在 SQLite 事务内执行 Git、Agent 或子进程 I/O；多仓快照必须复用 `CheckpointService` 的排序租约锁序，杜绝 AB-BA 死锁                                                                                            |
| 4. 严格快照零降级           | 遇到 `captureIncomplete`、`conversationOnly`、未捕获 gitlink、越界符号链接或嵌套仓，一律阻断发绿标，禁止降级放行                                                                                                  |
| 5. 性能与上下文预算         | 严禁将验证投影写回 `work_items.item_json`；列表分页保持批量补齐零 N+1；改动 MCP 工具描述不得突破 [AgentContextBudget.test.ts](../apps/server/src/provider/AgentContextBudget.test.ts) 基线；禁止持续重绘 CSS 动画 |
| 6. 向后兼容与零残留清理     | 既有单仓 `VerificationSpec` 的 `specHash`、历史数据库记录和旧客户端解码必须 100% 兼容；所有新引入的临时目录、隐藏 ref、被测服务进程与子线程必须纳入持久化清理与超时强杀                                           |

## 3. P1 降低日常门槛并补齐交付闭环

### V1 `t3.json` 声明式验证预设与 AI 辅助草拟（人类审批生效）

#### 背景与目标

P0 每次配置新任务都需要手工填写命令、相对目录、超时与保护路径。V1 提供两种零越权快捷填充途径：从仓库 `t3.json` 读取团队维护的验证预设，以及基于当前 `WorkItem` 与项目脚本一键 AI 草拟 `VerificationDraft`。两者仅负责填充编辑态表单，**审批与启动路径 100% 复用 P0**。

#### 契约与接口设计

1. **`t3.json` 配置格式**（扩展 [T3ProjectFileLoader.ts](../apps/server/src/project/T3ProjectFileLoader.ts) 与 `t3.json` Schema）：
   - 新增可选顶级键 `verification?: { presets?: ReadonlyArray<T3VerificationPreset> }`，最多 16 个预设。
   - 每条 `T3VerificationPreset` 包含：
     - `id`: `TrimmedNonEmptyString`（`maxLength: 64`，正则 `/^[-\w.]+$/`，同文件内唯一）
     - `name`: `TrimmedNonEmptyString`（`maxLength: 120`）
     - `description?`: `TrimmedNonEmptyString`（`maxLength: 300`）
     - `checks`: `1..8` 项，字段与 `VerificationCheckSpec` 对齐（`id?` 省略时自动按 `check-1..N` 生成、`name`、`repoKey?` 省略时默认为当前目标仓 `repoKey`、`command`、`cwd?`、`timeoutSeconds?` 默认 `180`、`outputGuards?`）
     - `protectedPaths?`: 字符串数组（`0..64` 项，默认叠加或替换规则明确为**显式覆盖默认列表**，若字段省略则沿用 `DEFAULT_VERIFICATION_PROTECTED_PATHS`）
     - `protectBaselineTests?`: boolean（默认 `true`）
     - `requireChanges?`: boolean（默认 `true`）
     - `budget?`: `Partial<VerificationBudget>`（缺省字段回落 `DEFAULT_VERIFICATION_BUDGET`）
2. **扩展 `VerificationInspectProjectResult`**（[verification.ts](../packages/contracts/src/verification.ts)）：
   - 追加可选字段 `presets: Schema.optionalKey(Schema.Array(VerificationProjectPreset))` 与 `presetError: Schema.optionalKey(Schema.NullOr(Schema.String))`。
   - `t3.json` 缺失时两者均省略；`t3.json` 存在但 `verification` 段格式非法时，**不令整个 `inspectProject` 返回 `eligible: false`**，而是保留正常 `eligible`/`repository`，通过 `presetError` 返回可诊断错误说明（长度截断至 500 字符），避免坏配置阻断手工填写。
3. **新增只读草拟 RPC `verification.suggestSpec`**：
   - 输入：`{ workItemId: WorkItemId, projectId: ProjectId }`；权限：`orchestration:read`（不需要 `terminal:operate`，因为它不执行也不审批任何命令）。
   - 输出：`{ draft: VerificationSuggestedDraft, rationale: string, detectedSources: ReadonlyArray<string> }`。
   - 服务端实现：调用 `WorkItemService.get(workItemId)` 校验项目归属（拒绝归档或跨项目），只读探测项目根目录元数据文件（固定白名单：`package.json`、`Makefile`、`pyproject.toml`、`Cargo.toml`、`go.mod`、`t3.json`，单文件读取上限 32 KiB，不执行任何仓库脚本），复用 [TextGeneration.ts](../apps/server/src/textGeneration/TextGeneration.ts)（超时上限 30 秒，严格结构化 JSON 输出校验），返回符合 `VerificationCheckSpec` 路径与字面量约束的草拟结果；若输出含越界 `cwd`（如 `..`、绝对路径）或非法字段，服务端必须丢弃/纠正或返回受控 `VerificationError(code: "execution")`。

#### 状态与安全约束

- **严禁自动审批**：无论是选中 `t3.json` 预设还是点击「AI 草拟」，填充表单后必须清空当前已锁定的 `approval` 状态（`setApproval(undefined)`），强制用户审阅完整命令并主动点击「批准规格」走 `verification.approveSpec`。
- **匹配已有审批**：若预设或草拟填充出的规范化规格与 `inspection.approvedSpecs` 中某条完全同构，也**不要静默跳过审阅直接触发启动**；仅允许用户审阅后点击「批准规格」（后端幂等复用/刷新审批）或从「已审批规格」列表显式点击「使用」。
- **静态隔离**：`suggestSpec` 与 `T3ProjectFileLoader` 绝不可导入 `VerificationCommandApprovalWrites`（由 `t3code/no-verification-approval-writes` 守卫）。

#### 三端交互与禁止事项

- **Web / Desktop**（[VerificationForm.tsx](../apps/web/src/components/work-items/VerificationForm.tsx)）：
  - 在表单顶部提供「预设模板」下拉/按钮区（仅 `presets.length > 0` 时展示）与「AI 草拟建议」按钮；若 `presetError` 非空，在预设区以静态告警条展示错误。
  - 若表单当前已填写非空命令，点击应用预设或 AI 草拟覆盖前须有轻提示或明确替换反馈，并清楚展示「来自 `t3.json` / AI 建议，批准前请核对命令」。
  - 命令与提示路径保持 `data-privacy="message"`，零持续重绘动画。
- **Mobile**：不新增复杂表单编辑与预设编辑器，保持零回归。
- **不要做**：不要通过执行仓库 `npm run` / `python` 来探测脚本；不要在 `t3.json` 中支持动态环境变量插值或任意 JS 钩子。

#### 验收清单

- [ ] 在测试仓库编写含 2 个合法预设的 `t3.json`（覆盖多条 Check、`cwd`、`outputGuards`、`protectedPaths`、`budget`）。打开配置可切换预设填充全部字段；填充后「开始验证运行」仍禁用，必须人工点击「批准规格」后才可启动。
- [ ] 修改 `t3.json` 中某条预设命令后重新打开配置，确认无法沿用旧 `specHash` 直接启动，必须重新批准。将 `t3.json` 的 `verification` 段改为非法 JSON 或越界 `cwd: "../escape"`，确认页面展示 `presetError` 且手工填写与审批流程不受阻断。
- [ ] 点击「AI 草拟建议」后，基于 `WorkItem` 描述和 `package.json` 生成结构化检查项填入表单并标明待审来源；模拟无可用文本模型、请求超时和模型输出非法路径三种故障，确认均给出清晰错误提示且不丢失表单已有内容。
- [ ] 验证 `suggestSpec` 跨项目 `workItemId` 请求被拒，且 `t3code/no-verification-approval-writes` 与 `RpcAuthorization.test.ts` 全部通过。

```sh
./vp test run apps/server/src/verification/VerificationCommandApprovalWrites.test.ts apps/server/src/work-items/WorkItemService.test.ts apps/server/src/auth/RpcAuthorization.test.ts packages/client-runtime/src/workItem.test.ts
./vp run test:browser:local apps/web/src/components/ChatView.browser.test.tsx
```

---

### V2 手机端复用已审批规格一键启动 Verified Run

#### 背景与目标

P0 移动端支持查看状态、暂停/恢复/停止、看日志尾部、漂移重验与验收，但不能发起首次 Verified Run。V2 允许用户在手机上直接选用**已在宿主机审批且匹配当前仓库身份的规格**一键发起运行，兼顾移动操作效率与安全边界（手机端不开放容易误触的原始 Shell 命令编辑与审批写入）。

#### 契约与权限设计

- **无需新增服务端 RPC**：直接复用 `verification.inspectProject`（返回 `eligible`、`repository`、`approvedSpecs`）与 `verification.start`（需同时具备 `orchestration:operate` 与 `terminal:operate` 权限）。
- **共享派生函数**（[packages/client-runtime/src/workItem.ts](../packages/client-runtime/src/workItem.ts)）：
  - 新增纯函数 `matchingApprovedVerificationSpecs(inspection)`：仅过滤出 `entry.spec.repositories.length === 1` 且 `(repoKey, repoIdentity.kind, repoIdentity.canonicalId)` 与 `inspection.repository` 完全一致的已审批规格，并按 `approvedAt` 降序排列。
  - 启动时必须原样提交选中的 `entry.spec`（**严禁经过草稿重建**，防止丢失可选 `outputGuards` 或 `readOnly` 导致 `specHash` 不匹配）。

#### 三端交互与边界裁决

- **触发位置**（[WorkItemsScreen.tsx](../apps/mobile/src/features/work-items/WorkItemsScreen.tsx) 与 [VerifiedRun.tsx](../apps/mobile/src/features/work-items/VerifiedRun.tsx)）：
  - 仅在 `capabilities.verifiedRuns === true`、卡片未归档、非 `done`、无活跃/暂停/停止中验证、无待接受 verified submission、且符合当前外部交付准入规则（V4 合入前需 `!item.delivery`）时展示启动入口。
  - 打开后先调用 `verification.inspectProject({ projectId: item.projectId })`：
    - 若 `!inspection.eligible`：展示 `inspection.reason` 说明原因，隐藏启动按钮。
    - 若 `matchingApprovedVerificationSpecs(inspection).length === 0`：展示明确引导文案「当前仓库暂无已审批验证规格，请先在桌面端或 Web 端配置并审批」，不展示伪造按钮。
    - 若存在 1 条及以上匹配规格：列出每条规格的命令预览（等宽字体截断）、12 位短 `specHash` 与本地化审批时间，支持单选规格、选择执行模型（复用手机端现有可用模型选择逻辑）与运行时模式（默认 `approval-required`），点击「开始验证运行」以幂等 `commandId` 调用 `verification.start`。
- **权限与错误处理**：
  - 缺少 `orchestration:operate` 或 `terminal:operate` 权限时禁用启动按钮并给出权限说明。
  - 若发起瞬间审批刚在桌面端被撤销（服务端返回 `approval_required`）或任务刚被编辑（返回 `conflict`），展示清晰错误并自动刷新 `inspectProject` 与任务详情，不残留脏状态。
- **颜色与样式规范**：严格使用 `apps/mobile/generated-uniwind-themes.css` 中存在的语义 token（如 `bg-subtle`、`text-foreground-muted`、`bg-adaptive-emerald-500-a12-a16`、`text-adaptive-emerald-700-300`、`bg-warning`、`text-warning-foreground`、`bg-danger`、`text-danger-foreground`），禁止使用不存在的 `text-destructive` 或 `text-success-foreground`。
- **不要做**：不要在手机端新增命令编辑表单或 `verification.approveSpec` 审批入口（留给桌面/Web，防止手机小屏误批高危命令）。

#### 验收清单

- [ ] 在 Web 端对目标单仓批准 2 份不同规格。切到手机端打开该项目的待办卡片，准确展示 2 份匹配规格（命令预览、短哈希、审批时间），选择其一与模型后一键启动，手机端实时推进状态并能执行暂停/恢复/停止、查看日志尾部与最终验收。
- [ ] 在桌面端撤销其中 1 份规格后，手机端尝试启动该已选规格被服务端 `approval_required` 拦截并自动刷新列表；当项目无匹配审批、项目为多仓/Scratch、用户缺权限或旧服务端未开启 `verifiedRuns` 时，入口分别正确禁用或隐藏。
- [ ] 在 Android 真机或模拟器走完完整流程，验证亮色/暗色主题、中英文切换、长命令换行/截断与 48dp 触控热区，执行 `mobile:audit` 无新增高优问题。

```sh
./vp test run packages/client-runtime/src/workItem.test.ts apps/server/src/auth/RpcAuthorization.test.ts
```

---

### V3 零上下文只读独立 Verifier 盲审

#### 背景与目标

确定性命令可拦住编译/单测失败，但无法判断代码改动是否偷换了需求验收标准或引入未测逻辑漏洞。V3 在确定性 Checks 全部通过后增加可选的第二道**零上下文、严格只读** Verifier 盲审门禁，由独立模型只看「需求规格 + 不可变候选 `git diff` + Check 摘要」给出结构化 Pass/Fail 裁决，绝不暴露执行器 Agent 的辩解历史。

#### 契约与状态机设计

1. **契约扩展**（[verification.ts](../packages/contracts/src/verification.ts)）：
   - `VerificationSpec` 新增可选字段 `blindReview: Schema.optionalKey(VerificationBlindReviewSpec)`：
     ```ts
     export const VerificationBlindReviewSpec = Schema.Struct({
       enabled: Schema.Boolean,
       modelSelection: ModelSelection, // 指定盲审模型，可与执行器不同
       timeoutSeconds: boundedInt(30, 600), // 默认 180
     });
     ```
   - **哈希兼容规则**（[hash.ts](../apps/server/src/verification/hash.ts)）：当 `blindReview` 省略或 `enabled === false` 时，规范化阶段省略该键，保证所有未启用盲审的既有单仓 `specHash` 与 P0 字节级完全一致；当 `enabled === true` 时，`blindReview` 整体纳入 `specHash`。
   - `VerificationRunStatus` 新增状态 `"reviewing"`（并同步纳入 SQLite 迁移的活跃部分索引 `idx_verification_runs_active_status` 与 `uq_verification_runs_active_per_work_item`，**新建顺延编号迁移重建索引，绝不修改已发布的 `230_VerificationRuns.ts`**）。
   - `VerificationReasonCode` 新增：
     - 代码类失败（第 1 类，允许有界返工）：`"review_rejected"`
     - 基础设施/环境类失败（第 3 类，立即 `pause`，不消耗连续代码失败次数）：`"review_unavailable"`
   - `VerificationAttempt` 新增可选字段：
     - `blindReview: Schema.optionalKey(Schema.NullOr(VerificationBlindReviewResult))`，含 `{ verdict: "pass" | "fail", summary: string, findings: ReadonlyArray<{ severity: "blocking" | "warning", file?: string, message: string }>, reviewThreadId: ThreadId | null, durationMs: number }`。
     - `phase` 扩展为 `["editing", "capturing", "checking", "reviewing", "decided"]`。
2. **状态流转与隔离执行**：
   - `checking` 全部 Check 通过且 Agent 工作树未漂移后：
     - 若未启用盲审 -> 直接转 `finalizing`（与 P0 100% 相同）。
     - 若启用盲审 -> 原子转 `reviewing`（写入稳定 `review_thread_id` / `review_command_id` / `review_message_id` 防重启重放）。
   - 宿主基于已通过检查的不可变 `CandidateManifest`（在独立临时检出目录只读挂载，**不指向可写 Agent 工作区**），以 `readOnlyWorkspace: true`、`runtimeMode: "approval-required"`（或禁止一切写文件/终端工具的只读 toolOverrides）、`outputSchema` 强制 JSON Schema 结构化输出、且标记 `verificationRun: { workItemId, runId }` 启动全新零上下文 Verifier 线程。
   - **输入严格白名单**：仅包含（a）冻结 `specRevision` 对应的 `WorkItem` 标题/描述/约束/验收标准；（b）由不可变 `baselineTreeSha..candidateTreeSha` 生成的统一 diff（超长按文件上限截断并显式标注截断）；（c）确定性 Check 通过清单与耗时。**绝对禁止**传入执行器线程的聊天记录、思考过程或自述总结。
   - **裁决逻辑**：
     - `verdict === "pass"` 且复核 Agent 工作树仍未漂移 -> 转 `finalizing` -> `accept_for_review`（仍进 `in_review`，由人类 `Accept`）。
     - `verdict === "fail"` -> 判 `reasonCode: "review_rejected"`，将结构化 `findings` 拼入 `formatReworkFeedback` 送回执行器进入下一轮有界返工（受 `maxAttempts` 与 `maxConsecutiveFailures` 约束）。
     - Verifier 模型报错、超时、输出不合 Schema 或被外部干扰 -> 判 `reasonCode: "review_unavailable"` 直接 `pause`，不计入 `consecutiveCodeFailures`。
3. **取消、暂停与崩溃恢复**：
   - `reviewing` 阶段支持 `pause` / `cancel` / `spec_changed`：中断 Verifier 线程并确认其活跃 Run 与子任务全部收敛后，才将运行置为 `cancelled` 或 `paused`。
   - 进程在 `reviewing` 崩溃重启时：若 `review_thread_id` 已有终态结构化输出则复用，否则若未超总截止时间重新发起一次幂等盲审（或直接转 `paused(review_unavailable)` 避免重复扣费，**二选一锁定为：直接转 `paused(review_unavailable)` 等用户点恢复，与 `checking` 的 `crash_during_check` 语义对称**）。
   - `verify_only` 模式下：若冻结原规格启用了 `blindReview`，重验同样执行确定性 Checks + 盲审；未启用则不执行。

#### 三端交互与禁止事项

- **Web / Desktop**：`VerificationForm` 增加「启用独立盲审」开关与盲审模型选择器；`VerifiedRuns` 展示「盲审中」状态与每轮 `blindReview.summary` / `findings` 列表。
- **Mobile**：`VerifiedRun` 展示「盲审中」状态徽章与盲审发现摘要（只读）。
- **不要做**：不要允许 Verifier 执行修改文件/写磁盘的命令；不要允许 Verifier 覆盖失败的确定性 Check；不要把执行器对话历史喂给 Verifier。

#### 验收清单

- [ ] 确定性 Check 失败时绝不进入 `reviewing`；Check 全过后进入 `reviewing`，Verifier 仅收到需求规格与不可变 diff，收不到执行器聊天记录且无法修改工作树。
- [ ] 模拟 Verifier 返回 `verdict: "fail"` 及 2 条 `blocking` findings -> 运行自动携带 findings 返工；返工后 Verifier 返回 `verdict: "pass"` -> 写入含 `blindReview` 证据的 verified submission 进入 `in_review`（不自动 `done`）。
- [ ] 模拟 Verifier 超时、返回非 JSON 文本与模型调用失败 -> 均归类 `review_unavailable` 并 `pause`，`consecutiveCodeFailures` 不增加。
- [ ] 在 `reviewing` 阶段分别执行 `cancel`、需求 `update`（`spec_changed`）和进程重启恢复 -> Verifier 线程可靠中断并释放独占锁，崩溃恢复落入 `paused(review_unavailable)` 不静默重跑扣费；未启用盲审的既有单仓 `specHash` 与 P0 回归测试零变化。

```sh
./vp test run apps/server/src/verification/verificationDomain.test.ts apps/server/src/work-items/WorkItemService.test.ts apps/server/src/orchestration-v2/ThreadManagementService.test.ts apps/server/src/persistence/Migrations.test.ts
```

---

### V4 打通外部 Delivery 卡片（GitHub Issue / MEP ONES）

#### 背景与目标

P0 主动拦截了所有 `item.delivery !== undefined` 的卡片，导致绑定了 GitHub Issue 或 MEP ONES 的日常需求无法使用 Verified Runs。V4 解除单仓外部交付卡片的限制，并严格保证验证状态机与 `DeliverySyncReactor` / `MeituanRelease` 不冲突、不互相覆盖状态。

#### 契约与业务规则锁定

1. **准入条件**（[VerificationService.ts](../apps/server/src/verification/VerificationService.ts)、[WorkItemService.ts](../apps/server/src/work-items/WorkItemService.ts)）：
   - 移除 `item.delivery !== undefined` 的无条件拦截。
   - **保留并校验**：项目仍须通过当前有效仓库准入校验（M1 合入前为单仓 Git 项目；M1 合入后支持合规多仓），且卡片状态不得为 `done` 或已归档，且当前不得存在任何活跃普通 `executions`（`running / starting / recovering`）。
2. **与外部 Delivery 的互斥矩阵**（更新 [WorkItemService.ts](../apps/server/src/work-items/WorkItemService.ts) 与 [decide.ts](../apps/server/src/work-items/decide.ts)）：
   - 当验证处于非终态（`queued..stopping` / `paused`）或 `in_review` 持有未接受 `verificationEvidence` 时：
     - 拒绝普通 `start`、`start_delivery`（针对同一卡片二次启动）、普通 `submit`、`complete_todo`、`archive`（活跃期拒，待接受期允许）与 Bot Todo 线程挂载。
     - **允许只读同步类元数据更新**：`DeliverySyncReactor` 对 `delivery` 进度（如 PR 状态、CI 检查、发布同步状态）的后台刷新**不得递增 `specRevision`**，也不得把活跃验证误标为 `spec_changed` 或清空 `submission.verificationEvidence`。
   - **允许需求编辑**：用户主动 `update` 需求正文/约束/验收标准导致 `specRevision` 递增时，按既有规则原子将活跃验证标 `spec_changed` 并转 `stopping`，或将已有 verified submission 清空并标旧运行 `spec_changed`。
   - **验收衔接**：用户在 `in_review` 点击 `Accept` 时，先执行 P0 既有的 `verifyForAcceptance` 真实 Git 漂移复核；一致则置为 `done` 并写入 `acceptedBundleSha` / `acceptedVerifiedAt`，同时触发既有 `delivery` 后续推进（例如 `requirementGroup("done", deliverySummary)` 进入 `release` 或 `done`，绝不破坏 `MeituanRelease` / PR 关联逻辑）。
   - **退回与普通执行恢复**：用户点击 `Request changes` 清空 `submission` 后，卡片退回 `in_progress`，此时 `hasVerificationEvidence` 不再为真，用户既可发起普通执行，也可发起新一轮 Verified Run。

#### 三端交互与禁止事项

- **Web / Desktop**（[WorkItemsPage.tsx](../apps/web/src/components/work-items/WorkItemsPage.tsx)）与 **Mobile**（[WorkItemsScreen.tsx](../apps/mobile/src/features/work-items/WorkItemsScreen.tsx)、[RequirementsScreen.tsx](../apps/mobile/src/features/requirements/RequirementsScreen.tsx)）：
  - 移除 `!item.delivery` 对 Verified Runs 区块的屏蔽；在交付卡片详情页同时清晰区分「验证运行状态」与「外部交付阶段（PR / 合并 / 发布 / 同步）」。
  - 验证通过进入 `in_review` 时，仍展示 `Accept` / `Request changes` 与漂移重验入口；禁止在未接受前触发跳过验收的普通交付提交。
- **不要做**：不要在 `Accept` 时自动合并 GitHub PR 或自动触发美团 MCM 发布计划；不要让 `DeliverySyncReactor` 的轮询刷新触发 `spec_changed`。

#### 验收清单

- [ ] 在绑定单仓 GitHub Issue 与单仓 MEP ONES 的交付卡片上，完整走通「配置审批 -> 启动 Verified Run -> 通过进 `in_review` -> 改盘阻断 `Accept` -> `verify_only` 重验通过 -> 人工 `Accept` -> 卡片进入 `done` 并按既有 `deliverySummary` 落入正确 `requirementGroup`」。
- [ ] 在验证运行期间触发 `DeliverySyncReactor` 同步刷新（例如更新 PR/发布摘要），验证运行不被中断、不误标 `spec_changed`、`verificationEvidence` 不丢失；主动 `update` 递增 `specRevision` 时仍准确触发 `spec_changed` 停止。
- [ ] 验证活跃或 `in_review` 持有验证证据时，普通 `start`、`start_delivery`（重复命中同卡片）、普通 `submit`、`complete_todo` 与 Bot Todo 关联均被服务端拒绝；多仓外部交付卡片（在 M1 合入前）被准入层明确拒绝并展示原因。

```sh
./vp test run apps/server/src/work-items/WorkItemService.test.ts packages/client-runtime/src/workItem.test.ts apps/server/src/workflows/MeituanReleasePrep.test.ts
./vp run test:browser:local apps/web/src/components/ChatView.browser.test.tsx
```

---

## 4. P1.5 多仓库组合验证（单 Agent 跨多仓 Task Folder）

### M1 激活多仓前向预留，实现单 Agent 跨多仓组合验证

#### 背景与目标

P0 已在契约、SQLite、审批摘要与 Materializer 抽象中预留了全部 4 项多仓扩展口，仅在运行时限制单仓。M1 激活这些预留口，支持**单个 Agent 在同一受管多仓 Task Folder 中协同改动多个仓库（如 `api/` + `web/` 或主仓 + `--track` 外部仓）**，并通过宿主 L1 分仓单测 + L2 跨仓契约 + L3 前后端联调 E2E 的组合验收。

#### 契约与准入规则锁定

1. **扩展 `VerificationInspectProjectResult`**（[verification.ts](../packages/contracts/src/verification.ts)）：
   - 保留单仓字段 `eligible`、`reason`、`repository`（单仓时仍填唯一仓库，多仓合格时 `repository` 置为 `null` 或首仓需明确锁定：**多仓合格时 `eligible: true`，`repository: repositories.length === 1 ? repositories[0] : null`，并新增 `repositories: Schema.optionalKey(Schema.Array(VerificationInspectedRepository))`**，其中每项含 `{ repoKey, repoIdentity, defaultBranch, checkoutRootLabel, eligible, reason }`，确保旧客户端看到 `repository: null` 不会误按单仓处理）。
   - **严格准入与拒绝清单**（[VerificationExecutor.ts](../apps/server/src/verification/VerificationExecutor.ts)）：
     - 选中的仓库数必须在 `1..32` 内，且至少包含 1 个 `readOnly !== true` 的可写仓。
     - 拒绝项目内任意两个选中仓共享同一 `gitCommonDir`（防独立 checkout 相互写坏同一对象库/ref）。
     - 拒绝选中任意无初始 commit、未初始化 Git、含未隔离嵌套仓或含 gitlink（`160000`）的仓库。
     - 拒绝非 Git 项目根下依赖「指向原目录的可写软链」实现共享的布局（无法提供写入隔离的布局在启动前直接拒绝；若需共享根只读输入文件，须显式声明并在验证目录以只读副本注入且纳入 `specHash`，M1 默认不自动创建指向原目录的可写软链）。
     - **严禁静默过滤**：不得沿用 [TaskFolders.ts](../apps/server/src/workspace/TaskFolders.ts) 跳过无 commit 仓的宽松策略或 `CheckpointCaptureService` 的动态重算；计划仓库集合、执行工作区检出集合与快照捕获集合必须 100% 集合相等，缺一即失败（`environment_blocked` / `candidate_incomplete`）。
2. **三层 Check 拓扑与联调服务契约**：
   - `VerificationCheckSpec` 保持既有字段，可选追加 `serviceCommand?: string` / `readinessUrl?: string` / `readinessTimeoutSeconds?: number` 或在 `VerificationSpec` 新增可选 `services?: ReadonlyArray<VerificationManagedServiceSpec>`（**锁定为在 `VerificationSpec` 新增可选 `services` 数组，最多 4 个受管被测服务**，每个含 `{ id, name, repoKey, command, cwd?, readiness: { type: "tcp", portOffset: 0..19 } | { type: "http", portOffset: 0..19, path: string }, startupTimeoutSeconds: 5..120 }`，纳入 `specHash`；缺省省略时对既有单仓 `specHash` 零影响）。
   - **端口隔离**：每次检查批次由宿主动态分配一段本机空闲端口或基准端口环境变量 `T3_VERIFY_PORT_BASE`（以及 `T3_VERIFY_PORT_<SERVICE_ID>`）注入给所有服务进程与 Check 进程，禁止硬编码共享全局端口导致并行验证互撞。
   - **执行拓扑**：
     - **L1（`repoKey !== null`）**：在 `repoDirsByKey.get(repoKey)` 执行；若同批全部 Check 均为无副作用声明或按 `VerificationSpec` 顺序执行，**锁定顺序为：先按 `checks[]` 声明顺序执行（或仅当未来显式开启并行标志时并发），任一失败即短路跳过后续检查（保持 P0 `skipped: true` 确定性语义）**；每个检查结果精确携带 `repoKey` 归因。
     - **L2 / L3（`repoKey === null`）**：在组合验证目录 `rootDir` 执行；当 `services` 非空时，宿主先在 `rootDir` 对应的仓目录启动全部受管服务进程组并等待全部就绪探针通过，在 `Effect.ensuring` / `Scope` 退出时强杀全部服务进程组（POSIX 进程组杀灭），服务崩溃或就绪超时直接归类 `environment_blocked`。
3. **多仓原子快照与持久化清理**（[CheckpointService.ts](../apps/server/src/orchestration-v2/CheckpointService.ts)、[VerificationWorkspaceMaterializer.ts](../apps/server/src/verification/VerificationWorkspaceMaterializer.ts)）：
   - `captureVerificationManifest` / `verifyVerificationManifest` 必须复用 `withWorkspaceLeases` 对全部 `repositories` 按规范路径排序后加锁捕获，杜绝 AB-BA 死锁。
   - 逐仓写入 `refs/t3/verification/<runId>/<repoKeyHash>/attempt-<seq>`；若第 `k` 个仓库失败或出现 `captureIncomplete` / gitlink / 嵌套仓，必须在退出前清理并登记补偿第 `1..k-1` 仓刚发布的未记录 ref，绝不返回部分成功的 Manifest。
   - `host_bindings_json` 按 `repoKey` 排序持久化全部仓库的 `{ repoKey, repoIdentity, readOnly?, cwd, identity }`（含各自 `commonDir`）；`registerRunArtifactsCleanup` 遍历全部绑定仓注册 `git_ref` 清理与组合 `temp_check_dir` 清理，重验链保留全部祖先基线中引用的跨仓 ref。
   - **范围守卫与 `requireChanges`**：
     - `readOnly: true` 仓出现任何树差异（增删改/模式变更/符号链接）立即触发 `protected_path_changed`。
     - `requireChanges: true` 要求选中的**可写仓中至少一个**存在真实树差异。
     - `verify_only` 固定继承原选中仓集合、原逐仓 `baseCommitSha` / `baselineTreeSha` 与原冻结规格；仓库增删或任一仓身份变更必须发起新 `agent_loop`。
   - **组合目录物化**：`VerificationWorkspaceMaterializer.prepareCheckWorkspace(manifest, options)` 为 `manifest.repoSnapshots` 中每个仓在受管 `rootDir/<safeRepoDir>` 下创建独立 detached Git worktree（默认**不执行**自定义 `worktreeLayout.create/remove`），并校验 `resolveCheckCwd` 对 `repoKey: null` 限制在 `rootDir` 内、对具名 `repoKey` 严格限制在 `repoDirsByKey.get(repoKey)` 内。

#### 三端交互与禁止事项

- **Web / Desktop**：
  - `VerificationForm` 在多仓项目下展示仓库选择列表（勾选纳入验证、只读开关、展示每仓 `repoKey` 与规范身份），每条 Check 可选目标仓库（具体 `repoKey` 或「组合根目录」），`protectedPaths` 支持按仓配置或应用到全部可写仓，折叠区支持配置受管联调服务（`services`）。
  - `VerifiedRuns` 展示每仓基线/候选短 SHA、按仓分组的变更与违规路径、以及带 `repoKey` 标注的检查结果与分页日志。
- **Mobile**：`VerifiedRun` 按仓库展示多仓摘要（仓库数、逐仓短 SHA、按仓检查结果与漂移提示），保持紧凑排版并通过 `mobile:audit`。
- **不要做**：不要在验证目录中执行不受控的 `worktreeLayout.create`；不要复用原工作区的可写软链；不要破坏单仓项目的默认 `repoKey: "."` 体验与既有 `specHash`。

#### 验收清单

- [ ] **真实双仓端到端闭环（`api` + `web`）**：配置 L1 `api` 单测、L1 `web` 单测、L2 跨仓契约检查与 L3 联调服务 E2E。第 1 轮故意破坏跨仓契约被 L2 拦住并携带精确归因自动返工；第 2 轮修复通过进入 `in_review`。
- [ ] **只读仓与漂移防线**：在 `readOnly: true` 仓库修改任意文件立即触发 `protected_path_changed` 阻断；在 Checks 运行期间修改任一选中仓库触发 `workspace_changed`；进入 `in_review` 后修改任一仓触发 `Accept` 阻断，点击 `verify_only` 重验继承原逐仓基线，通过后成功 `Accept`。
- [ ] **原子回滚与崩溃回收**：注入第 2 仓 `captureIncomplete` / gitlink 失败，验证第 1 仓已建 ref 被彻底清理；在 L3 联调服务运行中触发超时、取消和进程重启，验证受管服务进程树被强杀且全部临时多仓目录与 ref 归零。
- [ ] **兼容性与三端实测**：全部既有单仓测试与旧单仓 `specHash` 回归零变化；Web 浏览器与 Android 模拟器实测通过，中英文文案完整。

```sh
./vp test run apps/server/src/verification/VerificationWorkspaceMaterializer.test.ts apps/server/src/verification/verificationDomain.test.ts apps/server/src/orchestration-v2/CheckpointService.test.ts apps/server/src/work-items/WorkItemService.test.ts packages/client-runtime/src/workItem.test.ts
./vp run test:browser:local apps/web/src/components/ChatView.browser.test.tsx
```

---

## 5. P2 多 Agent 组装与高阶验证能力

### F1 多 Agent 分仓并行与宿主组装联调门禁

#### 背景与目标

前置依赖：**M1 已合入 `main`**。在大型前后端/多服务需求中，允许为每个可写 `repoKey` 分配独立执行器（可指定不同模型与分工说明），并行完成各仓修改与 L1 自验，再由宿主把各仓通过 L1 的候选提交组装成一份统一 `CandidateManifest` 跑 L2 契约与 L3 联调门禁。

#### 契约与状态机设计

1. **契约扩展**（[verification.ts](../packages/contracts/src/verification.ts)）：
   - `VerificationStartInput` 保留 `participant`（单执行器模式），新增可选 `repoParticipants: Schema.optionalKey(Schema.Record(VerificationRepoKey, WorkItemParticipant))`（两者互斥；启用 `repoParticipants` 时必须精确覆盖 `spec.repositories` 中全部 `readOnly !== true` 的可写仓，且不可为 `readOnly: true` 仓分配执行器）。
   - 新增持久化子轨道表 `verification_repo_tracks`（顺延新迁移编号，外键联删 `verification_runs(id)`）：记录 `(run_id, repo_key, thread_id, launch_command_id, executor_run_id, status, latest_snapshot_json, attempt_count, updated_at)`，保证每仓同一时刻严格只有一个写入者。
2. **两级编排语义**：
   - **Stage 1（分仓并行 + L1 门禁）**：宿主为每个可写仓并行准备独立 worktree 并调度对应执行器；单仓完成后先跑该仓的 L1 Checks（`check.repoKey === repoKey`），失败则仅在该仓内有界返工，**任何单一仓库通过 L1 绝不把卡片推入 `in_review`**。
   - **Stage 2（宿主组装 + L2/L3 门禁）**：当全部可写仓均持有最新通过 L1 的不可变 `VerificationRepoSnapshot` 后，宿主将各仓快照合并为统一 `VerificationCandidateManifest`（验证各仓工作树仍未漂移），经 `VerificationWorkspaceMaterializer` 物化组合目录并运行 L2 跨仓契约与 L3 联调 E2E。
   - **联调失败定向返工**：若 L2/L3 失败，宿主把结构化诊断（失败检查、日志尾部、涉及仓库快照摘要）同步发往全部可写仓执行器（或按失败配置标注的责任仓），消耗父运行 1 次全局组装尝试并重新进入 Stage 1/2，统一受父运行 `budget`（`maxAttempts` / `maxWallMinutes` / `maxConsecutiveFailures`）封顶。
   - **原子停止与恢复**：`pause` / `cancel` / `spec_changed` / `budget_exhausted` 必须广播中断全部 `verification_repo_tracks` 线程及委派子任务，所有子线程均收敛后才从 `stopping` 转 `cancelled`；`managedExecutionThread` 守卫同时覆盖所有活跃子轨道线程。
3. **分仓交付与 PR 衔接**：
   - 审阅面板逐仓展示 `{ repoKey, branch, baseCommitSha, candidateCommitSha, checkpointRef }`，提供一键跳各仓执行会话及基于已验收提交创建分仓 PR 前的树一致性复核（可衔接 [MeituanRelease.ts](../apps/server/src/workflows/MeituanRelease.ts)）。

#### 验收清单

- [ ] 启动双仓双 Agent（`api` + `web`）并行验证：两仓独立 worktree 并行通过 L1 -> 宿主组装跑 L2/L3 -> 模拟 L2 失败触发定向返工 -> 返工后 L2/L3 通过生成统一 verified submission 进入 `in_review`。
- [ ] 单仓通过 L1 时确认卡片仍停留在 `in_progress` 且无 verified submission；中途执行 `cancel` / 需求编辑 / 某仓超时且拒绝退出时，所有活跃子轨道线程均保持独占直至全部收敛后才释放锁。
- [ ] 验收阶段改脏任意一仓的 worktree，精确提示对应漂移 `repoKey` 并阻断 `Accept`，`verify_only` 基于全部最新组装快照重验通过后可成功 `Accept`。

```sh
./vp test run apps/server/src/verification/verificationDomain.test.ts apps/server/src/verification/VerificationWorkspaceMaterializer.test.ts apps/server/src/work-items/WorkItemService.test.ts apps/server/src/persistence/Migrations.test.ts
```

---

### F2 量化优化模式（Keep-or-Revert / 指标驱动迭代）

#### 背景与目标

性能优化、包体积压缩、基准提分与测试覆盖率提升不是二元 Pass/Fail，需要宿主基于确定性指标持续保留最优快照、并在劣化或破坏功能时自动回滚（Keep-or-Revert 闭环）。

#### 契约与执行语义锁定

1. **契约扩展**（[verification.ts](../packages/contracts/src/verification.ts)）：
   - `VerificationRunMode` 扩展为 `["agent_loop", "verify_only", "optimize"]`（注：`optimize` 模式下仍可使用 `verify_only` 对最优快照重验）。
   - `VerificationSpec` 新增可选 `optimization: Schema.optionalKey(VerificationOptimizationSpec)`（省略时不影响既有 `specHash`）：
     ```ts
     export const VerificationOptimizationSpec = Schema.Struct({
       metricCheckId: CheckId, // 必须命中 checks[] 中的某一条
       extractor: Schema.Union(
         Schema.Struct({
           type: Schema.Literal("regex"),
           pattern: TrimmedNonEmptyString,
           group: boundedInt(1, 5),
         }),
         Schema.Struct({ type: Schema.Literal("json_path"), path: TrimmedNonEmptyString }), // 简单点分路径，如 "metrics.p95Ms"
       ),
       direction: Schema.Literals(["maximize", "minimize"]),
       targetValue: Schema.optionalKey(Schema.Number), // 达到即提前通过进入 in_review
       minImprovementDelta: Schema.optionalKey(Schema.Number), // 默认 > 0 严格更优
     });
     ```
   - `VerificationAttempt` 新增可选 `metricValue: Schema.optionalKey(Schema.NullOr(Schema.Number))` 与 `kept: Schema.optionalKey(Schema.Boolean)`；`VerificationRun` 新增可选 `bestAttemptId`、`bestMetricValue`、`bestBundleSha`。
2. **Keep-or-Revert 确定性规则**：
   - 在 `preparing` 冻结基线后，先在基线快照上运行一次 `metricCheckId` 记录 `baselineMetricValue`（若基线指标命令失败或无法解析有限数值，立即转 `paused(environment_blocked)`）。
   - 每轮尝试：
     - **先过硬性门槛**：全部 `checks[]` 必须全部通过、范围守卫无违规、Agent 工作树无外部漂移，且从 `metricCheckId` 完整输出流提取出有限数值（`Number.isFinite(value)`）。
     - **Keep**：满足硬性门槛且相对当前 `bestMetricValue`（首轮为 `baselineMetricValue`）严格改善至少 `minImprovementDelta` -> 宿主更新 `bestAttemptId` / `bestMetricValue` / `bestManifest`，保留当前工作树状态进入下一轮（或若达到 `targetValue` 直接以 `bestManifest` 生成 verified submission 进 `in_review`）。
     - **Revert**：硬性门槛失败、指标无法解析（`NaN` / 无匹配）或指标未严格改善 -> 宿主通过 `CheckpointService` 将执行器工作区原子回滚至当前 `bestManifest`（首轮回滚回 `baselineManifest`），并把本轮指标对比与失败原因作为反馈送入下一轮。
   - **预算结束终结规则**：达到 `maxAttempts` 或 `maxWallMinutes` 时，若存在至少 1 轮被 Keep 的 `bestAttemptId`，则基于 `bestManifest`（复核工作区与 `bestManifest` 一致）生成 verified submission 推进至 `in_review`；若全程无任何更优解，则终结为 `failed(budget_exhausted)`。
   - **防 ReDoS**：正则提取必须限制 pattern 长度（`<= 200`）并在受限缓冲（例如日志末尾 64 KiB 或按行扫描）中执行，避免恶意正则卡死事件循环。

#### 验收清单

- [ ] 模拟 3 轮优化（`minimize`，目标值 `<= 80`，基线 `100`）：第 1 轮通过且指标 `90` -> Keep；第 2 轮指标 `95`（或硬性单测失败）-> 自动回滚执行器工作树至第 1 轮快照（文件内容与树 SHA 精确还原）并将对比反馈传给第 3 轮；第 3 轮通过且指标 `78` -> 达标并以第 3 轮快照进 `in_review`。
- [ ] 模拟指标输出非数字/`NaN` 与基线指标提取失败：基线失败暂停为 `environment_blocked`，运行中指标解析失败自动 Revert 且绝不污染 `bestAttemptId`。
- [ ] 预算耗尽时，有 Keep 记录按 `bestManifest` 进 `in_review`，无 Keep 记录转 `failed(budget_exhausted)`；Web 与 Mobile 清晰展示每轮指标值、Keep/Revert 标记与基线对比。

```sh
./vp test run apps/server/src/verification/verificationDomain.test.ts apps/server/src/work-items/WorkItemService.test.ts packages/client-runtime/src/workItem.test.ts
```

---

### F3 Parallel Tracks 多路赛马与择优验收

#### 背景与目标

面对复杂疑难 Bug 或开放式实现方案，用户希望基于同一冻结验证规格与同一基线，同时并行启动 2-4 路不同模型或策略的隔离尝试，由宿主确定性验证筛出真正通过的候选。

#### 契约与编排锁定

1. **契约扩展**（[verification.ts](../packages/contracts/src/verification.ts)）：
   - `VerificationStartInput` 新增可选 `tracks: Schema.optionalKey(Schema.Struct({ strategy: Schema.Literals(["first_pass", "all_complete"]), participants: Schema.Array(WorkItemParticipant).check(Schema.isMinLength(2), Schema.isMaxLength(4)) }))`（与单 `participant` 互斥）。
   - 新增子轨道表 `verification_parallel_tracks`（顺延新迁移编号，外键联删 `verification_runs(id)`）：每条轨道拥有独立 `track_id`、`label`、独立 `thread_id` 与独立 worktree、独立 `status` 与最新 `VerificationAttempt`；**单张卡片仍由唯一父 `VerificationRun` 持有 `uq_verification_runs_active_per_work_item` 互斥锁**。
2. **两种赛马策略**：
   - **`first_pass`**：任一轨道率先全部通过宿主确定性验证（含漂移复核） -> 宿主在短事务中锁定胜出轨道，立即向其余全部未终结轨道广播取消并等待其线程、子进程与临时目录收敛，同时将胜出轨道的不可变证据写入 `WorkItemSubmission` 推进至 `in_review`。
   - **`all_complete`**：所有轨道各自运行直至通过或耗尽各自/全局预算；若至少 1 路通过，父运行进入 `passed` 并在 `WorkItemSubmission`（或运行详情）列出全部通过轨道的候选摘要，由人类在审阅界面显式指定 1 条胜出轨道的 `trackId` 执行防漂移 `Accept`（未选中轨道在 `Accept` 成功后自动登记清理资源）。
3. **全局预算与独占清理**：
   - 全局 `deadlineAt` 与全局最大尝试总量受父 `budget` 封顶；任意时刻触发父运行 `cancel` / `spec_changed` 必须同步中止全部轨道并等待全部子线程收敛后才释放卡片互斥锁。

#### 验收清单

- [ ] **`first_pass` 场景**：并发启动 2 路（A 路第 1 轮通过，B 路模拟长耗时睡眠）-> A 路通过后宿主立即中断 B 路并回收 B 路进程与临时目录，最终以 A 路不可变快照进入 `in_review`。
- [ ] **`all_complete` 场景**：2 路均通过 -> 审阅页面并排展示两路模型、耗时、变更文件与检查详情，选择其中 1 路完成防漂移 `Accept`，未选中轨道的临时资源与未引用 ref 均被登记清理。
- [ ] 全局 `cancel` 与 `spec_changed` 在多路并发运行中可靠收敛全部轨道线程，无孤儿执行器或残留锁。

```sh
./vp test run apps/server/src/verification/verificationDomain.test.ts apps/server/src/work-items/WorkItemService.test.ts packages/client-runtime/src/workItem.test.ts apps/server/src/persistence/Migrations.test.ts
```

---

### F4 Linked Environment 远端机器 Verified Runs 透传与独立审批

#### 背景与目标

T3 Code 的核心卖点之一是远程控制（本机 Web/Desktop/Mobile 通过直连、Tailscale 或 T3 Connect 隧道操作远端开发机/Mac）。F4 确保全部 12 个 `verification.*` RPC、实时订阅、分页日志、执行会话回链与命令审批在 Linked Environment 跨机场景下行为 100% 一致，且绝不跨环境混淆审批或仓库身份。

#### 契约与路由规则锁定

1. **跨环境路由与能力判定**：
   - 核对并补齐 `apps/web`、`apps/mobile`、`packages/client-runtime` 及服务端 peer 转发层对全部 `verification.*` RPC 与流式 `verification.subscribeRun` 的 `environmentId` 路由透传（复用 [05_remote.md](../docs/internals/05_remote.md) 与 [09_connection-runtime.md](../docs/internals/09_connection-runtime.md) 既有连接模型）。
   - 每个环境独立评估自身的 `capabilities.verifiedRuns`：本地环境开启而远端旧版本未开启时，打开远端项目卡片必须正确隐藏 Verified Runs 入口并保留旧行为；反之亦然。
2. **审批与路径严格按宿主机隔离**：
   - `verification.approveSpec` / `revokeSpec` / `inspectProject` 必须路由至目标 `environmentId` 并在该远端宿主机 SQLite 独立落库；**绝不允许**用本地环境 A 的审批记录免审放行远端环境 B 上同名仓库的命令。
   - `ChatView` 从远端验证执行会话回链 `/requirements` 时，必须携带该远端 `detailEnvironmentId` 与 `workItemId`，准确打开远端环境对应的需求详情而非误查本地。
3. **断线重连与增量订阅恢复**：
   - WebSocket 闪断或远端服务短暂重启后，`subscribeRun` 重连必须自动拉取最新 `VerificationRun`（按 `version` 去重）并刷新 `listAttempts`；正在分页读取的长日志保持已有字节偏移量续读不丢不重。

#### 验收清单

- [ ] 在本地客户端连接远端环境 B，完整走通远端项目的 `inspectProject -> approveSpec -> start -> subscribeRun -> getAttemptLog -> pause/resume/cancel -> reverify -> Accept`。核实审批表仅写入环境 B，在本地环境 A 对同名同 remote 仓库启动验证仍被 `approval_required` 拦截。
- [ ] 模拟远端环境 B 断网重连、WebSocket 闪断与页面刷新，确认运行状态、尝试列表、日志字节分页与 `ChatView` 跨环境回链全部自动恢复；连接未宣告 `capabilities.verifiedRuns` 的旧版远端服务端时无报错且保留旧行为。
- [ ] 分别在 Web 与 Mobile 实测远端环境控制体验，确认无跨环境串台、无权限绕过。

```sh
./vp test run apps/server/src/auth/RpcAuthorization.test.ts packages/client-runtime/src/workItem.test.ts apps/server/src/work-items/WorkItemService.test.ts
```

## 6. 开发 Agent 的验收流程

**完成条件为所选编号的全部验收项有证据，相关回归测试通过，且两个不同强审查模型的独立只读复审均达到 0 P0 / 0 P1 / 0 P2。** 上面的命令选取了基线已有的回归文件。旧测试通过只能证明其覆盖的行为。按 [测试规范](../docs/internals/15_testing.md) 对缺失场景补充最小复现，记录修改前后的结果。能扩展已有用例时优先扩展。若只做临时复现，在 PR 中附步骤和输出。

| 触发条件                      | 必做验证                                                                                                                                                                                                                                                                                                                                 |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 每个编号                      | 运行该项代码块及实际新增或修改的测试，记录通过、失败、跳过数。迭代中对改动文件执行 `./vp run check <实际文件路径>`，推送前运行 `node scripts/check-no-native-windows.ts` 与 `./vp run check:changed`，核实比较范围覆盖待推送差异                                                                                                         |
| Web 或桌面共用 UI             | 使用 T3 内置浏览器走一遍真实入口、取消或撤销、漂移重验、失败重试和刷新。检查中英文、窄屏、隐私遮罩（`data-privacy`）与键盘焦点。优先使用 `Replay (dev)`。发现问题后修复并重走受影响路径。桌面独有行为单列验证状态                                                                                                                        |
| 手机 UI                       | 按 [移动端开发说明](../docs/internals/13_mobile-development.md) 先运行 `./vp run mobile:install android`，再启动 Metro，在 Android 真机或模拟器走完对应流程并执行 `mobile:audit`。检查中英文、暗色/亮色对比度、返回与重开。原生差异单列 iOS 状态                                                                                         |
| 新增或修改文案                | 按 [翻译规范](../docs/internals/14_i18n.md) 在受影响应用目录运行 `vp run i18n:generate`，补齐简体中文，回仓库根运行 `./vp run i18n:check`                                                                                                                                                                                                |
| 共享协议、权限或审批          | 核对 Web、手机、桌面、MCP 入口。验证新旧客户端与服务端、无权限拒绝、审批撤销实时阻断与 Oxlint `t3code/no-verification-approval-writes` 规则。增加可编辑服务端设置时声明备份策略并运行 `./vp test run packages/client-runtime/src/settingsTransfer.test.ts`                                                                               |
| 数据库变更                    | 先查 [迁移注册表](../apps/server/src/persistence/Migrations.ts)。P0 已占用 [230_VerificationRuns.ts](../apps/server/src/persistence/Migrations/230_VerificationRuns.ts)，严禁修改已合并迁移；新迁移按目标分支顺延，同步更新 `reconcileV2PreviewMigration.test.ts`，并运行 `./vp test run apps/server/src/persistence/Migrations.test.ts` |
| 修改模型可见的 MCP 描述或参数 | 先读 [评测说明](../evals/README.md)，运行 `./vp test run apps/server/src/provider/AgentContextBudget.test.ts` 确保不超 `main` 上下文预算，并按需执行对应评测                                                                                                                                                                             |

故障注入只使用隔离实例（如 `--home-dir` 独立目录）、模拟凭据和测试仓库。不得用正在工作的 `~/.t3/userdata` 做升级、断网或崩溃测试。不要通过进程名批量停止服务。未运行的场景写明原因和剩余风险，不能标为通过。

## 7. GitHub PR 提交与附件

目标为 [uiliugang/t3code](https://github.com/uiliugang/t3code) 的目标分支，默认 `main`。按一次派发的范围提交一个 PR。分支名使用 ASCII kebab-case，提交和 PR 标题保留 conventional commit 前缀并用简体中文描述结果，例如 `feat(verification): 支持多仓库组合验证与三层检查拓扑`。

### 7.1 上传哪些证据

| 情况                         | 在 GitHub PR 中提供的内容                                                                                                                                            |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 每个 PR                      | 需求编号、基线与验证 HEAD、复现步骤、实现差异、逐项验收结果、实际测试命令与结果、双模型独立审查清零结论、未测范围和回退办法                                          |
| 涉及 UI                      | 按端上传相同场景、相同尺寸的修改前后截图，在正文并排标注。新入口的修改前截图展示原页面。涉及交互时序或状态流转时补短录屏，例如多仓验证从启动、失败返工到通过的全过程 |
| 涉及状态机、恢复、权限或迁移 | 附脱敏事件顺序、测试输出或 CI 链接。恢复类列出崩溃阶段与收敛后状态；多仓或清理类列出 ref / 临时目录归零证明；迁移类列出升级前后版本与数据校验结果                    |
| 截图或上传失败               | 可跳过失败的附件，在正文说明失败环节、已完成的实际验收和替代证据。可用素材留在本地仓库外。截图失败不免除真实客户端验收                                               |

图片和视频上传到 GitHub 后嵌入或链接到 PR。不要将 PR 专用素材提交进仓库。上传前遮盖密钥、令牌、配对链接、私人对话、内部地址和用户路径。日志只截取能证明结果的片段。

### 7.2 可直接填写的 PR 正文

沿用 [仓库模板](../.github/pull_request_template.md) 的标题。将方括号内容替换为实际结果，按验收项和测试命令逐行补充。

```markdown
## Problem

[需求编号和用户遇到的问题。列出环境、复现步骤、预期与实际结果。]

## Change

[用户现在可以完成的操作。说明复用的 P0 Verified Runs 能力、涉及模块及有意保留的边界。]

## Scope

[需求编号（如 M1）或已有 Issue 链接、影响端与入口、权限和兼容性、明确排除的范围、剩余风险与回退办法。]

## Verification

基线为 [base SHA]，验证提交为 [HEAD SHA]。测试环境为 [系统、设备、连接模式、Provider]。

| 验收项       | 操作与预期   | 实际结果       | 证据链接               |
| ------------ | ------------ | -------------- | ---------------------- |
| [编号及场景] | [步骤和期望] | [观察到的状态] | [截图、录屏或脱敏输出] |

| 实际命令             | 通过 / 失败 / 跳过 | 说明                 |
| -------------------- | ------------------ | -------------------- |
| [定向测试或检查命令] | [实际统计或退出码] | [关键断言或 CI 链接] |

| 客户端     | 修改前        | 修改后        | 交互录屏           |
| ---------- | ------------- | ------------- | ------------------ |
| [端和场景] | [GitHub 图片] | [GitHub 图片] | [视频链接或不适用] |

独立审查结果为 [两个不同强审查模型的复审结论、修复与清零情况]。
未验证项及证据缺口为 [原因、影响和替代证据]。

开发模型为 [实际模型]，运行工具为 [实际 harness]。
```

提交后关联 PR，使用 `watch_pull_request` 跟踪最新提交的 CI 和审查结果。修复后更新同一 PR 的验证 SHA 与证据。向派发人返回 PR 链接、最新提交、检查结果和仍需确认的风险，保留人工合并。
