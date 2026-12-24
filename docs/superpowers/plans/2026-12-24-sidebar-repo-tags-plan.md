# T3 Code 左侧栏重构实施计划 (服务端一等公民 Repo Tag、无主仓多仓适配与全栈移除 ThreadGroup)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在 `uiliugang/t3code` 全栈落地服务端一等公民 Repo Tag 分组体系、无主仓对等多仓工作区、统一单仓新建选择器、无项目会话闭集 AI 打标、Desktop/Web 与 Mobile 全量对齐、新增 Tag MCP 工具集，并彻底移除 `ThreadGroup`。

**Architecture:** 采用三波并发推进架构: Wave 1 在三个零/极低文件重叠的独立 worktree 中并发完成 (Task 1 服务端 Tag 领域/存储/同步/AI/MCP、Task 2 无主仓多仓运行时与调用点适配、Task 3 全栈移除 `ThreadGroup`)；审查并合并 Wave 1 到 `lg/sidebar-repo-tags` 后，Wave 2 实现共享 `packages/client-runtime` Tag 状态、客户端写扇出、统一 `occurrenceKey` 投影引擎与选仓交集过滤；Wave 3 并发实现 Desktop/Web 完整 UI 与 Mobile (`apps/mobile` / `apps/mobile-nitro`) 全量对齐，最后全量回归与验收。

**Tech Stack:** TypeScript, Effect-TS (`effect/Schema`, `effect/sql`, `effect/rpc`, `effect/ai`), SQLite, React 19, TanStack Router, `@dnd-kit`, React Native / Expo (`apps/mobile`), Vite+ (`vp test run`, `vp check`), pnpm monorepo.

**Spec:** `docs/superpowers/specs/2026-12-24-sidebar-repo-tags-design.md`

## Global Constraints

- 基线提交: `uiliugang/t3code` 分支 `lg/sidebar-repo-tags` (切自 `origin/main` `bd52bdef8c255f2fa1c73217e71f057a039a6814`)。
- 有仓会话不持有独立 Tag，永远实时由所绑定 1..N 个单仓的 `repositoryKey` 推导；禁止在有仓会话上加手动覆盖 Tag 的后门字段。
- 多仓场景彻底去除主仓库 (`primaryRootId`) 概念；禁止用 `bindings[0]` 暗度陈仓替代主仓做分支特判或单归属平票破局。
- 非 worktree (`existing`) 多仓模式禁止使用 symlink 挂载仓库目录，统一使用空的中立会话容器目录作 `cwd` 并通过 `workspace.bindings` 传递真实仓路径。
- 无项目会话 AI 自动打标必须为闭集分类 (仅允许从服务端活跃 `TagStore` 中返回 0..2 个 `tagId`，严禁自造新 Tag)，且绝不覆盖用户手动设置 (`source === "manual"`)。
- 现有 `thread.tags` 与 `hideTaggedThreads` 保持原语义不变；无项目会话分组 Tag 使用独立字段 `scratchTags`。
- 侧栏新建选择器一律隐藏所有多仓项目 (`roots.length >= 2`，含人工命名组合如 `DCIM前后端`)，只展示单仓。
- 空 Tag 分组默认隐藏，已置顶 Tag (`pinnedAt !== null`) 即使 0 条活跃会话仍常驻显示。
- 拖拽无项目会话到另一个 `#tag` 折叠头采用「替换来源」语义；Tag 组内会话按活跃时间自动排序，不做组内手动拖拽改序。
- 历史 SQLite 数据兼容: 读路径宽容忽略历史 `payload_json` 中的 `$.group` 及旧 `primaryRootId`，不破坏原地升级与旧多仓会话恢复。
- 提交说明与 PR 标题/正文使用简体中文 (保留 conventional commit type/scope 与代码标识符)，分支名使用 ASCII kebab-case。
- 全仓检查命令: 单包/单文件测试 `vp test run <path>`，类型检查 `pnpm check` (`effect-tsgo vp check`)，格式化 `pnpm fmt:check`。

## Review Focus

以下 5 类高风险边界条件已全部绑定到对应 Task 的测试用例中:

1. **三节点离线同名 Tag 合并链**: A/B 两台离线机各自新建 `#北斗`，A 先同步给离线更久的 C，随后 A/B 互联触发同名合并 (`mergedIntoTagId`)，C 再上线同步后，C 上原本指向落败 `tagId` 的无项目会话必须自动解析到胜出 `tagId`，不静默退回 `无项目` -> 绑定至 **Task 1** 测试。
2. **多归属下状态去重与复合 Key 隔离**: 同一条处于 `attention` / 未读状态的会话同时出现在 `#tagA` 和 `#tagB` 下时，React/dnd-kit key 互不冲突、点击任一行聚焦同一会话、且外层总未读/待处理计数只计 1 次 -> 绑定至 **Task 4 / Task 5** 测试。
3. **无项目会话 AI 打标竞态防覆盖**: 首条消息发出后、初始标题/Tag 生成异步返回前，用户手动调用「更改标签」或把会话绑定到真实仓库，AI 返回的迟到结果必须被静默丢弃，绝不覆盖人工结果 -> 绑定至 **Task 1** 测试。
4. **旧库平滑升级 (残留 `$.group` + 旧 `primaryRootId`)**: 包含 `$.group` 的历史线程记录、历史组变更事件日志、以及含 `primaryRootId` 且 `containerPath === null` 的历史多仓 `ThreadWorkspaceRevision` 在迁移 201/202 后均可无报错启动、读取与恢复 -> 绑定至 **Task 2 / Task 3** 测试。
5. **从 `#tagA +` 跨选仓库防误标 + 环境交集拦截**: 从 `#tagA +` 打开选择器 -> 切换「显示全部仓库」-> 选 1 个 `#tagA` 仓 + 1 个 `#tagB` 仓 -> 校验会话落入 `#tagA` 和 `#tagB` (不被误锁纯 `tagA`)；同时验证勾选某环境独占仓后，另一环境独占仓被禁用并提示原因 -> 绑定至 **Task 4 / Task 5** 测试。

---

## 并发波次与文件所有权划分

```text
Wave 1 (3 个独立 worktree 并发):
  ├── Task 1: Tag 合约 + 迁移 201 + TagStore/Service + Peer 同步 + 无项目 AI 打标 + MCP Tag 工具
  ├── Task 2: 无主仓多仓模型 (去 primaryRootId + 中立容器 + 全栈调用点适配)
  └── Task 3: 全栈彻底移除 ThreadGroup + 迁移 202 (删除旧索引)
       │
       ▼ [审查 + 合并至 lg/sidebar-repo-tags + vp check 绿灯]
Wave 2 (单线共享底座):
  └── Task 4: packages/client-runtime 共享 Tag Store + 客户端广播扇出 + 统一投影引擎 + 选仓交集逻辑
       │
       ▼ [审查 + 合并至 lg/sidebar-repo-tags + vp check 绿灯]
Wave 3 (2 个独立 worktree 并发):
  ├── Task 5: Desktop/Web 侧栏分组 + View 菜单 + 统一选仓器 + 标签与仓库设置页 + 拖拽替换来源
  └── Task 6: Mobile (apps/mobile & apps/mobile-nitro) 全量对齐 + MCP t3_thread_launch 联调收口
       │
       ▼ [审查 + 合并至 lg/sidebar-repo-tags + 全量回归验收]
```

> **合并防冲突说明**: Task 1 使用迁移号 `201_RepositoryTags.ts`，Task 3 使用迁移号 `202_DropActiveThreadGroupIndex.ts`，避免迁移文件号冲突；Task 1 在 `orchestrationV2.ts` 仅新增 `scratchTags` 与 `thread.setScratchTags`，绝不触碰 `ThreadGroup` 定义 (由 Task 3 统一清理)。

---

### Task 1 (Wave 1-A): 服务端 Tag 领域模型、SQLite 迁移 201、Peer 同步、AI 闭集打标与 MCP Tag 工具集

**Files:**

- Create: `packages/contracts/src/tags.ts`
- Create: `packages/contracts/src/tags.test.ts`
- Modify: `packages/contracts/src/index.ts`
- Modify: `packages/contracts/src/orchestrationV2.ts` (仅新增 `scratchTags` 与 `thread.setScratchTags` 命令/事件，不动 `ThreadGroup`)
- Modify: `packages/contracts/src/rpc.ts` (新增 `tags.*` RPC 定义并注册进 `WsRpcGroup`)
- Create: `apps/server/src/persistence/Migrations/201_RepositoryTags.ts`
- Modify: `apps/server/src/persistence/Migrations.ts` (注册 `201_RepositoryTags`)
- Create: `apps/server/src/tags/TagStore.ts`
- Create: `apps/server/src/tags/TagService.ts`
- Create: `apps/server/src/tags/TagSync.ts`
- Create: `apps/server/src/tags/TagService.test.ts`
- Modify: `apps/server/src/auth/RpcAuthorization.ts` (为 `tags.*` 配置读写权限域)
- Modify: `apps/server/src/ws.ts` (接线 `tags.*` RPC 与订阅流)
- Modify: `apps/server/src/peer/http.ts` (新增 `POST /peer/tags/sync` 路由)
- Modify: `apps/server/src/peer/PeerLinks.ts` (Peer 建链/重连时触发 `TagSync.syncWithPeer`)
- Modify: `apps/server/src/orchestration-v2/Orchestrator.ts` & `ThreadManagementService.ts` (实现 `thread.setScratchTags`，对有仓会话返回 `InvalidScratchTagTarget`)
- Modify: `apps/server/src/orchestration-v2/ThreadTitleRegenerationService.ts` & `packages/provider-core/src/server/textGeneration.ts` (初始标题生成时对无项目会话同步做闭集 Tag 推断)
- Create: `apps/server/src/mcp/toolkits/tag/tools.ts`
- Create: `apps/server/src/mcp/toolkits/tag/handlers.ts`
- Create: `apps/server/src/mcp/toolkits/tag/tools.test.ts`
- Modify: `apps/server/src/mcp/McpHttpServer.ts` (注册 `TagToolkit`)
- Modify: `packages/client-runtime/src/rpc/clientGroup.ts` (确保客户端 RPC 组包含新 `tags.*`)

**Interfaces:**

- Consumes: `ProjectIconColor`, `IsoDateTime`, `EnvironmentId`, `ThreadId`, `ProjectId`, `repositoryGroupingKeyOf` (`@t3tools/contracts`), `SqlClient`, `ThreadTitleRegenerationService`, `PeerLinks`.
- Produces:
  - `@t3tools/contracts`:
    - `TagId`, `TagName`, `normalizeTagName(name: string): string`
    - `TagEntity`, `RepositoryTagBinding`, `ScratchThreadTagAssignment`, `TagSyncPayload`, `TagSyncResult`
    - `WS_METHODS`: `tagsSubscribe`, `tagsCreate`, `tagsUpdate`, `tagsDelete`, `tagsSetRepositoryTags`, `tagsReorder`
    - `OrchestrationV2Command`: `thread.setScratchTags` (`{ threadId: ThreadId, tagIds: readonly TagId[], source: "auto" | "manual" }`)
    - `resolveCanonicalTagIds(tagIds: readonly TagId[], tagsById: ReadonlyMap<TagId, TagEntity>): TagId[]` (纯函数，沿 `mergedIntoTagId` 链带环路保护解析，剔除 `deletedAt !== null && mergedIntoTagId === null` 的主动删除项)
    - `mergeTagRegistries(local: TagSyncPayload, remote: TagSyncPayload): { merged: TagSyncPayload; changed: TagSyncPayload }` (纯函数，按 `(updatedAt, updatedByEnvironmentId)` LWW + 同名 `(createdAt, tagId)` 确定性合并并生成 `mergedIntoTagId` 墓碑)
  - Server MCP Toolkit (`apps/server/src/mcp/toolkits/tag/`): `t3_tag_list`, `t3_tag_upsert`, `t3_tag_delete`, `t3_tag_set_repository_tags`, `t3_tag_set_scratch_thread_tags`.

- [ ] **Step 1: 编写合约单测 (`packages/contracts/src/tags.test.ts`)**
      覆盖: `normalizeTagName` 规范化、`resolveCanonicalTagIds` 多跳 `mergedIntoTagId` 重定向与环路保护、主动删除与合并墓碑区分、`mergeTagRegistries` 离线三节点同名 Tag 冲突收敛 (Review Focus #1)。
- [ ] **Step 2: 运行合约单测确认失败**
      Run: `vp test run packages/contracts/src/tags.test.ts`
      Expected: FAIL (模块不存在)。
- [ ] **Step 3: 实现 `packages/contracts/src/tags.ts` 并导出，接线 `orchestrationV2.ts` 与 `rpc.ts`**
      实现契约 Schema、`resolveCanonicalTagIds`、`mergeTagRegistries`；在 `orchestrationV2.ts` 为 `OrchestrationV2AppThread` / `OrchestrationV2ThreadShell` 增加可选 `scratchTags?: ScratchThreadTagAssignment | null` 与 `thread.setScratchTags`；在 `rpc.ts` 新增 6 个 `tags.*` RPC 并注册进 `WsRpcGroup`。
- [ ] **Step 4: 验证合约测试与类型**
      Run: `vp test run packages/contracts/src/tags.test.ts`
      Expected: PASS。
- [ ] **Step 5: 编写服务端 TagStore/TagService/Peer 同步/AI 竞态/MCP 测试 (`apps/server/src/tags/TagService.test.ts`, `apps/server/src/mcp/toolkits/tag/tools.test.ts`)**
      覆盖:
  - 迁移 `201_RepositoryTags` 建表与唯一部分索引；
  - CRUD、置顶 `pinnedAt`、删除 Tag 级联软删 `repository_tags`；
  - 三节点离线同名合并 + gossip 中继防环路 (第二跳 `changedEntries` 为空立即终止)；
  - `thread.setScratchTags` 对有仓会话拒绝 (`InvalidScratchTagTarget`)、对无项目会话成功；
  - AI 闭集打标: 仅返回候选池内 0..2 个 `tagId`、无匹配返回 `[]`、人工修改或绑定仓库后的迟到 AI 结果被丢弃 (Review Focus #3)；
  - 5 个 `t3_tag_*` MCP 工具契约与错误处理。
- [ ] **Step 6: 运行服务端测试确认失败**
      Run: `vp test run apps/server/src/tags/TagService.test.ts apps/server/src/mcp/toolkits/tag/tools.test.ts`
      Expected: FAIL。
- [ ] **Step 7: 实现迁移 201、`TagStore`、`TagService`、`TagSync`、`ws.ts`/`RpcAuthorization.ts`/`peer/http.ts`、`setScratchTags`、AI 闭集打标与 `tag` MCP 工具集**
      严格按 spec ch. 5, ch. 7.4, ch. 8.2 实现；注册到 server bootstrap layer 与 `McpHttpServer.ts`。
- [ ] **Step 8: 运行服务端与合约测试验证全绿**
      Run: `vp test run packages/contracts/src/tags.test.ts apps/server/src/tags/TagService.test.ts apps/server/src/mcp/toolkits/tag/tools.test.ts apps/server/src/orchestration-v2/ThreadTitleRegenerationService.test.ts apps/server/src/auth/RpcAuthorization.test.ts`
      Expected: PASS。
- [ ] **Step 9: 提交中文 commit**
      `git commit -m "feat(contracts,server,mcp): 新增服务端 Repo Tag 实体、多环境同步、无项目 AI 打标与 MCP 工具集"`

---

### Task 2 (Wave 1-B): 彻底移除多仓主仓库 (`primaryRootId`) 与无主仓工作区运行时适配

**Files:**

- Modify: `packages/contracts/src/project.ts` & `packages/contracts/src/project.test.ts`
- Modify: `packages/contracts/src/workspace.ts`
- Modify: `packages/provider-core/src/server/workspacePolicy.ts`
- Modify: `apps/server/src/workspace/WorkspaceRepositoryResolver.ts` & `.test.ts`
- Modify: `apps/server/src/workspace/WorkspaceProvisioner.ts` & `.test.ts`
- Modify: `apps/server/src/workspace/WorkspaceCheckout.ts` & `.test.ts`
- Modify: `apps/server/src/workspace/WorkspaceRecovery.ts` & `.test.ts`
- Modify: `apps/server/src/workspace/ManagedWorktrees.ts` & `.test.ts`
- Modify: `apps/server/src/orchestration-v2/ProjectCommands.ts` & `.test.ts`
- Modify: `apps/server/src/orchestration-v2/WorkspaceBinding.ts`, `RuntimePolicy.ts`, `ThreadLaunchService.ts`, `Orchestrator.ts` (仅 `workspaceRepair` 与多仓创建相关段)
- Modify: `apps/server/src/project/ProjectService.ts`, `ProjectConfigurationService.ts`, `ThreadWorkspaceService.ts` + tests
- Modify: `apps/server/src/peer/handoff/ThreadHandoff.ts`, `HandoffImport.ts`
- Modify: `apps/server/src/mcp/toolkits/project/handlers.ts`, `pullRequests/handlers.ts`
- Modify: `packages/client-runtime/src/operations/createWorkspace.ts` & `.test.ts`
- Modify: `apps/web/src/components/settings/WorkspaceRepositoriesSettings.tsx`, `apps/web/src/components/ChatView.tsx`, `apps/web/src/components/chat/useComposerSend.ts`, `apps/web/src/components/chat/ThreadDetailsPanel.tsx`, `apps/web/src/components/BranchToolbarBranchSelector.tsx`, `apps/web/src/hooks/useActiveProjectTarget.ts`, `apps/web/src/lib/openPullRequestLink.ts`, `apps/web/src/diffPanelStore.ts`
- Modify: `apps/mobile/src/features/settings/components/ProjectRepositoriesEditor.tsx`, `apps/mobile/src/features/threads/NewTaskRouteScreen.tsx`, `apps/mobile/src/state/use-thread-repository.ts`, `apps/mobile/src/state/use-selected-thread-worktree.ts`

**Interfaces:**

- Consumes: 现有 `ProjectWorkspaceConfig`, `ThreadWorkspaceRevision`, `WorkspaceProvisioner`, `ProjectCommands`.
- Produces:
  - `ProjectWorkspaceConfig` (`packages/contracts/src/project.ts`): `primaryRootId?: WorkspaceRootId | null` (历史解码兼容，新写入省略/null)；校验仅要求 `roots.length >= 1`、ID 唯一、alias 唯一、至少 1 个 `defaultSelected`。
  - `ThreadWorkspaceRevision` (`packages/contracts/src/workspace.ts`): `primaryRootId?: WorkspaceRootId | null`；新增 `containerPath?: string | null`。
  - `WorkspaceRepositoryResolver.resolve(...)` 返回 `{ resources, bindings }` (无 `primaryRootId`)。
  - `ProjectService` / `createWorkspace`: 多仓项目 (`roots.length >= 2`) 分配磁盘受管中立目录 `<stateDir>/workspaces/projects/<projectId>` 作 `project.workspaceRoot`，并按排序后 `sourcePath` 集合复用已有隐藏多仓项目。
  - `WorkspaceProvisioner`: `isolated` 设 `containerPath = <worktreesDir>/workspace-<token>`；`existing` 多仓分配空的中立目录 `<stateDir>/workspaces/sessions/<revisionId>` 作 `containerPath` (禁止建 symlink)；支持 `baseRefByRootId` 与 `sharedBaseRef`；多仓摘要 `worktreePath = containerPath, branch = null`。

- [ ] **Step 1: 编写合约与运行时去主仓测试**
      在 `packages/contracts/src/project.test.ts`、`apps/server/src/orchestration-v2/ProjectCommands.test.ts`、`apps/server/src/workspace/WorkspaceProvisioner.test.ts`、`apps/server/src/workspace/WorkspaceRepositoryResolver.test.ts` 新增/更新用例:
  - 无 `primaryRootId` 的多仓 `ProjectWorkspaceConfig` 与 `ThreadWorkspaceRevision` 校验通过；
  - 历史含 `primaryRootId` 且 `containerPath === null` 的旧多仓 revision 正常解码与恢复 (Review Focus #4)；
  - 多仓项目使用受管中立目录作 `project.workspaceRoot` 并按排序 `sourcePath` 集合去重复用；
  - `existing` (非 worktree) 多仓模式分配空的中立 `containerPath` 且目录内无 symlink，各绑定 `executionPath` 指向真实仓路径；
  - 每仓独立 `baseRefByRootId` / `sharedBaseRef` 与逐仓 `carryChanges` 不依赖 `primaryRootId`。
- [ ] **Step 2: 运行上述测试确认失败**
      Run: `vp test run packages/contracts/src/project.test.ts apps/server/src/orchestration-v2/ProjectCommands.test.ts apps/server/src/workspace/WorkspaceRepositoryResolver.test.ts apps/server/src/workspace/WorkspaceProvisioner.test.ts`
      Expected: FAIL。
- [ ] **Step 3: 改造合约、服务端工作区与全部 `primaryRootId` 调用点**
      按 spec ch. 6 逐文件移除新写入与运行时分支中的 `primaryRootId` 依赖 (仅保留历史旧数据的宽容读取回退)；同步更新 `WorkspaceRepositoriesSettings.tsx` 与 `ProjectRepositoriesEditor.tsx` 移除「设为主仓库」交互。
- [ ] **Step 4: 全量检查 `primaryRootId` 残留并运行关联单测**
      Run: `vp test run packages/contracts/src/project.test.ts apps/server/src/orchestration-v2/ProjectCommands.test.ts apps/server/src/workspace/WorkspaceRepositoryResolver.test.ts apps/server/src/workspace/WorkspaceProvisioner.test.ts apps/server/src/workspace/WorkspaceCheckout.test.ts apps/server/src/workspace/ManagedWorktrees.test.ts packages/client-runtime/src/operations/createWorkspace.test.ts apps/mobile/src/state/use-thread-repository.test.ts`
      Expected: PASS，且新代码路径无 `primaryRootId` 写入。
- [ ] **Step 5: 提交中文 commit**
      `git commit -m "refactor(contracts,server,web,mobile): 移除多仓主仓库概念并改为中立容器对等模型"`

---

### Task 3 (Wave 1-C): 全栈彻底移除「会话分组 (`ThreadGroup`)」与「分组颜色背景」

**Files:**

- Delete:
  - `apps/server/src/orchestration-v2/threadGroups.ts`
  - `apps/server/src/orchestration-v2/threadGroups.test.ts`
  - `apps/server/src/mcp/spawnGroup.ts`
  - `packages/client-runtime/src/state/threadGroups.ts`
  - `apps/web/src/components/ThreadGroupDialog.tsx`
  - `apps/web/src/components/ThreadGroupIconEditor.tsx`
  - `apps/web/src/components/sidebar/SidebarThreadGroup.tsx`
  - `apps/web/src/lib/draftThreadGroup.ts`
  - `apps/mobile/src/features/threads/threadGroupActions.ts`
- Create: `apps/server/src/persistence/Migrations/202_DropActiveThreadGroupIndex.ts`
- Modify: `apps/server/src/persistence/Migrations.ts` (注册 `202_DropActiveThreadGroupIndex`)
- Modify: ch. 9.1 及 `git grep` 盘点出的全部合约、client-runtime、server、web、mobile 引用文件 (**注意: 禁止修改 `apps/mobile/modules/t3-agent-notifications/android/.../AgentNotifications.kt`，那是 Android 通知渠道分组，与侧栏 `ThreadGroup` 无关**)

**Interfaces:**

- Consumes: 现有仓库代码。
- Produces:
  - 彻底移除 `ThreadGroup`、`sameThreadGroup`、`threadGroupsEnabled`、`sidebarThreadGroupTint`、`adjacentGroupMembers`、`placePinnedGroups`、`newGroupFor`、`withoutGroup` 与 Labs 开关 UI；
  - 保持 SQLite 历史 `payload_json` (含残留 `$.group`)、历史组变更事件日志与旧 `settings.json` 解码零报错 (no-op 兼容)。

- [ ] **Step 1: 编写历史数据兼容测试**
      在 `apps/server/src/persistence/` (或 `Orchestrator` / `ProjectionStore` 测试) 与 `packages/contracts/src/settings.test.ts` 中加入测试:
  - 执行迁移 `202_DropActiveThreadGroupIndex` 后旧索引消失；
  - `payload_json` 含 `{"group":{"id":"g1","name":"Old"}}` 的历史线程记录可正常解码且不暴露 `group`；
  - 旧 `settings.json` 含 `threadGroupsEnabled: true` 与 `sidebarThreadGroupTint: true` 可正常解码不报错 (Review Focus #4)。
- [ ] **Step 2: 运行测试并执行全栈删除与清理**
      删除 9 个专用文件，新增迁移 `202_DropActiveThreadGroupIndex.ts`，清理全栈引用点 (保持历史载荷宽容读取)。
- [ ] **Step 3: 核验无残留引用并运行受影响测试与类型检查**
      Run: `git grep -n -E "ThreadGroup|threadGroupsEnabled|sidebarThreadGroupTint|adjacentGroupMembers|placePinnedGroups|SidebarThreadGroup|ThreadGroupDialog" -- ':!*.md' ':!.repos/*' ':!apps/mobile/modules/t3-agent-notifications/*'` (仅允许兼容迁移/历史测试注释中极少量必要提及)
      Run: `vp test run packages/contracts/src/settings.test.ts packages/client-runtime/src/state/threadList.test.ts packages/client-runtime/src/state/threadListLayout.test.ts packages/client-runtime/src/state/threadShell.test.ts apps/web/src/components/Sidebar.logic.test.ts apps/mobile/src/features/threads/threadList.test.ts`
      Expected: PASS。
- [ ] **Step 4: 提交中文 commit**
      `git commit -m "refactor(contracts,server,client-runtime,web,mobile): 全栈彻底移除会话分组与分组颜色背景"`

---

### Task 4 (Wave 2): `packages/client-runtime` 共享 Tag Store、客户端写扇出、统一投影引擎与选仓交集逻辑

> **前置条件**: Task 1、Task 2、Task 3 已审查合并至 `lg/sidebar-repo-tags` 且 `pnpm check` 通过。

**Files:**

- Modify: `packages/contracts/src/settings.ts` (新增 `SidebarGroupBy = "tag" | "repository" | "none"` 默认 `"tag"`, `SidebarTagMembershipMode = "multi" | "single"` 默认 `"multi"`, 移除 `boringSidebarEnabled` 并保留一次性迁移解码兼容: `boringSidebarEnabled === false -> sidebarGroupBy: "none"`)
- Create: `packages/client-runtime/src/state/tags.ts` (订阅全部已连环境 `tags.subscribe`，合并多环境注册表，实现客户端写路由 + 预生成 UUID 广播扇出)
- Create: `packages/client-runtime/src/state/tags.test.ts`
- Create: `packages/client-runtime/src/state/sidebarTagProjection.ts` (统一 `tag` / `repository` / `none` 投影引擎、展示位 Key 生成、多/单归属推导、无主仓单归属平票破局、空 Tag 隐藏但置顶常驻、全局未读去重计数、拖拽「替换来源」计算纯函数)
- Create: `packages/client-runtime/src/state/sidebarTagProjection.test.ts`
- Create: `packages/client-runtime/src/state/repositoryScopePicker.ts` (单仓列表筛选、一律隐藏 `roots.length >= 2` 存量多仓项目、跨环境交集动态禁用计算、同机多克隆路径消歧、`#tagA +` 0 仓 vs 1..N 仓提交决策纯函数)
- Create: `packages/client-runtime/src/state/repositoryScopePicker.test.ts`
- Modify: `packages/client-runtime/package.json` (导出新 subpath: `./state/tags`, `./state/sidebar-tag-projection`, `./state/repository-scope-picker`)

**Interfaces:**

- Consumes: Task 1 的 `@t3tools/contracts` Tag 类型与 `tags.*` RPC、Task 2 的无主仓 `ProjectWorkspaceConfig` / `ThreadWorkspaceRevision`。
- Produces:
  - `@t3tools/client-runtime/state/tags`:
    - `useMergedTagRegistry()`, `createTag(...)`, `updateTag(...)`, `deleteTag(...)`, `setRepositoryTags(...)`, `reorderTags(...)` (全自动客户端扇出)
  - `@t3tools/client-runtime/state/sidebar-tag-projection`:
    - `type SidebarOccurrenceKey = string` (`tag:<tagId>:<threadKey>` | `repo:<repoKey>:<threadKey>` | `untagged:<repoKey>:<threadKey>` | `scratch:<threadKey>`)
    - `buildSidebarGroupedSections(input: BuildSidebarGroupedSectionsInput): SidebarGroupedProjection` (返回 `sections`, `dedupedUnreadCount`, `dedupedAttentionCount`, `occurrenceToThreadKey`)
    - `computeScratchTagDropUpdate(currentTagIds: readonly TagId[], sourceTagId: TagId | null, targetTagId: TagId | null): TagId[]` (替换来源语义)
  - `@t3tools/client-runtime/state/repository-scope-picker`:
    - `derivePickerRepositories(input: PickerRepositoriesInput): PickerRepositoryEntry[]` (一律隐藏多仓项目、计算 `disabledByEnvironmentIntersection` 与 `disabledReason`、同机多克隆消歧)
    - `resolveNewThreadTagIntent(input: { initialTagFilter: TagId | null; selectedRepoCount: number }): { initialScratchTagIds: TagId[] | null }` (1..N 仓返回 `null`，0 仓且有 `initialTagFilter` 返回 `[initialTagFilter]`)

- [ ] **Step 1: 编写共享状态、投影与选仓单测 (`tags.test.ts`, `sidebarTagProjection.test.ts`, `repositoryScopePicker.test.ts`)**
      覆盖:
  - 客户端写扇出到多台已连环境 (含无本地环境移动端回退)；
  - 多归属展示位 Key 隔离与外层未读/待处理去重计数 (Review Focus #2)；
  - 单归属多仓投票与平票按 `Tag.sortOrder -> normalizedName -> tagId` 破局 (零主仓依赖)；
  - 空 Tag 隐藏、置顶空 Tag (`pinnedAt !== null`) 常驻顶部；
  - `Group by: repository` 共享投影与无 Tag 多仓兜底；
  - 拖拽无项目会话「替换来源」: `[A, B]` 从 A 拖到 C -> `[C, B]`、从 A 拖到 `无项目` -> `[B]`、从 `无项目` 拖到 C -> `[C]`；
  - 选仓器隐藏所有 `roots.length >= 2` (含 `hasCustomTitle: true`)、跨环境交集禁用、同机多克隆消歧、`#tagA +` 跨选 1..N 仓不锁 `tagA` (Review Focus #5)；
  - `boringSidebarEnabled === false` 迁移到 `sidebarGroupBy: "none"`。
- [ ] **Step 2: 运行测试确认失败**
      Run: `vp test run packages/client-runtime/src/state/tags.test.ts packages/client-runtime/src/state/sidebarTagProjection.test.ts packages/client-runtime/src/state/repositoryScopePicker.test.ts`
      Expected: FAIL。
- [ ] **Step 3: 实现 `settings.ts` 扩展及三个共享状态模块**
- [ ] **Step 4: 验证全绿并运行类型检查**
      Run: `vp test run packages/client-runtime/src/state/tags.test.ts packages/client-runtime/src/state/sidebarTagProjection.test.ts packages/client-runtime/src/state/repositoryScopePicker.test.ts packages/contracts/src/settings.test.ts`
      Expected: PASS。
- [ ] **Step 5: 提交中文 commit**
      `git commit -m "feat(contracts,client-runtime): 实现共享 Tag 扇出存储、统一侧栏投影引擎与单仓选仓逻辑"`

---

### Task 5 (Wave 3-A): Desktop / Web 侧边栏 Tag 分组、View 菜单、统一选仓器与标签设置页

> **前置条件**: Task 4 已合并至 `lg/sidebar-repo-tags`。

**Files:**

- Create: `apps/web/src/components/sidebar/SidebarViewOptionsMenu.tsx` (顶部 `Group by: tag / repository / none` + `多归属 / 单归属` 开关)
- Create: `apps/web/src/components/sidebar/SidebarTagGroupHeader.tsx` (Tag / 仓库折叠头: 颜色点、置顶标、计数、聚合状态点、`+` 预筛选新建、右键菜单含置顶/编辑/删除)
- Create: `apps/web/src/components/RepositoryScopePicker.tsx` (统一单仓多选器: 复用至全局 `+`、左侧 `#tagA +` 与草稿页选仓)
- Create: `apps/web/src/components/ScratchThreadTagDialog.tsx` (无项目会话右键「更改标签...」多选弹窗)
- Create: `apps/web/src/components/settings/TagsAndRepositoriesSettings.tsx` (设置 -> 标签与仓库专页: Tag CRUD、改色、置顶、拖拽排序、按单仓绑定 Tag)
- Modify: `apps/web/src/components/Sidebar.tsx`, `Sidebar.logic.ts`, `sidebar/SidebarThreadRow.tsx` (接入 `buildSidebarGroupedSections`、复合 `occurrenceKey` 渲染、全局未读去重、组内按活跃自动排序、拖拽无项目会话到 `#tag` 替换来源、拖拽有仓会话到 `#tag` 禁止并轻提示、移除 6 条硬截断改为 20 条)
- Modify: `apps/web/src/components/settings/AppearanceSettingsPanel.tsx` (移除旧 `boringSidebarEnabled` 开关，改为引导/同步至 `sidebarGroupBy`)
- Modify: `apps/web/src/components/settings/ProjectSettingsPanel.tsx` (单仓项目设置页顶部新增 Tag 快捷编辑栏)
- Modify: `apps/web/src/components/settings/SettingsSidebarNav.tsx` & 设置路由注册「标签与仓库」专页
- Modify: `apps/web/src/hooks/useHandleNewThread.ts` & `apps/web/src/composerDraftStore.ts` (支持 `initialTagFilter` 与 0 仓预填 `initialScratchTagIds`，1..N 仓不锁 tag)
- Test: `apps/web/src/components/Sidebar.tagGrouping.browser.test.tsx`, `apps/web/src/components/RepositoryScopePicker.browser.test.tsx`, `apps/web/src/components/settings/TagsAndRepositoriesSettings.browser.test.tsx`

**Interfaces:**

- Consumes: Task 4 的 `@t3tools/client-runtime/state/tags`, `sidebar-tag-projection`, `repository-scope-picker`。
- Produces: Web/Desktop 完整侧栏分组体验、统一单仓选仓组件与设置页。

- [ ] **Step 1: 编写 Web 浏览器测试 (`Sidebar.tagGrouping.browser.test.tsx`, `RepositoryScopePicker.browser.test.tsx`, `TagsAndRepositoriesSettings.browser.test.tsx`)**
      覆盖: 多归属点击同步高亮与计数去重 (Review Focus #2)、单归属切换、空 Tag 自动隐藏而置顶 Tag 常驻、从 `#tagA +` 跨选防误标与环境交集置灰 (Review Focus #5)、拖拽无项目会话替换来源、拖拽有仓会话被拒提示、设置页完整 CRUD 与单仓绑 Tag。
- [ ] **Step 2: 实现侧栏、选仓器与设置页组件**
- [ ] **Step 3: 运行 Web 单测与浏览器测试**
      Run: `vp test run apps/web/src/components/Sidebar.logic.test.ts apps/web/src/components/Sidebar.tagGrouping.browser.test.tsx apps/web/src/components/RepositoryScopePicker.browser.test.tsx apps/web/src/components/settings/TagsAndRepositoriesSettings.browser.test.tsx`
      Expected: PASS。
- [ ] **Step 4: 提交中文 commit**
      `git commit -m "feat(web): 实现侧栏 Repo Tag 分组视图、统一单仓选仓器与标签仓库管理页"`

---

### Task 6 (Wave 3-B): Mobile (`apps/mobile` & `apps/mobile-nitro`) 全量对齐与 MCP `t3_thread_launch` 收口

> **前置条件**: Task 4 已合并至 `lg/sidebar-repo-tags`。可与 Task 5 完全并发。

**Files:**

- Create: `apps/mobile/src/features/tags/TagGroupHeader.tsx`
- Create: `apps/mobile/src/features/tags/RepositoryScopePickerSheet.tsx`
- Create: `apps/mobile/src/features/tags/ScratchThreadTagSheet.tsx`
- Create: `apps/mobile/src/features/settings/SettingsTagsAndRepositoriesRouteScreen.tsx`
- Create: `apps/mobile/src/features/tags/mobileTagGrouping.test.tsx`
- Modify: `apps/mobile/src/features/home/HomeScreen.tsx`, `apps/mobile/src/features/home/homeThreadList.ts`, `apps/mobile/src/features/threads/ThreadNavigationSidebar.tsx`, `apps/mobile/src/features/threads/threadList.ts`, `apps/mobile/src/features/threads/thread-list-items.tsx` (接入统一投影、顶部 `Group by` 与单/多归属切换、置顶空 Tag、展示位 Key)
- Modify: `apps/mobile/src/components/NewThreadButton.shared.tsx` & `apps/mobile/src/features/threads/NewTaskRouteScreen.tsx` (接入统一单仓选仓 Sheet，隐藏存量多仓，支持 `initialTagFilter`)
- Modify: `apps/mobile/src/features/settings/` 导航入口注册「标签与仓库」设置页
- Modify: `apps/mobile-nitro/src/state/threadList.ts` & `apps/mobile-nitro/src/features/home/ThreadListParts.tsx` (同步接入统一 Tag 投影与展示位 Key)
- Modify: `apps/server/src/mcp/toolkits/thread/tools.ts`, `apps/server/src/mcp/toolkits/thread/handlers.ts`, `apps/server/src/mcp/OrchestratorMcpService.ts` (扩展 `t3_thread_launch` 支持 `tagId` 与无主仓 `repositoryKeys` / `projectIds`，补齐测试)

**Interfaces:**

- Consumes: Task 4 的 `@t3tools/client-runtime/state/tags`, `sidebar-tag-projection`, `repository-scope-picker`；Task 1 & Task 2 的服务端 `TagService` 与无主仓 `ThreadLaunchService`。
- Produces: 移动端 100% 功能对齐与完整的 `t3_thread_launch` MCP 能力。

- [ ] **Step 1: 编写移动端与 `t3_thread_launch` 测试**
      覆盖: 移动端按 Tag 分组渲染/多归属 key/空 Tag 隐藏与置顶常驻、移动端单仓多选与环境交集拦截、移动端 Tag CRUD 与仓库绑定、无项目改标 Sheet、`t3_thread_launch` 传 `tagId` (0 仓落 `scratchTags`) 与传多 `repositoryKeys` (无主仓且不强锁 `tagId`)。
- [ ] **Step 2: 实现移动端组件、设置路由、`mobile-nitro` 适配与 `t3_thread_launch` 扩展**
- [ ] **Step 3: 运行移动端静态检查与单测**
      Run: `vp test run apps/mobile/src/features/tags/mobileTagGrouping.test.tsx apps/mobile/src/features/home/homeThreadList.test.ts apps/mobile/src/features/threads/threadList.test.ts apps/server/src/mcp/OrchestratorMcpService.test.ts && pnpm lint:mobile`
      Expected: PASS。
- [ ] **Step 4: 提交中文 commit**
      `git commit -m "feat(mobile,mcp): 对齐移动端 Repo Tag 侧栏与管理页并扩展 t3_thread_launch"`

---

## 最终全量验收清单 (集成合并后执行)

- [ ] `pnpm check` (`effect-tsgo vp check`) 全仓 0 错误
- [ ] `pnpm fmt:check` 格式检查通过
- [ ] `pnpm lint:mobile` 移动端静态检查通过
- [ ] `pnpm i18n:check` (如新增文案需补齐中英文词条)
- [ ] `pnpm test` 受影响包及新增浏览器/单测全部通过
- [ ] 逐条核对 spec ch. 11.4 的 6 项验收标准并记录验收报告
