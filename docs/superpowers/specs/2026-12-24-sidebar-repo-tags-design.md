# T3 Code 左侧栏重构设计: 服务端一等公民 Repo Tag 分组、无主仓多仓适配与移除会话分组

**将左侧边栏从物理项目与临时多仓混合树重构为以服务端 Repo Tag 为权威事实源的业务域分组视图，移除多仓主仓库概念，全栈对齐桌面/Web/移动端与 MCP 工具，并彻底清理会话分组功能。**

|              |                                                                                                                                                                                                                                                                                                                                                                                           |
| :----------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Status**   | Draft - Ready for approval                                                                                                                                                                                                                                                                                                                                                                |
| **Owner**    | `uiliugang/t3code` fork 维护者                                                                                                                                                                                                                                                                                                                                                            |
| **Scope**    | 涵盖 `packages/contracts`、`packages/client-runtime`、`apps/server` (含 MCP 工具集)、`apps/web`、`apps/mobile` / `apps/mobile-nitro` 中的 Tag 领域模型、多环境同步、无项目会话 AI 打标、无主仓多仓工作区适配、全端侧边栏分组与管理界面、新建会话单仓选择器、以及 `ThreadGroup` 全栈移除。不包含外部 Git/PR 平台标签同步、看板状态泳道视图、以及对历史已持久化多仓项目记录的自动合并销毁。 |
| **Related**  | 目标仓库: `uiliugang/t3code` (基线提交 `bd52bdef8c255f2fa1c73217e71f057a039a6814`)                                                                                                                                                                                                                                                                                                        |
| **Audience** | fork 维护者、负责拆分实施计划与编码的全栈工程师                                                                                                                                                                                                                                                                                                                                           |

---

## 1. 摘要

本设计在 `uiliugang/t3code` 中以 **服务端一等公民领域模型 (方案二)** 重构左侧边栏分组体系，核心决策如下:

1. **服务端权威 Tag 与 Repository-Tag 注册表**: 在 SQLite 与合约层建立 `Tag` (含置顶 `pinnedAt`、排序 `sortOrder` 与合并重定向 `mergedIntoTagId`) 及 `repository_tags` 多对多绑定 (以跨环境仓库规范键 `repository_key` 为键)，结合客户端广播写与 Peer 增量中继实现星型与网状多环境收敛。
2. **有仓会话纯推导、无仓会话独立标**: 绑定 1 到 N 个仓库的会话不持有独立 Tag，实时取绑定仓库的 Tag 并集；侧栏保留 `Pinned / Active / Settled` 骨架，顶部提供 `Group by` 切换，默认 **按 Tag 分组 (形态 A: Tag 下直接平铺会话)**，**默认多归属**并支持配置切换单归属；空 Tag 默认自动隐藏，**已置顶 Tag 即使 0 条活跃会话仍常驻显示**。仅 0 仓无项目会话持有独立 `scratchTags`，由服务端文本模型在初始标题生成时闭集推断，支持右键编辑与拖拽「替换来源」调整。
3. **统一单仓新建选择器并彻底去主仓**: 全局 `+` 与 `#tagA +` 复用同一单仓多选器，后者仅预带 `#tagA` 筛选且不强锁会话 Tag，一律隐藏存量多仓组合项目 (含人工命名组合)；解除 `ProjectWorkspaceConfig`、`ThreadWorkspaceRevision`、`WorkspaceProvisioner`、`ProjectCommands` 与 `Orchestrator` 对 `primaryRootId` 的依赖，多仓会话以中立容器目录承接对等仓库。
4. **全端对齐与彻底清理 `ThreadGroup`**: 移动端 (`apps/mobile` / `apps/mobile-nitro`) 与桌面/Web 端全量对齐 (含 Tag 管理设置页)，服务端新增 `tag` MCP 工具集并扩展 `t3_thread_launch`；全栈彻底删除「会话分组 (`ThreadGroup`)」与「分组颜色背景」，对历史数据库 JSON 载荷保持宽容解码。

该方案让跨机器、跨多仓与无项目调研会话彻底收敛到清晰业务域，并在全端与自动化侧保持单一事实源；代价是全栈改动面大，且彻底删除上游 `ThreadGroup` 与去主仓会抬高后续同步 `pingdotgg/t3code` 上游时的合并冲突成本 (见 ch. 11)。

---

## 2. 现状基线与事实锚定

### 2.1 痛点与触发场景

日常开发往往同时推进 3 到 4 条业务线 (如 `T3code`、`北斗 / DCIM`、`银行专线`)，载体分布在多台主机 (`GM5pro`、`GM3Pro`)、多个单仓及临时勾选的多仓组合 (`dipper-fe + dipper-api +2`、`beidou-fe + beidou`、`DCIM前后端`)，以及大量不绑仓库的调研排查会话中。现状导致三个直接问题:

- **同业务线碎片化**: 同一条业务线的会话分散在顶部 `无项目`、不同机器的同名仓库折叠头、以及多个临时拼出的多仓项目下。
- **`无项目` 霸占首屏**: 不绑仓库的业务调研会话在 `无项目` 下堆积并按活跃度浮在顶部，挤占实际开发项目的空间。
- **既有分组能力互相冲突**: 默认开启的按项目文件夹分组 (`boringSidebarEnabled`) 直接屏蔽了 `Active` 区的 `ThreadGroup`，而 `Pinned / Snoozed / Settled` 又继续渲染 `ThreadGroup`。

### 2.2 代码基线事实表

以下事实均核验自 `uiliugang/t3code` 提交 `bd52bdef8c255f2fa1c73217e71f057a039a6814`:

| 领域                         | 已核验事实                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | 源码位置                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| :--------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 侧栏主骨架与项目模式         | 顶层固定分区为 `pinned / active / working / snoozed / settled`；`boringSidebarEnabled` 默认 `true`，开启后只对 `active` 生效、关闭 `working` 搁架、禁用列表拖拽排序、每项目硬截断 6 条 (`PROJECT_FOLDER_PREVIEW_COUNT = 6`)                                                                                                                                                                                                                                                                                                                                                                                                              | `packages/client-runtime/src/state/threadList.ts`, `packages/client-runtime/src/state/threadListLayout.ts:508`, `packages/contracts/src/settings.ts:553`, `apps/web/src/components/Sidebar.tsx:556,617,2230`                                                                                                                                                                                                                                 |
| `ThreadGroup` 与项目模式互斥 | `useSidebarOutlines` 在 `projectFolders !== null` 时给 `active` 传入空数组，但 `pinned / snoozed / settled` 仍照常渲染 `SidebarThreadGroup`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `apps/web/src/components/Sidebar.tsx:1690-1702`, `packages/client-runtime/src/state/threadList.ts:253`                                                                                                                                                                                                                                                                                                                                       |
| 跨环境仓库唯一键             | `RepositoryIdentity` 已提供基于 git remote 的规范键 `repositoryGroupingKeyOf(identity)`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `packages/contracts/src/environment.ts:361-387`                                                                                                                                                                                                                                                                                                                                                                                              |
| 现有线程 `tags` 字段用途     | 已有 `ThreadTag` 与 `threadTagFilter.ts`，专门用于 `hideTaggedThreads` 过滤隐藏 (含子会话继承)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | `packages/contracts/src/threadTags.ts`, `packages/client-runtime/src/state/threadTagFilter.ts`                                                                                                                                                                                                                                                                                                                                               |
| fork 临时多仓机制            | 草稿态 `DraftSessionState` 支持 `selectedProjectIds` 与 `groupTitle`，首条消息发送时解析为多根项目；多根草稿仅允许路由到支持多仓能力的 Provider                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `apps/web/src/composerDraftStore.ts:583-590`, `apps/web/src/hooks/useHandleNewThread.ts:82-90`, `apps/web/src/components/ChatView.tsx:1160-1166`                                                                                                                                                                                                                                                                                             |
| 主仓库强依赖与多仓执行模式   | `ProjectWorkspaceConfig` 与 `ThreadWorkspaceRevision` 均必填 `primaryRootId`；`ProjectCommands` 强制 `workspaceRoot` 非空唯一且等于 `primary.sourcePath`；`WorkspaceProvisioner` 在 `isolated` 模式下已将各 worktree 放进 `worktreesDirectory/workspace-<token>/<dirName>`，在 `existing` 模式下直接绑定 `source.checkoutRoot`，并在 `carryCwd`、`baseRef`、`worktreePath/branch` 摘要处特判 `primaryRootId`；`ClaudeAdapter` 已将 `workspace.bindings` 写入 `additionalDirectories`；`Orchestrator` 在 `workspaceRepair` 中匹配 `primaryRootId`；`WorkspaceRepositoriesSettings` 将 `project.workspaceRoot` 覆写为 `primary.sourcePath` | `packages/contracts/src/project.ts:59-83`, `packages/contracts/src/workspace.ts:50-77`, `apps/server/src/orchestration-v2/ProjectCommands.ts:138-172`, `apps/server/src/workspace/WorkspaceProvisioner.ts:280,294,467-469,931-944`, `apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts:3263-3268`, `apps/server/src/orchestration-v2/Orchestrator.ts:5718`, `apps/web/src/components/settings/WorkspaceRepositoriesSettings.tsx:66` |
| 初始标题生成链路             | 新会话首条消息的异步标题生成由服务端 `ThreadTitleRegenerationService` (`kind.type === "initial"`) 调用 `TextGeneration` 执行，超时上限 45 秒                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | `apps/server/src/orchestration-v2/ThreadTitleRegenerationService.ts:39-65`, `apps/server/src/textGeneration/TextGeneration.ts`                                                                                                                                                                                                                                                                                                               |
| MCP 工具集结构               | 服务端 MCP 工具按领域分置于 `apps/server/src/mcp/toolkits/<domain>/` (使用 `effect/ai` `Tool.make` + `Toolkit`)，所有工具参数均携带 `environmentId: OrchestratorMcpEnvironmentTarget`                                                                                                                                                                                                                                                                                                                                                                                                                                                    | `apps/server/src/mcp/toolkits/project/tools.ts`                                                                                                                                                                                                                                                                                                                                                                                              |
| 数据库迁移基线               | 服务端 SQLite 迁移编号至 `200_ManagedWorktreeSnapshotThreadIndex.ts`；`ThreadGroup` 索引位于 `182_ActiveThreadGroupIndex.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | `apps/server/src/persistence/Migrations/`                                                                                                                                                                                                                                                                                                                                                                                                    |

---

## 3. 术语定义、目标与非目标

### 3.1 术语定义

- **单仓 (Single repository)**: 一个独立的 Git 仓库 (或非 Git 本地文件夹)。在跨环境语境下，同一 Git remote 指向的不同机器检出共享同一个 `repositoryKey`。
- **Tag**: 服务端持久化的一级业务分类实体，拥有唯一 `tagId`、显示名 `name`、规范化名 `normalizedName`、颜色 `color`、排序权重 `sortOrder`、置顶时间戳 `pinnedAt` 及合并重定向指针 `mergedIntoTagId`。
- **有仓会话 (Repository-bound thread)**: 绑定了 1 到 N 个仓库的会话 (含单仓会话、多仓 `workspaceConfig.roots` 会话、以及存量多仓组合项目下的会话)。
- **无项目会话 (Scratch thread)**: 未绑定任何仓库 (0 仓，`project.isScratch === true`) 的会话。
- **多归属 / 单归属 (Multi-home / Single-home)**: 当一条会话推导出 2 个及以上 Tag 时，多归属让它在每个命中 Tag 分组下各渲染一行 (指向同一条会话)；单归属只将它渲染在按确定性规则选出的 1 个主 Tag 分组下。
- **展示位 Key (Occurrence key)**: 侧边栏列表渲染层用于区分同一条会话在不同分组中出现位置的复合键，格式为 `tag:<tagId>:<scopedThreadKey>`、`repo:<repositoryKey>:<scopedThreadKey>` 或 `untagged:<repositoryKey>:<scopedThreadKey>`。

### 3.2 目标

1. 支持为每个单仓绑定 `0..N` 个 Tag，一次配置在所有已连接环境 (`GM5pro`、`GM3Pro`、移动端等) 自动一致生效。
2. 侧边栏保留 `Pinned / Active / Settled (+ Snoozed)` 主骨架，顶部提供 `Group by` 切换，默认以 **按 Tag 分组 (形态 A)** 展示 `Active` 会话；空 Tag 默认自动隐藏，**已置顶 Tag 即使 0 条活跃会话仍常驻显示**。
3. 有仓会话的 Tag 完全由所绑定仓库实时推导，不允许给有仓会话维护独立 Tag；默认多归属，且可配置切换为单归属。
4. 0 仓无项目会话在服务端初始标题生成时由文本模型闭集推断 Tag，支持右键与拖拽「替换来源」调整，人工结果不被 AI 覆盖。
5. 全局 `+` 与左侧 `#tagA +` 复用同一个单仓多选器，一律隐藏存量多仓组合项目；从 `#tagA +` 选了 1 到 N 个仓库时绝不强锁 `#tagA`。
6. 解除多仓模型对 `primaryRootId` (主仓库) 的依赖，实现多仓内各仓库完全对等。
7. 桌面/Web 与移动端 (`apps/mobile` / `apps/mobile-nitro`) 功能全量对齐，服务端新增 Tag MCP 工具集并扩展 `t3_thread_launch`。
8. 全栈彻底移除「会话分组 (`ThreadGroup`)」与「分组颜色背景 (`sidebarThreadGroupTint`)」。

### 3.3 非目标与反目标

- **非目标**:
  - 不做 GitHub/GitLab/Linear 等外部平台标签双向同步。
  - 不新增按 Status/PR 分组的侧边栏看板视图 (顶部 `Group by` 聚焦 `tag / repository / none`)。
  - 不在本次变更中自动合并或删除用户数据库里已存在的历史多仓项目记录 (仅在新建选择器与侧栏 Tag 视图中隐藏，历史会话按子仓自动归入对应 Tag)。
  - 不改变现有 `thread.tags` 与 `hideTaggedThreads` 的隐藏过滤语义。
- **反目标 (一旦出现即视为设计失败)**:
  - 多归属模式下出现 React key / `dnd-kit` 冲突、方向键卡死、或全局未读/等待计数翻倍。
  - 无项目会话 AI 自动打标自造候选列表外的碎片 Tag。
  - 离线同名 Tag 合并导致落败机器或第三台机器上的无项目会话静默丢失标签。
  - 升级后旧数据库因历史 JSON 仍含 `group` 字段或旧多仓记录含 `primaryRootId` 而解码崩溃。

---

## 4. 方案权衡

设计前期我们比较了三条路径，最终选定 **方案二 (服务端领域化)**。

> **Why & What - 选择服务端一等公民 Tag 注册表与彻底删除 ThreadGroup**
>
> **What:** 将 `Tag` 和 `repository_tags` 建为服务端 SQLite 一等实体，通过客户端广播与 Peer 增量中继跨机收敛，并在全栈彻底删除 `ThreadGroup`。
>
> **Why:** 服务端是无项目会话 AI 打标、桌面/Web/移动端和 MCP 工具的共同权威源。只有服务端持有权威 Tag 表，文本模型才能在不依赖前端在线传参的情况下稳定闭集打标，MCP 工具与移动端也能直接读写同一份数据。彻底删除 `ThreadGroup` 能消除合约与存储中的死逻辑和概念重叠。该选择 **不解决** 上游同步冲突问题，反而会抬高后续同步 `pingdotgg/t3code` 时的合并冲突成本 (见 ch. 11.2)。
>
> **Alternatives considered:**
>
> - _方案一 (ClientSettings 轻量投影 + 仅 UI 隐藏 ThreadGroup):_ 最强论点是零 SQLite 迁移、改动面小且与上游几乎零冲突。落选原因: 服务端没有权威 Tag 表，移动端/MCP/自动化无法共享权威读写能力，且残留底层 `ThreadGroup` 代码会留下两套分组抽象。
> - _方案三 (方案一 + 同期重写多仓持久化容器，消灭临时 group project 表记录):_ 最强论点是从数据库根部消灭历史临时组合项目记录。落选原因: 与本次侧栏重构绑在一起会显著放大多仓会话恢复与迁移风险；在方案二先完成「去主仓」与「新建选择器仅列单仓」后，持久化容器清理可独立演进。
>
> **Fallback:** 若部分机器暂未互联 Peer，客户端在连接多台机器时仍按相同 LWW 合并函数对各端返回的 Tag 快照做本地合并渲染，并在写操作时广播给所有已连接环境。

---

## 5. 服务端领域模型、存储与多环境同步

### 5.1 规范仓库键 (`RepositoryKey`) 定义

统一引入 `RepositoryKey` 作为单仓的跨环境身份键:

1. **Git 仓库 (首选)**: 使用现有 `repositoryGroupingKeyOf(identity)` (`identity.origin?.canonicalKey ?? identity.canonicalKey`)。对多仓 `workspaceConfig.roots` 与 `trackedFolders` 中的每个子仓库，服务端通过 `RepositoryIdentityResolver` 解析并缓存其 `repositoryKey`。
2. **非 Git 普通文件夹 (兜底)**: 无法解析 git remote 时，使用 `folder:<environmentId>:<normalizedPath>`。

> **Why & What - Tag 绑定到 `RepositoryKey` 而非 `ProjectId`**
>
> **What:** `repository_tags` 表以 `repository_key` 作为关联键，而非服务端本地生成的 `project_id`。
>
> **Why:** `project_id` 是单台机器数据库内的局部主键，`GM5pro` 与 `GM3Pro` 上的 `T3code` 拥有不同 `project_id`。绑定到 `repository_key` 后，一次打标自动覆盖所有机器上的同名 Git 仓库以及包含该仓库的所有多仓会话。该选择 **不解决** 未配置任何 git remote 的本地目录跨机合并 (此时使用兜底路径键)。
>
> **Alternatives considered:**
>
> - _直接挂在 `OrchestrationProjectShell.tags` (按 `project_id` 存):_ 最强论点是无需独立关联表。落选原因: 跨机器无法自动共享同一仓库的 Tag，且多仓子 root 没有独立 `project_id`。
>
> **Fallback:** 若单仓原本无 remote 用路径键打了 Tag，后续添加了 git remote，服务端在解析到新 canonical key 时自动迁移旧路径键绑定。

### 5.2 合约定义 (`packages/contracts/src/tags.ts`)

新增独立合约模块 `packages/contracts/src/tags.ts` 并从 `packages/contracts/src/index.ts` 导出:

- `TagId`: 品牌化的 `TrimmedNonEmptyString` (UUIDv4，最大 64 字符，允许客户端生成以保证多端广播幂等)。
- `TagName`: 单行非空字符串，去首尾空白，最大 40 字符，禁止控制字符。
- `normalizeTagName(name: string): string`: `name.trim().replace(/\s+/g, " ").toLowerCase()`，用于唯一性判重。
- `TagEntity`:
  ```ts
  {
    id: TagId,
    name: TagName,
    normalizedName: string,
    color: ProjectIconColor,
    sortOrder: number,                     // 越小越靠前，用于排序及单归属平票破局
    pinnedAt: IsoDateTime | null,          // 非空时为置顶 Tag，0 条活跃会话也不隐藏
    createdAt: IsoDateTime,
    updatedAt: IsoDateTime,
    updatedByEnvironmentId: EnvironmentId, // [工程拍板] 供多跳 LWW 同步确定性破平票
    deletedAt: IsoDateTime | null,         // 软删除墓碑
    mergedIntoTagId: TagId | null,         // [工程拍板] 非空表示因离线同名冲突并入目标 tagId，区别于主动删除
  }
  ```
- `RepositoryTagBinding`:
  ```ts
  {
    repositoryKey: TrimmedNonEmptyString,
    tagId: TagId,
    updatedAt: IsoDateTime,
    updatedByEnvironmentId: EnvironmentId, // [工程拍板] 供多跳 LWW 同步确定性破平票
    deletedAt: IsoDateTime | null,
  }
  ```
- `ScratchThreadTagAssignment` (挂在 `OrchestrationV2AppThread` 与 `OrchestrationV2ThreadShell` 上):
  ```ts
  scratchTags?: {
    tagIds: readonly TagId[],
    source: "auto" | "manual",
    updatedAt: IsoDateTime,
  } | null
  ```

> **Why & What - 无项目会话使用独立 `scratchTags` 字段而非复用 `thread.tags`**
>
> **What:** 在线程模型上新增结构化的 `scratchTags` 字段，保持现有 `thread.tags` (`string[]`) 语义不变。
>
> **Why:** 现有 `thread.tags` 已被 `threadTagFilter.ts` 与 `hideTaggedThreads` 用于隐藏特定自动化/机器人会话，且只存自由字符串。独立 `scratchTags` 引用稳定 `TagId`，重命名 Tag 不脱钩、不误触隐藏过滤，且携带 `source: "auto" | "manual"` 防止 AI 覆盖人工修改。该选择 **不解决** 未来是否将 `hideTaggedThreads` 统一到 Tag 系统的问题。
>
> **Alternatives considered:**
>
> - _复用 `thread.tags` 加前缀 (如 `group:<tagId>`):_ 最强论点是少加一个协议字段。落选原因: 易与普通字符串 tag 混杂，且无法表达 `source` 与 `updatedAt`。
>
> **Fallback:** `scratchTags` 为可选字段，旧版客户端解码时自动忽略。

### 5.3 SQLite 持久化与迁移 (`201_RepositoryTagsAndThreadGroupRemoval.ts`)

紧接当前迁移头 `200_ManagedWorktreeSnapshotThreadIndex.ts`，新增迁移 `201_RepositoryTagsAndThreadGroupRemoval.ts`:

1. **建表 `tags`**:
   - 列: `tag_id TEXT PRIMARY KEY`, `name TEXT NOT NULL`, `normalized_name TEXT NOT NULL`, `color TEXT NOT NULL`, `sort_order INTEGER NOT NULL`, `pinned_at TEXT NULL`, `created_at TEXT NOT NULL`, `updated_at TEXT NOT NULL`, `updated_by_environment_id TEXT NOT NULL`, `deleted_at TEXT NULL`, `merged_into_tag_id TEXT NULL`。
   - 唯一部分索引: `CREATE UNIQUE INDEX tags_active_normalized_name_idx ON tags(normalized_name) WHERE deleted_at IS NULL`。
2. **建表 `repository_tags`**:
   - 列: `repository_key TEXT NOT NULL`, `tag_id TEXT NOT NULL`, `updated_at TEXT NOT NULL`, `updated_by_environment_id TEXT NOT NULL`, `deleted_at TEXT NULL`, `PRIMARY KEY (repository_key, tag_id)`。
   - 查询索引: `CREATE INDEX repository_tags_active_tag_idx ON repository_tags(tag_id) WHERE deleted_at IS NULL`。
3. **清理 `ThreadGroup` 索引**:
   - `DROP INDEX IF EXISTS orchestration_v2_projection_threads_active_group_idx;`
   - 不批量改写 `orchestration_v2_projection_threads.payload_json` 历史行，读路径忽略残留 `$.group` 字段，后续写投影时自然剔除。
4. **服务端服务 (`apps/server/src/tags/TagStore.ts` 与 `TagService.ts`)**:
   - 负责 Tag CRUD、名称规范化冲突校验、删除 Tag 时级联软删除 `repository_tags` (设置 `deleted_at` 且 `merged_into_tag_id = NULL`)、提供 `resolveCanonicalTagId(tagId)` 沿 `merged_into_tag_id` 链 (带环路保护) 解析胜出 ID、并通过 `PubSub` / `Stream` 向客户端与 Peer 广播增量事件。

### 5.4 RPC 契约、客户端写路由与多环境同步策略

#### RPC 接口 (`packages/contracts/src/rpc.ts`)

- `tags.subscribe`: 订阅全量 `tags` (含用于重定向解析的合并墓碑) 与活跃 `repositoryTags` 快照及增量变更。
- `tags.create` (`{ id?: TagId, name, color, sortOrder?, pinnedAt?, updatedAt? }`): 允许客户端传入预生成的 UUID `id` 与时间戳以支撑幂等广播；MCP/CLI 未传时由服务端生成。
- `tags.update` (`{ id, name?, color?, sortOrder?, pinnedAt?, updatedAt? }`): 更新属性及置顶状态。
- `tags.delete` (`{ id, updatedAt? }`): 软删除 Tag (`mergedIntoTagId = null`) 并级联软删除其仓库绑定。
- `tags.setRepositoryTags` (`{ repositoryKey, tagIds, updatedAt? }`): 幂等设置单仓的完整 Tag 集合。
- `tags.reorder` (`{ orderedTagIds, updatedAt? }`): 批量更新 `sortOrder`。
- 线程命令 (`OrchestrationV2`): `thread.setScratchTags` (`{ threadId, tagIds, source: "manual" }`)，仅允许对无项目会话生效 (对有仓会话返回 `InvalidScratchTagTarget`)。

#### 多环境写入与双向同步 (`[工程拍板]`)

为同时覆盖 **全互联 Peer** 与 **星型拓扑 (客户端分别连 `GM5pro` 与 `GM3Pro`，两机之间未直连 Peer；或移动端本身无本地 Server)**，同步分为客户端写分发与服务端 Peer 中继两层:

1. **客户端写路由与扇出**:
   - 客户端发起 `tags.create / update / delete / setRepositoryTags / reorder` 时，在前端预先生成同一 `tagId` (新建时) 与统一 `updatedAt`；
   - 优先写入主/本地已连接环境 (移动端无本地环境时选首个已连接环境)，并**异步扇出完全相同的变更载荷到其余所有当前已连接环境**。因每台 Server 对相同 `(tagId, updatedAt)` 幂等收敛，星型拓扑下所有已连机器都能立刻拿到最新权威 Tag 表用于服务端 AI 自动打标。
2. **Peer 链路全量对账与增量中继 (Gossip)**:
   - Peer 链路建立或重连时，双方调用 `POST /peer/tags/sync` 交换 `TagEntity[]` 与 `RepositoryTagBinding[]` (含墓碑与 `mergedIntoTagId`)；
   - 任意 Server 通过本地 RPC 或 `POST /peer/tags/sync` 应用变更后，**仅当本地实际产生状态变化 (`changedEntries.length > 0`) 时**，将 `changedEntries` 异步转发给其他在线 Peer (排除来源 Peer)；
   - 因 LWW 比较键 `(updatedAt, updatedByEnvironmentId)` 严格单调，已追平的节点不会再产生 `changedEntries`，天然防环路并在有限跳数内终止。
3. **确定性冲突解决与离线同名合并防丢 (`[工程拍板]`)**:
   - **同 `tagId` 的 `TagEntity`**: 按 `(updatedAt, updatedByEnvironmentId)` 较大者胜出；
   - **不同 `tagId` 但相同活跃 `normalizedName` (两台离线机器同时建了同名 `#北斗`)**: 保留 `createdAt` 更早 (相等则 `tagId` 字典序更小) 的 `tagId` 为胜出者；将落败者的 `repository_tags` 绑定重写到胜出 `tagId`，并将落败 `TagEntity` 标记 `deletedAt = now, mergedIntoTagId = winningTagId` (区别于用户主动删除的 `mergedIntoTagId = null`)；
   - **无项目会话标签防丢**: 所有读路径 (服务端 AI、客户端侧栏投影、MCP 查询) 在读取 `scratchTags.tagIds` 时，均沿 `mergedIntoTagId` 链解析到最终胜出 `tagId` 并去重，仅丢弃主动删除 (`deletedAt !== null && mergedIntoTagId === null`) 的项；下次编辑该会话标签时自动写回规范化后的 `tagId`。即便是离线更久的第三台机器上线同步，其历史无项目会话也会自动重定向到胜出 Tag，不会静默退回 `无项目`。
   - **`RepositoryTagBinding` (同 `repositoryKey + tagId`)**: 按 `(updatedAt, updatedByEnvironmentId)` 较大者胜出。

---

## 6. 无主仓的多仓会话模型与代码适配

彻底移除「主仓库 (`primaryRootId`)」概念，使多仓工作区内的 1 到 N 个仓库完全对等。

### 6.1 合约与持久化演进

| 位置                                                              | 现状                                                                             | 目标改造                                                                                                                                                                                               |
| :---------------------------------------------------------------- | :------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/contracts/src/project.ts` (`ProjectWorkspaceConfig`)    | `primaryRootId: WorkspaceRootId` 必填，且要求主仓 `defaultSelected === true`     | 将 `primaryRootId` 降级为 `Schema.optional(Schema.NullOr(WorkspaceRootId))` (仅兼容解码历史数据，新写入省略/置 `null`)；校验器仅要求 `roots.length >= 1`、ID 唯一、alias 唯一、且至少 1 个 root 被选中 |
| `packages/contracts/src/workspace.ts` (`ThreadWorkspaceRevision`) | `primaryRootId` 必填并校验 `rootIds.has(primaryRootId)`                          | `primaryRootId` 降级为可选/可空兼容字段，移除 `rootIds.has(primaryRootId)` 校验；新增 `containerPath: Schema.NullOr(TrimmedNonEmptyString)` 显式记录多仓中立容器目录                                   |
| `apps/server/src/workspace/WorkspaceRepositoryResolver.ts`        | `resolve()` 返回 `{ primaryRootId, resources, bindings }`                        | 移除 `primaryRootId` 返回值，仅返回对等的 `{ resources, bindings }`                                                                                                                                    |
| `apps/server/src/orchestration-v2/ProjectCommands.ts`             | 强制 `primary.sourcePath === command.workspaceRoot`，且 `workspaceRoot` 唯一非空 | 移除 `primary.sourcePath === command.workspaceRoot` 约束；保留 `workspaceRoot` 唯一非空校验以兼容既有索引与文件访问路径                                                                                |

### 6.2 多仓 `project.workspaceRoot` 与中立容器目录 (`[工程拍板]`)

> **Why & What - 多仓项目使用受管中立目录作为 `project.workspaceRoot`，非 worktree 多仓不建 symlink**
>
> **What:** 单仓项目继续以仓库目录作 `project.workspaceRoot`；多仓项目 (`roots.length >= 2`) 在磁盘分配受管中立目录 `<stateDir>/workspaces/projects/<projectId>` 作 `project.workspaceRoot`；新建多仓会话时按排序后的 `sourcePath` 集合复用已有隐藏多仓项目记录。运行时，`isolated` (worktree) 模式继续使用已有的 `<worktreesDirectory>/workspace-<token>/` 作中立容器 (`containerPath`)，各仓 worktree 平级落入其中；`existing` (非 worktree) 模式分配空的中立会话容器目录 `<stateDir>/workspaces/sessions/<revisionId>` 作 Agent `cwd`，并通过 `workspace.bindings` 传递各仓真实 `executionPath`，**不创建 symlink**。
>
> **Why:** 保留真实存在的唯一磁盘目录作 `project.workspaceRoot`，既彻底消灭“借用某一个主仓路径充当项目根目录”的耦合，又避免把全栈几十处假设 `project.workspaceRoot` 为非空真实目录的代码推倒重写。非 worktree 模式不用 symlink，规避沙箱路径越界、文件监听重复触发、git 相对路径错乱与 Windows/macOS 权限问题；而且 `ClaudeAdapter.ts:3263-3268` 等多仓 Provider 适配器本来就已经通过 `workspace.bindings` (`additionalDirectories` / `--add-dir`) 消费真实仓路径。该选择 **不解决** 不支持多目录参数的 Provider 运行多仓会话的能力 (这类 Provider 继续按现有 `draftRequiresMultipleRoots` 能力门槛在草稿和启动期被过滤/提示不支持)。
>
> **Alternatives considered:**
>
> - _把 `project.workspaceRoot` 改为可空 `null`:_ 最强论点是语义上不创建额外目录。落选原因: 破坏 SQLite 唯一索引及全栈大量路径依赖，改造风险和回归面不成比例。
> - _非 worktree 多仓用 symlink 挂进容器目录:_ 最强论点是 `ls` 可见全部仓库。落选原因: symlink 带来沙箱穿越、IDE/watcher 路径不一致和跨平台兼容坑，而多仓 Provider 已原生支持多目录声明。
>
> **Fallback:** 历史已创建且 `containerPath === null` 的旧多仓会话，启动恢复时沿用原有 `bindings` 与历史 `primaryRootId` (若存在) 兼容打开，不中断进行中的旧会话。

### 6.3 运行时与 UI 逐点适配清单

1. **`baseRef` 解析 (`WorkspaceProvisioner.ts:292-296`)**: 废除 `root.id === config.primaryRootId` 特判。策略支持 `baseRefByRootId?: Record<WorkspaceRootId, GitRefName>` 与可选共享分支名 `sharedBaseRef?: GitRefName`；每个 root 独立按 `baseRefByRootId[root.id]` -> `sharedBaseRef` (仅当该仓存在该分支) -> `taskBranch?.branch` -> `root.defaultBaseRef` -> 仓库默认分支 / `"HEAD"` 解析。
2. **`carryChanges` 改动携带 (`WorkspaceProvisioner.ts:277-283`)**: 废除 `root.id === config.primaryRootId` 特判。多仓统一按 `carrySourceWorkspace` 中同 `rootId` 或 `repositoryKey` 的绑定路径逐仓携带；单仓唯一 root 直接接收 `carrySourceWorktreePath`。
3. **线程摘要 `worktreePath` 与 `branch` (`WorkspaceProvisioner.ts:937-944`)**: 单仓 (`bindings.length === 1`) 写该仓的 `executionPath` 与 `launchBranch`；多仓 (`bindings.length >= 2`) 写 `worktreePath = containerPath`、`branch = null`，UI 的分支徽标、Diff 切换器与 Git 面板统一遍历 `workspace.bindings` 平权展示。
4. **脚本与终端默认目录 (`[工程拍板]`)**: `ProjectScript` 已有 `repositoryRootIds`，按指定仓库对等执行；多仓会话内置终端默认打开在 `containerPath` (并在终端工具栏提供快速切入任一绑定子仓目录)。
5. **路径修复 (`Orchestrator.ts:5714-5722`)**: 将 `root.id === primaryRootId && root.sourcePath === repairFrom` 改为匹配所有 `root.sourcePath === repairFrom` 的 root。
6. **Provider Adapter 适配边界 (`[工程拍板]`)**: 所有声明支持多仓的适配器 (`ClaudeAdapter`、`CodexAdapter`、`AntigravityAdapter` 及支持多根的 ACP/OpenCode 适配器) 去除 `primaryRootId` 读取，统一以 `containerPath` 作 `cwd` 并从 `workspace.bindings` 注入全部仓库路径；不支持多仓的 Provider 继续沿用 `ChatView.tsx:1160` 的能力拦截。
7. **多仓设置与 UI**: 移除 `WorkspaceRepositoriesSettings.tsx` 及移动端对应表单中的「设为主仓库」交互。

---

## 7. 侧边栏分组、新建会话选择器与 AI 自动打标

### 7.1 侧边栏骨架与顶部 `Group by` 菜单

保留顶层生命周期骨架: `Pinned` -> `Active` -> `Snoozed` -> `Settled` (`Working` 搁架仅在 `groupBy === "none"` 且开启 `sidebarWorkingShelfEnabled` 时展示)。

在侧边栏顶部新增轻量 **视图选项菜单 (`View / Group by`)**，替代原外观设置中的 `boringSidebarEnabled`:

- **分组方式 (`sidebarGroupBy`)**:
  - `tag` (**默认**): 按 Tag 分组 (形态 A: Tag 折叠头下直接平铺会话，行内轻标绑定仓库与环境)。
  - `repository`: 按单仓分组 (见 ch. 7.2 统一投影管线)。
  - `none`: 纯平铺时间线。
- **多标签归属策略 (`sidebarTagMembershipMode`，在 `tag` 与 `repository` 分组下均生效)**:
  - `multi` (**默认**): 多归属，一条会话命中几个分组就在几个分组下各出现一行。
  - `single`: 严格单归属，每条会话只在 `Active` 区出现一行。

### 7.2 统一投影与归属规则

#### `Group by: tag` 归属总表

| 会话类型                                | 推导来源                                                              | 允许改会话 Tag? | 多归属 (`multi`, 默认)                                                                                    | 单归属 (`single`, 可配)                                                                                                                       |
| :-------------------------------------- | :-------------------------------------------------------------------- | :-------------- | :-------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------- |
| 单仓会话 (有 Tag)                       | 实时读取该仓 `repositoryKey` 的活跃 Tag (沿 `mergedIntoTagId` 规范化) | **否**          | 落入该仓全部 Tag 分组                                                                                     | 取 `sortOrder` 最小 (平票按 `normalizedName` / `tagId`) 的 1 个                                                                               |
| 多仓会话 (含存量多仓组合项目)           | 实时收集所有绑定子仓的 `repositoryKey`，取全部 Tag 并集               | **否**          | 落入并集中的全部 Tag 分组                                                                                 | 统计每个 Tag 被多少绑定子仓命中，命中数最多者胜出；平票按全局 `Tag.sortOrder` 最小 -> `normalizedName` -> `tagId` 字典序破局 (**零主仓依赖**) |
| 有仓会话 (全部绑定仓均无 Tag)           | 空集合                                                                | **否**          | `[工程拍板]` 按每个无 Tag 绑定仓的 `repositoryKey` 分别落入以仓库名显示的兜底分组 (排在业务 Tag 分组之后) | `[工程拍板]` 落入字典序首个绑定仓的仓库名兜底分组 (其余子仓行内展示)                                                                          |
| 无项目会话 (0 仓，有有效 `scratchTags`) | 读取 `scratchTags.tagIds` (经 `mergedIntoTagId` 解析并过滤主动删除项) | **是**          | 落入全部对应 Tag 分组                                                                                     | 取 `sortOrder` 最小的 1 个                                                                                                                    |
| 无项目会话 (0 仓，无有效 `scratchTags`) | 空集合                                                                | **是**          | 落入底部 `无项目` 分组 (排在业务 Tag 与未打标仓库分组之后，不霸占首屏顶部)                                | 同左                                                                                                                                          |

#### 空 Tag 可见性与排序规则

- **空 Tag 隐藏规则**: 当前 `Active` 会话数为 0 的 Tag 分组**默认自动隐藏**；**例外: 被置顶的 Tag (`pinnedAt !== null`) 即使 0 条活跃会话也常驻显示在侧边栏**，随时保留 `#tag +` 入口与拖放目标。
- **分组顺序**: `已置顶 Tag (按 sortOrder)` -> `其余有活跃会话的 Tag (按 sortOrder 或最近活跃，可配)` -> `未打标仓库兜底分组` -> `无项目` (仅当有未归类无项目活跃会话时显示)。
- **组内会话排序**: 各分组内部**严格按最近活跃/最后发送时间自动排序**，不提供组内手动拖拽改序；拖拽仅用于 Pin / Settle、更改无项目会话 Tag、以及拖入输入框作上下文。

#### `Group by: repository` 复用统一投影 (`[工程拍板]`)

`sidebarGroupBy === "repository"` 与 `tag` 模式共享同一套基于 `occurrenceKey` 的投影引擎，不再维护旧版按 `projectId` 拆分的并行逻辑:

- 跨环境相同 `repositoryKey` 的单仓合并为同一个仓库折叠头；
- 多仓会话在 `multi` 模式下出现在每个绑定子仓折叠头下 (`repo:<repositoryKey>:<scopedThreadKey>`)，在 `single` 模式下按 `repositoryKey` 字典序落入 1 个子仓并平权展示其余子仓徽标。

#### 多归属渲染不变量

1. **展示位 Key 与实体 Key 分离**: React `key`、`dnd-kit` draggable/droppable ID、DOM `data-sidebar-row`、键盘焦点追踪均用展示位 Key (`tag:<tagId>:<scopedThreadKey>` 等)；路由选中高亮、状态订阅、未读消除、批量选择与右键菜单作用对象均映射到真实 `scopedThreadKey`。
2. **全局计数去重**: 侧栏外层总未读/待处理角标按 `scopedThreadKey` 去重；各分组头右侧数字显示本组包含的线程数，折叠态圆点按组内最急成员计算 (`attention > failed > working > unread`)。
3. **无 6 条硬截断**: 取消旧 `PROJECT_FOLDER_PREVIEW_COUNT = 6` 硬截断，默认展开至 20 条，超出时在组尾提供「显示其余 N 条」。

### 7.3 统一的新建会话单仓选择器 (`RepositoryScopePicker`)

全局 `+` 与左侧每个 `#tagA` 折叠头右侧的 `+` 复用同一个单仓多选组件:

```text
全局「+」入口   ──▶ RepositoryScopePicker (initialTagFilter = null)
                    顶部环境筛选 + Tag 筛选胶囊 | 仅列单仓 (一律隐藏存量多仓项目) | 支持选 0..N 个

左侧「#tagA +」 ──▶ RepositoryScopePicker (initialTagFilter = tagA)
                    默认仅列带 #tagA 的单仓 | 提供「显示全部仓库」切换 | 支持选 0..N 个
```

行为契约:

1. **一律隐藏所有多仓项目**: 无论是自动生成的 `dipper-fe + dipper-api +2`，还是人工命名的 `DCIM前后端` (只要 `roots.length >= 2`)，均不再出现在新建选择器中；选择器只展示单仓。
2. **入口绝不强锁有仓会话的 Tag**:
   - 只要选中 **1 到 N 个单仓**，会话即成为有仓会话，其 Tag 完全由所选单仓推导。从 `#tagA +` 点开、点击「显示全部仓库」后跨选 `tagA` + `tagB` (或纯 `tagB`) 仓库，绝不误标 `#tagA`。
   - 仅当从 `#tagA +` **选中 0 个仓**直接发起对话时，创建无项目会话并写入初始 `scratchTags = { tagIds: [tagA], source: "manual" }` (跳过 AI 自动打标，后续随时可改或清空)。
3. **跨环境多选约束与同机多克隆 (`[工程拍板]`)**:
   - 多仓会话只能在单个环境内执行。选择器顶部默认沿用当前环境过滤 (可切「所有环境」或指定单机)；当处于「所有环境」且用户勾选第 1 个仓库后，兼容环境集合收缩为拥有该仓库的环境列表，**其余与当前兼容环境集合无交集的仓库置灰禁用并提示原因** (例如「仅在 GM3Pro 可用，与已选仓库不在同一环境」)；若最终已选仓库同时存在于多台机器，目标执行环境由顶部环境选择器确认或沿用现有默认环境解析。
   - 同一台机器上存在同一 Git 仓库的多个本地独立克隆 (`repositoryKey` 相同、`sourcePath` 不同) 时，按路径消歧器 (`buildProjectDisambiguatorMap`) 分别列出以便准确勾选，且共享同一 `repositoryKey` 的 Tag。

### 7.4 无项目会话的服务端 AI 自动打标

挂接在服务端 `ThreadTitleRegenerationService` (`kind.type === "initial"`) 中执行:

1. **触发条件**: `project.isScratch === true`、当前 `thread.scratchTags` 为空、且服务端 `TagStore` 至少有 1 个未删除 Tag。
2. **闭集分类**: 扩展 `TextGeneration.generateThreadTitle` 在同一次模型调用中输出标题与 `tagIds` (从服务端权威活跃 Tag 列表 `[{ id, name }]` 中返回 0 到 2 个最相关 ID；不沾边则返回 `[]`，严禁自造新 Tag)。
3. **写回与防覆盖**: 写回前二次校验线程未被绑定仓库且未被手动写入 `scratchTags.source === "manual"`；过滤所有非活跃 `tagId` 后写入 `scratchTags = { tagIds, source: "auto", updatedAt }`。模型超时/失败/未配置时静默降级为无 Tag (留在底部 `无项目`)，绝不阻塞会话。

### 7.5 手动调整与拖拽语义

| 操作                                       | 入口位置                                                                          | 行为                                                                                                                                                                                                                                                                                   |
| :----------------------------------------- | :-------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 管理 Tag (新建/重命名/改色/排序/置顶/删除) | **设置 -> 标签与仓库** 专页 (桌面/Web + 移动端) + 侧栏 `#tag` 折叠头右键/长按菜单 | 调用 `tags.*` RPC 并同步多端；删除 Tag 时弹窗提示将解绑 N 个仓库、不删任何会话与代码                                                                                                                                                                                                   |
| 给单仓增删 Tag                             | **设置 -> 标签与仓库** 专页 + 单仓项目设置页 Tag 编辑栏                           | 调用 `tags.setRepositoryTags`，相关会话实时重排                                                                                                                                                                                                                                        |
| 修改无项目会话 Tag                         | 右键/长按菜单「更改标签...」(多选，列出全量活跃 Tag 含未置顶空 Tag)               | 调用 `thread.setScratchTags(..., source: "manual")`                                                                                                                                                                                                                                    |
| **拖拽无项目会话到 `#tagC` 折叠头**        | 侧边栏拖拽 (载荷携带 `{ threadKey, sourceTagId }`)                                | **替换来源语义**: 若从 `#tagA` 行拖到 `#tagC`，将 `scratchTags` 中的 `tagA` 替换为 `tagC` 并去重 (例: `[#tagA, #tagB]` -> `[#tagC, #tagB]`)；若从 `无项目` (`sourceTagId = null`) 拖到 `#tagC`，变为 `[#tagC]`；拖到 `无项目` 分组头则移除 `sourceTagId` (若仅剩该项则清空回 `无项目`) |
| 拖拽有仓会话到 `#tag` 折叠头               | 明确禁止并提示                                                                    | 提示“该会话的标签由绑定仓库决定，请在仓库设置中调整标签”                                                                                                                                                                                                                               |

---

## 8. 移动端全量对齐与 MCP 工具集扩展

### 8.1 移动端全量对齐 (`apps/mobile` & `apps/mobile-nitro`)

移动端与桌面/Web 端在本次交付中功能 100% 对齐:

1. **线程列表与视图切换**:
   - 首页与侧栏线程列表接入共享 `packages/client-runtime` 的 Tag/Repository 统一投影引擎，支持 `Group by (tag / repository / none)` 与 `multi / single` 切换，支持置顶空 Tag 常驻、未读总数去重与展示位 Key 渲染。
2. **新建会话单仓选择器**:
   - 改造移动端新建流程 (`NewThreadButton*` / 项目选择页)，复用共享选仓过滤与环境交集校验逻辑，支持全局 `+` 与 `#tagA +` 预筛选，隐藏存量多仓组合项目，支持选 `0..N` 单仓。
3. **标签与仓库管理设置页**:
   - 在移动端设置中新增「标签与仓库」路由页，支持 Tag 的新建、重命名、改色、置顶、拖拽/上下排序、删除，以及按单仓多选绑定 Tag (遵循 ch. 5.4 的客户端写扇出规则)。
4. **无项目会话改标与清理 `ThreadGroup`**:
   - 线程操作菜单新增「更改标签...」多选 Sheet (仅对无项目会话展示)；彻底删除 `apps/mobile/src/features/threads/threadGroupActions.ts` 及全部组 UI 渲染。

### 8.2 MCP 工具集新增与既有工具适配 (`apps/server/src/mcp/toolkits/`)

1. **新增 Tag 工具集 (`apps/server/src/mcp/toolkits/tag/`)**:
   遵循 `apps/server/src/mcp/toolkits/project/tools.ts` 的 `effect/ai` 规范，全部工具均接受 `environmentId: OrchestratorMcpEnvironmentTarget` 并返回 `OrchestratorMcpFailure`:
   - `t3_tag_list` (只读): 返回所有活跃 `TagEntity` 及各 Tag 绑定的 `repositoryKey` 列表 (可选参数 `includeEmpty?: boolean`, `pinnedOnly?: boolean`)。
   - `t3_tag_upsert`: 创建或更新单个 Tag (`tagId?`, `name`, `color?`, `sortOrder?`, `pinned?`)，触发多环境 Peer 同步。
   - `t3_tag_delete` (destructive): 软删除指定 `tagId` 并级联解绑 `repository_tags`。
   - `t3_tag_set_repository_tags`: 按 `repositoryKey` (或传 `projectId` 由服务端解析为单仓 `repositoryKey`) 幂等设置该单仓的 Tag ID 列表。
   - `t3_tag_set_scratch_thread_tags`: 为指定无项目会话设置手动 `scratchTags` (若目标线程为有仓会话则返回明确失败)。
2. **既有 MCP 工具适配**:
   - `t3_thread_launch`: 扩展参数支持传入 `tagId` (当同时未传仓库且显式按无项目启动时预填 `scratchTags = [tagId]`；若传 `repositoryKeys` / `projectIds` 则走无主仓对等多仓启动，且不强锁 `tagId`)；移除任何 `group` / `primaryRootId` 入参或返回值要求。
   - `t3_project_*` / `t3_thread_*`: 清理因删除 `ThreadGroup` 和将 `primaryRootId` 降级为可选而产生的 schema、注释与返回结构引用。

---

## 9. 彻底移除「会话分组 (`ThreadGroup`)」的清理范围与兼容策略

### 9.1 全栈清理清单

基于 `bd52bdef8c255f2fa1c73217e71f057a039a6814` 核验:

- **合约层 (`packages/contracts`)**:
  - `orchestrationV2.ts`: 删除 `ThreadGroup`、`sameThreadGroup`、线程命令中的 `group` 字段及 `threadGroupsEnabled`。
  - `settings.ts`: 删除 `sidebarThreadGroupTint` 与 `threadGroupsEnabled` (反序列化层保持忽略未知键)。
- **共享客户端运行时 (`packages/client-runtime`)**:
  - 删除 `state/threadGroups.ts` 及其单测；清理 `threadList.ts`、`threadListLayout.ts` 中所有 `adjacentGroupMembers`、`placePinnedGroups`、`threadGroupRows` 调用。
- **服务端 (`apps/server`)**:
  - 删除 `orchestration-v2/threadGroups.ts` 与 `threadGroups.test.ts`；清理 `Orchestrator.ts` 中 `newGroupFor` 及组变更命令分支；迁移 `201` 删除索引 `orchestration_v2_projection_threads_active_group_idx`。
- **Web 端 (`apps/web`)**:
  - 删除 `ThreadGroupDialog.tsx`、`ThreadGroupIconEditor.tsx`、`sidebar/SidebarThreadGroup.tsx`、`lib/draftThreadGroup.ts` 及对应测试；清理 `Sidebar.tsx`、`Sidebar.logic.ts`、`SidebarThreadRow.tsx`、`LabsSettingsPanel.tsx` (`ThreadGroupsRow`、`ThreadGroupTintRow`)、`composerDraftStore.ts`。
- **移动端 (`apps/mobile`、`apps/mobile-nitro`)**:
  - 删除 `apps/mobile/src/features/threads/threadGroupActions.ts` 及所有组 UI 与操作入口。

### 9.2 历史数据与滚动升级兼容

- **SQLite 历史载荷与事件重放**: `orchestration_v2_projection_threads.payload_json` 与事件日志中的残留 `group` 字段在读路径被静默忽略，历史组变更事件重放时作为 no-op 跳过，确保原地升级零数据丢失。
- **客户端本地设置迁移**: 旧 `settings.json` 中的 `threadGroupsEnabled`、`sidebarThreadGroupTint` 静默忽略；`boringSidebarEnabled === false` 一次性映射为 `sidebarGroupBy: "none"`，其余默认映射为 `sidebarGroupBy: "tag"`。

---

## 10. 留给实现者自行决定的细节

以下细节不改变产品契约，由实施计划与编码阶段按既有规范自决:

- Tag 颜色选择器布局与新建 Tag 时的自动轮换默认色策略 (复用 `ProjectIconColor`)。
- `#tagA +` 打开选择器且该 Tag 下仅有 1 个单仓时，是否默认预勾选该仓 (前提: 可一键取消以发起 0 仓会话，且严格遵守 ch. 7.3 归属规则)。
- 单组折叠展开状态的本地持久化 key 命名与具体视觉动效。
- `TextGeneration.generateThreadTitle` 中合并标题与闭集 Tag 分类的具体提示词措辞与 JSON schema 字段名。
- `RepositoryScopePicker` 内部搜索匹配打分权重、快捷键与移动端弹窗动画样式。
- 单测、集成测试与浏览器回归测试的文件拆分方式。

---

## 11. 收益、代价、残余风险与验收标准

### 11.1 预期收益

- **业务域全面收口**: 跨主机 (`GM5pro` / `GM3Pro`)、跨多仓组合与无项目调研会话按业务 Tag 统一聚合，彻底消除侧栏碎片化与 `无项目` 占屏。
- **单一事实源与零维护负担**: 只有「单仓 -> Tag」一条显式关系，有仓会话纯推导、全端 (桌面/Web/Mobile/MCP/AI) 共享同一服务端注册表。
- **多仓体验完全对称**: 彻底去除 `primaryRootId` 后，多仓配置、分支策略、改动携带与 UI 展示完全对等。

### 11.2 代价

- **上游同步冲突显著上升**: 彻底删除 `ThreadGroup` 并改动 `ProjectWorkspaceConfig`、`ThreadWorkspaceRevision` 与 `WorkspaceProvisioner` 去主仓，会在未来每次同步 `pingdotgg/t3code` 上游时产生持续合并冲突。
- **全栈实施体量大**: 覆盖合约、SQLite 迁移、Peer 同步、多仓运行时、Desktop/Web、Mobile 全量管理 UI 与新 MCP 工具集，需要合理拆分子里程碑按层推进与回归验证。
- **多归属下的视觉密度**: 单仓若打上 3 个以上 Tag 会在多组重复出现，依赖用户克制单仓 Tag 数量或按需切至单归属模式。

### 11.3 残余风险与明确禁止 (What NOT to do)

| 风险                                                      | 缓解措施                                                                                                 |
| :-------------------------------------------------------- | :------------------------------------------------------------------------------------------------------- |
| 离线多机建同名 Tag 触发合并时，不同步顺序导致状态分叉     | 以 `(createdAt, tagId)` 确定性选主并写 `mergedIntoTagId` 墓碑，辅以多机乱序同步属性测试                  |
| 历史多仓项目子仓缺少 `repositoryKey` 缓存导致暂落兜底分组 | 服务端启动及项目列表读路径为 `workspaceConfig.roots` 与 `trackedFolders` 补齐并缓存 `RepositoryIdentity` |
| 多归属模式下拖拽、键盘导航或批量选择出现重复行 Bug        | 强制分离 `occurrenceKey` 与 `scopedThreadKey`，编写 Web 浏览器与 Mobile 列表回归测试                     |

**明确禁止:**

- **不要**在有仓会话上新增手动覆盖 Tag 的后门字段，破坏“有仓会话纯推导”不变量。
- **不要**用 `bindings[0]` 暗度陈仓替代 `primaryRootId` 做单归属破平票或分支特判。
- **不要**允许无项目会话 AI 打标自动创建候选池之外的新 Tag。
- **不要**在非 worktree 多仓模式里用 symlink 挂载仓库目录。
- **不要**在删除 `ThreadGroup` 时拒绝对含历史 `group` 字段的旧 SQLite 记录解码。

### 11.4 验收标准

1. **多环境与星型拓扑一致**: 在 `GM5pro` 给 `T3code` 打上 `#T3code` 后，无论 `GM5pro` 与 `GM3Pro` 是 Peer 直连还是仅通过同一桌面/移动端连接，两机 `T3code` 会话均合并展示在 `#T3code` 下；两台离线机器各自新建同名 Tag 后重连，自动合并为同一 `tagId` 且双方无项目会话标签均不丢失。
2. **多归属、单归属与置顶空 Tag**: 同时绑 `#tagA` 和 `#tagB` 仓库的会话在默认 `multi` 模式下同时出现在两组下，点击任一行聚焦同一会话且全局未读数不翻倍；切至 `single` 模式后按子仓命中数与 `Tag.sortOrder` 确定性落位 (零主仓依赖)；清空活跃会话后普通空 Tag 自动隐藏，置顶 Tag 仍常驻显示。
3. **统一单仓选择器与防误标**: 全局 `+` 与 `#tagA +` 均不显示任何存量多仓组合项目 (含人工命名的 `DCIM前后端`)；从 `#tagA +` 展开跨选 `tagA` + `tagB` 仓库后，会话在两组下均可见 (无误标)；勾选跨机不兼容仓库时正确置灰提示；从 `#tagA +` 选 0 仓发消息直接落入 `#tagA` 且不被 AI 覆盖。
4. **无项目会话 AI 闭集打标与替换来源拖拽**: 从全局 `+` 0 仓发起与已有业务 Tag 相关的调研，初始标题生成同步匹配对应 Tag，无关闲聊留在底部 `无项目` 且绝不自造新 Tag；把带 `[#tagA, #tagB]` 的无项目会话从 `#tagA` 拖到 `#tagC` 后精确变为 `[#tagC, #tagB]`；拖拽有仓会话到 `#tag` 折叠头被拒绝并提示。
5. **无主仓多仓全流程**: 2 到 4 仓工作区在 `isolated` (worktree) 与 `existing` (非 worktree，无 symlink) 模式下均可无主仓创建、独立指定分支、查看各仓 Diff 与提交 PR；历史含 `primaryRootId` 的旧多仓会话正常打开恢复。
6. **移动端、MCP 与 `ThreadGroup` 清理**: 移动端具备完整 Tag 浏览、单仓新建与 Tag/仓库管理设置页；5 个新 `t3_tag_*` MCP 工具与扩展后的 `t3_thread_launch` 通过契约测试；全栈无 `ThreadGroup` 残留且含历史 `group` 数据的旧库原地升级启动零报错。

---

_本文 ch. 2.2 与 ch. 9.1 为基于 `uiliugang/t3code@bd52bdef8c255f2fa1c73217e71f057a039a6814` 核验的现状事实，其余章节为待批准的设计提案；标注 `[工程拍板]` 的条款为结合代码现状代为敲定的工程决策，欢迎在审阅时一并复核。_
