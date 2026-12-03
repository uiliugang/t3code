# 上游同步与排除规则

本分支以 `pingdotgg/t3code` 为上游，但只保留下列能力：

- 代码平台：GitHub、GitLab、美团代码（`source-control-meituan`）。
- Issue：GitHub Issues、MEP ONES、Linear。
- 语言：简体中文与英文（`en`、`zh`）。
- 平台：macOS、Linux、Android；不提供原生 Windows 与桌面托管 WSL。
- 连接：使用上游托管的 T3 Connect，不自建 relay。

因此同步上游时需要排除一部分提交或只取部分文件。机器可读规则在
[`scripts/upstream-sync-rules.json`](../../scripts/upstream-sync-rules.json)，本文说明规则含义和维护方式。

## 生成同步计划

```sh
./vp run sync:plan          # 只列出需要人工处理的提交（skip/partial/optional）
./vp run sync:plan --all    # 列出全部提交，包括常规同步
./vp run sync:plan --json   # 机器可读输出
./vp run sync:plan --fetch  # 先 fetch 上游
./vp run sync:plan --only skip
```

脚本只读，不会执行 merge 或 cherry-pick。它计算 `main..upstream/main`，逐提交分类：

| 分类       | 含义                                     | 处理方式                    |
| ---------- | ---------------------------------------- | --------------------------- |
| `sync`     | 常规提交                                 | 正常合入                    |
| `skip`     | 整条与 fork 无关                         | 不合入                      |
| `optional` | 只有自建 relay、纯文档或已退役平台才需要 | 按需合入                    |
| `partial`  | 同时包含要保留和要丢弃的文件             | 只取 `keep` 列出的文件/hunk |

## 路径级排除

### 整段跳过

| 路径                                       | 原因                 |
| ------------------------------------------ | -------------------- |
| `packages/source-control-tanstack-source/` | 本 fork 已移除该集成 |
| `packages/source-control-gitcafe/`         | 未启用 GitCafe       |
| `packages/source-control-azure-devops/`    | 未启用 Azure DevOps  |
| `packages/source-control-bitbucket/`       | 未启用 Bitbucket     |
| `packages/source-control-forgejo/`         | 未启用 Forgejo       |
| `packages/source-control-cursor-origin/`   | 未启用 Cursor Origin |
| `packages/issue-tracker-jira/`             | 未启用 Jira          |
| `infra/relay/`                             | 本 fork 不自建 relay |

⚠️ 上面的 provider 包在 fork 中已被删除，但上游仍存在。合并上游后它们会被重新带回工作区，必须再删除一次
（`pnpm-workspace.yaml` 用 `packages/*` 通配，删目录即可）。`infra/relay/` 保留在仓库中，但服务端改动
一律不合入；若提交同时改客户端协议或普通代码，会归为 `partial`，只保留非 relay 文件。相关引用清单位于：

- `packages/source-control-definitions/src/registry.ts`
- `packages/source-control-definitions/package.json`
- `apps/server/package.json`
- `apps/server/src/sourceControl/sourceControlDefinitions.ts`
- `apps/server/src/sourceControl/builtInDrivers.ts`
- `apps/server/src/sourceControl/SourceControlProviderRegistry.ts`
- `apps/server/src/project/RepositoryIdentityResolver.ts`
- `scripts/knip-check.ts`、`scripts/release-smoke.ts`、根 `package.json` 的 `knip:check:exports`
- `pnpm-lock.yaml`

### 只保留发行语言

翻译文件按 `**/i18n/translations/<locale>.json` 和营销站 `apps/marketing/src/i18n/<locale>.ts`
识别，只保留 `en`、`zh`。若一条提交同时改代码和其他语言，归为 `partial`，只取中英文翻译及
通用代码。营销站的 `index.ts`、`locales.ts` 属于通用代码。不要保留 `de/es/fr/ja/ko/pl/pt-BR/ru/sv`。

营销站使用 `apps/marketing/src/i18n/<locale>.ts`，保留除 `pl.ts` 外的语言；`pl.ts` 已列入
`paths.skip`，同步时不要重新带回。

### 可选路径

| 路径    | 原因                                   |
| ------- | -------------------------------------- |
| `docs/` | 纯文档；合入代码时可一并带入，也可跳过 |

## 逐提交排除清单（2026-12-02 快照）

以下提交在路径规则之外需要显式排除，已写入 `skipCommits` / `optionalCommits`。

### 整条跳过

| Commit       | 提交                                  | 原因                   |
| ------------ | ------------------------------------- | ---------------------- |
| `130c545c34` | feat(issues): browse GitCafe issues   | 未启用 GitCafe         |
| `d82ca14349` | fix(azure-devops): 带空格的 PR URL    | 未启用 Azure DevOps    |
| `97811c91c1` | fix(bitbucket): 评审人分页            | 未启用 Bitbucket       |
| `aef9eb97b4` | fix(forgejo): 组织标签                | 未启用 Forgejo         |
| `fc55deb600` | fix(web): 俄语删除项目警告            | 只发行 en/zh           |
| `752b9f39cf` | fix(web): 俄语选择文本模型            | 只发行 en/zh           |
| `49b605fba0` | fix(web): 俄语批量连接机器            | 只发行 en/zh           |
| `f9f9dafd5a` | fix(web): 俄语 stash 图片警告         | 只发行 en/zh           |
| `67dce2868b` | fix(mobile): 俄语复数 tab 数          | 只发行 en/zh           |
| `69e8247016` | fix(i18n): 巴西葡语 locale 扩展       | 只发行 en/zh           |
| `97f10b9e56` | feat(relay): 账号删除完成邮件         | 不自建 relay           |
| `3fb0a0d4e1` | fix(relay): 从 Clerk 嵌套用户读取地址 | 不自建 relay           |
| `c9bfca6bc3` | fix(tanstack-source): 克隆 URL 解析   | 已移除 TanStack Source |
| `257baaafe5` | fix(server): 匿名智能体反馈携带错误码 | 已移除智能体反馈功能   |

### 可选

| Commit       | 提交                                  | 原因                               |
| ------------ | ------------------------------------- | ---------------------------------- |
| `49f8de130a` | fix(shared): Windows 内联路径连续空格 | 已退役原生 Windows；仅影响文本展示 |
| `902c3ccf45` | fix(web): MSBuild 终端链接行列号      | 仅原生 Windows 主机需要            |

### 只取部分文件

| Commit       | 提交                                         | 保留                                                                 |
| ------------ | -------------------------------------------- | -------------------------------------------------------------------- |
| `951ac71a85` | fix(source-control): TanStack Source PR 图片 | `apps/`（通用媒体缓存修复与测试；丢弃 TanStack 包）                  |
| `e74385e4c2` | 保留 PR 目标分支的不换行空格                 | `packages/source-control-github/`、`packages/source-control-gitlab/` |
| `d0e786c630` | 行内评论文件名保留首尾空格                   | `packages/contracts/`、github、gitlab                                |

## 合入顺序

1. **Grok Build SDK 替换**（`2576936451`）：删除 `packages/provider-grok`，Grok Build 改由
   `packages/provider-cursor`（Cursor SDK）承载。合入前确认 fork 在该包中的定制（skills、用量限制、
   xAI ACP 扩展）已由新集成覆盖；注意该提交还会修改 fork 已删除的
   `apps/web/src/components/usage/UsageAccessReads.tsx` 与 `apps/marketing/src/i18n/pl.ts`，这两个文件
   保持删除。同步升级 Cursor SDK 至 `1.5.3` 并重命名 patch。
2. **本地 SQLite 迁移**：上游 `121_AgentFeedbackErrorCode.ts` 依赖 `agent_feedback` 表，本 fork 已在
   `126_RemoveAgentFeedback.ts` 删除该表，因此 **跳过**；上游 `122_WorkflowOpenedRunReceipts.ts`
   重编号为 `141_WorkflowOpenedRunReceipts.ts`，并同步更新
   `apps/server/src/persistence/Migrations.ts` 的 import 与注册数组。
3. **智能体反馈提交**（`257baaafe5`）：整条跳过，避免重新引入已删除的 `apps/server/src/feedback/*`。
4. **平台 provider 清理**：合并后重新删除第一节列出的包及其引用。
5. **其余通用修复**：web、server、shared、mobile、client-runtime。

## 维护规则

新增排除项时优先改 `scripts/upstream-sync-rules.json`，不要在同步时临时判断：

- 整条无关：把 hash 加到 `skipCommits` 并写原因。
- 条件合入：加到 `optionalCommits`。
- 只取部分文件：加到 `partialCommits`，声明 `keepPaths`。
- 新平台/新语言被移除：更新 `paths.skip` 或 `keepLocales`。

`scripts/upstream-sync.test.ts` 覆盖分类逻辑；改规则结构后先跑该测试。
