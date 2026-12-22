# 服务器文件解析首轮开发记录

2026-12-22 · 基线 `05171af4`（v1.10.6）及本次工作树 · [实施计划](../plans/server_file_ir_import_2026_12.md) · [复验步骤](../plans/server_file_ir_execution_2026_12.md) · [验收标准](../plans/server_file_ir_acceptance_2026_12.md)

本文保留首轮结果。后续离线运行时、容量限制和复验见 [P0 复查](server_file_ir_p0_review_2026_12.md)。

**结论**　已建立七类输入基准和页面隔离测试。源码 Node 的可选实验路径可以在服务器读取和解析 Liberty，浏览器只接收库模型、进度和协议元数据。浏览器的本地文件仍在本页解析。各页独立提交、取消和保留旧库。默认启动、Python、ELF 和 Windows 离线包继续沿用基线传输。P0 尚未签收，禁止据此切换默认模式或宣布发布。

## 已完成的开发工作

| 范围 | 实现与验证 |
|---|---|
| AC-01、AC-02 | [共享识别](../../src/contracts/file_input.js)覆盖 12 条文件命令与专用类型提示。[参考样本](../../tests/support/server_input_baseline.js)覆盖网表、库、Timing、Golden、Cell Config、AIG 和 Level。比较直接解析、已有 Worker 和帧往返，包括转义名、对象共享、字典原型及诊断 |
| AC-03、AC-04 | Linux x86-64 使用私有副本 Node v24.16.0，在 `PATH=/nonexistent` 下执行 22 个聚焦测试，全部通过。该程序本身为 123,438,592 字节，最高 GLIBC 要求 2.28，不能用于要求 2.17 的单 ELF。尚未选定离线引擎，未引入发行依赖 |
| AC-05 至 AC-12 | [代理](../../tools/workbench_broker.mjs)在预检时持有授权文件。页面授权后首次取帧才启动[独立 Worker](../../tools/liberty_ir_worker.mjs)，复用原有流式接口提取和建模。浏览器[校验模型](../../src/domains/netlist/liberty_remote_model.js)后走已有库替换流程。实验服务拒绝原始块读取、旧页面、不支持的文件类型和启动输入 |
| AC-08、AC-10 | [帧编解码](../../src/foundation/file_ir_frames.js)检查结果身份、顺序、版本、校验值、长度、引用和终帧。210 个 cell 的样本验证多帧重取。跨页读取、跳帧、旧连接、过期结果和非法字段被拒绝。错误或取消不发布残缺模型 |
| AC-29 | 实测发现服务器安装目录曾出现在页面异常栈。现仅在传输副本中对项目路径和文件系统错误脱敏。Log 展开与 JSONL 均保留 `liberty_lexer.js` 行列、输入位置 2:9 和任务归属，错误只归于 A，B 无对应错误。终端可诊断原异常 |

原型预算在[帧编解码](../../src/foundation/file_ir_frames.js)和[任务调度](../../tools/liberty_ir_job.mjs)中定义。单帧上限 256 KiB，单结果最多 8,192 帧、累计 256 MiB。每个代理最多同时运行 4 个解析 Worker，每个 Worker 的 V8 老生代上限为 1,024 MiB。保留最近已交付帧以重取，最多预取一帧。老生代限额不等于进程 RSS 上限。真实库的记录密度、并发峰值和最坏情况尚未验证，以上均为开发值。

## AC-33 页面隔离

各用例在一个服务和同一个浏览器上下文内创建两页。保留同源 Cell Config 偏好的既有持久化策略。以下结果只覆盖已列场景。

| 环境 | 结果 | 证据（相对各端 `dc_runs/`） |
|---|---|---|
| Linux 同机 Node、Python、ELF | 每种宿主 5 组通过。未配对本地选择器零上传，搜索、历史、缩放和刷新独立。配对页使用同名不同内容的设计、库和时序，再同时读取同一 65 MiB 库。A 取消或失败保留旧库，B 有序提交。A 替换、卸载、刷新、关闭后 B 仍能继续导入 | `page_isolation_tpxy5L/{node,python,elf}.json` |
| Windows 离线开发包 | 同一组 5 项通过，宿主正常退出。包后缀 `server-ir2-vtaddqpr`，已核对 ELK 许可。使用 `-SkipTests` 打包后单独运行双页测试 | `page_isolation_3lg85J/windows.json` |
| Linux 同机 Node 实验模式 | 在本地打开网表与时序，通过 `files import` 和 `liberty load` 在服务器导入库。两页同时读同一库，验证跨页取消无效、旧库保留和 B 的 IR 到齐，原文请求 0。另核对坏库日志脱敏 | `page_isolation_Jrib8A/node.json` |
| Windows 浏览器真实 SSH，默认传输 | Node、ELF、Python 分别通过 A1 至 A5 和新增的页面隔离场景。跨宿主比较分两批执行。不同模块、库与选区保持独立，关闭一页后另一页可继续操作 | `ssh_acceptance_vtAdDqPr/node-01.json`、`ssh_acceptance_vtAdDqPr/elf-python-01.json` |
| Windows 浏览器真实 SSH，Node 实验模式 | 两页分别载入同名本地网表和不同服务器库，覆盖 `.lib`、`.lib.gz`。A 卸库后 B 保留库和选区，B 导入大库后 A 仍无库，两个选区均未改变。页面异常 0 | `ssh_acceptance_vtAdDqPr/remote_liberty_ir_I1e2a3/report.json` |

尚需在真实 SSH 上复验同文件并发、逐阶段取消、Compare 两侧、断网与重连，覆盖后续每类 IR 及实际交付包。任一串页现象直接判失败，缺少必测组合时继续阻塞 AC-33。

## AC-13 大库验证

只使用合成数值表库，文件大小 1,395,864,372 字节，SHA-256 为 `e8eb66c35bfe3ce539b4605058a174175d2dc857d5aa8c9a41ec6901cf412595`。该样本只有 `ODD` 和 `TAIL` 两个 cell。未接触用户的实际设计库。

### 同机实验

Linux Node v24.16.0 和 Chrome 146.0.7680.164。每次数据请求额外注入 35 ms 延迟，复用同一文件。三轮均首次提交成功，原文请求均为 0，每轮仅一个结果帧，解码后为 3,352 字节。取消试验另设 1 秒 CLI 等待，确认超时后仍在执行，显式取消后保留旧库。取消不计入完整加载时长。

| 轮次 | 提交用时 | 数据请求含进度 | 取消响应 | 服务器主进程峰值 RSS | 证据目录（`dc_runs/ir/` 下） |
|---|---:|---:|---:|---:|---|
| 1 | 25.06 s | 46 | 424 ms | 165,621,760 B | `proto2/browser_performance_unwxko` |
| 2 | 25.72 s | 47 | 440 ms | 189,292,544 B | `proto3/browser_performance_LReRVD` |
| 3 | 27.14 s | 50 | 461 ms | 166,481,920 B | `proto4/browser_performance_Y4DPE8` |

端到端中位数 **25.72 秒**。采样间隔为 1 秒，操作系统文件缓存未清空，服务器另有回归测试。旧版调查为 ELF 单轮，本次为 Node 原型，未做同一宿主新旧交替对照，不计算加速比。

### 真实 SSH

Windows Chrome 159.0.8154.110 通过 SSH 本地端口转发连接 Linux。`NGB_RUNTIME=node NGB_EXPERIMENTAL_LIBERTY_IR=1 bash ngb start` 启动，使用 `bash ngb cmd` 导入。首次回执 `committed`，含调用往返 **24.967 秒**，无附加延迟。校验 `TAIL.R = X ^ Y`。SSH 退出码 0，状态文件已清理。

- `input-chunk` 请求 0 次。`input-ir` 共 48 次，其中 47 次为进度，1 次为结果。
- 上述 48 次 HTTP 响应体合计 4,605 字节，其中结果响应体 741 字节，解码后 3,352 字节。不含 HTTP 头、请求、其他控制流与 SSH 封装。
- 另两次 Node 直接启动耗时 26.380 秒和 25.027 秒。三次均为同一合成输入，不能据此外推实际库、其他运行时或 VS Code Remote-SSH 的表现。

## 回归与后续门槛

Linux 在 `mfs-remote` 的隔离目录 `/home/wzh/my_code/netlistGraphBuilder/server_ir_vtAdDqPr` 执行，日志位于 `dc_runs/ir/`。Windows 只用于离线包和真实 SSH 客户端。测试夹具与完整日志不入库。

- `npm test` 通过 5,101 项，失败 0 项。Linux 上跳过 1 项仅适用于 macOS 的 Unix 监听检查。详见 `unit3.log`。文档检查覆盖 3,567 个链接，缺失 0 项。
- 已通过 22 项聚焦测试、17 项启动器检查、10 项 CTest、63 项协议检查、默认 Liberty 流式浏览器回归和架构检查。运行时 718 个模块，未解析依赖、越层与循环均为 0。记录见 `targeted2.log`、`native2.log`、`smoke2.log` 和 `isolationir2.log`。
- `npm run test:mapped-cases` 在默认 `native-layered`、45,000 ms 单配置上限、全图且无回退的条件下通过。严格映射检查 47/47，硬违规为 0。三阶段 141 份输入的 Bus 与 Bits 完整组合 282/282 通过。证据位于 `mapped.log`。
- 在落实 AC-03 离线引擎和 AC-04 资源预算之前维持默认传输。原型仍缺少全宿主协商、完整批次与恢复、独立的结果描述、全部错误注入、真实库资源数据及 P2 至 P5 的迁移和正式发布验证。
