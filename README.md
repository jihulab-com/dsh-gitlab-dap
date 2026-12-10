# DeepSeek Harness GitLab 研发协作插件 0.1.4

在 DeepSeek Harness（DSH）中通过 GitLab 官方 MCP 读取合并请求、汇总变更和未决讨论，并按用户授权委派 GitLab Duo Agent Platform（DAP）代码评审 `code_review/v1`。支持查询进度及恢复已有评审会话。

作者：极狐GitLab。发布主体：极狐信息技术（湖北）有限公司。
使用反馈及维护联系：[jpkang@gitlab.cn](mailto:jpkang@gitlab.cn)。

当前版本已完成本地自动化验证，支持 macOS 与 Linux（暂不支持 Windows）。
已在 JiHuLab 用真实账号完成 OAuth、MR 读取与摘要，以及一次真实评审；重启恢复、输入与审批、后台通知及第二位用户验收仍待进行，详见 [验证记录](VALIDATION.md) 和 [兼容性](COMPATIBILITY.md)。

## 目录

```text
src/                    插件源码：入口、协调器、MCP 桥接、journal、回执迁移
skills/                 随插件注册的两个技能及参考文件
config/                 MCP 连接模板：stdio（OAuth，默认）和 HTTP（细粒度 PAT）
cordis.patch.yml        DSH 原生插件层配置
tests/                  基于真实 DSH 运行时和模拟远端响应的测试
```

## 三步开始

1. 使用 Node.js 24.9 或更新版本，以及 DSH `0.2.2-rc.3` 至 `0.2.2-rc.5`。没有 `dsh` 命令时，可用 `npx --yes @deepseek-ai/dsh@0.2.2-rc.5` 代替下文的 `dsh`。
2. 安装到已有 profile。以下以 `desktop` 为例，安装只添加插件层，任选一种方式：

   - 从 npm 安装 [`dsh-gitlab-dap`](https://www.npmjs.com/package/dsh-gitlab-dap)：

     ```sh
     dsh plugin --profile desktop add dsh-gitlab-dap
     ```

   - 从 [GitHub Releases](https://github.com/jihulab-com/dsh-gitlab-dap/releases) 下载 `dsh-gitlab-dap-0.1.4.tgz` 后安装：

     ```sh
     dsh plugin --profile desktop add ./dsh-gitlab-dap-0.1.4.tgz
     ```

   - 直接从 GitHub 安装。插件不需要构建，无需额外授权；请固定到发布 tag 或提交，避免后续推送改变已安装的代码：

     ```sh
     dsh plugin --profile desktop add github:jihulab-com/dsh-gitlab-dap#v0.1.4
     ```

   - 从源码构建：

     ```sh
     npm ci --ignore-scripts
     npm test
     npm run pack:plugin
     dsh plugin --profile desktop add ./dsh-gitlab-dap-0.1.4.tgz
     ```

   安装后运行 `dsh --profile desktop --dump-config`，输出中应有 `# == dsh-gitlab-dap` 插件层。

3. 复用或添加名为 `gitlab` 的 MCP 连接，然后发送完整 MR 链接，例如「分析这条合并请求的变更目的、影响范围和待处理讨论：完整 MR 链接」。

已有 MCP Manager 或 profile 中名为 `gitlab` 的连接时直接复用，并确认它连接的是 `https://jihulab.com/api/v4/mcp`。
没有该连接时，在启动命令中添加配置模板：

```sh
dsh --profile desktop --patch ./config/mcp-stdio.example.yml
```

该模板启动固定版本 `mcp-remote@0.16.6`，用浏览器完成当前用户的 OAuth 授权。
scope 固定为 `mcp`，凭据由 mcp-remote 保存在独立的用户配置目录。
授权由 DSH 和目标 GitLab 完成，不要把密码、Token 或授权码发进聊天。
不要再通过 MCP Manager 注册同名连接，也不要把其他客户端的授权缓存复制进来。
安装、升级和加载插件都不会启动真实 DAP Flow。

| 环境 | MCP 地址 |
| --- | --- |
| JiHuLab（默认） | `https://jihulab.com/api/v4/mcp` |
| GitLab.com | `https://gitlab.com/api/v4/mcp` |
| 私有化实例 | `<实例首页地址>/api/v4/mcp`，保留实际端口和部署子路径 |

一个插件行只对应一个实例。连接名称不同或使用其他实例时，在自己的 patch 中覆盖插件行：

```yaml
- id: gitlab-dap
  config:
    serverName: jihulab
    instance: https://jihulab.com
```

DSH 的 patch 替换整个 `config` 对象，未写出的值使用插件默认值。
仅在细粒度 PAT 与所有 DAP 工具兼容性已验证后，使用 [HTTP 模板](config/mcp-http.example.yml)。
传统 PAT、Project Access Token、Group Access Token 不适用于这个 MCP 端点。

## 使用示例

- 合并请求分析：「分析这条合并请求的变更目的、影响范围和待处理讨论：完整 MR 链接。」
- 智能代码评审：「为这条合并请求准备智能代码评审，与我确认范围和执行影响后启动：完整 MR 链接。」
- 评审进度跟踪：「查询这次代码评审的进度，汇总评审结论和待处理事项。」
- 恢复会话：「恢复上次评审，查询原来的 workflow。」
- 停止观察：「停止本地观察这个任务。」

摘要不会发评论。真实评审先核对目标、账号、修订和授权，再启动一次并保存会话链接。
状态以实际结果为准：启动成功不代表评审完成，`finished` 不代表评审通过，失败不会自动重跑；待输入或审批时展示具体事项。

两个技能随插件注册，无需复制到用户技能目录：

- `gitlab-mr-summary`：读取 MR 背景、补丁、讨论与流水线，保留链接并报告读取范围。
- `gitlab-dap-review`：委派评审、返回回执、跟踪和恢复任务，处理输入与审批。

| 工具 | 用途 |
| --- | --- |
| `gitlab_mr_summary` | 只读收集 MR 数据和覆盖范围 |
| `gitlab_dap_check` | 核对账号、MR head、Flow 能力和 schema |
| `gitlab_dap_review` | 经 DSH 授权后启动一次评审，重复请求恢复旧任务 |
| `gitlab_dap_runs` / `gitlab_dap_status` | 列出回执或查询原 workflow |
| `gitlab_dap_adopt` | 接管历史列表中已存在、没有本地回执的任务 |
| `gitlab_dap_bind` | 将启动响应丢失的占位绑定到核实过的历史任务 |
| `gitlab_dap_reconcile` | 根据独立服务端证据和用户确认，关闭确实未创建任务的占位 |
| `gitlab_dap_input` | 依据最新 `pending_key` 提交一次回答、批准或拒绝 |
| `gitlab_dap_watch` | 使用 DSH jobs 观察已有任务 |
| `gitlab_dap_stop_watch` | 停止本地观察及重启恢复，远端 Flow 继续 |

启动前，DSH 展示目标、账号、head、可能发布评论及消耗 credits 的具体影响。
只有用户批准后才写入远端。未配置交互审批通道时拒绝启动。
`new_attempt: true` 仅用于旧任务已经结束且用户明确要求重跑的情况。

## 适用范围与前提

- 按配置的 `instance` 只读取该实例的 MR，不会用 JiHuLab 连接读取其他实例。
- 私有化实例需支持并开启 MCP，客户端需有网络访问条件。
- 账号需要具有目标项目的读取权限。支持读取 MR 时可做摘要，具备全部 DAP 工具且项目与账号满足条件时才可启动评审。
- DAP 工具还受目标实例功能、组织配置、席位和 credits 等条件影响。只有文档搜索能力的 MCP 不能代替项目访问 MCP。
- 后台结果通知是否显示以及是否唤醒空闲 Agent，取决于所用 DSH 客户端。

| 配置 | 默认值 |
| --- | --- |
| `serverName` | `gitlab` |
| `instance` | `https://jihulab.com` |
| `stateDir` | `~/.local/state/dsh-gitlab-collaboration`，实际配置必须使用绝对路径 |
| `maxPages` | `10`，能力和历史分页不完整时禁止启动 |
| `maxSummaryBytes` | `262144`（约 6–8 万 token），超限页面不纳入摘要并报告不完整；大 MR 请按文件分批追问 |
| `minPollSeconds` | `5`，仍遵守服务端更长的轮询提示 |

## 费用、权限与数据

DSH、模型服务与 GitLab/JiHuLab 服务各自的订阅或用量费用不包含在本插件中。
真实 DAP 评审可能消耗 GitLab credits，并以授权账号发布评论或建议；具体金额以服务端账单为准。
Flow 也可能具备写提交或创建 MR 的能力，执行前按具体目标和影响核对授权。安装插件或配置连接不构成启动 Flow、批准或合并 MR 的授权。

为完成任务，MR 链接、背景、代码变更和讨论等内容会经所选连接进入 DSH 的模型处理上下文；委派任务由 GitLab/JiHuLab DAP 执行。
这些服务的数据处理与保留规则由相应服务提供方决定。本插件不设置额外的数据上报服务，不新增身份采集或埋点。

guard 覆盖所配置连接通过 `ctx.tools` 发起的原始 MCP 写调用，包括嵌套程序调用。
插件只开放所需只读工具，启动与输入必须经过私有的内部调用许可。
这是 MCP 工具执行控制，不隔离终端、其他连接、其他客户端或其他设备。
受控 profile 应只配置一个对应实例的连接，并由管理员维护插件与执行策略。

## 状态与恢复

本地恢复记录默认保存在 `~/.local/state/dsh-gitlab-collaboration/journal.sqlite3`，记录账号/实例标识、MR 和会话链接、head SHA、状态及输入摘要，不保存 Token、完整 diff、原始 MCP 输出或用户回答正文。
目录权限为 `0700`，文件为 `0600`，使用 SQLite 事务协调同一设备上的并发调用。不要同步运行中的 SQLite 文件。

scope 由实例、连接名称和真实 GitLab 用户 ID 生成，token 更新不改变它。
重复请求、head 更新、网络异常和 401/403/404 都不会自动启动替代任务。
启动响应丢失会保留 `start_unknown`，输入响应丢失保留 `input_unknown`。
GitLab 明确返回错误（例如上一次 CI job 未结束）且同一请求仍在等待时，记为 `input_rejected`：
等待条件满足后可再次提交，每次提交仍需用户在 DSH 中审批。超时或断连仍按 `input_unknown` 处理，不重发。
完整恢复规则见 [任务恢复说明](skills/gitlab-dap-review/references/recovery.md)。

Host 重启后，在原观察会话恢复且 MCP 连接可用时，插件重新查询原 workflow。
`job_kill` 或停止观察工具只停止本地等待，关闭 Host 不取消远端任务。

journal 使用自己的 schema v1。未知数据库或版本会拒绝打开，保留原数据。可通过远端历史接管已知 workflow。

## 卸载

```sh
dsh plugin --profile desktop remove dsh-gitlab-dap
```

停止使用启动时的 MCP patch 或移除自己添加的连接。
插件不删除 journal 或 OAuth 缓存，便于恢复已有任务。删除前应保留未结束会话的链接：删除本地记录不会取消远程任务，并会失去本机已有的去重与恢复记录。
如需撤销服务访问，按目标 GitLab 的账号设置撤销相关 OAuth 授权。

## 开发与发版

```sh
npm ci --ignore-scripts
npm run check
npm test
```

`engines.dsh` 只覆盖已逐一测试的版本；新的 DSH 版本需要先在每个版本上跑通全部测试再放宽范围。

发布新版本：

1. 修改 `package.json` 的 `version`，同步本 README 的版本标题和安装命令中的包名。
2. 在 `CHANGELOG.md` 添加版本说明，并更新 `VALIDATION.md` 的实际验证范围和 `COMPATIBILITY.md` 的基线。
3. 运行 `npm run pack:plugin` 生成 `dsh-gitlab-dap-<版本>.tgz`，安装到 DSH 验收后在 JiHuLab 的 `main` 上打 tag `v<版本>`。
4. 运行 `scripts/publish-github.sh <版本>`，把该 tag 作为一个由 `jihulab-com` 署名的快照提交发布到 GitHub，然后在 GitHub 上用已发布的 tag 创建 Release 并上传同一个 tgz。
5. 用 `jihu-gitlab` 账号把同一个 tgz 发布到 npm：`npm publish ./dsh-gitlab-dap-<版本>.tgz --access public --otp <验证码>`。

JiHuLab 是唯一的开发源，保留完整历史；GitHub 每个版本只有一个快照提交，两边历史不同，不要直接把 `main` 推送到 GitHub。
脚本只做快进推送，拒绝覆盖 GitHub 上已有的 tag，并设置 `GIT_TRACE2_EVENT=0`，避免本机 Git 事件钩子把额外引用一起推送。
不要在 GitHub 上提交或新建 tag。
`package.json` 的 `repository` 必须指向 GitHub 仓库：DSH 社区插件索引据此确认 npm 包归属，指向其他地址时插件不会出现在「插件 → 发现」中。

已发布的 tgz 不覆盖；正式修改发布内容时应递增版本号。

## 维护边界

- 保留实例与账号隔离、真实评审授权和 journal 防重复启动约束。
- 认证配置、Token、联调数据库和真实任务输出不进入源码版本管理或发布包。

实现依据：[DSH 插件接口](https://github.com/deepseek-ai/deepseek-harness/tree/39163dd30f703a79079e2d2446545cff3c453738/docs/user/develop)、
[GitLab MCP](https://docs.gitlab.com/user/model_context_protocol/mcp_server/)。

## 许可证

本项目以 [Apache License 2.0](LICENSE) 发布，版权声明见 [NOTICE](NOTICE)。
