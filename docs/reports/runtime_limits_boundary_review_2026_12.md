# LIM-09 运行边界核验

2026-12-15 · 对应[校准计划第 7 节](../plans/runtime_limits_and_calibration_2026_12.md)的 34 个编号及补项 A。下表区分当前生效行为、已有测试和本轮新增验证。原清单中的数字用来定位代码，不能单独说明当初为何选该值，也无法证明它是最优值。

## 本轮结论

- 保持各时间、显示和容量默认值。发现并修复一处影响两个回归工具的计量错误。原代码把已累计字符串的 UTF-16 长度加上新到 Buffer 的字节数，按块拼接还会破坏切在块间的中文或非 BMP 字符。
- [多位夹具](../../tools/test-multibit-fixtures.mjs)和[阶段矩阵](../../tools/test_netlist_stages.mjs)现在共用[子进程输出收集](../../tools/fixture_worker_output.mjs)。按原清单的字符口径，先流式解码 UTF-8，再累计 UTF-16 码元。stdout 恰好 2,097,152 可接收，超过后丢弃整个不完整结果、终止子进程、保留 `outputLimited` 和带任务范围的 `.output-limit` 失败。stderr 分别只留末尾最多 16,384 和 8,192 个码元，不留下首位孤立低代理项。这一限制只约束保留文本，无法推出管道字节数或进程内存上限。
- [运行边界单测](../../tests/unit/runtime_limit_boundaries.test.js)新增 8 项。覆盖阈值前、等于、超过及高扇出，Canvas 使用可控帧队列和时钟，Provider 使用模拟传输。统一远端验证通过 8/8。[子进程输出单测](../../tests/unit/fixture_worker_output.test.js)新增 6 项，对两个工具分别注入跨块的中文和非 BMP 字符、到限、超限后迟到的输出与读管道异常，检查发送终止信号的次数、原异常与作用域。包含这 6 项和 [阶段矩阵执行器单测](../../tests/unit/netlist_stage_runner.test.js)的远端组合批次通过 61/61，记录位于 `t2/dc_runs/limits/LIM-03/review.log`。计数按批次列示，未合并为独立用例总数。
- 两个工具都要求子进程正常退出、未超时、未超量且指标通过。命令行汇总仍统计失败行并返回非零退出码。阶段矩阵额外核对请求身份、语义和路由状态，完整门禁再次检查各阶段、模式及总分母 282。超量或管道读取失败时，保留原始失败，不从部分 JSON 生成通过指标。阶段矩阵会将该行写入失败 JSONL，多位夹具通过 stderr 和可选 JSON 报告保留。子进程遭信号终止不能通过。这两套工具未新增父命令收到中断后的进程组回收承诺。
- LIM-09 本身未改浏览器、布局或服务实现。三处容易高估保证的地方是单网诊断的 64、客户端延长到 300 s 后代理仍有 15 s 约束，以及 C++ 示例保留的取消算力不覆盖前置代理和 TCP 连接。下文按实际生效位置说明。

## 工具、布局与导入

下文省略的单测路径前缀为 `tests/unit/`，文件名后缀为 `.test.js`。已有测试列出的是复核入口，不代表本轮逐套实跑。

| 编号 | 实际触发条件和动作 | 证据及未覆盖处 |
| --- | --- | --- |
| 15 | [mapped 基准](../../tools/benchmark-mapped-cases.mjs)默认每例 60 s，可由 `MAPPED_BENCHMARK_TIMEOUT_MS` 指定。多位夹具按 fixture、模式、provider 分进程，默认 45 s，命令行优先于环境变量。阶段矩阵正式门禁仍为每 profile 45,000 ms。上文的 stdout 限制仅适用于多位夹具和阶段矩阵。 | `benchmark_provider_defaults` 检查 provider。`netlist_stage_runner` 检查超时、错配和失败记录。`fixture_worker_output` 补测超额与 Unicode。mapped 基准仍使用独立输出逻辑。 |
| 16 | [离线综合](../../tools/synthesize_netlist_stages.py)每次综合子进程默认 180 s，可传正有限秒数，调度默认 2、允许 1–4。版本查询另有 15 s。超时终止进程组并记 `netlist-stages.timeout`。 | `netlist_stage_generation` 有 Linux 子孙进程清理断言。未单独模拟版本查询阻塞和 4 路同时满载。 |
| 18 | [AIG 布局基准](../../tools/benchmark-aig.mjs)每个 Worker 20 s，[结构基准](../../tools/benchmark_aig_structure.mjs)按结构策略每个规模与图型 15 s，到期终止。 | `aig_structure_runtime` 验证运行时超时和取消。两项基准的总运行时间还取决于用例数量。未恢复冻结的 AIG 布局研究。 |
| 19 | [进程内调度](../../src/layout/native_layout_execution.js)只在缺省让步函数中设置下次检查的 8 ms 目标。原生 Worker 直接调用布局，[阶段进度](../../src/layout/anchor_layered/progress.js)对每个 P0–P5 阶段独立节流，小于 100 ms 的重复通知被略过。 | `native-layout-execution` 用 0–100 ms 验证六阶段各发两次与取消。8 ms 仅在协作检查点生效，未实测最长停顿。 |
| 31 | [间距策略](../../src/layout/layoutPolicy.js)的边距、顶部留白、单元间隔、引脚间隔分别默认为 48、0、8、36，范围分别为 8–200、0–800、4–320、18–72。 | `layout-policy` 验证钳制和输入不变。旧档完整导入还涉及独立的迁移和会话恢复。 |
| 32 | [总图校验](../../src/layout/layoutValidator.js)逐边直接追加错误。最终 `layoutDiagnostics` 截取前 256，`layoutDiagnosticsTruncated` 在达到 256 时即可为真。`validationMetrics` 汇总已收集诊断，部分几何检查本身会提前停收。[物理网提交](../../src/layout/physical_net_commit.js)传入 64，直接返回校验数组，逐边错误仍可能超过 64。两者发现错误均可判 `unroutable`。 | `physical-net-commit` 验证断开、脱离和混合归属失败。`layout_retirement_golden` 验证缺少路由的状态。尚无所有路径统一 64 条上限的保证，不据此推断只布了 64 条边。 |
| 33 | [条件预处理](../../src/parser/verilog_conditionals.js)超过 256 层跳过整个超深组并告警。[连接解析](../../src/parser/verilogParser.js)超过 128 层标记不支持。每模块的追加函数保留 999 条再加一条截断提示。预处理和设计级追加各自计数。 | `verilog_conditionals` 验证跳组后恢复，`multibit_parameters` 验证诊断有界。设计级数组不能按每模块 1000 条推算。 |
| 34 | [常量语法](../../src/parser/constant_expression.js)分别限制 10 万 token、10 万节点、128 深。[参数求值](../../src/netlist/parameter_environment.js)另限 10,000 步、64 深，参数可下调。 | `multibit_parameters` 以小额度区分词元、节点、深度、求值和位运算诊断。未生成 10 万项满额语法树。 |
| 41 | [Liberty 读取](../../src/domains/netlist/liberty_source.js)对声明大小、原始流和解压流分别检查 16 GiB，抽取后接口以 UTF-8 字节计 64 MiB。另限 10 万单元、每单元 65,536 脚。[函数分析](../../src/infer/liberty_function.js)限 4096 字符、256 节点、64 深，生产 8 变量，显式最多 12。 | `liberty_stream_import`、`liberty_extractor_boundaries`、`liberty_truth_cli` 覆盖压缩、分块和真值表失败。未新建 16 GiB 文件。 |
| 42 | [Timing](../../src/timing/timingParser.js)读入和合并保留前 512 项。每条路径的起点、经过点、终点分别限 32 项，单端点 1024 字符，超出时整条跳过。[匹配作用域](../../src/timing/timing_scopes.js)另受候选、层次和搜索工作量限制。 | `timing-import` 检查超额项和合并告警。路径输入合规仍可能因名称歧义而无法匹配。 |
| 43 | [AIG 导入](../../src/contracts/aig_import_limits.js)限制源码 16 Mi 个 UTF-16 码元、10 万对象、200 万 token、64 深、800 万归一化工作量。DOT 边最多 30 万，[集合持久化](../../src/persistence/aig_collection_storage.js)另限 64 图、32 Mi 个码元。 | `aig-import` 验证展开超额的原始位置。`remote_workbench` 涉及集合存储。未将源码长度当作字节数，也未实测所有大额组合。 |

## 视图、绘制及 Worker

| 编号 | 实际触发条件和动作 | 证据及未覆盖处 |
| --- | --- | --- |
| 44 | [初始模式](../../src/domains/netlist/netlist_graph_projection.js)优先看节点数，缺节点数组时看单元数，严格大于 500 才切 Search-first。有 Provider 绑定且未水合时直接进入搜索。 | 新测 499、500、501、节点数组优先级、未水合与已水合状态、手动 Whole。 |
| 45 | [Focused 策略](../../src/foundation/view_policy.js)根去重排序后取 32。[工作区](../../src/app/moduleWorkspace.js)默认传入可见 512、每层前沿 1024。可见数包含根，边界投影可能再增加显示节点。 | 新测 31–33 根、511–513 个可见候选。单独将可见额放宽至 2048，测 1023–1025 个同层目标和倒序边，避免较小的 512 先触发。 |
| 46 | [Hub](../../src/analysis/fanoutHub.js)按同一来源与 `routingNet ?? net` 分组，默认至少 8 条边。输入分支可有单独阈值，最小 2。 | 新测 7、8、9 条、不同物理网、关闭 Hub，并验证 Hub 增加一个显示节点时会改变 Auto 选择。 |
| 47 | [Show Path](../../src/contracts/show_path.js)每类手工端点最多 32，查询超过 40 万对象拒绝，报告每侧最多 4096 项。[查询 Worker](../../src/app/show_path_lookup.js)成功返回后才挂 30 s 空闲回收计时。 | `show_path` 和 `show_path_worker` 验证端点、取消和过期。未按真实 30 s 等待回收。 |
| 48 | [跨层查询](../../src/domains/netlist/cross_hierarchy_path.js)默认 256 可见、16 层、8192 状态，可分别提高到 1024、64、65,536。连接检查按配置后的状态预算乘 12，默认 98,304。 | `cross_hierarchy_path` 有小可见额下仍保留完整报告的断言。未单独把检查数推至默认 98,304。 |
| 49 | [层次树](../../src/domains/netlist/module_hierarchy.js)默认 2000 节点、64 深，超过标记截断。[概览](../../src/domains/netlist/hierarchy_overview.js)独立限制胶合深 6、访问 4096 次、汇总 2000 边。 | `module-hierarchy`、`hierarchy_overview` 验证递归、重复展开、部分结果和取消。 |
| 50 | [结构分析策略](../../src/analysis/structure_policy.js)分别约束块与重汇聚分析的工作量和结果数，默认各 800 万和 2000，超出可返回部分结果。[运行时](../../src/analysis/structure_worker_runtime.js)默认 15 s，允许 100–60,000 ms，到期终止 Worker 并报告 `structure.timeout`。 | `aig_structure` 和 `aig_structure_runtime` 分别覆盖部分结果、Worker 终止与过期隔离。 |
| 51 | [映射比较](../../src/domains/netlist/mapping_compare.js)每侧独立检查 10 万单元、8 Mi 身份码元。左右共用 1600 万签名值和 32 Mi 签名码元，深度 128，超额报 `compare.mapping-budget`。本地文件另限 32 MiB。 | `mapping_compare`、`mapping_compare_panel` 覆盖引用、组、导入失败。未把两侧签名值推到 1600 万实测。 |
| 52 | [渐进 SVG](../../src/render/progressiveSvgRenderer.js)按节点与边合计，达到 400 开始分批，默认首批 120，后续根据 8 ms 目标自适应，自动批最多 1024。显式批量独立生效。 | 新测 399–401、首批与完整节点和边标记。`progressive-renderer` 覆盖取消、替换、边密集图和最终标记。未测真实 DOM 帧时延。 |
| 53 | [Canvas 绘制](../../src/render/canvas/canvas_renderer.js)首绘总可分帧，重绘只在可见节点与线项之和超过 6000 时分帧。在块间检查 8 ms。已有底图且正在平移或滚轮操作时，[视口](../../src/render/canvas/canvas_viewport_host.js)从 1500 项起保留位图预览。物理单边最多 16,384 像素，必要时缩小 DPR。 | 新测 5999–6001、1499–1501、首绘及 7.99/8 ms。`canvas_viewport_host` 验证高 DPR、旧帧取消和命中。测的是调度条件，单个块仍可超出 8 ms。 |
| 54 | [工作区 Worker](../../src/domains/netlist/workspace_compute_worker.js)有 scene 时累计全图边 ID、线项 ID、routeId、logicalEdgeIds 各次出现的长度，达到 2²⁰ 个 UTF-16 码元转流式，未到限的单包克隆失败也可回退分片。[每片](../../src/foundation/worker_reply_chunks.js)最多 65,536 token 和 262,144 码元，计入键名。 | 新测阈值前、等于、超过，使用长 ID 与重复 1024 次的非 BMP 标识，并逐片还原。`worker_reply_chunks` 验证双向背压、取消、坏片和中途失败，`workspace_compute_worker` 验证真实 Worker 及命中几何。 |
| 55 | [派生缓存](../../src/app/workspaceArtifactCache.js)默认 24 项、25 万权重。单项过重跳过，累计超限逐出旧项。[历史记录](../../src/foundation/view_history.js)独立保留 128 条。 | `workspace-artifact-cache`、`view-history` 有小容量淘汰、超重与文档隔离断言。缓存权重不能直接换算到 RSS。 |
| 57 | [文本输入](../../src/ui/bulk_text_input.js)严格超过 262,144 码元才预览，先截取 8192，再保留前 80 行。 | `bulk_text_input` 验证提交、整选复制、部分复制、替换和显式展开仍保留原文。 |
| A | [Auto](../../src/render/render_backend_policy.js)看最终投影图，节点超过 1000 或线段超过 8000 才选 Canvas。有物理路线时优先累计其 segments，缺失时按逻辑边的点数减一。 | `render_backend_policy` 已覆盖相邻三点、显式选择、支持性和 Search-first 例外。新增 998/999 分支图验证 Hub 使最终节点数达到 1000/1001。 |

真实浏览器复现入口为 [workspace_response_transfer_e2e.mjs](../../tests/e2e/workspace_response_transfer_e2e.mjs)。默认入口注入克隆和传输失败，`--large` 验证 88 组 × 64 个寄存器的 Whole 绘制，`--large-adjust` 验证调整时的往返。三者独立，历史结果见[循环网复核](netlist_cycle_review_2026_12.md)。本报告的模拟端口和帧队列不提供这些浏览器实跑结果，也不能据此调整帧预算或宣称 P95 改善。

## 服务、传输和等待

| 编号 | 实际触发条件和动作 | 证据及未覆盖处 |
| --- | --- | --- |
| 58 | [ELK](../../src/platform/elk_runtime.js)默认 30 s 只管离线资源加载，开始布局后清除加载计时。[Graphviz](../../src/platform/graphviz_runtime.js)默认每次请求 20 s，到期重置 Worker 并抛 `TimeoutError`。两者允许正有限毫秒数。 | `browser_elk_runtime`、`elk_worker`、`graphviz-runtime` 分别覆盖加载失败、超时后重试和迟到消息。 |
| 59 | [Provider 客户端](../../src/platform/provider_client.js)默认 15,000 ms，允许 1–300,000 整数毫秒。到期报 `provider.timeout` 并中止客户端请求。向原请求 ID 尝试另发 `design.cancelRequest`，最多再等 1000 ms。 | 新测 1、默认、300,000、越界、取消信号与失败仅记一次。`provider_proxy` 另测慢上传、取消和响应超额。延长客户端等待并不改变代理截止。 |
| 60 | [数据契约](../../src/contracts/data_provider.js)的响应体上限 32 MiB，还要满足 Provider 声明的更小响应额。JSON 最多 100 万值、深 64、每数组 20 万项，单串 65,536、累计 8 Mi 码元。10 万对象用于相应 schema 列表与初始导入对象计数。[初始快照](../../src/application/provider_document_loader.js)最多 256 模块，[懒加载](../../src/application/provider_lazy_loader.js)检查服务能力。 | `data_provider_contract`、`provider_client`、`provider_lazy_loader` 覆盖 DTO、修订号和按需读取。传输字节合规仍可能因结构超限被拒绝。 |
| 61 | 普通输入每文件最多 16 MiB，整批最多 24 MiB，超过返回 `FILE_LIMIT`。内联 `--text` 还会经过命令参数校验。Liberty 单独流式传输。 | [Node 文件读取](../../tools/workbench_files.mjs)、[Python 文件读取](../../tools/workbench_server_files.py)、[C++ 文件读取](../../native/launcher/WorkbenchFiles.h)和三套 Broker 的批量检查一致。`workbench_input_stream` 验证大库专用通道和任务隔离。 |
| 62 | [Node](../../tools/workbench_terminal.mjs)、[Python](../../tools/workbench_client.py)、[C++](../../native/launcher/WorkbenchTransport.h)均在首次命令回包后开始计算默认 90,000 ms 的等待。`--timeout` 为 1–8 位正十进制整数毫秒，最大 99,999,999。异步回执不等待。 | `remote_workbench` 与 [CLI 联调](../../tests/e2e/remote_workbench_clients.mjs)验证原 ID 轮询与 `WAIT_TIMEOUT`。轮询前等待和单次 I/O 可能增加墙钟时间。等待超时后可按原 requestId 查询，任务仍可继续。 |
| 63 | [EDA Python](../../tools/eda/ngb_shell.py)和[Tcl](../../tools/eda/ngb.tcl)启动握手 10 s，超时报 `START_TIMEOUT`，清理本次启动的进程。快速请求默认 5 s，128 KiB 请求、1 MiB 响应。任务等待接受正整数毫秒，默认 60,000，每次轮询取剩余时间与 5000 ms 的较小者。 | Python 快速请求按 socket 超时，Tcl 用 `after` 计时。两者等待超时均报 `WAIT_TIMEOUT`，不代表任务被取消。`ngb_shell_python`、[Python/Tcl 联调](../../tests/e2e/large_shell_clients_e2e.py)已有回执和超时断言。 |
| 64 | [Node](../../tools/workbench_broker.mjs)、[Python](../../tools/workbench_service.py)、[C++](../../native/launcher/WorkbenchBroker.h)均在心跳距今达 45 s 时判离线。已完成任务超过 600 s 后在清理时移除，保留最近 4096 个过期 ID，再查询可能返回 `REQUEST_EXPIRED` 或 `UNKNOWN_REQUEST`。长轮询最多 8 s，空闲挂起默认 16 个。 | 页面、保留任务各 2048，普通任务活跃上限 64，替代操作另计取消预留，C++ 还限制保留键合计 64 MiB。`remote_workbench` 验证 45 s 边界，[资源验收](../../tests/e2e/workbench_resource_acceptance.mjs)有 `QUEUE_FULL` 断言。未逐宿主复跑 600 s 清理。 |
| 65 | [Yosys Python 示例](../../examples/yosys_adapter/yosys_session.py)单命令 30 s、输出 32 MiB，超时或超量关闭持久子进程并报 `PROVIDER_TIMEOUT` 或 `BUDGET_EXCEEDED`。[示例服务](../../examples/yosys_adapter/yosys_provider.py)另保留 16 快照、8 个并发读取、5 万节点、100 万访问。 | [快照测试](../../examples/yosys_adapter/test_snapshot_extension.py)覆盖忙碌和取消。未本轮注入真实 Yosys 卡死、超量输出并重启。 |
| 66 | [C++ 示例服务器](../../examples/yosys_adapter/cpp_plugin/LoopbackHttpServer.cpp)请求读取与每次发送各 5 s，请求体最多 1 MiB，响应最多 32 MiB。读不完整或超时报 HTTP 408，请求过大报 413，响应超额可报 JSON-RPC `BUDGET_EXCEEDED`。提取另限 100 万工作量、位宽 65,536、10 万模块及每模块各 10 万导线和单元。 | 总连接 32，SSE 最多 8，普通 RPC 计算最多 32 − 8 − 1 = 23。取消绕过普通计算配额。已有[并发判据](../../examples/yosys_adapter/cpp_plugin/tests/concurrency_gate.test.mjs)，未在本轮压满实际套接字复测。 |
| 67 | [导航协议](../../src/contracts/workbench_commands.json)对延迟和替代导航累计所有参数 UTF-8 字节，超过 65,536 拒绝 `REQUEST_LIMIT`。尚未交付的延迟导航满 120,000 ms 后检查过期，回执为 `STALE_DOCUMENT`。 | `remote_workbench` 验证恰好到期仅记录一次且旧心跳不能取走意图。[协议测试](../../tests/e2e/remote_workbench_protocol.mjs)覆盖超长参数和过期文档。 |

### 怎样判断哪一层先失败

1. [Node 代理](../../tools/provider_proxy.mjs)与[Python 代理](../../tools/provider_proxy.py)分别限制客户端上传和上游交换，前者配置整数毫秒，后者配置秒。[C++ 代理](../../native/launcher/ProviderProxy.h)用毫秒，普通 RPC 从进入 Route 起共用截止时间。三者默认上限均为 15 s、请求和响应各 32 MiB、并发 8，只能调低时间与大小。流式事件读取另有空闲超时。非法代理策略在 Node 和 Python 报 `provider.invalid-policy`，C++ 构造检查报 `provider.forbidden`。
2. 代理自己超时通常转换为 HTTP 504，客户端报 `provider.timeout`。若客户端先到期，取消请求的 1 s 期限只限制投递等待。代理插槽、服务端协议和上游处理可能令取消无法送达，不能从一个超时回执推断后端已经停止。
3. 示例插件保留的是普通计算未占用的额度。若 32 个连接都已占满，监听层仍可能直接返回 503。浏览器侧的 8 槽代理也可能先返回 `provider.busy`。应分别观察代理、监听、RPC 计算和取消回执，不能从 23 个计算名额推断端到端满载时一定能取消。

本轮没有依据更改这些时间或容量。复核缺口包括真实帧耗时与交互延迟、各宿主慢上传叠加慢响应、满载取消及有意造成的外部进程超时与恢复。若以后调整，须在同一输入和主机上比较错误分类、完整性、取消后恢复和各阶段耗时。
