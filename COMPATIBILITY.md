# 兼容性

记录日期：2026-12-08。

| 组件 | 基线 | 验证方式 |
| --- | --- | --- |
| 插件 | 0.1.3 | 本地加载原生包和工具；DSH 0.2.2-rc.5 从 GitHub 提交安装并加载插件层 |
| 操作系统 | macOS、Linux | Windows 启动时拒绝（`UNSUPPORTED_PLATFORM`）；journal 检查依赖 POSIX uid 和权限位 |
| Node.js | 22.22.3、26.14.0 | 完整测试在 22.22.3 上通过；真实只读验收使用 26.14.0。`engines.node` 仍为 `>=24.9.0` |
| DSH 包 | 0.2.2-rc.3、rc.4、rc.5 | 0.1.3 的 37 项测试在每个版本的真实 Cordis、tools、原生执行器、Skills、agents 和 jobs 运行时上全部通过。`engines.dsh` 为 `>=0.2.2-rc.3 <=0.2.2-rc.5` |
| DSH 源码 | `39163dd30f703a79079e2d2446545cff3c453738` | 接口源码核对 |
| Cordis | 4.1.0 | 测试使用的真实运行时 |
| Schemastery | 3.19.0 | 测试中求值配置 schema |
| mcp-remote | 0.16.6 | 固定版本模板；已用真实账号完成 OAuth，授权缓存可复用 |
| GitLab MCP 端点 | `https://jihulab.com/api/v4/mcp` | 已认证连接提供 47 个工具，包含全部所需 DAP 工具，不含 `get_server_version`。按原始 MCP `inputSchema` 计算的 schema hash 为 `13a23ce192852d7d2d63d593df65064453863b3cbbb07aaed03d59209fb6bbfc`；DSH 内显示的值可能因 schema 转换而不同 |
| GitLab 服务端版本 | 无法读取 | JiHuLab MCP 未提供 `get_server_version`；`gitlab_dap_check` 返回 `server_version: "not_exposed_by_mcp"` |
| GitLab 用户 / 项目 | 一个测试账号和有权限的测试项目 | 名称、MR 链接与评审内容不记录在仓库中 |
| WorkBuddy 回执 | `gitlab-collaboration` 0.3.1（0.3.2 journal 未变） | 依据本机已安装的 `scripts/journal.py` 源码 |

安装时固定已测试的 DSH 版本，因为这些预发布接口可能变化。
测试所用源码可能与目标 GitLab 实例不同。`gitlab_dap_check` 检查目标连接的 schema 并返回其 hash，
缺少或不兼容的工具直接拒绝，不翻译臆造的参数。

启动 schema 可能声明支持 `code_review/v1`，而项目能力列表不含原生 Flow 引用。
此时检查结果为 `project_eligibility: checked_by_server_on_start`，后续经授权的调用仍由 GitLab 自行判断资格。

输入 API 不一定提供唯一的待处理请求 ID。插件对状态、完整提示文本以及可用的 request/checkpoint ID 计算指纹，
同一指纹即使先前响应丢失也拒绝再次提交。例外是 GitLab 明确返回错误（不是超时、中止或断连），
且重新读取后同一请求仍在等待：此时可在新的审批后再次提交。
临时错误的判断依据 DSH 报告的错误文本，需在试点中用真实 GitLab 拒绝核实。
无法区分的重复提示在 GitLab 会话页面处理。

迁移命令支持 WorkBuddy `gitlab-collaboration` 0.3.1 的 JSON payload journal schema v1，
保留 run 和 workflow 标识，并把旧输入摘要作为保守的输入阻断导入。未知 schema 拒绝处理，源库及其 OAuth 缓存保持不变。
