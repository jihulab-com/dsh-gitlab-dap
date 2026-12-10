# 验证记录

最近更新：2026-12-10，Asia/Shanghai。当前插件版本：0.1.4。

## 2026-12-10 0.1.4 npm 包归属修正

0.1.3 已被 awesome-dsh-plugin 收录，但没有进入 DSH「插件 → 发现」使用的索引。该索引的 `scripts/probe-npm.mjs` 要求 npm 最新版本的 `repository` 指向所收录的 GitHub 仓库，而 0.1.3 指向 JiHuLab。0.1.4 改为 GitHub 地址，插件源码与 0.1.3 相同，技能只调整了恢复说明中的迁移步骤，因此未重复真实验收。

- 37 项测试在 DSH `0.2.2-rc.3`、`rc.4`、`rc.5` 上全部通过。
- 在临时 DSH home 中用 DSH `0.2.2-rc.5` 安装 0.1.4 tgz，`--dump-config` 显示 `dsh-gitlab-dap` 层。
- 发布到 npm 后能否进入索引，尚待验证。

## 2026-12-08 0.1.3 真实只读验收与修复

在 JiHuLab 用真实账号的已有 OAuth 授权，对一个测试项目中已评审过的 MR 运行插件协调器。测试只允许插件的只读 MCP 工具，未启动 Flow、未提交输入、未写入真实 journal。账号、项目和 MR 不记录在此。

| 项 | 结果 |
| --- | --- |
| 连接 | 47 个工具，所需 DAP 工具齐全；没有 `get_server_version`。 |
| 身份与 MR | 账号与实例一致，MR head 可解析。 |
| 能力 | 发现 39 个 Flow，`code_review/v1` 经 schema 确认，`project_eligibility: checked_by_server_on_start`。 |
| 摘要 | diffs、notes、pipelines 均一页读完，分页完整，未达字节上限（约 49 KB），前后 head 未变。 |
| 原 workflow | 2026-11-19 授权启动的真实评审，本地回执与远端 `get_duo_session` 均为 `finished`。 |

发现并修复两个问题，修复后重新运行同一验收：

1. `gitlab_dap_check` 因 `get_server_version` 不存在而失败。修复后返回 `server: null` 和 `server_version: "not_exposed_by_mcp"`，其余检查照常完成。
2. 远端历史无法匹配任何评审：GitLab 将 `code_review/v1` 的 `goal` 记为 MR iid，MR 链接位于 `source_merge_requests[].url`，而插件只比较 `goal` 与 MR URL。这使其他客户端的活动评审无法阻止重复启动，`gitlab_dap_bind` 和 `gitlab_dap_adopt` 找不到候选。修复后按 `source_merge_requests` 链接匹配（仍接受完整 URL goal，不按 iid 单独匹配），该 MR 的历史匹配到 2 条评审，包括上述 workflow。

本地检查：

- 37 项测试在 DSH `0.2.2-rc.3`、`rc.4`、`rc.5` 上全部通过。新增和改写的 4 项历史与检查测试在修复前的代码上失败。
- 在临时 DSH home 中用 DSH `0.2.2-rc.5` 执行 `dsh plugin add github:jihulab-com/dsh-gitlab-dap#<commit>`：无需构建授权，只安装 `files` 列出的文件，`--dump-config` 显示 `dsh-gitlab-dap` 层。pnpm 提示的 `@deepseek-ai/dsh*` peer 缺失由 DSH 运行时提供。
- 发布后，在临时 DSH home 中用 DSH `0.2.2-rc.5` 执行 `dsh plugin add dsh-gitlab-dap`：从 npm 安装 0.1.3，profile 依赖记为 `^0.1.3`，`--dump-config` 显示 `dsh-gitlab-dap` 层。DSH 自动将新发布的版本加入 pnpm `minimumReleaseAgeExclude`。

## 本地自动化检查

测试使用真实 DSH 包和模拟 MCP 响应。37 项测试在 `0.2.2-rc.3`、`0.2.2-rc.4`、`0.2.2-rc.5` 上全部通过。
不运行语言模型，也不启动真实 DAP Flow。

| 检查 | 结果与范围 |
| --- | --- |
| 并发与防重复 | 独立 SQLite 进程并发启动只产生一个占位。 |
| 恢复 | 启动响应丢失、MR head 变化、空历史、账号变化和访问失败都保留原回执。关闭未绑定的不确定占位需要独立服务端证据和明确确认。历史按 GitLab 实际返回的 `source_merge_requests` 匹配 MR，其他 MR 或仅相同 iid 的记录不匹配。 |
| 能力检查 | 启动前检查能力发现和历史分页；只有显示名称不能确立原生 Flow 引用。 |
| 输入 | 授权后重新检查待处理输入，每个指纹最多提交一次；GitLab 明确拒绝且同一请求仍在等待时例外，临时错误从不重发。回答与审批参数符合 GitLab 约定，数据库不含输入正文。 |
| 写保护 | 真实 DSH guard 在 allow 策略后仍拒绝原始和嵌套的 MCP 写调用。 |
| 插件生命周期 | 安装后注册工具和两个技能，卸载时移除。真实 DSH 原生执行器、Agent 注册表和 jobs 运行时可启动观察、模拟 Host 重启后恢复，停止本地等待不产生远端写入。 |
| 状态文件 | 未知 journal 格式拒绝打开；拒绝符号链接和未来版本；Windows 启动时拒绝。 |
| 摘要 | MR 摘要页保留源数据，并明确标出分页和字节上限。 |

使用 Node.js 24.9 或更新版本运行：

```sh
npm ci --ignore-scripts
npm run check
npm test
npm run pack:plugin
```

## 只读端点探测

2026-11-16，`https://jihulab.com/api/v4/mcp` 返回 HTTP 401：

```text
Bearer realm="GitLab", scope="mcp",
resource_metadata="https://jihulab.com/.well-known/oauth-protected-resource/api/v4/mcp"
```

仅证明端点可达且支持认证发现。

## 真实验收

- [ ] 在选定的 DSH 客户端用当前 profile 安装 tgz。目前 `desktop` profile 以 link 方式加载源码目录；GitHub 安装已在临时 profile 中验证。
- [x] 以目标用户完成 OAuth，记录 schema hash，并读取一个有权限的项目。GitLab 版本无法通过 MCP 读取。
- [ ] 用真实 MR 核对摘要分页和链接。分页与覆盖范围已核对；模型输出中的链接尚未在 DSH 客户端核对。
- [x] 明确授权一次试用 MR 评审，取得 workflow ID，收集实际结果（2026-11-19，`finished`）。
- [ ] 重启该 DSH 客户端并恢复同一 workflow ID。已确认可按回执查询原 workflow，尚未验证 Host 重启后的恢复。
- [ ] 若试用进入输入或审批状态，验证实际状态和「上一次 CI job 已结束」条件；确认拒绝记为 `input_rejected`、超时记为 `input_unknown`。
- [ ] 验证该客户端的 job 通知，包括空闲会话的表现。
- [ ] 由第二位用户独立安装和授权。

除 2026-11-19 经用户授权的一次评审外，验证期间没有启动真实 Flow。
