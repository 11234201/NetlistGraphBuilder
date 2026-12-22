# P0 复查与离线运行时决策

2026-12-22 · 基线 `05171af4` · [首轮调查](server_file_ir_p0_2026_12.md) · [验收表](../plans/server_file_ir_acceptance_2026_12.md) · [复验步骤](../plans/server_file_ir_execution_2026_12.md)

**结论**　P0 已建立文件分类、比较基准、帧协议、离线解析器和开发容量预算。允许在隔离环境继续验证 Liberty。开发开关保持关闭，正式交付仍需复验全部宿主、页面隔离和真实输入。报告中的运行目录为 `mfs-remote` 项目下 `ir_stages_0XZKPEnU`，Windows 记录相对本机检出。

## 输入和等价性

- AC-01　[命令契约测试](../../tests/unit/remote_liberty_ir.test.js)双向对照 12 条带 `inputStart` 的命令及三个别名，核对 Compare 侧别所在位置与自动识别。CLI 的内联文字、标准输入和 Tcl 参数沿用[调用测试](../../tests/e2e/remote_workbench_clients.mjs)。浏览器不得通过内联选项提交任意服务器输入。
- AC-02　[参考测试](../../tests/unit/server_input_baseline.test.js)比较七类输入，覆盖 Worker 支持的路径及传输还原。10 个离线样本与参考模型一致。复查发现长字符串跨帧、孤立代理码元和跨读取边界的 UTF-8 可能产生差异，补了分片与修复测试。对嵌套的 cell、pin、总线、时序组、来源和位置做校验，29 种篡改保留旧库。对大数组每 256 个条目让出执行权。
- AC-03　源码 Node 用 Worker。其余宿主选用 QuickJS-ng v0.12.0（MIT）与 zlib v1.3.2（zlib 许可），运行 95 个静态依赖模块。构建脚本校验上游提交和工作树，复制两份许可。运行时从标准输入接收一次任务，不向脚本开放文件系统或模块搜索。外部命令搜索路径不可用时 Linux x86-64 与 Windows x64 解析器均通过 10 个模型、跨块 gzip、格式错误、大小限制和强制终止回收用例。Linux 产物 1,825,944 B，最高 GLIBC 2.17，Windows 产物 1,925,120 B。见 `dc_runs/ir/qjs_compat.log` 和 `qjs_win.log`。此 ABI 检查只覆盖独立解析器，集成 ELF 须另验。
- 差异记录　单成员 gzip 通过。拼接多个 gzip 成员时 Node 24 可以接受，离线实现和本次 Chrome 拒绝。发布前仍须统一处理。离线解析器单独处理 1,395,864,372 B 两 cell 合成库初测约 298 秒。提取阶段对已丢弃的引号内容跳至下一处引号、转义或换行后复测 50.10 秒。该值不含浏览器和网络，真实库的耗时另测。

## AC-04 开发预算

容量记录在 `dc_runs/server_ir_capacity/tests_lGmrxAY1/`。输入和中间模型的计量单位分开。

| 范围 | 预算与实测 | 记录 |
|---|---|---|
| 普通输入 | 单文件 16 MiB、批次 24 MiB，在上限减一、等限和加一检查允许或拒绝 | `latest_files.json` |
| 流式 Liberty | 原件与展开各 16 GiB，提取接口 64 MiB。三个边界分别执行减一、等限和加一。原件用重复数据块驱动读取、解码与提取，未落盘 16 GiB。等限 gzip 用 74,967,206 B 压缩数据实际展开 17,179,869,184 B | `raw*.json`、`gzip*.json`、`retained*.json` |
| 帧和结果 | 每帧 256 KiB、16,384 个 token，最多 8,192 帧，累计 256 MiB。超额样本交付 1,090 帧、268,204,955 B 后拒绝下一帧，未发布模型。每任务保留最近一帧和下一帧，传输空闲 45 秒释放，不写临时结果文件 | `latest_wire.json`、[帧单测](../../tests/unit/file_ir_frames.test.js) |
| 解码 | 深度 128，字符串最多 16 Mi 个 UTF-16 码元，单容器及容器总数各 200 万，槽位 1,200 万。初设 100 万与 800 万会误拒 10 万 cell 有效样本。调整后其 1,700,009 个容器、10,600,039 个槽位全部还原。源文件 7,688,904 B，结果 104,805,650 B，共 751 帧 | `beforefull_full.json`、`latest_full.json` |
| 内存和并发 | Node Worker 老生代上限 1,024 MiB，独立解析器 JS 分配限额 1 GiB。单任务含解码的进程峰值 RSS 1,074,565,120 B。四个 10 万 cell 任务同时完成，耗时 39.623 秒，峰值 3,401,875,456 B，结果摘要一致。第五个任务报 `QUEUE_FULL` | `latest_max-concurrent.json` |

内存限额作用于对应分配器，进程 RSS 还包括原生缓冲、代码及其他运行时开销。高密度样本证明 IR 可能大于源文件。并发记录为 Linux Node，不能据此承诺所有设备上的峰值。

## 检视及回归

- P0 独立快照 `0261b180` 的 `npm test` 通过 5,112 项，跳过 1 项 macOS 专用测试。架构检查 718 个模块，未解析、越层和依赖环均为 0。文档检查无失效链接。补充的模型校验测试 3 项通过。日志在 `dc_runs/ir/p0_test.log`。
- 同一解析器变更通过 47 个严格映射设计和 141 份输入的 282 个全图配置。默认引擎、每配置 45 秒、硬违规 0。见 `dc_runs/ir/mapped.log`。Linux 三宿主 CLI 与工作台协议通过 63 项，见 `dc_runs/ir/p1_clients.log`。
- AC-33　[首轮基线](server_file_ir_p0_2026_12.md)包含同机四种部署和 SSH 三种远端部署。Node 实验路径同机六组通过，见 `p0/dc_runs/page_isolation_VZEhzB/node.json`。真实 SSH 双页同库并发拒绝跨页读取和取消，A 取消后的迟到帧未提交，B 完成。A 刷新后旧连接失效，关闭 A 后 B 可再次导入。见本机 `dc_runs/ssh_acceptance_0XZKPEnU/remote_liberty_ir_pUOx9b/report.json`。后续各阶段仍需核对 Compare、断线恢复及新增的宿主和输入类型。
