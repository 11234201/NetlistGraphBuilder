# Liberty reader 首版执行计划

日期：2026-11-10；授权：用户要求先出详细计划，然后按计划编码测试。分支 `codex/liberty-reader`，基线 `a8a1a0e`。本计划将阶段 5 的 L0–L4 及 L5 中常见 bus/多库冲突处理纳入本轮；启动器 `--liberty`、gzip、完整 STA、任意布尔等价和厂商私有扩展不在首版。

## 交付与顺序

| 编号 | 工作 | 具体交付 / 验收 | 状态 |
| --- | --- | --- | --- |
| I0 | 基线与环境 | 远端隔离目录；原始 npm test / architecture 结果；不覆盖既有远端项目 | 完成：913/913 |
| I1 | 结构 reader | 原生 ESM、source span、注释/转义/续行/嵌套；library/cell/pin、方向、function、ff/latch/three_state/pg_pin 标记；不保存 timing/power 表数组 | 完成：单测与浏览器已验证 |
| I2 | 语义模型 | 不可变纯数据 Library IR；同名 cell 冲突拒绝；bus/type 成员方向；有界布尔解析与常见单输出门识别；复杂输出/顺序/三态保守处理 | 完成：单测与浏览器已验证 |
| I3 | 共享推断 | module-definition > 实例 override > user-config > library > rule/fallback；图与 hierarchy 共用；按字段来源，缓存包含库身份 | 完成：单测与浏览器已验证 |
| I4 | 导入生命周期/UI | 领域库附件拥有快照；注入窄查询/命令，不增加全局 legacy 状态；选择文件、拖放/粘贴识别、取消、卸载、来源/诊断可见；prepare 后提交 | 完成：单测与浏览器已验证 |
| I5 | 真实库与全链路验证 | Nangate45、IHP 两角对照；单测/架构/47 mapped full-node/benchmark/浏览器；发布资源验证 | 完成验证：默认 mapped 24 例既有失败，HEAD 全量复现 |
| I6 | 收尾 | 使用说明、现行契约与结果记录、检查 diff；不自动提交或推送 | 完成 |

每一步先更新执行记录，再进行下一步；实际失败与限制必须保留，不能仅记录最后一次成功。

## 文件与边界

- `src/parser/liberty_*.js`：纯词法/结构读取，只生成结构信息或解析事件，不推断门功能；调用方可驱动 iterator 分片。
- `src/infer/liberty_*.js` 与共享 cell semantics：独立 Library 模型、function 语义和来源优先级；不依赖 DOM、app 或领域控制器。
- `src/domains/netlist/`：库导入准备、绑定与不可变快照；Netlist feature 和层次查询消费相同库版本。
- `src/application/`：通用可取消分片执行器，接收 iterator，不知道 Liberty。
- `src/ui/`：库状态、取消/卸载按钮及导入事件，通过注入命令通信。
- `src/app/`：既有工作区输入/identity 适配，注入 readCellLibrary；抽出 main 的完整 DOM 元素绑定表，为新组合接线腾出空间并降低行数上限。

## 冻结的首版契约

- 输入为文本 `.lib`，可包含多个 library；每次导入替换当前库附件。每个 cell 名必须唯一；跨角同名 cell 不静默覆盖，用户选择一份角文件后重新导入。
- 输出是纯数据：libraries/cells/pins、原始 function、库名/文件名/span、支持状态和 diagnostics。索引用 Map 或安全 own-property 检查，大小写敏感，保留显示名。
- 真实 Verilog 子模块身份保持现状。leaf 字段来源可单独查询；显式 `unknown` 用户配置不被库绕过。未知 function 不影响已验证方向。
- 常见 bus/type 记录范围、继承方向与展开成员；不猜未声明范围或不一致成员。bundle 及复杂 bus 功能保留诊断，不伪造信号位映射。现有 concat 展示端点语义保持。
- 顺序单元保留标记，简单 FF 可展示 register；latch/复杂顺序、三态与多输出不误判普通逻辑门。常量与无法匹配的 function 使用黑盒并保留表达式。
- `include_file` 未提供解析器，明确报错并不提交；结构损坏、超限、歧义 cell 不替换有效快照。单个不支持属性给出诊断/支持状态，不能宣称完整 Liberty 校验。
- 库不持久化到 localStorage/Session/Golden；刷新后需重载。变更语义版本失效 full graph、层次模板和几何缓存；过期异步导入不能提交。

## 资源限制与性能准入

以下为首版直接文本 reader 的验收边界；2026-12-02 的文件流扩展保留该 reader 限额，详见文末。

统一入口定义：64 MiB UTF-8 文本、单 token 1 MiB 字符、256 层嵌套、100,000 cell、每 cell 65,536 pin、1,000 条诊断；溢出给出位置和限制名。分片扫描目标每 64 Ki 字符让出控制；最大 token 工作仍受单 token 上限约束。布尔表达式最多 4,096 字符、256 节点、64 层，最多 8 个变量做有界识别，不做任意输入数真值表。

真实库字段对照零未解释差异；重排不同 cell/属性/组后语义一致；相同输入输出重复一致。单次 64 MiB 合成大表解析远端 Node 预算 15 秒，4→16→64 MiB 不得出现超线性数量级增长；保留 IR 不随跳过表内容等比例增长。浏览器取消目标 500ms 内响应（记录实测，不以调高限制掩盖失败）。

## 验证与环境

- 远端目录：`/home/wzh/my_code/netlistGraphBuilder/liberty_reader_20261110`。该目录为本轮新建隔离副本；上层目录含旧研究文件，不覆盖。
- Node `v24.16.0`；构建、依赖、完整库、日志和截图留在远端；第三方数据放 `/home/wzh/open_source/` 的独立固定版本目录。
- 单测：lexer/parser 语法反例、资源限制、function 语义、方向优先级、冻结输入、同名冲突、原子提交/取消/卸载、缓存失效、真实 workspace 到 Scene。
- 门禁：`npm test`、`npm run test:architecture`、`MAPPED_CASE_NO_COLLAPSE=1 npm run test:mapped-cases`、`npm run benchmark`；布局输出若因方向更正改变仍须满足既有硬规则。
- 浏览器：真实导入前后 direction/source 变化、Single/Compare、失败保留旧库、卸载恢复、拖放与取消、无 pageerror。使用服务器已有 Playwright/Chrome，离线运行代码不增加依赖。
- 发布：前端资源变更需要 Windows release 构建；这是 Windows 专用检查，按环境约束仅这一部分允许本机执行；其余测试保持远端。检查 vendored ELK 许可证与新源码资源均被收录。

## 风险控制

现有 .vscode/AGENTS/审查文档/调试脚本/WorkBuddy 文件归用户所有。本轮不清理、不提交这些文件。失败语料以通用语法/语义反例处理，不加实例名规则、不删除既有 mapped 用例、不放宽路由门限。所有新阶段完成情况回写本计划、统一执行计划和工作日志。

最终证据见 [验证报告](../research/liberty_reader_validation.md)：926 单测通过、三库字段零差异、浏览器与发布验证完成；默认 Simple mapped 与 HEAD 均 24/47 失败，47 份无库图完全相同。该门禁未全绿，保留既有失败而不扩大本轮为布局修复任务。

## 2026-12-02 文件流扩展

用户反馈 `ngb` 的统一 16 MiB 文件读取限制阻止工业大库导入。本轮让 Node、Python/Windows 和 Linux ELF 在已有鉴权协议内交付有界字节块，浏览器共用原生文件入口的流式提取与原子导入，不在各宿主复制 Liberty 解析器。普通文件/text 输入限额保持；Liberty 文件及 gzip 解压后各限 16 GiB，保留接口限 64 MiB。

- 共享提取器从开发工具迁入 parser 边界，保留接口及函数原文并跳过 timing/power 数值表；提取模型标记 `[interface]` 与来源/字节统计，小型未压缩输入保留原解析语义和源位置。
- 传输失败/文件变化由宿主记录原异常及 job/page 归属，撤销失败源；浏览器导入拥有者记录函数/结构/解压失败并保留旧库，最终回执区分失败与混合批次部分成功。日志接收失败不得影响提交或遮蔽原异常。
- 独立取消通道中止正在读取/提取的附件；过期请求不得覆盖新库。完成、取消、断页、准备失败及 picker 重试释放源句柄，跨页/跨 job/错误偏移拒绝而不读取文件。
- 验证覆盖有界内存、UTF-8/词法跨块、gzip、读到文件末尾、函数一致性、源/接口超限、取消与旧库保留、原始异常/JSONL。使用三宿主协议测试、真实浏览器命令行导入和完整大文件基准；生成的大库与日志只留在远端任务目录。

本轮还修复 [B26 Focused 自环](../project_issue_list_2026_11_25.md#六后续补充2026-12-02)；其布局、mapped 及冻结 Simple 验证与文件流证据分别记录，不能相互代替。

### 本轮验收证据

- 运行目录：`mfs-remote:/home/wzh/my_code/netlistGraphBuilder/focused_liberty_fix_20261202`，Node `v24.16.0`。`npm test` 共 2,214 项：2,213 通过、1 跳过、0 失败；架构检查 439 模块、1,100 依赖边，缺失/越层/循环均为 0。
- 三宿主共享协议测试 60/60；Python 流读取 5/5 与范围隔离 6/6。Linux 原生 7 项 ctest 均通过；最后一次源码同步保留时间戳导致嵌入缓存陈旧，强制重新生成资源后启动集成及 HTTP 资源逐字节比对通过。失败及重测日志均保留在远端 `logs/native_final_*.log`。
- [浏览器回归](../../tests/e2e/liberty_stream_e2e.mjs) 使用 Chrome 146，实际执行 Node CLI → 工作台 → 浏览器：128 MiB 数值表库读完 128 个 1 MiB 块，16.376 秒完成，末尾 cell/function 和 Attributes 来源正确；相同解压规模的 gzip、取消保留旧库、65 MiB 末尾语法错误与仅一次原始错误日志均通过。实际打开 Log 详情并导出 JSONL，校验栈、位置、请求和工作区上下文；没有 pageerror。证据目录为 `dc_runs/focused_liberty/stream_browser_DJhudr/`。
- [完整文件基准](../../tools/benchmark_liberty_stream.mjs) 使用生成的 timing/power 数值表，读取全部 1,073,741,824 字节及末尾语义：生产流读取/提取/解析链用时 18.026 秒，进程峰值 RSS 140.85 MiB，保留接口 254 字节。128 MiB 对照用时 2.499 秒、峰值 RSS 135.2 MiB。该结果验证大表跳过时的内存上界，不代表已测量用户的实际库或网络端到端耗时。证据在 `dc_runs/focused_liberty/stream_benchmark.log` 和 `stream_benchmark_NQrQ5H/`。
- Focused 布局门禁：默认 `native-layered`、full-node mapped 47/47，硬违规 0；1,024/4,096/8,192 节点基准均 routed、硬违规 0，布局中位耗时分别为 335.5/1,343.5/3,983.2 毫秒。未更新冻结 Simple 的输出或期望。
- Windows 专用发布在本机运行 `npm run release:windows -- -SkipTests -PackageSuffix focused-liberty-fix-20261202`；完整测试已在远端执行。首次沙箱限制命名管道，正常宿主权限下重跑构建和启动冒烟通过，包中包含 vendored ELK 许可证及新流读取源码。产物留在忽略的 `dist/`，不提交构建输出。

### 后续复查与 16 GiB 实测

用户要求进一步检视代码并测量 16 GiB 读取速度，本轮继续使用同一远端任务目录，证据写入 `dc_runs/focused_liberty/review_16g/`；新增大文件只在远端生成并复用。

- 传输解码的 `Uint8Array.from(string, callback)` 为每个字节执行回调。改为预分配字节数组并按索引转换，保持块长、偏移、EOF 与取消校验；覆盖全部 256 种字节及跨块拼接。16 MiB 解码微基准（包括 `atob`）从 1,615–1,648 毫秒降至 57–61 毫秒；这是转换环节的测量，不能当作完整导入加速比。
- 流提取器修复独立 LF/CRLF 续行导致 cell/pin 被静默丢弃，以及丢弃数值表时未闭合括号、不完整语句和无效组头被误接受的问题。新增与普通 reader 的结构差分测试，覆盖每字节分片、bus/type、顺序单元、转义字符串、多库及 `include_file`；失败带源文件行列和 `liberty.interface-extraction-failed`，实际 gzip 导入失败保持旧库，并验证日志/JSONL 的请求关联。
- Python 源关闭检查原先位于读锁释放之前；若取消落在二者之间，文件描述符可能留到 GC。用确定性锁交错测试复现后，将关闭检查移到解锁之后。流读取 6/6、权限隔离 6/6 通过，证据为任务目录中的 `host_close_race_before.log`、`host_close_race_after.log`、`host_scope_review.log`。
- gzip 解压能力检查提前到打开输入之前；不支持该能力时直接返回 `liberty.gzip-unavailable`，避免清理异常遮蔽真实原因，也不留下已打开的输入源。
- 库已提交但视图刷新失败时，保留原请求及文档上下文，错误 code 为原异常 code 或 `liberty.refresh-failed`；明确区分 `library-committed` 与 `library-unloaded`。新增原异常/cause、JSONL 和过期刷新失败隔离测试，相关生命周期测试 14/14 通过。
- 宿主审查确认：分块请求与心跳保持页面有效，CLI 默认 90 秒限制的是等待回执，不是导入运行时间。大文件使用 `--async` 和 `job status`/`job wait`，或显式设置等待时间；不调高默认超时来掩盖性能问题。

16 GiB 实体数值表的基线测量已完整读取 17,179,869,184 字节：缓存未清理时顺序读取 13.546 秒；复查前的生产 source/extractor/parser 为 322.874 秒、峰值 RSS 150.44 MiB，末尾函数与两 cell 正确，保留接口 254 字节。源码哈希和原始输出在 `source_baseline.log`、`source_baseline.time`、`baseline_sources.sha256`；这是解析基线，不代表浏览器端到端耗时。

可复用同一实体文件运行 `NGB_LIBERTY_STREAM_MIB=16384 NGB_LIBERTY_STREAM_SOURCE=/path/to/numeric_16384.lib npm run benchmark:liberty-stream`；完整命令行到浏览器的测量入口为 `NGB_LIBERTY_STREAM_SOURCE=/path/to/numeric_16384.lib NGB_LIBERTY_HOST_BINARY=/path/to/ngb npm run benchmark:liberty-stream-browser`，Chrome/Playwright 路径通过既有环境变量提供。该入口记录宿主和浏览器各进程的 CPU/RSS、renderer heap、页面心跳、交互和取消；内存汇总包含共享页，测试明确标注同机 loopback 与文件缓存条件。

最终浏览器实测使用 Xeon Gold 6248R @ 3.00 GHz、Chrome `146.0.7680.164`，Linux ELF SHA256 为 `c51ea08338449054fd4860bb9c878556e2d345366e535c046f852d2412213ba7`。同机传输、文件缓存未清理；测试库为实体写入的合成数值表，并非用户实际工艺库。

| 测量 | 结果 |
| --- | --- |
| Node → Chrome，128 MiB 对照 | 复查前 16.376 秒，修复后 6.070 秒，约快 2.70 倍 |
| 最终 Linux ELF → Chrome，16 GiB 完整导入 | 619.752 秒（10 分 19.75 秒），26.44 MiB/s；16,384 个 1 MiB 块、末尾 cell、最终 committed 均通过 |
| CPU 累计时间 | ELF 宿主 340.74 秒；Chrome 各进程合计 841 秒 |
| 采样峰值 RSS | ELF 宿主 57.02 MiB；Chrome 主进程 188.81 MiB、所有 renderer 同期合计 585.85 MiB、Chrome 多进程合计 1,044.92 MiB；宿主与 Chrome 同时刻合计 1,093.58 MiB，包含共享页重复计数 |
| renderer JS heap | 峰值 48.17 MiB；它不代表整个浏览器内存 |
| 读取期间交互 | 50ms 心跳最大间隔 69.5ms、p95 63.2ms，长任务为 0；菜单操作 170.5ms；实际取消 130.8ms并保留旧库 |
| CLI 默认等待 | 90.113 秒返回 `WAIT_TIMEOUT`，`jobStatus=executing`；同一任务继续读取，最终成功提交，无 pageerror |

最终报告为 `review_16g/browser_performance_FwfQJE/report.json`，完整日志/计时为 `review_16g/browser_16g_elf.log`、`browser_16g_elf.time`。解析基线的 150.44 MiB 是同一 Node benchmark 进程的高水位（含前置生成/纯读取阶段）；不能与 Chrome 的 JS heap 或多进程 RSS 混用。完整导入实测包含传输和浏览器处理，跨机器网络、实际库接口规模以及导入后的工作区刷新会影响耗时。

最终回归：`npm test` 共 2,225 项（2,224 通过、1 跳过、0 失败）；架构检查仍为 439 模块/1,100 依赖边，缺失/越层/循环均为 0；full-node/default-provider mapped 47/47、硬违规 0。三宿主协议 60/60，Python 流与权限边界各 6/6。最终浏览器回归验证 `.lib`、`.lib.gz`、严格 `cancelled/CANCELLED` 回执、失败保留旧库、实际 Log 详情/JSONL 和 Single/Compare Focused 自环，0 pageerror；证据为 `review_16g/stream_browser_9oL3xT/`。正确性验收在主性能窗口结束后运行，其并行耗时不作为速度对比。

本机 Windows 专用发布 `npm run release:windows -- -SkipTests -PackageSuffix liberty-review-20261202` 构建及启动检查通过，包内 5 个关键源文件逐一与工作树哈希匹配，ELK 许可证保留；包内 Python 的 80 字节流读取/EOF/关闭后拒读/文件可删除检查通过。Linux 新交付文件保留上述 16 GiB 实测 ELF 哈希。发布产物及小型性能报告留在忽略目录，不提交生成文件。

最后的 native ctest 7/7 通过（114.29 秒，含独立 CMake 配置/重建）；测试后主 ELF 哈希与 16 GiB 性能报告完全一致。原生及三宿主最终日志保存在任务目录的 `dc_runs/focused_liberty/*final_review.log`。
