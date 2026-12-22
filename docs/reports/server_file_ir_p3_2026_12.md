# P3 附件及启动开发复查

以 `dd81bbd5` 为起点。四种宿主均使用 `NGB_EXPERIMENTAL_LIBERTY_IR=1`。本轮覆盖 [AC-18 至 AC-22 和 AC-33](../plans/server_file_ir_acceptance_2026_12.md) 的开发场景，保留正式发布前的全量复验要求。

## 代码检查与修复

- 单文件 Timing 在服务端解析。共享、左侧及右侧数据分别在页面合并，旧集合保持不变。验证作用域字典、记录引用、单位、路径、摘要。Golden 只传规范化候选，去掉原始档案，保留可编辑的几何及兼容过滤。Cell Config 在当前页面做冲突和保存决策，候选渲染就绪后才提交。
- 算子配置曾完整复制未声明的嵌套字段，现在按已验证的 schema 保留。此调整同样适用于浏览器本地配置。配置语法错误的引擎消息可能引用输入，已统一为带行列号的诊断。增加单元与两种离线可执行程序的反例验证。
- 服务发出 ready 前按输入构建快照，非法模块或焦点等预检错误退出 2。普通启动授权只读本次快照，工作台另需配对。公开清单只含版本 2。每次打开独立兑换读取权限，最多 64 个并发读者，空闲 45 秒释放，新授权入口有效 10 分钟。页面刷新沿用当前标签授权，地址栏清除凭据。读取失败或被取代时关闭读者，不发页面 ready。
- 首轮混合批次测试把无法识别的文件与 Timing 单独提交。现有保护阻止 Timing 错挂旧设计。保留该规则，补上新网表，复核失败项、成功项及错误诊断。首次 Windows 记录 `page_isolation_MS6arn`，SSH 首轮 `remote_liberty_ir_ujDfRV`。

## 验证

每组实际打开一个仅启动授权的页面及两个配对页，随后刷新其中一页。4 次开启和关闭、12 个启动结果、8 个命令结果、4 次失败均得到预期结果。另一页的 Timing 保持，关页后仍能追加。原文请求、标记泄漏、上传和页面异常均为 0。

| 环境 | 证据 |
|---|---|
| 同机 Node、Python、ELF | mfs-remote 的 `ir_stages_0XZKPEnU/p3/dc_runs/page_isolation_12r42P/` |
| Windows 离线开发包 | 后缀 `ir-p3b-0xzkpenu`，`dc_runs/page_isolation_B4I3Aq/windows.json` |
| Windows Chrome 真实 SSH 到 Node、Python、ELF | `dc_runs/ssh_acceptance_0XZKPEnU/remote_liberty_ir_{Zog064,5zk5hH,bbPoqN}/report.json` |

- `ir_stages_0XZKPEnU/dc_runs/ir/` 中，`p3final.log` 有一次 STA 提供器就绪等待超时。原限制单测重跑约 297 ms，通过。`p3finalretry.log` 记录完整重跑 5,146 项通过，1 项 macOS 专用检查跳过。架构 723 模块、2,186 条依赖，无违规。
- `p3mapped.log` 的推断与解析回归通过 47/47 及全图 282/282，保留默认引擎、45 秒限制、零硬违规及禁回退。`p3build3.log` 记录原生 10/10。Linux 与 Windows 私有解析器分别为 1,842,424 B 和 1,941,504 B，均通过 10 组模型、JSON 自动识别、启动目标及错误检查。
- 另验 Python 真解析器、ELF 空 PATH、Golden 往返和 Worker 等价。`p3launchers.log` 的启动器、通用入口、4 项启动竞争及 VS Code PTY 在原有默认路径通过。尚须在移除旧通道后复验 Tcl、VS Code、无桌面、多焦点、故障时序、日志导出及完整 AC-33。
