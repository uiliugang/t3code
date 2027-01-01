# T3 开发者故障中心

此实验仅供维护 T3 自身的人员使用。默认没有维护者，巡检与规则均关闭。原生移动端沿用现有诊断。授权后在网页或桌面端选择环境，进入「设置 → 存储与维护 → 诊断 → 开发者 · 故障中心」。

## 只启用巡检

在目标服务端用环境变量 `T3CODE_INCIDENT_POLICY` 指向管理员控制的 JSON 文件绝对路径。将文件放在所有工作区之外，禁止项目、模型和普通用户改写。每次操作会重新核对文件中的环境 ID、会话 ID、服务端会话有效期和实时权限。会话 ID 使用访问管理中的标识，切勿填入会话令牌。会话更换后需重新授权。示例中第二个会话只读。

```json
{
  "environment": "environment-id",
  "grants": [
    {
      "session": "maintainer-session-id",
      "manage": true,
      "repository": false,
      "repair": false,
      "pullRequests": false
    },
    {
      "session": "reader-session-id",
      "manage": false,
      "repository": false,
      "repair": false,
      "pullRequests": false
    }
  ]
}
```

维护人员需具备普通诊断读取权限。管理还需环境维护权限。开启后每 15 分钟巡检，也可立即巡检。服务端在会话连接与断开状态发布、资源和附件签名密钥读取、任务预算计时器这五处运行故障的原始日志点同步记录受限字段。日志和计数随环境保存在 SQLite 中。文本日志轮转不影响计数。不会回扫旧日志、解析异常原文或接收外部上报。Trace 只保留当次可用的标识。已有诊断权限不会自动授予维护身份。

## 接入私有修复执行器

需要维护专用 Git 检出、模型账户和主机上独立部署的受信任执行器。普通 T3 会话由环境内客户端共享，故障中心不向这些会话、Bot 或通知写入材料。只给获准维护者设置 `repository`、`repair`、`pullRequests`。启动还需文件读写、会话操作、源代码管理写入权限。将以下对象作为策略文件的顶层 `repair` 字段，替换所有示例值。

```json
{
  "checkout": "/srv/maintenance/t3",
  "runner": "/opt/maintenance/bin/private-session",
  "target": {
    "repository": "https://github.com/acme/t3",
    "branch": "main",
    "base": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "model": "maintenance-model",
    "account": "maintenance-account"
  },
  "goodBuild": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  "references": [{ "site": "TaskBudgets.timer", "number": 123 }]
}
```

支持 HTTPS GitHub origin。基准必须与本地分支当前提交一致。可选的 `goodBuild` 是已知正常的祖先提交，仅显示此后修改过故障文件的候选提交。参考 PR 仅供比对。自动规则必须单独启用。修改目标后重新核对并启用规则。关掉巡检会停用全部规则。已有会话仍可能产生费用，可在故障详情核实并停止。

执行器只接收一个动作参数及标准输入的一行 JSON。响应须在 15 秒内以单个 JSON 对象返回，最多 8192 字节。启动时工作目录为独立工作树。执行器通过独立管理的凭据运行，必须隔离模型与宿主文件，强制执行指定账户、模型、审批、仓库与分支限制。禁止模型直接持有推送、合并或发布凭据。只允许在原审批通过后推送或创建 PR。禁止合并、发布、模型回退或自行重试。没有满足约束的执行器时请省略整个修复配置。

- `start` 使用请求中的 `environment` 和 `session` 做持久去重。请求同时包含 `incident`、`target`、`branch`、`task`、`location` 与脱敏的 `evidence`。保留原因判断、测试、变更与未验证项供维护人员审查。
- `status` 只能核实原会话及对应修复 PR。只有确认从未启动才能报告 `not-started`。回执丢失时禁止重发启动请求。
- `stop` 只停止指定会话，不修改 PR。

三种动作均返回原样的 `environment`、`incident`、`session`、`target` 以及符合 [IncidentReport](../../packages/contracts/src/incidents.ts) 的 `report`。只返回结构化结果。时间单位为 UTC 毫秒。合并状态、时间和提交必须来自对应修复 PR 的代码托管记录。`report` 可附带 `reason`（失败或未启动原因代码）与 `sessionUrl`（会话跳转地址，仅接受同源相对路径或有效 http(s) 地址，拒绝凭据和其他协议）。

`status` 也用于回执丢失后的核实：界面刷新和巡检会核对未知结果并关联原会话，不会重发 `start`。已结束会话不会因陈旧回执退回运行中；测试失败、等待或拒绝审批、取消、模型不可用和关闭未合并 PR 均保留原因，只有维护人员明确重试才创建新尝试。推送和创建 PR 必须停在审批处，合并、发布和观察不得由自动修复发起。

## 验证部署

由可信启动器从实际运行的构建清单设置 `T3CODE_INCIDENT_BUILD` 为 40 位源码提交。仅当该进程覆盖整个目标环境时设置 `T3CODE_INCIDENT_SINGLE_INSTANCE=1`。不要用工作目录 HEAD、标签或待部署版本代替。维护检出必须包含运行提交与合并提交的历史。服务端用 Git 祖先关系确认包含修复。无映射、多实例未核实、回滚、巡检中断和日志缺失均不能通过观察。

观察期默认 24 小时。可在策略文件顶层设置 `observationMs`，单位为毫秒，取值为 60,000 至 604,800,000 的整数。例如，设置 `"observationMs": 3600000` 后，目标环境连续完整覆盖一小时才通过。巡检中断后，从重新取得完整覆盖的时刻起算。

复发默认需要人工复核。规则允许自动处理复发时，第一次确认包含修复提交的复发计入新一轮。旧版本、未知版本和上一轮的故障不计入触发次数。
