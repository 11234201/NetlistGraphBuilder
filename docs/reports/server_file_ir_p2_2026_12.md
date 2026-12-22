# P2 网表与 Session 开发复查

基于 `c6e2cc4e`。本轮使用隔离服务，设置 `NGB_EXPERIMENTAL_LIBERTY_IR=1`。开发验收范围见 [AC-14 至 AC-17 和 AC-33](../plans/server_file_ir_acceptance_2026_12.md)。原始测试输出留在各自的 `dc_runs`。

## 变更与复查

- 服务器按文件生成结构 IR。浏览器保留消歧前的记录，在候选副本上组装模块和引用。Worker 往返后也要重新关联来源，避免追加时对旧文件再次解析。单文件沿用原指纹，多文件按顺序组合文件名、字符数和内容指纹。授权与路径不参与身份。
- 单个本地文件仍可使用 v2。多文件和服务器来源使用 v3，保留旧档读取及大视图分离。服务器项只保存名称、内容身份和不透明引用。刷新先重新连接，再以原有页面身份取回各文件。服务重新检查浏览范围、文件状态及解析身份。成功后才恢复完整工作区。超出浏览范围、内联输入、服务重启或文件变化时需重选，保留原档。
- 每页最多保留 256 条引用，重取授权空闲 45 秒过期。错页和旧连接无权取用。连接可先建立，普通命令轮询仍等页面初始化完成。
- 复查发现测试存储替身把所有版本键都当成同一条，清理旧键后路由恢复失败。替身改为逐键读写和删除。浏览器刷新先进入 Single，使用 Resume Compare 恢复双侧。修正了测试中自动进入 Compare 的错误假设及 SSH 客户端传入 URL 对象的问题。

## 双页和传输

同一服务上两页打开同一网表，A 追加文件、进入 Compare、替换 B 侧，检查另一页选区。刷新恢复三个来源及 Compare。另一页改为浏览器本地文件，再追加服务器来源并恢复。等长改写服务器文件，确认恢复被拒且另一页仍能打开。每组观察到 10 帧、5 次重取请求，未见原文请求或本地测试标记上传。

| 环境 | 记录 |
|---|---|
| mfs-remote 同机 Node、Python、ELF | `ir_stages_0XZKPEnU/p2/dc_runs/page_isolation_MA3gRW/node.json` 和 `page_isolation_fV367R/{python,elf}.json` |
| Windows 离线开发包 | 后缀 `ir-p2-0xzkpenu`，`dc_runs/page_isolation_1Wgj4v/windows.json` |
| Windows Chrome 经真实 SSH 到 Node、Python、ELF | `dc_runs/ssh_acceptance_0XZKPEnU/remote_liberty_ir_{8n5Fii,Zevj7i,vgp10B}/report.json`，依次对应三个宿主 |

## 回归和剩余项

- mfs-remote 项目目录 `ir_stages_0XZKPEnU/dc_runs/ir/` 中，`p2again.log` 记录单测通过 5,131 项，跳过 1 项 macOS 专用检查。架构检查 720 个模块、2,170 条依赖，无违规。`p2build.log` 原生测试 10/10。
- `p2mapped.log` 通过严格用例 47/47 和全图矩阵 282/282。默认 native-layered，141 个输入 × Bus/Bits，保留 45 秒限制、零硬违规及禁回退断言。
- Python 真实解析器测试 8/8。独立 ELF 检查 175 模块的 Unicode 文件和等长替换拒绝。另有 278 项聚焦测试及 local_import_batch、compare_sample_import、session_compare、session_selection、session_recovery 五组浏览器测试通过，随后补了 v3 缺项拒绝检查。
- 本轮未遍历全部宿主的嵌套实例导航、配额与断线时序组合，未用用户实际网表进行大规模 SSH 压测。AC-33 仍是发布硬门槛。继续按[执行手册](../plans/server_file_ir_execution_2026_12.md)补验。
