# 2026 年 12 月 31 日上游特性选取与验收需求

**只有一个开发名额时，建议先做 A1。** 用户输入消息后，如果浏览器或手机写入失败，屏幕上仍能看到文字，关闭页面后却可能只剩旧版本。A1 要在用户离开前提示保存失败，让用户有机会复制内容。**多个 Agent 可以同时开工**，第一批可分别领取 A1、A3、A4、B3、B4、C1。

## 1. 开发范围与并行分工

本次为 `uiliugang/t3code` 选取上游行为，按编号单独开发和验收。每个 Agent 只实现收到的编号。请先读 [AGENTS.md](../AGENTS.md) 和第 2 节，再看第 3 至 5 节对应编号的场景。测试命令从仓库根目录执行，所有任务都按第 6、7 节验证和交付。

### 1.1 为什么优先保护输入

「未发送的内容」包括输入框草稿和排队消息中尚未提交的编辑。A1 防止保存失败后用户不知情，A2 防止绑定密钥的草稿被切到另一台机器，B2 防止点开第二条排队消息时覆盖第一条的修改。B2 仅影响队列编辑，触发范围较窄，列为 P1。

「远程操作」指用户从手机或浏览器连接运行 T3 服务的机器。本文把一台目标机器上的 T3 服务称为一个环境。A4 解决外网中断后无法继续访问已配对环境的问题，因此也列为 P0。B3 让用户从手机停止指定线程的开发服务，C1、C2、C4 让用户从手机管理目标环境的配置。C3 只改变本机阅读偏好。

优先级用于决定人手有限时先做什么。各编号均可单独选做，无需等所有 P0 合入才开始 P1 或 P2。

| 优先级                        | 可派发项                                                                                    | 选择依据与代价                                                            |
| ----------------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| P0 保住输入和任务状态         | A1 草稿保存失败提醒、A2 密钥草稿绑定环境、A3 限额恢复、A4 离线局域网重连、A5 重启后恢复对话 | 失败可能丢输入、错投任务或让父任务一直等待。需要模拟磁盘、网络或进程故障  |
| P1 缩短高频操作               | B1 立即运行排队技能、B2 保护队列编辑、B3 手机停止开发服务、B4 命令面板复制线程              | 操作结果可直接观察。B1 涉及服务端竞态，B3 涉及进程归属，B4 可独立快速交付 |
| P2 在手机上完成开发配置与审查 | C1 线程默认值、C2 工作树规则、C3 差异阅读偏好、C4 源码托管账号选择                          | 减少切回电脑的次数。跨环境设置必须验证作用域和旧服务端兼容性              |

### 1.2 哪些可以并行开发

下表按上游参考提交修改过的文件分组。同一行可以分给不同 Agent，每个编号使用独立分支和工作区。批次用于减少同时修改同一文件的情况。只要相关改动已协调好，就能提前开工，无需等同批其他任务结束。

| 建议批次 | 可同时派发的编号       | 分工和衔接                                                                                                           |
| -------- | ---------------------- | -------------------------------------------------------------------------------------------------------------------- |
| 第一批   | A1、A3、A4、B3、B4、C1 | 分别负责草稿写入、限额恢复、连接授权、手机终端菜单、Web 命令面板、手机线程设置。只有三个 Agent 时建议先派 A1、A3、A4 |
| 第二批   | A2、A5、B2、C2         | A2、B2 对照 A1 的草稿接口，A5 对照 A3 的恢复逻辑，C2 复用 C1 的设置写入方式。A2 负责环境切换，B2 负责队列编辑        |
| 第三批   | B1、C3                 | B1 核对 A3、A5 的执行状态和 B2 的编辑保护。C3 复用手机设置导航，独立实现设备偏好                                     |
| 第四批   | C4                     | 账号分组和选择逻辑可以提前开发。接入页面时核对 C1、C2、C3 的设置入口及 B4 的命令面板改动                             |

如果只选了部分编号，直接以目标分支现有实现为准。例如只派 B1 时，用当前队列和执行状态实现确认中断，无需顺带实现 A3、A5 或 B2。若已有其他 Agent 同时开发相关编号，按下表划分修改范围。

| 需要协调的编号 | 共享位置与职责                                                                                                                                                                      | 两项或多项合到一起后复验                                                              |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| A1、A2、B2     | A1 负责 `use-composer-drafts.ts` 的存储失败处理，A2 负责同文件的 `retargetNewTaskDraft`。B2 在 `queued-run-edit.ts` 和 Web 编辑逻辑中使用草稿接口                                   | 模拟写入失败，再尝试切环境和切队列编辑。核对普通草稿、密钥归属和编辑内容均正确        |
| A3、A5、B1     | A3 负责限额恢复，A5 负责 `ProjectionStore.ts` 和 `ClaudeAdapter.ts` 的会话恢复，B1 负责 `Orchestrator.ts` 的中断校验。三者若改 `orchestrationV2.ts`，先约定字段含义和旧版本缺省行为 | 在等待中断确认时模拟恢复或重启。旧确认不能中断新尝试，不能重复发送或切错 Provider     |
| B1、B2         | 共用 `QueuedRunsControl.tsx`、`ThreadQueueControl.tsx` 和 `useQueuedRunEdit.ts`。B1 管立即运行，B2 管未保存的编辑                                                                   | 一台设备编辑队列消息，另一台启动该消息。保留未提交文本，拒绝重复发送                  |
| C1、C2、C3、C4 | 各自开发独立表单。共用 `settings-search.ts`、`Stack.tsx` 或 `SettingsServerControlsRouteScreen.tsx` 时，由一人先接入公共入口，其余人沿用已有写法                                    | 从搜索和设置页分别进入，检查入口无重复、设置没有写到其他环境，C3 不向服务端写设备偏好 |
| B4、C4         | 上游两项都改动过 `CommandPalette.tsx`。C4 优先复用现有账号逻辑，只在确需适配 Web 调用方时协调修改                                                                                   | 登录账号切换后仍能搜索和复制高亮线程，选中文字时保留原生复制行为                      |

实际冲突以 fork 当前差异为准。若两人需要改同一函数，先约定谁负责公共改动，另一人可先做独立界面、测试或模拟数据。后接入的 Agent 在更新后的分支上复跑受影响编号的测试和上表场景，并在 PR 记录验证所用的提交。翻译目录有并行更新时，在最新源码上重新生成词条并保留双方译文。

### 1.3 给没有本次对话记录的 Agent 派发

派发时提供本文全文或对方可访问的文件链接、需求编号、fork 目标分支，以及正在并行修改同一模块的编号和分支。若文档只存在于本地工作区，请随任务附上全文。下面以 B1 为例。

> 请在 `uiliugang/t3code` 的 `main` 基础上独立开发本文 B1。用户希望在当前任务运行时，明确确认后启动排队技能，后续消息仍按顺序执行。先复现目标分支的行为，用 `git show 1c8701cb550` 查上游参考实现和测试。保留 fork 的技能管理、多仓和自有密钥配置（BYOK）。只补缺失行为，若已满足全部验收项，返回验证证据即可。检查第 1.2 节共享位置，按 B1 和第 6 节验证，按第 7 节提交 fork PR 并返回链接、验证提交和未测风险。不要自动合并。

## 2. 范围和已有能力

上游范围沿用 [fork PR #809](https://github.com/uiliugang/t3code/pull/809) 记录的终点。2026 年 12 月 31 日执行 `git rev-list --count 5cfcc9c3e3e..61b7d48f6fa` 得到 601 个提交。下文短 SHA 均指 [pingdotgg/t3code](https://github.com/pingdotgg/t3code) 的提交，可用 `git show 1c8701cb550` 这类命令查原始实现与测试。该范围仅用于选题，不能据此认定每个改动都缺失。

对照基线为 [fork 主线 8fcc6e5a3db](https://github.com/uiliugang/t3code/tree/8fcc6e5a3db163037cae45b56016317cc2868e7a)。以下判断来自源码，尚未实机复现。开发前先用目标分支核实差异。

| 已有能力或边界                                                                                                                                                                                                                 | 本次取舍                                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [环境详情](../apps/mobile/src/features/settings/SettingsEnvironmentDetailRouteScreen.tsx)已有改名与单机更新，[连接页](../apps/mobile/src/features/connection/ConnectionsRouteScreen.tsx)已有互联和 PR 路由                     | 复用现有入口。上游 `8851be9cbb3` 的批量更新会同时影响多台机器，留待单独定义失败处理和重连体验                                                                                |
| [手机服务端设置](../apps/mobile/src/features/settings/SettingsServerControlsRouteScreen.tsx)已有工作树与清理开关，[源码管理详情](../apps/mobile/src/features/settings/SettingsSourceControlDetailRouteScreens.tsx)已有凭据管理 | C2、C4 只补缺失选项。保留现有权限、项目覆盖和多账号行为                                                                                                                      |
| fork 的移动客户端位于 [apps/mobile](../apps/mobile)，该基线没有上游独立的 Nitro 应用                                                                                                                                           | 不引入第二套客户端。暂缓仅针对 Nitro 的模板卡片 `82a6f1a8565`、自定义主题编辑 `d97297c5f14` 和 Labs 入口重排 `af9d744d9f9`。后两项涉及多处展示和偏好迁移，优先级低于输入保护 |
| [上游跟踪说明](../docs/operations/upstream-sync.md)限定了自动筛选的 Provider 范围                                                                                                                                              | 本文的客户端需求由 fork 单独开发。不合并整个上游，不改变发布渠道、CI 或遥测策略，不引入官方分析上报、推广和 Wrapped 活动改动                                                 |

## 3. P0 保护输入和任务状态

### A1 草稿无法保存时立即提醒

参考 `2ec2d48e012`。从 Web 的 `composerDraftStore` 和手机的 `use-composer-drafts` 检查写入结果，让用户有机会在退出前复制内容。

- [ ] 先保存「版本一」，模拟浏览器配额耗尽或手机文件写入失败，再输入「版本二」。输入框保留版本二，持久化副本仍为版本一，页面提示尚未保存及离开风险。
- [ ] 连续失败只提示一次。解除故障并再次保存，重开线程能读到版本二。下一次独立故障仍能提示。提示和日志不包含草稿正文。

```sh
./vp test run apps/web/src/composerDraftStore.test.ts apps/mobile/src/state/use-composer-drafts.test.ts
```

### A2 含本机密钥的草稿不能切到另一台机器

参考 `9a10f948dd1`。fork 的 [retargetNewTaskDraft](../apps/mobile/src/state/use-composer-drafts.ts) 已检查正文中的密钥引用。补齐导入尚未完成的时间窗口，让调用方能识别切换被拒绝。

- [ ] 在手机上向环境 A 的草稿导入测试密钥。分别在写入中、引用已插入时切到 B。环境选择、项目、草稿和实际发送目标均保持在 A，B 收不到引用、文件或请求。
- [ ] 导入失败并清理临时状态，或移除全部绑定内容后，可切到 B。普通草稿和同环境换项目仍可用。用虚构引用验证，证据中不出现密钥。

```sh
./vp test run apps/mobile/src/state/use-composer-drafts.test.ts apps/mobile/src/features/threads/new-task-flow-provider.test.tsx
```

### A3 限额恢复有上限，父任务能结束等待

参考 `2cd613357e5`、`9e6242adaf5`、`221bd8d2073`。沿 `UsageLimitRecoveryWorker`、`ProviderRuntimeRecoveryService` 和委派结果回传检查恢复请求的归属。

- [ ] 开启自动恢复后，让子任务触发额度限制。重置时注入一次临时错误，恢复后只启动一次有效尝试。手动取消、归档或关闭自动恢复后，到期不再自动启动。
- [ ] 同一条自动恢复请求在送达 Provider 前连续被三次异常重启打断。第三次后关闭该线程的自动恢复，显示原因和手动恢复入口。正常关机不计入崩溃次数。
- [ ] 子任务没有可继续的用户输入，只剩自动跟进或定时工作时，父任务只收到一次终态。若仍有待处理的用户指令，保留指令并验证后续完成能解除等待。切换 BYOK 实例不得沿用另一实例的恢复请求。

```sh
./vp test run apps/server/src/orchestration-v2/UsageLimitRecoveryWorker.test.ts apps/server/src/orchestration-v2/runtimeLayer.test.ts apps/server/stories/DelegatedTasks.story.ts
```

### A4 外网中断时已配对设备仍能走局域网

参考 `7df3dd79a1a`。在共享授权逻辑中区分「请求没送达」与「主机明确拒绝」，保持 Web 和手机行为一致。

- [ ] 同一环境配置隧道与可达的 LAN 地址。仅阻断测试隧道，已配对客户端能通过 LAN 打开原线程并收发一条消息，无需重新配对。恢复网络后仍只有一个环境条目。
- [ ] 主机明确返回会话失效后，LAN 不重放被拒凭据。模拟另一客户端刷新令牌，旧连接超时不得删除新凭据。保留原来的鉴权和设备撤销规则。

```sh
./vp test run packages/client-runtime/stories/Authorization.story.ts packages/client-runtime/src/platform/storageDocument.test.ts
```

### A5 重启后保持当前 Provider，避免重复发送

参考 `f74eb0ed85c`、`f5923bdea43`。在投影恢复时保留用户最后一次有效选择。Claude 是否已保存消息由适配器检查原生会话记录。

- [ ] 在同一线程由实例 A 切到 B，保留 A 的历史事件后重启。服务端和重连客户端都显示 B，下一条消息只发给 B。使用相同型号的两个 BYOK 实例复测。
- [ ] 分别模拟 Claude 写入用户消息前、写入后中断。确认未写入时按恢复策略补发一次，已写入时不重复投递。记录不可读时不得凭猜测重发，需给出可诊断结果。

```sh
./vp test run apps/server/src/orchestration-v2/ProjectionRecovery.test.ts packages/client-runtime/src/state/orchestrationV2Projection.test.ts apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.test.ts
```

## 4. P1 队列和远程操作

### B1 明确确认后停止当前轮次并运行排队技能

参考 `1c8701cb550`。从 Web 的 `QueuedRunsControl`、手机的 `ThreadQueueControl` 到共享命令、契约和编排器，区分普通追加消息与必须独立执行的技能。停止操作绑定到用户确认时的那次执行尝试。

- [ ] 运行 A，排队技能 B、C。选择立即运行 B 时明确告知会停止 A。取消后 A 继续且队列不变。确认后 A 只中断一次，B 独立启动一次，C 排在 B 后。
- [ ] 在确认期间让 A 自然结束或由另一设备开启新尝试。过期确认和重复点击都不能打断新任务或重复启动 B。普通消息仍可追加，引用正文里出现技能名不触发中断。
- [ ] Web、手机及支持提升队列消息的 MCP 入口遵循同一服务端校验。无权限、旧客户端未显式请求中断或服务端不支持时，保留安全排队路径。

```sh
./vp test run apps/server/stories/SteeringAndStop.story.ts apps/mobile/src/features/threads/threadQueueControlPresentation.test.ts apps/server/src/mcp/OrchestratorMcpService.test.ts
./vp run test:browser:local apps/web/src/components/chat/QueuedRunsControl.browser.test.tsx
```

### B2 切换排队消息时保护未保存编辑

参考 `d367c452072`。在 Web 和手机共用的队列编辑规则里处理切换，保留普通输入框的独立草稿。

- [ ] 编辑队列第一条并修改文字或附件，再点第二条。编辑目标和改动仍在第一条，第二条原文不变。保存或明确放弃后可以切换。
- [ ] 未修改时可直接切换。另一设备已启动该消息时，旧编辑不能再次发送，用户能找回未提交文本。退出队列编辑后普通草稿完整。

```sh
./vp test run apps/mobile/src/state/queued-run-edit.test.ts
./vp run test:browser:local apps/web/src/components/chat/useQueuedRunEdit.browser.test.tsx
```

### B3 在手机终端菜单停止当前线程的开发服务

参考 `edfaf0103da`。从 [ThreadHeader](../apps/mobile/src/features/threads/ThreadHeader.tsx) 接入现有服务发现和停止命令。按环境及线程过滤终端或 Agent 启动的服务，展示端口和可用的进程名。

- [ ] 两个测试线程各启动一个可丢弃的开发服务。菜单仅出现本线程服务，停止后对应端口释放，另一线程服务和终端仍可用。重新启动后条目重新出现。
- [ ] 无停止权限、缺少 PID、离线或无 `localServerStop` 能力时不能发起停止。请求中防重复点击。服务已退出或 PID 与端口不再匹配时不得误停其他进程，失败后可刷新重试。

```sh
./vp test run apps/mobile/src/features/threads/ThreadHeader.logic.test.ts apps/mobile/src/features/terminal/terminalMenu.test.ts apps/web/src/components/preview/useDiscoveredLocalServers.test.ts
```

### B4 从命令面板复制高亮线程链接

参考 `7826a9fbf79`。Web 和桌面共用的命令面板复用现有复制线程逻辑，按平台显示 Cmd+C 或 Ctrl+C。

- [ ] 当前打开 A，搜索并高亮关联 PR 的线程 B。无文本选区时执行复制，粘贴后链接指向 B 所在环境和线程，面板关闭。用键盘高亮和鼠标悬停各测一次。
- [ ] 搜索框有选区时只复制选中文字，面板保持打开。高亮非线程项不拦截原快捷键。拒绝剪贴板写入时提示失败，不显示成功。

```sh
./vp run test:browser:local apps/web/src/components/CommandPalette.browser.test.tsx apps/web/src/components/CommandPalette.composition.browser.test.tsx
```

## 5. P2 在手机上配置和审查

### C1 设置新线程的默认模型、标题指令和基础目录

参考 `fb249cdf28c`。从手机线程设置进入，复用 Web 的模型选择与设置作用域规则。按契约区分环境默认值和允许项目覆盖的字段。

- [ ] 对环境 A 选择指定 BYOK 实例及模型，修改标题指令和基础目录。重新打开设置后值一致。新线程使用该模型，标题生成请求携带新指令，未指定目录的新建流程使用新目录。已有线程和环境 B 不变。
- [ ] 取消项目覆盖后恢复继承。模型不可用、路径无效或目标只读时明确提示，不静默换成其他账号。多环境值不一致时显示差异，不因打开页面批量写入。

```sh
./vp test run apps/mobile/src/features/settings/SettingsServerControlsRouteScreen.test.tsx apps/mobile/src/features/settings/settings-scoped-server.test.ts apps/web/src/components/settings/ProjectDefaultsSettings.logic.test.ts
```

### C2 配置工作树位置、分支命名与清理规则

参考 `ba0ec3c84d4`。在现有工作树页补齐目标服务器支持的位置、分支前缀或命名指令、清理条件。沿用服务端清理策略。

- [ ] 在隔离仓库保存路径及分支前缀，新建工作树后核对实际目录和分支名。连续编辑并离开页面，最后输入不丢失。恢复默认值后再创建，旧工作树保持原位。
- [ ] 修改清理规则不立即删除文件。用临时工作树验证未提交修改和未初始化子模块内的本地文件受到保护。多仓项目只影响选定作用域，旧服务端不支持的字段不提交。

```sh
./vp test run apps/mobile/src/features/settings/SettingsServerControlsRouteScreen.test.tsx packages/shared/src/projectSettings.test.ts apps/server/src/workspace/ManagedWorktrees.test.ts
```

### C3 统一手机上的差异阅读偏好

参考 `45146fa362b`。在手机设置中提供差异配色、忽略空白和默认折叠。线程审查、PR 文件页和提交预览使用同一份设备偏好。

- [ ] 用一个纯空白变动文件和一个含实质修改的文件验证三个入口。忽略空白后仍可看到实质变动，关闭后还原。颜色和默认折叠设置在重启后保持，用户仍能手动展开。
- [ ] 切换显示时，未发送的行评论保留原始文件和行号。行被隐藏时不把评论挂到相邻行。偏好不改变暂存区、提交内容或其他设备。

```sh
./vp test run apps/mobile/src/features/review/reviewFileVisibility.test.tsx apps/mobile/src/features/pull-requests/usePullRequestDiff.test.tsx apps/mobile/src/features/threads/git/GitCommitSheet.test.tsx apps/mobile/src/state/preferences.test.ts
```

### C4 按托管主机选择账号并查看 Git 状态

参考 `6925883324e`、`5bf224cd1c5`。从手机源码管理详情进入，复用 [Web 账号分组规则](../apps/web/src/components/settings/SourceControlAccountSettings.logic.ts)，展示 Git 可用性、登录来源和生效账号。

- [ ] 同一环境配置两个主机，一个主机有两个账号。每个服务只列一次，切换账号后刷新仍显示正确选择。用模拟 PR 请求核实生效账号，另一主机及同名的另一环境不变。
- [ ] 环境变量接管、登录失效、Git 缺失和只读连接各给出可理解的状态。写入失败恢复原选择，不展示令牌。取消指定账号后恢复默认选择。保留 fork 已有托管服务和议题追踪入口。

```sh
./vp test run apps/mobile/src/features/settings/SettingsServerControlsRouteScreen.test.tsx apps/web/src/components/settings/SourceControlAccountSettings.logic.test.ts packages/client-runtime/src/sourceControlClients.test.ts apps/server/src/sourceControl/SourceControlDiscovery.test.ts
```

## 6. 开发 Agent 的验收流程

**完成条件为所选编号的全部验收项有证据，相关回归测试通过，独立审查发现的问题已处理。** 上面的命令选取了基线已有的回归文件。旧测试通过只能证明其覆盖的行为。按 [测试规范](../docs/internals/15_testing.md) 对缺失场景补充最小复现，记录修改前后的结果。能扩展已有用例时优先扩展。若只做临时复现，在 PR 中附步骤和输出。

| 触发条件                      | 必做验证                                                                                                                                                                                                                                               |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 每个编号                      | 运行该项代码块及实际新增或修改的测试。确认测试收集到目标用例，记录通过、失败、跳过数。迭代中对改动文件执行 `./vp run check <实际文件路径>`，推送前在仓库根执行 `./vp run check:changed`，核实比较范围覆盖待推送差异                                    |
| Web 或桌面共用 UI             | 使用 T3 内置浏览器走一遍真实入口、取消或撤销、失败重试和刷新。检查中英文、窄屏、键盘焦点。优先使用 Replay (dev)。发现问题后修复并重走受影响路径。桌面独有行为单列验证状态                                                                              |
| 手机 UI                       | 按 [移动端开发说明](../docs/internals/13_mobile-development.md) 先运行 `./vp run mobile:install android`，再启动 Metro，在 Android 真机或模拟器走完对应流程。检查软键盘遮挡、返回、重开和中英文。涉及原生差异时单列 iOS 验证状态                       |
| 新增或修改文案                | 按 [翻译规范](../docs/internals/14_i18n.md) 在受影响应用目录运行 `vp run i18n:generate`，补齐简体中文，回仓库根运行 `./vp run i18n:check`                                                                                                              |
| 共享协议、权限或设置          | 核对 Web、手机、桌面、MCP 和定时任务的适用入口。验证新旧客户端与服务端、无权限拒绝、断线重连、两个环境同名资源互不串用。增加可编辑服务端设置时声明备份策略并运行 `./vp test run packages/client-runtime/src/settingsTransfer.test.ts`                  |
| 数据库变更                    | 先查 [迁移注册表](../apps/server/src/persistence/Migrations.ts)。基线的 191 和 192 已占用，不照搬上游编号。需要新迁移时按目标分支顺延，运行 `./vp test run apps/server/src/persistence/Migrations.test.ts`，分别验证新库、隔离的旧库副本升级和再次启动 |
| 修改模型可见的 MCP 描述或参数 | 先读 [评测说明](../evals/README.md)，执行其中对应的评测，记录命令和结果。仅改内部执行逻辑时按受影响行为做回归                                                                                                                                          |

故障注入只使用隔离实例、模拟凭据和测试仓库。不得用正在工作的 T3 数据目录做升级、断网或崩溃测试。不要通过进程名批量停止服务。未运行的场景写明原因和剩余风险，不能标为通过。

## 7. GitHub PR 提交与附件

目标为 [uiliugang/t3code](https://github.com/uiliugang/t3code) 的目标分支，默认 `main`。按一次派发的范围提交一个 PR。分支名使用 ASCII kebab-case，提交和 PR 标题保留 conventional commit 前缀并用简体中文描述结果，例如 `feat(chat): 支持停止当前轮次并运行排队技能`。

### 7.1 上传哪些证据

| 情况                       | 在 GitHub PR 中提供的内容                                                                                                                                        |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 每个 PR                    | 需求编号、上游参考提交、fork 基线与验证 HEAD、复现步骤、实现差异、逐项验收结果、实际测试命令与结果、独立审查结论、未测范围和回退办法                             |
| 涉及 UI                    | 按端上传相同场景、相同尺寸的修改前后截图，在正文并排标注。新入口的修改前截图展示原页面。涉及交互时序或转场时补短录屏，例如 B1 从确认到 B 启动且 C 仍排队的全过程 |
| 涉及恢复、重连、权限或迁移 | 附脱敏事件顺序、测试输出或 CI 链接。A3 给出中断次数与最终状态，A4 给出所选路由和拒绝后的请求次数，迁移给出升级前后版本与数据校验结果                             |
| 截图或上传失败             | 可跳过失败的附件，在正文说明失败环节、已完成的实际验收和替代证据。可用素材留在本地仓库外。截图失败不免除真实客户端验收                                           |

图片和视频上传到 GitHub 后嵌入或链接到 PR。不要将 PR 专用素材提交进仓库。上传前遮盖密钥、令牌、配对链接、私人对话、内部地址和用户路径。日志只截取能证明结果的片段。

### 7.2 可直接填写的 PR 正文

沿用[仓库模板](../.github/pull_request_template.md)的标题。将方括号内容替换为实际结果，按验收项和测试命令逐行补充。

```markdown
## Problem

[需求编号和用户遇到的问题。列出环境、复现步骤、预期与实际结果。]

## Change

[用户现在可以完成的操作。说明上游参考 SHA、复用的 fork 能力及有意保留的差异。]

## Scope

[需求来源或已有 Issue 链接、影响端与入口、权限和兼容性、明确排除的范围、剩余风险与回退办法。]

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

独立审查结果为 [结论、修复和复查情况]。
未验证项及证据缺口为 [原因、影响和替代证据]。

开发模型为 [实际模型]，运行工具为 [实际 harness]。
```

提交后关联 PR，使用 `watch_pull_request` 跟踪最新提交的 CI 和审查结果。修复后更新同一 PR 的验证 SHA 与证据。向派发人返回 PR 链接、最新提交、检查结果和仍需确认的风险，保留人工合并。
