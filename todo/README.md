# T3 Code 需求与 PR 进度

截至 2027 年 1 月 1 日，**19 项已提 PR、尚未合并，另有 1 项待评估**。SheepHuan 提交的 19 个 PR 均已合并。合并状态不代表已发布。

## 剩余工作

| 进度                                                         | 需求                                                                                 | 下一步                                                       |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------ | ------------------------------------------------------------ |
| [已提 PR #918](https://github.com/uiliugang/t3code/pull/918) | 11 项实验功能（02、04–09、12–15）和 7 项 Verified Runs 后续需求（V3、V4、M1、F1–F4） | 同步主线，解决与输入历史的数据库迁移编号冲突，按下文逐项验收 |
| [已提 PR #907](https://github.com/uiliugang/t3code/pull/907) | 多工作区并行检查 P1                                                                  | 与已合并的 P0 一起验证排队顺序、超时、取消和异常恢复         |
| 待评估                                                       | 多工作区并行检查 P2                                                                  | P1 合并后再根据实测决定是否拆分重型检查                      |

## 实验功能

第 01 项“需求智能验收与交付报告”和第 10 项“跨仓库批量开发与升级”暂时跳过，保留原编号，不计入待开发数量。

| 编号 | 需求及验收标准                                           | 核心决定                                                                     | 进度                                                         |
| ---- | -------------------------------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------ |
| 02   | [多模型方案对比](./02-multi-model-comparison.md)         | 模型选择器多选并发送，自动打开右侧结果并绑定各会话的关联项。手动发起独立评审 | [已提 PR #918](https://github.com/uiliugang/t3code/pull/918) |
| 03   | [并行开发冲突预警](./03-parallel-edit-warnings.md)       | 同文件不同位置只标记，同一段重叠才提醒。同批对比候选互相排除                 | [已合并 #899](https://github.com/uiliugang/t3code/pull/899)  |
| 04   | [任务预算与自动暂停](./04-task-budgets.md)               | 总预算耗尽允许在途请求收尾，暂停后续执行                                     | [已提 PR #918](https://github.com/uiliugang/t3code/pull/918) |
| 05   | [浏览器操作转回归测试](./05-browser-regression-tests.md) | 录制、回放、排错、导出 Playwright，可选 PR 和 Workflow 自动回放              | [已提 PR #918](https://github.com/uiliugang/t3code/pull/918) |
| 06   | [精细化撤销](./06-selective-undo.md)                     | 限未提交的文件和代码块，保护手动编辑，允许恢复                               | [已提 PR #918](https://github.com/uiliugang/t3code/pull/918) |
| 07   | [开发者故障中心](./07-developer-incident-center.md)      | 仅接 T3 自身巡检，按规则开启自动修复，跟踪部署后复发                         | [已提 PR #918](https://github.com/uiliugang/t3code/pull/918) |
| 08   | [从代码追溯原会话](./08-code-provenance.md)              | 选中代码查看来源并引用，按需生成摘要                                         | [已提 PR #918](https://github.com/uiliugang/t3code/pull/918) |
| 09   | [运行时调试](./09-runtime-debugging.md)                  | 临时添加日志前展示修改和采集范围，确认后执行                                 | [已提 PR #918](https://github.com/uiliugang/t3code/pull/918) |
| 11   | [跨会话提示词历史](./11-prompt-history.md)               | 搜索、插入、收藏和编辑个人历史输入，首版不含变量模板                         | [已合并 #900](https://github.com/uiliugang/t3code/pull/900)  |
| 12   | [终端命令分块与排错](./12-terminal-command-blocks.md)    | 脱敏错误信息附到草稿，预览编辑后手动发送                                     | [已提 PR #918](https://github.com/uiliugang/t3code/pull/918) |
| 13   | [开发场景预设](./13-development-presets.md)              | 支持完整配置、Skills 和预填提示词，扩大权限时确认                            | [已提 PR #918](https://github.com/uiliugang/t3code/pull/918) |
| 14   | [PR 增量审阅](./14-incremental-pr-review.md)             | 提交评审成功或主动标记时更新个人审阅基准                                     | [已提 PR #918](https://github.com/uiliugang/t3code/pull/918) |
| 15   | [会话消息收藏与个人知识夹](./15-message-bookmarks.md)    | 保存原文定位和备注，同一身份和环境跨端同步，访问受原文权限约束               | [已提 PR #918](https://github.com/uiliugang/t3code/pull/918) |

### 共同验收要求

每项功能都属于**可独立关闭的实验功能**。切换某一项不会改变其他实验的设置。刷新或重启后保留选择。关闭时，原有功能继续可用，不能通过旧入口或后台触发器新启动已关闭的实验操作。各文档另列正在执行的任务、已保存的数据和重新开启后的处理规则。

建议默认关闭，在“设置 → 实验功能”中管理。第 07 项仅供有权限的 T3 开发维护人员使用，普通用户无需配置，也不会收到故障中心提醒。各文档的“建议默认值”与已确认的核心需求分开验收。

### 联合验收

- **02 与 03**。只开启并行冲突预警，用原有多模型发送启动 A、B，再独立启动 C。三者改同一段时，A、B 彼此不提醒，仍各自看到与 C 的重叠。此时不打开对比面板。
- **05 与 09**。只关闭调试模式，确认已经保存的浏览器用例仍能手动回放。反过来关闭回归测试，调试仍可使用普通浏览器或手动复现。
- **11 与 15**。同一条个人输入既收藏为提示词，又收藏为消息。编辑提示词副本不改变消息原文。关闭其中一项，另一项仍可按自身权限使用。

## Verified Runs 后续需求

[需求与验收标准](./261231-verified-runs-followup.md)

| 编号 | 需求                                                  | 进度                                                         |
| ---- | ----------------------------------------------------- | ------------------------------------------------------------ |
| V1   | 用 `t3.json` 声明验证预设，由 AI 草拟、人工审批       | [已合并 #897](https://github.com/uiliugang/t3code/pull/897)  |
| V2   | 手机复用已审批的单仓规格启动验证                      | [已合并 #894](https://github.com/uiliugang/t3code/pull/894)  |
| V3   | 独立模型在只读环境中盲审候选改动                      | [已提 PR #918](https://github.com/uiliugang/t3code/pull/918) |
| V4   | 支持关联 GitHub Issue 或 MEP ONES 的交付卡片          | [已提 PR #918](https://github.com/uiliugang/t3code/pull/918) |
| M1   | 单 Agent 跨多仓组合验证，覆盖分仓测试、跨仓契约与联调 | [已提 PR #918](https://github.com/uiliugang/t3code/pull/918) |
| F1   | 多 Agent 分仓并行，宿主组装与联调（依赖 M1 合并）     | [已提 PR #918](https://github.com/uiliugang/t3code/pull/918) |
| F2   | 按量化指标保留改进，退化时回滚                        | [已提 PR #918](https://github.com/uiliugang/t3code/pull/918) |
| F3   | 在相同基线和验证规格下并行尝试多个方案并择优          | [已提 PR #918](https://github.com/uiliugang/t3code/pull/918) |
| F4   | 远端机器执行验证，按环境独立审批                      | [已提 PR #918](https://github.com/uiliugang/t3code/pull/918) |

## 上游特性

[需求与验收标准](./261231-upstream-features.md)

| 编号 | 需求                                       | 进度                                                        |
| ---- | ------------------------------------------ | ----------------------------------------------------------- |
| A1   | 草稿保存失败时提醒用户复制内容             | [已合并 #880](https://github.com/uiliugang/t3code/pull/880) |
| A2   | 阻止含本机密钥的草稿切换环境               | [已合并 #888](https://github.com/uiliugang/t3code/pull/888) |
| A3   | 限制额度恢复重试，解除父任务等待           | [已合并 #885](https://github.com/uiliugang/t3code/pull/885) |
| A4   | 外网中断时保留已配对设备的局域网连接       | [已合并 #884](https://github.com/uiliugang/t3code/pull/884) |
| A5   | 重启后保持当前 Provider，避免重复发送      | [已合并 #890](https://github.com/uiliugang/t3code/pull/890) |
| B1   | 确认停止当前轮次后立即运行队首技能         | [已合并 #898](https://github.com/uiliugang/t3code/pull/898) |
| B2   | 切换排队消息时保护未保存的编辑             | [已合并 #889](https://github.com/uiliugang/t3code/pull/889) |
| B3   | 从手机终端菜单停止当前线程的开发服务       | [已合并 #883](https://github.com/uiliugang/t3code/pull/883) |
| B4   | 从命令面板复制高亮会话链接                 | [已合并 #879](https://github.com/uiliugang/t3code/pull/879) |
| C1   | 手机设置新会话默认模型、标题指令和基础目录 | [已合并 #886](https://github.com/uiliugang/t3code/pull/886) |
| C2   | 手机配置工作树位置、分支命名与清理规则     | [已合并 #891](https://github.com/uiliugang/t3code/pull/891) |
| C3   | 统一手机差异阅读偏好                       | [已合并 #887](https://github.com/uiliugang/t3code/pull/887) |
| C4   | 手机按托管主机选择账号并查看 Git 状态      | [已合并 #893](https://github.com/uiliugang/t3code/pull/893) |

## 多工作区并行检查

[需求与验收标准](./261231-check-changed-concurrency.md)

| 编号 | 需求                                                              | 进度                                                         |
| ---- | ----------------------------------------------------------------- | ------------------------------------------------------------ |
| P0   | 纯文档变更在加锁前分类，避免等待其他工作区的代码测试              | [已合并 #881](https://github.com/uiliugang/t3code/pull/881)  |
| P1   | 仓库锁按登记顺序排队，显示等待信息，支持独立超时、取消与恢复      | [已提 PR #907](https://github.com/uiliugang/t3code/pull/907) |
| P2   | P0、P1 完成后比较排队耗时、内存峰值和失败率，评估是否拆分重型检查 | 待评估                                                       |

## BOT 交互

[输入框宠物拖动与松手吸附](./261231-bot-composer-drag.md) · [已合并 #892](https://github.com/uiliugang/t3code/pull/892)
