# 排障与阅读路由

用于从症状定位责任边界、契约和测试。本文是导航，不替代源码、架构或现行验收规则；修复后同步更新受影响的映射，不在这里追加修复流水账。

## 共同入口

1. 先读 [AGENTS.md](../AGENTS.md) 全文。网表、布局、渲染和画布任务另读 [原理图 Skill](skills/netlist-schematic/SKILL.md) 的公共规则（含输入输出、自检与验证矩阵）及适用分层约束。
2. 根据下表阅读拥有行为的架构章节和必要上下游契约；跨层任务合并路由。责任不明先读 [分层原则](ARCHITECTURE.md#分层原则) 与 [静态依赖门禁](ARCHITECTURE.md#模块边界与静态依赖门禁)，再缩小范围。
3. 新功能、缺陷修复、异步用例变更必读 [日志开发与验收](SKILLS_AND_RULES.md#7-错误日志开发与验收要求)。静态依赖不等于完整调用图；动态 actions 还需核对声明和装配。
4. 范围变更、计划实施、历史决策追溯再读 [总计划](PLAN.md) 与对应专题/阶段计划；局部修复不默认通读阶段执行历史。不得以阅读路由省略验收。

## 按责任边界阅读

| 涉及范围 | 架构/设计中必须阅读的相关章节 | 按需扩展 |
| --- | --- | --- |
| Parser、IR、推断、图提取 | [架构](ARCHITECTURE.md) 的 `src/parser/`、`src/netlist/`、`src/infer/` 中受影响部分及 [数据模型核心不变量](ARCHITECTURE.md#数据模型核心不变量) | Skill 的 Parser 与图模型；层次、别名和 Focused 变化同时读对应展示契约 |
| 总线、表达式与算子 | [多比特设计](design/multibit_netlist_design.md) 的连接区间、表达式宽度与工作区契约 | 先对照 `tests/fixtures/multibit/` 的原始输入。导线缺失检查连接区间和显示投影；Bits 细节预算耗尽后的拼接/复制检查 `connection_resolver.js` 的有界紧凑片段及 `multibit_compound_budget.test.js`。嵌套复制负载检查 `graph_signal_connections.js` 的重复来源记录。三阶段工作区漏边/位宽回归检查 `netlist_stage_semantics.test.js`。算子降级检查语法或接口证据，跨模式选区检查 ObjectRef 映射 |
| Timing | [架构](ARCHITECTURE.md) 的 `src/timing/`；[时序格式规范](design/timing_format_spec.md) 的涉及格式 | Skill 的 Timing；显示变化另读 [设计规范](DESIGN_SPEC.md) 的相关交互 |
| Layout、routing、测量 | [架构](ARCHITECTURE.md) 的 `src/layout/`、策略与子模块职责；[AnchorLayered 入口](../src/layout/anchor_layered/README.md) | Skill 的 Layout；[设计规范](DESIGN_SPEC.md) 的画布操作与原理图绘制；[Simple 移除验收](plans/multibit_netlist_implementation.md#p1d1-移除-simple) |
| Render、canvas、UI | [架构](ARCHITECTURE.md) 的 `src/render/`、`src/ui/`；[设计规范](DESIGN_SPEC.md) 的对应交互及可访问性要求 | Skill 的 Render；若改变提交/取消，还读下面工作区边界 |
| 工作区、导航、导入、历史 | [架构](ARCHITECTURE.md) 的 `src/application/` 与 `src/app/`；Skill 的状态/产物隔离 | [设计规范](DESIGN_SPEC.md) 的搜索定位、Compare 或导入相关章节；领域输入/输出契约 |
| 进度、取消、卡顿、任务被取代 | [任务进度与取消](DESIGN_SPEC.md#任务进度与取消)、[工作区活动](#workbench-activity)与[计算 Worker](#workspace-worker) | 结合[导入](#import-lifecycle)、[绘制](#render-generation)、[导出](#golden-export)、[实时数据](#live-provider)或[命令回执](#remote-activity)核对具体拥有者 |
| AIG | [架构](ARCHITECTURE.md) 的 AIG Single、Show Path 或结构分析相关章节；[设计规范](DESIGN_SPEC.md) 的 AIG 图形与工作台 | 研究内容先读 [AIG 冻结](plans/aig_fast_layout_freeze.md)；读取研究不授权恢复研究 |
| 日志、诊断、存储 | [过程日志架构](ARCHITECTURE.md#过程日志与错误诊断)、[日志开发与验收](SKILLS_AND_RULES.md#7-错误日志开发与验收要求) | [日志使用/导出](guide/09-logging-workflows-and-faq.md)；若改恢复时序，还读工作区边界 |
| 开发工具、Agent 规则 | [静态依赖门禁](ARCHITECTURE.md#模块边界与静态依赖门禁)、[文档和技能维护](SKILLS_AND_RULES.md) 第 1–4、6 节 | 修改工具的失败边界仍适用日志要求；修改技能按 `skill-creator`；不扩展运行时依赖 |

## 常见问题

以下是已经核对的定位起点，不表示当前存在这些缺陷，也不保证枚举了全部影响面。表中的源码与测试路径相对仓库根；聚焦命令在仓库根执行。

### 工作台浏览器回归

运行 `npm run test:ux` 串行检查 22 组工作流。使用本机可导入的 Playwright 和 Chromium，也可以指定 `NGB_PLAYWRIGHT_MODULE` 为 Playwright 入口、`NGB_CHROME` 为浏览器可执行文件。命令沿用各脚本的浏览器会话和服务清理。它是开发检查，发布验收仍见[发布门禁](release_acceptance.md)。

AIG 运行 `npm run test:aig` 和 `npm run test:aig-ux`。专项浏览器套件支持 `import`、`paths`、`analysis`、`graphs`、`export` 分组，例如 `npm run test:aig-ux -- paths export`。清单在 `tools/aig_browser_suites.mjs`，沿用下文的独立日志与失败报告。核对命令回执时，设 `NGB_CHROME_BINARY` 为浏览器路径，`NGB_TEST_GROUPS=navigation` 后执行 `npm run test:remote-full`。

| 套件名 | 核对范围 |
| --- | --- |
| `workbench_activity` | 任务取消、保留旧画布 |
| `continuous_search`、`search_net_focus`、`hierarchy_endpoint_search` | 连续搜索、Focused、路径端点和层级覆盖 |
| `inspector_list_failure`、`fanout_hub_inspection` | 列表失败恢复、扇出中继检查及定位 |
| `session_selection`、`compare_sample_import`、`local_import_batch` | 刷新选区、示例 Compare 换侧、本地文件批量导入 |
| `drawer_keyboard` | 抽屉键盘入口、退出、焦点归还 |
| `keyboard_import`、`json_attachment` | 工具栏菜单命中、模态窗口粘贴隔离、附件 Worker 识别、取消与错误详情 |
| `timing_occurrence`、`hierarchy_browsing` | 相似实例时序归属、筛选范围、输入法和键盘连续导航 |
| `compare_body_navigation`、`pin_hierarchy_jump` | 分侧钻取和历史、过期命令、服务器批次、父实例消歧 |
| `golden_roundtrip`、`session_recovery`、`session_compare` | 下载原件回读、恢复身份、保存失败、时序来源及可选续接对比 |
| `status_sources` | 窄屏结果、A/B 来源、键盘复制及特殊字符 |
| `netlist_data_integrity` | 算子配置冲突、持久化、时序身份和多驱动端点 |
| `log_feedback` | 筛选隐藏错误的定位与返回、跨模块解析告警、Copy 快照及 JSONL |

复跑时可指定一个或多个套件，例如 `npm run test:ux -- continuous_search drawer_keyboard`。每次运行输出独立的 `dc_runs/ux-*` 目录。先看 `report.json` 的套件计数、阶段、耗时、退出码和日志路径，再看同名 `.log` 的原始堆栈与服务退出记录。失败另写 `failures.jsonl`。每个脚本独立计为一组，失败不阻止下一组执行。浏览器不可用、未完成、超时或清理失败均使命令返回非零。场景主体默认限时 120000 ms，可用正整数 `NGB_UX_TIMEOUT_MS` 调整。启动和清理有各自的超时。修改执行器时运行 `node --test tests/unit/ux_runner.test.js tests/unit/browser_test_session.test.js`。

### workbench-activity

先确认操作是否仍在执行。默认 180 ms 内结束的任务不显示活动条。打开 `Log`，清除级别和阶段过滤，在详情中按 `activityId` 查找本次操作。任务因取消或被取代结束时，`createBrowserActivity` 在 `runtime` 阶段记录 Debug 事件。检查 `operation`、`phase`、`elapsedMs`、`recovery` 和可用的 `supersededBy`。取消与被取代的代码分别以 `.cancelled` 和 `.superseded` 结尾。

| 症状 | 核对位置 |
| --- | --- |
| 旧活动的进度跳到新操作，或取消影响了别的任务 | `src/application/workbench_activity.js` 按活动 ID 更新与结束。前景和导出各保留一个当前任务，后台任务可并存。检查旧回调是否仍引用自己的句柄，订阅是否已释放 |
| 一次操作刚开始就取消自己 | `src/app/workspace_activity.js` 的 `trackWorkspace` 用 `forSignal` 查找父任务。导入、备用布局和嵌套刷新须转发原信号，只有创建者调用 `finish()`。远程 Cell Config 特别检查 `remote_file_import.js → remote_cell_config.js → library_workspace_refresh.js` |
| 看不到进度或 Esc 无效 | `src/ui/activity_indicator_controller.js` 管理 `#workspaceActivities` 和 `#activityStatus`。实时数据等待通过 `showWhenIdle` 复用空闲浮条，其他后台操作仅在状态栏提示。先关闭正在处理按键的菜单、搜索结果或对话框。工作台优先取消前景，其次取消导出。Compare 按 `left/right` 区分 A/B，双侧或未知总量采用不定进度 |
| 取消后菜单值、历史位置或原图改变 | 检查 `createViewTransition` 发布前的信号、请求身份和候选状态，再查[绘制提交](#render-generation)与[历史恢复](#history-restore)。拖动、缩放与选择继续作用于已提交视图，不应提交待处理的候选 |
| 重收敛或 AIG 结构分析抢占了前景操作 | `src/application/workspace_analysis.js` 对自动分析与面板操作使用后台活动，远程显式运行或请求详情使用前景活动。核对文档、会话与分析范围，区分取消、`reconvergence.run.partial` 预算截断和真实失败 |

```sh
node --test tests/unit/workbench_activity.test.js tests/unit/activity_indicator_controller.test.js tests/unit/view_transition.test.js tests/unit/domain_activity.test.js tests/unit/remote_workspace_ownership.test.js
node --test tests/unit/aig_structure_runtime.test.js
node tests/e2e/workbench_activity_e2e.mjs
```

### workspace-worker

先区分卡在数据准备、布局、Scene 编译还是挂载。检查最新阶段及 `jobId`、`sessionId`、文档版本、模块和侧别。浏览器中 `src/app/workspace_compute_controller.js` 装配计算 Worker。`src/domains/netlist/workspace_compute_runtime.js` 为 Single、Compare 左右侧分别管理 Worker。成功后可复用同一文档的数据，切换来源须核对文档版本与模块库身份。取消或失败后检查旧 Worker 已终止、迟到消息未进入新请求。无 Worker 的同步调用不能用作浏览器响应性的证据。

- 视图只在 Compare 一侧出错时，从 `buildWorkerCompareSide` 核对该侧的模块、层次、引脚、Timing、覆盖和布局策略。双侧替换时两侧计算可独立结束，最终必须同时安装。单侧导航可复用另一侧已提交的图。
- Netlist 当前层或跨层 Show Path 的端点、时序引用或距离异常时，检查 `show_path_lookup.js` 选择的来源和查询范围。小型单模块查询可直接执行。较大查询由 `show_path_worker.js` 按序处理。计算结果跨 Worker 返回后需要恢复 `path.fromStart` 查询能力。Apply、面板取消和活动条使用同一请求。切侧使旧请求失效，计算期间编辑的草稿应在上次查询提交后保留。
- ELK 入口在 `src/platform/elk_runtime.js`。支持 Worker 时每次布局使用独立的 `elk_worker.js`。默认 30 秒的加载超时只约束进入 `layout.elk` 前的启动阶段。检查 `ELK_RUNTIME_LOAD_FAILED`、`ELK_RUNTIME_LOAD_TIMEOUT` 或 `ELK_RUNTIME_EXECUTION_FAILED` 及原始 cause。AnchorLayered 布局失败最多尝试一次 ELK，检查 `layout.provider-failed` 中的 `outcome=fallback` 和 `fallbackProvider`。显式 ELK 失败或中止时结束。Scene 或挂载失败走渲染错误路径。
- Worker 的请求匹配、终止与异常恢复查 `src/foundation/worker_request.js` 和 `worker_error.js`。跨线程异常使用有界快照，核对原 `name`、`message`、`stack`、`cause`、`code` 及可用的行列和诊断。实际操作边界用 `details.error` 记录一次，不能将已取消任务的迟到异常记到当前视图。
- Whole 在 Scene 编译后报 `DedicatedWorkerGlobalScope.postMessage` 的 `DataCloneError` 时，先核对 `workspaceReplyPlan` 估算的边、线段和成员 ID 规模。高扇出分支可能重复携带同一组长 ID。大结果直接分批，小结果整包克隆失败后也走分批。分批发送失败时在 Log 详情和 JSONL 查看 `error.diagnostic` 的 `worker.reply`、`chunkIndex` 和可用的 `initialError`。检查回传顺序、取消后释放及旧画布保留，避免把传输失败当成布局失败。
- Whole 已显示，Debug Adjust 或实时 Timing 出现 `Worker.postMessage` 失败时，查反向的 `worker.request` 与 `chunkIndex`。只有完整接收已布线图后才能开始重投影。取消须释放半包并保留上次提交的视图。
- 有反馈时先按[环路复现与诊断记录](reports/netlist_cycle_review_2026_12.md)区分 Q→D、组合逻辑、纯 assign 环和逐位移位。Bus 单独报冲突时核对 `netlist_bus_projection.js` 对重复扇出的判定。沿 `aliasNormalizer.js`、`graphCone.js`、`cross_hierarchy_path.js` 和 `reconvergence_analysis.js` 分别查别名、逻辑锥、跨层路径和重收敛。检查环外支路和老存档根是否保留。

```sh
node --test tests/unit/workspace_compute_worker.test.js tests/unit/elk_worker.test.js tests/unit/show_path_worker.test.js tests/unit/show_path_reporting.test.js tests/unit/adjusted_canvas.test.js
node --test tests/unit/worker_reply_chunks.test.js tests/unit/netlist_scene_transfer.test.js
node tests/e2e/workspace_response_transfer_e2e.mjs
# 在有足够内存的远端浏览器上单独验证 88 组 64 位寄存器的 Whole 回传
node tests/e2e/workspace_response_transfer_e2e.mjs --large
node tests/e2e/workspace_response_transfer_e2e.mjs --large-adjust
node --test tests/unit/cycle_aliases.test.js tests/unit/cycle_layout.test.js tests/unit/cycle_workspace.test.js
node --test tests/unit/cycle_path_queries.test.js tests/unit/cycle_structure.test.js tests/unit/cycle_navigation.test.js
node tests/e2e/netlist_cycle_e2e.mjs
node --test tests/unit/compare-workspace.test.js tests/unit/compare_view_candidate.test.js tests/unit/legacy_join_placement.test.js
node tests/e2e/browser_elk_runtime_e2e.mjs
node tests/e2e/browser_elk_timeout_e2e.mjs
npm run test:show-path-browser
node tests/e2e/cross_hierarchy_path_e2e.mjs
node tests/e2e/multibit_show_path_e2e.mjs
```

**路径草稿被迟到的命令覆盖**时，先查 `src/application/path_draft_session.js` 的版本、报告身份、活动信号和侧别，再查 `src/app/show_path_lookup.js` 是否中止 Worker。用 `node --test tests/unit/path_draft_session.test.js tests/unit/show_path_reporting.test.js` 检查顺序，用 `npm run test:ux -- compare_body_navigation` 检查真实命令、STA 列表和批次传输。

**计算期间拖动或缩放仍卡顿**时，使用 `node tests/e2e/workspace_transition_performance.mjs` 测量首次从 Focused 切换到 Whole。设置 `NGB_TRANSITION_ROOT` 可对照另一份检出目录。保持浏览器、布局器与样本一致，比较总阻塞时间、最长任务、帧间隔和输入延迟，同时核对旧图上的平移与缩放次数。分别检查 `postMessage`、首次读取回包及独立的结构化克隆测量，不能把等待布局的全部时间当成主线程阻塞。已挂载后的手势另跑 `npm run benchmark:frontend`。

**开发环境可用但离线包失败**时，先跑 `npm run test:architecture`，核对 Worker 入口和经典脚本对本地 ELK 的引用。用 `npm run release:windows` 生成发布包，解压后执行 `node tests/e2e/offline_worker_smoke.mjs <解压目录>`，检查入口文件、脚本响应类型、ELK 许可和外部网络请求。Linux 可用包内 HTTP 服务验证浏览器资源。验证 Windows 启动器时另设 `NGB_RELEASE_EXE` 指向该包的可执行文件。

### live-provider

定位 Shell 和 C++ 协同问题时先按[统一交接说明](design/internal_ngb_handoff.md)区分文件模式、内嵌 Tcl 和独立 owner 管道。参考[Tcl 教程](design/internal_ngb_tcl_tutorial.md)与[T0–T7 验收](plans/internal_ngb_tcl_ai_implementation.md)，用 `tests/e2e/yosys_cpp_tcl_e2e.mjs` 同时核对请求终态、SSE 来源、原生选择及过期保护。

内部工具首次接入请从[开发教程](design/internal_ngb_plugin_tutorial.md)开始。用小宿主把协议、代理和工作台与真实 DB 提取分开验证，再按[内部 AI 实施计划](plans/internal_ngb_plugin_ai_implementation.md)核对宿主 API、发布事务、失败注入与签收证据。

打开或刷新实时设计时，从 `live_provider_input.js` 的导入请求追踪连接、获取设计信息和模块、准备文档、索引与绘制。Focused 或 Show Path 在 `buildLiveWorkspace` 中可分两次进入 Worker，先从完整图解析引用，再由客户端取回追踪结果交给 Worker 投影。两次消息之间也要响应取消。核对来源、已显示版本和可用版本，检查 `provider_client.js` 是否为已发出的请求发送相应的 `design.cancelRequest`。

首次打开 `?provider=1` 且没有会话或启动清单时，`input_controller.js` 跳过内置示例。桌面新会话先检查 `hierarchy-provider` 的 `hierarchy.listening` 和 `hierarchy.directory`。浏览器此时应显示等候数据的导入活动。目录可用后检查 `provider.state` 中的 `hierarchy.index`、`hierarchy.timing` 及 `live_provider_session.js` 持有的 `provider.background` 活动。约 2 秒后后台浮条改为计时，前景操作优先。SSH 无界面和替换会话先核验目录。

手动刷新实时 Timing 使用前景活动。自动刷新可在后台获取数据，展示前由 `live_provider_session.js` 等待前景操作结束并核对当前视图。层次子项请求也在后台运行。快照列表和双侧比较分别查 `compare.snapshot.list` 与 `compare.snapshot.open`，提交前取消时保留原配对。检查 Provider 请求已有的 `provider.request` 记录，区分真实失败、可恢复的缺失映射或时序告警，以及正常取消。日志中不得附加访问令牌或完整设计数据。

```sh
node --test tests/unit/live_provider_input.test.js tests/unit/live_provider_session.test.js tests/unit/provider_workspace.test.js tests/unit/provider_hierarchy.test.js tests/unit/provider_snapshot_view.test.js tests/unit/provider_snapshot_compare.test.js
npm run test:live-provider
npm run test:mapping-compare
```

### remote-activity

[公开目录](plans/remote_workbench_commands.md#3-命令目录)含 185 条命令和 5 个简写，机器可读契约在 `src/contracts/workbench_commands.json`。先用 `pages` 核对目标页，带 `--async` 发起操作后保存原 `requestId`。

1. 用 `job status <ID>` 区分执行阶段。未开始执行的作业可用 `job cancel <ID>`。开始执行后向原页面发 `activity cancel <requestId>`，或点击带 `Remote:` 的活动条上的 `Cancel`。此处请求 ID 来自命令回执，与浏览器内部 `activityId` 分开。
2. 取消命令本身的 `result.cancelled` 表示是否找到并中止可取消的活动。用 `job wait <ID>` 核对原命令的 `status=cancelled`、`error.code=CANCELLED`。再执行 `module list` 检查队列可继续工作。真实浏览器用例还核对原图、Worker 终止、Log 详情及 JSONL。
3. 队列阻塞时检查 `remote_workbench.js` 的 work/cancel 两路轮询和清单的 `interrupt` 标记。`remote_activity.js` 仅在同步启动调用期间设置来源，异步续步必须显式重新进入该请求。等待期间发起的本地操作不属于远程命令。丢失确认时只重发已保存的回执，不能再次执行导入或下载。
4. `STALE_DOCUMENT` 表示目标版本已变化。检查 `remote_context_sync.js` 在提交后约 50 ms 发出的 `context-update`、`page.context` 和原请求版本。对增量写入先核对当前目标，避免盲目重放。连续断连只记一次 `workbench.context`，恢复后重新计数。
5. 冷启动未显示目标时检查 `job.accepted`、配对、首次 work 轮询和最终任务事件。按需 Provider 首屏只读一层目录，直接聚焦检查 `design.traceSubgraph` 的 revision 与 occurrence，概览只查 `includeLeafCells=false`。异常查看 `workbench.intent`、`provider.hydrate` 和 `provider.search`。参见[大图验证](../tools/prepare_1m_benchmarks.md)。
6. 同源双页打开后刷新缓慢时，对照浏览器中 `/api/provider/rpc` 的排队时间和两条 `poll` 的返回时间。每页还持有一条事件流。Live 页的取消轮询最多等待 1 秒，工作轮询仍为 5 秒。用 `yosys_qa_history_pages_e2e.mjs` 验证双页保持在线时的刷新。
7. 远程聚焦遇到 `provider.busy` 时，核对 Log 详情和 JSONL 中同一条警告的 `requestId`、`command` 和 `commandRequestId`。Provider 记录原异常，远程命令通过 `onlyIfUnreported` 按异常身份补充关联。回归见 `process-log-controller.test.js` 和 `yosys_workflow_regressions_e2e.mjs` 的 busy 场景。

```sh
node --test tests/unit/remote_activity.test.js tests/unit/remote_workspace_ownership.test.js tests/unit/remote_workbench_browser.test.js
npm run test:remote-protocol
NGB_TEST_GROUPS=activity npm run test:remote-full
```

### debug-editing

普通页面不显示 Adjust 或远程返回 `DEBUG_REQUIRED` 是预期行为。`app/debug_editing.js` 从页面 URL 的显式 `debug=1` 读取能力，`workbench_controllers.js` 为 UI、Single/Compare 控制器与远程命令注入同一对象；Session/Golden 不能授予编辑能力。恢复旧覆盖、自动 bus Join 放置与共享局部路由不受此门禁影响。拒绝命令的原始异常由 `remote_workbench.js` 按原命令 operation、requestId 和文档/side 记录一次；真实浏览器验收为 `npm run test:debug-editing-browser`，包含 Log 详情和 JSONL 导出。

### layout-policy

signed bounds 的基础契约由 `foundation/world_bounds.js` 拥有，显式矩形优先、旧 extent 仍按零原点解释。`layoutValidator.js` 继续检查逻辑与物理路由，不能以负坐标为由关闭 bounds 校验。`getReframedViewportTransform` 经 `workspace_viewport.js` 接入共享挂载边界，非法 frame 抛出有界诊断，由拥有挂载/恢复生命周期的边界记录原异常；零尺寸容器延迟转换。阶段状态及正式启用条件见[自由画布计划](plans/signed_world_coordinates_and_canvas_plan.md)。

Debug 拖动或远程 `adjust move` 跨原点后其它组件变化，先检查 `nodeOverrides.js` 的共享有限位置入口与 `positionedRouting.js` 的局部失效集合：位置允许四象限及 0/-0，不能恢复 UI clamp 或全图 rebase。紧 `graph.bounds` 来自一次实际几何收集，`width/height` 是跨度；旧 camera 的 `legacyViewportBounds/Translation` 不能作为实际节点平移或路由评分输入。新工作区 `topPadding` 默认为 0，旧档的实际 p 仍平移自动基底；已保存的绝对覆盖不能再加一次 p。

极远位置导致异常或卡住时检查 `layout/spatialIndex.js` 的数字几何和 safe bucket key。±1e6 属于有效回归范围；如 ±1e20 已不能安全递增派生 key，应立即抛 `geometry.spatial-index-invalid`，由原 UI/远程拥有边界保留 `details.error`、stack/cause 和工作区上下文并记录一次。不能只捕获错误消息、静默忽略或新增任意坐标 cap；宽范围查询必须保留 occupied-bucket fallback。自动 Join 仍使用碰撞/权威路由校验与 64-edge 预算，候选被正常拒绝不记 error。

内容 bounds 或后端改变时跳动先核对 canonical transform 与 viewportFrame 是否同次读取/提交，不能复制 Compare raw transform。两侧联动使用相同 CSS 平移量、相同倍率比例和归一化指针锚点；到缩放边界时取两侧共同 factor。`viewport_zoom.js` 允许超出手动范围的有效 camera 连续向范围内缩放，不能把 reframe 后的小 raw scale 强行拉回 0.25。LOD 使用实际 CSS 倍率。

旧档挂载后拖动独立组件却改变另一组件的 Join，检查保留自动图的 `legacyJoinPlacement` 标记是否随 Artifact snapshot 复制，以及 `applyWorkspaceOverrides` 在未显式给 flag 时是否继承它。只按挂载后已变有效的 frame 重新判断，或仅用 WeakSet 记原对象 identity，都会丢失同一自动基底的兼容策略。fresh 自动图必须按本次 false 请求清掉 provider 夹带标记；不能添加 Session 字段或钳制用户负覆盖。回归见 `tests/unit/legacy_join_lifetime.test.js`。

旧档有 camera、缺 frame 与坏 frame 必须区分：前者重建旧参考，后者记录 `viewport.frame-invalid` warning 并只 Fit camera。挂载前 pending Fit 的新档同时省略 camera/frame，恢复时直接 Fit；内存历史保留 null 意图，不能误走 legacy。普通手势回到 identity 不等于显式 Fit。Session operation 为 `session.restore`，历史为 `history.restore`，细节保留原始 `details.error`。浏览器稳定入口为 `npm run test:signed-coordinates-browser`；可用 `NGB_SIGNED_SECTIONS=gate,session npm run test:signed-coordinates-browser` 选择同尺寸/异尺寸恢复、坏档、Log 详情及下载 JSONL 场景，完整阶段矩阵见上述计划。

```sh
node --test tests/unit/signed_world_bounds.test.js tests/unit/viewport_reframe.test.js tests/unit/layout-workspace.test.js
node --test tests/unit/signed_position_overrides.test.js tests/unit/spatial_index_precision.test.js tests/unit/positioned-routing.test.js tests/unit/multibit_bus_adapter_workspace.test.js
```

Netlist 现行策略只保留 `spacing.cellSpacing`、`cellPinPitch`、`margin` 与 `topPadding`。旧 Session/Golden 可以继续读取；`layoutPolicy.js` 和 Netlist 会话导入桥忽略退役的 14 项 spacing、11 项 features、8 项 layering 及 `wireLanePitch`，新 Session 不再写出这些无效配置。不要把此白名单或旧 padding 迁移施加到公共 ViewSession、通用 codec 或 AIG，也不要据此删除共享测量、Focused 顺序组、自动 Join 放置或局部路由。

旧档顶部偏移恢复错误先查 `normalizeLegacyNetlistLayoutPolicy`：Session v1/v2、Golden v1～v5 缺 policy/缺 padding 或非法非有限值必须补旧 160，显式 0/160/800 依旧 Number 及范围规则处理，不能继承上一个文档的 p。新文件明确写实际 p，普通/诊断 Golden 都不增加 camera。旧档后新网表仍带留白时，查 `netlist_workspace_policy.js` 与 `loadDesign` 的显式 archiveRestore/实际 canAppend：普通替换仅 reset p0，moduleName-only 启动提示仍是普通替换，实际追加/Compare merge、模块/Focused/Compare/Reset 保 p。提交前取消或解析/模块校验失败保留旧策略；取消不记 error，失败沿导入拥有边界保留原异常。

开发比较工具 `tools/compare_eq012_layouts.mjs` 保留有效的 `--cell-spacing`；`--fanout-x`、`--recursive-tree-max-shift`、`--carrier-min-fanout`、`--balanced-placement`、`--minimal-span`、`--long-edge-dummies`、`--physical-carriers`、`--routing-driven-spacing`、`--recursive-tree` 已退役，调用应明确失败，避免生成看似使用了这些参数的实验报告。远程 spacing 仅接受 `--cell`；`workbench_commands.json` 的命令选项与全局 arity 均不再声明 `wire`。历史计划和冻结报告中的旧参数只用于追溯。

比较工具失败以非零退出码和有界 JSON 诊断返回，保留原始异常及 cause；`operation=layout.compare-eq012`，退役参数为 `code=layout.retired-policy-option`，参数校验先于 fixture 读取和布局。显式 Netlist 策略命令仍拒绝非法对象；旧档中已退役字段的忽略属于正常兼容，不记错误。

```sh
node --test tests/unit/layout-policy.test.js tests/unit/layout-golden-import.test.js tests/unit/view_state_migration.test.js tests/unit/session-codec.test.js tests/unit/compare_layout_options.test.js tests/unit/remote_workbench.test.js
node --test tests/unit/signed_coordinates_compat.test.js tests/unit/multi-source-import.test.js tests/unit/startup-input-lifecycle.test.js tests/unit/workspace-cache-dependencies.test.js
```

### partial-output

Whole 显示的输出位数与声明不同，先核对 `src/netlist/graph.js` 在别名折叠前采集的 `partialOutputLoads`，再看 `src/domains/netlist/partial_output_projection.js` 的 `hiddenOutputBits` 和端口 `outputCoverage`。对照完整图的 `net-unresolved-driver`、未截断的实际端点及 `netlist.connections-partial`。搜索隐藏位应打开 Focused，Show Path 在缺驱动处停止。旧 Golden 的端口尺寸在 `compatibleGoldenSizes` 核对，坐标与尺寸分开恢复。

Join 绕线先比较 provider 初排与自动靠近后的同一拓扑。看 `terminal_translations.js` 的端段复用条件、`positionedRouting.js` 的失效边预算及 `routeScoring.js` 的物理交叉和额外线长。用 `node --test tests/unit/partial_output_*.test.js` 复查三种接法、未精简的 Join 对照和导航，浏览器入口为 `node tests/e2e/partial_output_e2e.mjs`。详见[专项修复计划](plans/partial_output_and_join_routing_2026_12.md)。

### golden-export

普通 `Save Golden` 不包含 `edges`、`diff`、`quality` 或 `svgSnapshot` 是预期行为；恢复依靠身份、节点几何、覆盖、布局策略与视图设置，连线按当前源图重新计算。`domains/netlist/layout_golden.js` 保持 v1～v5 加载兼容，旧诊断字段不参与恢复。旧投影几何迁移和 `golden_geometry.js` 的合法自动布局回退仍属于正式恢复路径；旧档 padding 缺省补 160，显式 p 与绝对坐标继续有效，普通/诊断新档写出实际 p，包括 0。

在显式 `?debug=1` 页面通过 `File → Save Golden diagnostics` 或远程 `golden save <输出> --diagnostics` 才导出完整证据，无需开启 Adjust。质量只计算基底和当前图各一次并保存在 `diff.quality`，不再重复顶层 `quality`，也不再生成依赖旧 `node.level` 的 `sameLevelOrderChanges`。普通保存不为状态提示执行完整比较或生成 SVG；独立 `Export SVG` 继续可用。

导出被取消、下载空文件或内容与启动时视图不符时，检查 `src/application/export_tasks.js` 的 `runExportTask`。SVG 按边和节点分批序列化。Netlist 从已提交的 Scene 取得几何，AIG 按当前工作区和选区准备 Scene。Golden 由 `golden_export_runtime.js` 投递给 Worker，诊断版额外检查 SVG 快照和 `quality` 阶段。SVG、Golden 和[过程日志](#process-log)共用独立的导出通道，导航不会取代导出。再次导出会中止旧任务，只有当前任务可触发下载或返回捕获结果。

Netlist UI 导出失败在 `app/golden_controller.js` 记录 `export-golden` / `golden.export-failed` 或 `export-svg` / `svg.export-failed`。AIG SVG 检查 `aig.svg.export`。未授权的诊断请求保留 `DEBUG_REQUIRED`。远程捕获失败由 `remote_workbench.js` 按原命令、请求 ID 和工作区上下文记录一次。验收核对普通与诊断文件恢复一致、旧完整存档、默认页面拒绝、取消后无下载，以及 Log 详情和 JSONL 中的原始异常。

```sh
node --test tests/unit/golden_diagnostics.test.js tests/unit/golden_export_controller.test.js tests/unit/remote_golden_commands.test.js tests/unit/layout-golden-import.test.js tests/unit/config_export_logging.test.js tests/unit/remote_navigation_commands.test.js
node --test tests/unit/export_tasks.test.js
node tests/e2e/export_activity_e2e.mjs
```

### focused-order-groups

Focused fanin 分支顺序异常先检查 `legacy_measurement.js` 生成的 `orderGroups` 和 `layout/layered/focusedTreeBlocks.js` 的成员归属；共享节点应同时记录所有分支 owner，不复制节点或改写坐标。当前坐标由 AnchorLayered/ELK 分配，旧 balanced、membership-block 和 recursive tree placement 已删除。共享几何、局部路由、旧存档覆盖恢复及 `topPadding` 不属于这次删除范围。

分支碎片、父子中心误差、层次与受控 sink 间距统计已迁至 `tools/layout_diagnostics/`，从开发比较工具 `compare_eq012_layouts.mjs` 查看。统计只读取完成的布局，不参与排序或几何修复；无 Focused cell 或空图返回正常空统计。工具异常继续由 `layout.compare-eq012` 边界记录原始异常并返回非零退出码。

```sh
node --test tests/unit/focused-tree-blocks.test.js tests/unit/anchor_layered_focused.test.js tests/unit/branch-placement-metrics.test.js tests/unit/focused_tree_metrics.test.js
```

### compare-search

症状：Compare 搜索命中错误侧、改变配对后仍激活旧结果。`createWorkbenchSearchScope` 拥有已 Apply 的配对作用域/版本；`createCompareSearchNavigation.handle` 核对对象身份和请求，新候选成功后经 `createCompareSearchCandidate.commit` 与 Compare session bridge 提交 roots。选区/视口最终走注入的 `select`，不要改隐藏的 Single 状态。

契约：工作区边界，以及 [设计规范](DESIGN_SPEC.md) 的“搜索定位”“Compare 作用域”。失败由导航边界记录 `operation=search.compare.navigate`、`code=search.compare.failed`，带 side/request/document；已挂载后的展示异常归渲染边界。正常无匹配、取消和过期结果不记 error。

Focused 搜索的新图已显示但 Back 无法移除新 root，先核对 canonical roots、history entry 与已挂载 graph 是否一致。候选安装会先提交新的 camera/frame；纯相机或 ResizeObserver 重投影不应使导航过期。导航有效性比较实质 query、depth、focus、path、selection 与不可变 overrides/policy 身份，不能用 raw viewport/revision，也不能把 Map 当普通 JSON 签名。`prepareWorkspaceCandidate.install` 在改动 DOM/camera 前检查 `pathCurrent`，接受后在同一同步提交中发布对应 query；`commitPath` 不能再次静默跳过。门前真正过期正常取消且保留旧图，不记 error。

```sh
node --test tests/unit/compare_search_boundaries.test.js tests/unit/compare_search_navigation.test.js tests/unit/compare_search_viewport_commit.test.js tests/unit/search/search_partitions.test.js
```

### import-lifecycle

快速导入导致旧文件覆盖新工作区时，从 `createImportRequests.begin` 检查旧信号是否已中止。`createQuickInputController` 在读取、分类和加载后检查当前性，`bindWorkbenchInput` 把同一请求交给领域导入。浏览器中 `domains/netlist/parse_runtime.js` 处理 Verilog 解析、合并、索引、Timing 和 Golden 解析，`domains/aig/parse_runtime.js` 处理 AIG 及 Level。核对 Worker 回包中的文档身份、修订号和索引，以及采纳快照期间的中止检查。

浏览器的 `loadDesign` 通过 `import_candidate.js` 准备候选。新文档、模块与视图应在画布准备好后共同提交。Timing 查 `timing_input_controller.js`，Golden 查 `golden_controller.js`。提交前取消或失败保留旧文档和原画布。多文件批次按项提交，核对已成功和未提交项。不要在解析成功时提前清空画布或持久化候选状态。

AIG 切换到 Netlist 时，`domain_view_commands.js` 在原 `onDesignParsed` 回调之后再次检查同一 signal（含 quick-input 的 request.signal），再离开当前领域。回调中取消保留原 AIG 与后台 Netlist 文档/策略，不记 error；回调抛错沿原导入边界记录一次原异常，正常导入才继续切域。`signed_coordinates_compat.test.js` 覆盖直接导入、文本导入与 Log/JSONL。

`initializeApplication` 的常规启动、manifest loader 与失败后的内置示例回退共享同一 request.signal。回退进行中的取消或过期在启动拥有边界正常结束，不把 AbortError 变成额外 startup error 或未处理的拒绝；非取消回退失败仍保留原异常传播。`startup-input-lifecycle.test.js` 通过真实渲染控制器验证信号传递、取消后迟到结果不提交，以及各失败拥有边界的日志。

刷新后 AIG 意外变成内置示例时，检查 `aig_source_actions.js` 和 `startup_parameters.js`。单独的 `debug` 参数不阻止 AIG 恢复，显式启动清单或 Provider 等其他查询参数仍优先。恢复过程不能从存档获得 Debug 能力。

契约：工作区边界、[架构 AIG 接入](ARCHITECTURE.md) 的导入请求说明，以及 [设计规范](DESIGN_SPEC.md) 的导入/取消约定。请求管理器自身不记日志；quick-input 边界用 `import-file`/`import-batch` 等 operation，code 优先保留异常 code，否则为 `operation + ".failed"`；Netlist 加载可见 `import.netlist`/`netlist.load-failed`。失败和取消行为按所属领域核对。

```sh
node --test tests/unit/import-requests.test.js tests/unit/quick-input-controller.test.js tests/unit/parse_worker.test.js tests/unit/import_transition.test.js tests/unit/startup-controller.test.js
node tests/e2e/paste_cancellation_e2e.mjs
node tests/e2e/aig-import-batch-e2e.mjs
node tests/e2e/local_import_batch_e2e.mjs
```

### liberty-stream

引脚、方向或函数丢失时，先查 `createLibertyStatements` 的属性保留、括号深度和换行判断，再分别检查直接词法器和流式提取器。运行 `npm run test:liberty` 覆盖两条入口、分块、导入失败和目录盘点。

离线批量检查可用 `node tools/check_liberty_compatibility.mjs cells.lib corner.lib.gz`。可加 `--inventory-root=/home/wzh/open_source` 复查 [库清单](research/cell_library_inventory_sources.json) 中的 `libraries` 集合、文件与内容哈希、已有接口哈希和单元计数。JSON 的 `compared` 表示同时比较了直接解析和提取后的模型，忽略文件名和源位置。解压后超过 64 MiB 的库只验证流式路径。单个文件失败会记录阶段与原始异常，继续检查其余文件，最终退出码非零。

大库读取或取消异常时，先查 `readLibertySource` 的分块读取、解压和接口提取，再核对 `remote_input_source.js` 中每个块的请求 ID、偏移和长度。扫描阶段取消保留旧库。库已装载后，`liberty_controller.js` 将原信号交给 `library_workspace_refresh.js` 刷新画布，刷新失败需与读取失败区分。浏览器回归运行 `npm run test:liberty-stream-browser`。

### rtl-always

解析 Worker 返回的过程块不完整时，从 `parseAlwaysBlock` 核对词法位置、语句范围和错误恢复。语法完整但图形缺失时，检查 `lowerAlwaysBlocks` 的驱动、语义分析、预算与诊断，再核对 `createCellRecognitionReporter` 的记录。解析器保留结构，派生单元和连接在网表层生成。聚焦用例见下方人工映射。

### render-generation

切换模块后旧计算或绘制批次仍提交时，先查 `createJobCoordinator` 的文档和会话版本，再查 `createWorkspaceExecution` 的任务与提交检查。`createRenderGeneration` 只守卫绘制代际，不能替代计算身份校验。Single 与 Compare 经 `createWorkspacePresentation` 和 `prepareWorkspaceCandidate` 准备候选挂载。检查脱离当前文档的 SVG 批次、Canvas 宿主和中止信号，确认某侧失败能及时停止另一侧，安装失败能还原旧节点与监听器。切换 Renderer 时另查 `renderer_preference.js` 是否在安装成功后才接受新偏好。

契约：工作区与 Render 边界、Skill 的状态/产物隔离及渐进渲染。挂载失败由 `reportWorkspaceRenderFailure` 记录 `render.mount`/`render.mount-failed`；provider 失败为 `layout.provider`/`layout.provider-failed`。取消和旧任务回调不挂到新画布，不能为诊断改变降级策略。

冷 Scene 性能检查须分别统计完整 paint bounds、Display、索引与实际 SVG，使用全新 Scene，不能以缓存产物代替首次构建。物理导线编译保持原生 flatMap/map 的稀疏数组、回调顺序和异常传播语义，公开 SVG/Display/snapshot 仍为普通数据记录。相关回归包含 signed 几何、标签/junction、文字度量和回调异常，不能为减少分配跳过完整呈现度量或把坏 segments 变成成功空图；本轮收尾不引入记录类或索引算法优化。

挂载后 `MutationObserver → capture → snapshot` 重复读取容器矩形时，检查 `workspace_presentation.js` 的已提交参考与 `canvas_resize_controller.js` 的 childList 捕获。只有 DOM、Host identity 与 canonical frame 值均匹配才复用尺寸；不要比较 SVG Float32 viewBox 来判断参考有效。首次、legacy/pending Fit、零尺寸或不匹配挂载保留测量，真实 ResizeObserver 与显式 refresh 继续测量。该元数据仅随挂载存活并参与事务回滚，不新增存档字段。读取失败由 `workbench_viewport_bridge.js` 以 `viewport.resize.capture` / `viewport.capture-failed` 保留原异常；去重限于同一 mount、文档版本、view/side/session 的连续失败，成功读取后重新开始，不能吞掉其它文档或侧的诊断。

退出 Compare 后替换设计出现 `View unitId is required`，检查 `workbench_view_context.js` 的 `readWorkbenchViewportData`：隐藏旧挂载仍有观察器与 DOM，必须先判断活动视图，再延迟读取 canonical Session。非活动挂载不创建或替换会话，也不记 capture error；保留三挂载观察及 AIG 自有投影优先级，不能放宽 unitId 校验或吞掉真实活动视图异常。回归见 `workspace_mount_capture.test.js` 与完整跨层路径浏览器用例。

```sh
node --test tests/unit/render-generation.test.js tests/unit/workbench-lifecycle.test.js
node --test tests/unit/workspace_candidate_render.test.js tests/unit/workspace_canvas_backend.test.js tests/unit/renderer_preference.test.js tests/unit/compare_view_candidate.test.js
node --test tests/unit/wire_scene_compilation.test.js tests/unit/netlist_caption_metrics.test.js
node --test tests/unit/workspace_mount_capture.test.js tests/unit/canvas-resize-controller.test.js tests/unit/workbench-viewport-bridge.test.js tests/unit/workspace_viewport_commit.test.js tests/unit/workspace_svg_transaction.test.js
```

### history-restore

恢复触发重复历史、重复保存或使用旧产物时，检查 `createHistoryController` 的恢复代际、事务和 `viewHistory`。`history_view_candidate.js` 比较目标状态与当前计算，`createStateCommandsController` 经 Single/Compare session bridge 写入正式状态。`bindViewHistoryCallbacks` 将异步成功绑定到原事务。取消不移动历史位置，`createSessionPersistenceController.persistSession` 只保存，不能隐式记录历史。

契约：工作区边界的命令 effects、兼容入口、不可变快照和事务化历史。恢复失败为 `history.restore`，code 有 `history.module-unavailable`、`history.restore-failed`、`history.render-failed`；保存失败由持久化边界记录 `save-session`/`session.save-failed`。恢复中的状态写入与普通命令路径分别核对。

```sh
node --test tests/unit/history_commit_migration.test.js tests/unit/navigation_candidates.test.js tests/unit/view-history-transaction.test.js
```

### bus-signal-identity

用 [A](../tests/fixtures/multibit/identity_a.v) 从加法器沿 Split 到 Join 复现。先查完整图，再查投影和 Inspector，最后检查复制与定位。

1. 位号或补位错误时查 `netlist/connection_resolver.js` 的赋值对齐和 `signalConnections` 的区间证据。B 的低四位在 8 位源上对应位置 4–7。C 的无关声明不应受损坏别名影响。按所选范围检查 `analysis/folded_attribute_coverage.js` 和日志中的 `netlist.inspector.attributes`。
2. 声明存在但仍见 `Display segment` 时，对照 `domains/netlist/bus_terminal_ranges.js`、`bus_signal_identity.js` 和 `app/netlist_object_inspection.js`。A 应依次复制 `sum[7:0]`、`y[7:4]`、`y[7:0]`。别将下游切片、匿名拼接或接点键作上游声明。查询失败时核对 `netlist.bus-trunk-mapping-unavailable` 与保留的显示端点。
3. 复制后高亮错误时查 `domains/netlist/signal_edge_lookup.js`、`graph_object_refs.js` 以及 `app/view_navigation_import.js`。查 A 的低半段只能带出对应分支和相邻主干。换侧、换图或切到 Bits 后，复核物理成员、当前实例和回执。远程过期应拒绝，不能放宽物理网校验。

运行 `node --test tests/unit/bus_*.test.js tests/unit/inspector_graph_index.test.js`、`npm run test:bus-identity-browser` 和 `npm run test:multibit-browser`。更多对照见[分阶段记录](plans/bus_signal_identity_and_attributes_refactor_2026_12.md)。

### fanout-inspection

父层链接、位序或同名对象定位异常时，检查 `inspector_parent_bindings.js`、`inspector_connection_scope.js`、`compare_pin_hierarchy.js` 和 `inspection_targets.js`。按文档版本、侧别、根模块和实例路径核对来源与目标。运行 `inspector_parent_connections.test.js`、`inspector_connection_scope.test.js` 和 `tests/e2e/inspector_parent_connections_e2e.mjs`。映射失败查 `netlist.inspector.parent`，Compare 跳转失败查 `navigation.hierarchy.connection` 的任务与原异常。

引脚、范围或对端重复时，对照 `inspector_connection_evidence.js` 的槽位证据和 `inspector_pin_groups.js` 的分组，检查原始 pin、位序、别名和实例路径。同栏明细、焦点和刷新问题查 `inspection_windows.js`、`inspection_model.js` 及 `inspector_tabs_controller.js`。运行 `inspector_pin_groups.test.js`、`inspection_lists.test.js`、`tests/e2e/inspector_connection_pages_e2e.mjs` 和 `tests/e2e/inspector_list_failure_e2e.mjs`。本地失败查 `netlist.inspector.list` 的页签、列表、对象和原异常，远程翻页由命令边界记录。

长列表错位先查 `list_window.js`、`list_surface.js` 和 `continuous_list.js` 的行键、固定区、实际行高及失焦时机。运行 `tests/e2e/continuous_list_trace.mjs` 比较操作目标，`continuous_list_stability.mjs` 验证尺寸、命中和释放。`ui page` 失败查 `list_registry.js` 的可见性、父项和逻辑页，检查 `remote_panel_commands.test.js`。AIG 分区恢复查 `aig_list_views.js`，用 `aig-interactions-e2e.mjs` 和 `aig_ci_input_e2e.mjs` 核对源码、映射和复制。

搜索或 Path 漏项查 `query_stream.js` 和 `show_path_search.js` 的作用域、已加载量、游标进展及取消。对照 `continuous_search.test.js`、`tests/e2e/continuous_search_e2e.mjs`、Provider 的 operation、Log 详情及 JSONL。Mapping Compare 组定位查 `mapping_compare_panel.js`，用 `node tests/e2e/mapping_compare_e2e.mjs --continuous-lists` 验证五类长列表。

点击连接多个 Join 的 FANOUT 节点后 Connections 为空，检查 `graphInspector.js` 的 hub 邻接查询与 `netlist_object_inspection.js` 的 `createNetlistFanoutInspection`：hub 只存在于派生显示图，应从当前侧显示图读取上游驱动和下游 Join，不能在源图中查询 hub ID。连接按方向、引脚与线网分组，复用同栏多目标明细。

同网多个驱动的 hub 误选、Cell spacing 调整后详情清空或历史恢复丢失选区，检查 `fanoutHub.js` 派生的稳定 `ref.localId` 与 occurrence、`graph_object_refs.js` / `compare_objects.js` 的身份查询和 Single bridge 的显示图选区投影。稳定身份按驱动节点及布线组区分，不能用 net 名或会随全图分组顺序变化的布局 ID 代替；旧布局 ID 保持兼容。`lostProjectedSelection` 由 Single/Compare 共用，在 hub 不再存在或 occurrence 改变后清除选区，不能误选复用旧布局 ID 的另一个 hub。

显示查询异常由上述检查边界以 `netlist.inspector.fanout-hub` / `netlist.fanout-hub-connections-unavailable` 记录原异常并回退至源图逻辑端点；同一侧、显示图、hub 的连续失败去重，成功查询后解除去重。浏览器回归验证 Single/Compare 的 SVG/Canvas 点击、滚动、Join 定位，以及 Log 详情和 JSONL 导出。

```sh
node --test tests/unit/fanout_hub_inspection.test.js tests/unit/graph-inspector.test.js tests/unit/inspector-panel.test.js
node tests/e2e/fanout_hub_inspection_e2e.mjs
```

### process-log

详情和 JSONL 不一致或异常重复时，核对操作边界传入的 `details.error`、`createProcessLog` 与 `sanitizeLogDetails` 的有界快照，以及 `createProcessLogController` 对同一异常对象的去重。浏览器下载经 `exportProcessLog` 和 `jsonLineReader` 按导出开始时的筛选结果分批序列化。导出期间新增日志、改变过滤条件或清空列表不应改变该次快照。

在 `Log` 展开实际故障的详情，再导出同一筛选条件下的 JSONL，按 `sequence` 对照异常、任务、来源与阶段。UI 复制失败使用 `copy-log`，导出失败为 `export-log` / `export.log-failed`。远程命令另查请求 ID 与回执。日志写入失败不能遮蔽原始异常。参阅[过程日志架构](ARCHITECTURE.md#过程日志与错误诊断)、[日志开发与验收](SKILLS_AND_RULES.md#7-错误日志开发与验收要求)及[导出说明](guide/09-logging-workflows-and-faq.md)。

```sh
node --test tests/unit/process-log.test.js tests/unit/process-log-controller.test.js
npm run test:process-log
```

## 人工核对的源码与测试映射

本表是 CLI 消费的唯一人工映射。证据为人工核对，非完整调用关系；修改路径/符号时同步维护。每条 tests 是起始验证集合，不替代条件门禁。

<!-- context-routes:start -->
| route | file | symbol | tests |
| --- | --- | --- | --- |
| workbench-activity | `src/application/workbench_activity.js` | `createWorkbenchActivity` | `tests/unit/workbench_activity.test.js`, `tests/unit/remote_activity.test.js` |
| workbench-activity | `src/ui/activity_indicator_controller.js` | `createActivityIndicatorController` | `tests/unit/activity_indicator_controller.test.js` |
| workbench-activity | `src/app/workspace_activity.js` | `trackWorkspace` | `tests/unit/workbench_activity.test.js`, `tests/unit/remote_workspace_ownership.test.js` |
| workbench-activity | `src/application/view_transition.js` | `createViewTransition` | `tests/unit/view_transition.test.js`, `tests/unit/navigation_candidates.test.js` |
| workbench-activity | `src/application/workspace_analysis.js` | `createWorkspaceAnalysis` | `tests/unit/aig_structure_runtime.test.js` |
| workspace-worker | `src/domains/netlist/workspace_compute_runtime.js` | `createWorkspaceComputeRuntime` | `tests/unit/workspace_compute_worker.test.js` |
| workspace-worker | `src/domains/netlist/workspace_compute_worker.js` | `installWorkspaceComputeWorker` | `tests/unit/workspace_compute_worker.test.js` |
| workspace-worker | `src/foundation/worker_request.js` | `requestWorker` | `tests/unit/parse_worker.test.js`, `tests/unit/elk_worker.test.js`, `tests/unit/workspace_compute_worker.test.js`, `tests/unit/worker_reply_chunks.test.js` |
| workspace-worker | `src/foundation/worker_reply_chunks.js` | `workerMessageChunks` | `tests/unit/worker_reply_chunks.test.js`, `tests/unit/workspace_compute_worker.test.js` |
| workspace-worker | `src/foundation/worker_error.js` | `restoreWorkerError` | `tests/unit/parse_worker.test.js`, `tests/unit/elk_worker.test.js` |
| workspace-worker | `src/app/compareWorkspace.js` | `buildWorkerCompareSide` | `tests/unit/compare-workspace.test.js`, `tests/unit/compare_view_candidate.test.js`, `tests/unit/legacy_join_placement.test.js` |
| workspace-worker | `src/ui/show_path_controller.js` | `bindShowPath` | `tests/unit/show_path_reporting.test.js` |
| workspace-worker | `src/app/show_path_lookup.js` | `createPathLookupRuntime` | `tests/unit/show_path_worker.test.js`, `tests/unit/show_path_reporting.test.js` |
| workspace-worker | `src/platform/elk_runtime.js` | `createBrowserElkFactory` | `tests/unit/elk_worker.test.js`, `tests/unit/browser_elk_runtime.test.js` |
| live-provider | `src/app/live_provider_input.js` | `createLiveProviderInput` | `tests/unit/live_provider_input.test.js`, `tests/unit/live_provider_session.test.js` |
| live-provider | `src/app/provider_workspace_query.js` | `buildLiveWorkspace` | `tests/unit/provider_workspace.test.js` |
| live-provider | `src/application/provider_hierarchy.js` | `createProviderHierarchy` | `tests/unit/provider_hierarchy.test.js` |
| live-provider | `src/application/live_provider_session.js` | `createLiveProviderSession` | `tests/unit/live_provider_session.test.js` |
| live-provider | `src/application/provider_snapshot_compare.js` | `createProviderSnapshotCompare` | `tests/unit/provider_snapshot_compare.test.js`, `tests/unit/provider_snapshot_view.test.js` |
| remote-activity | `src/app/remote_activity.js` | `createRemoteActivity` | `tests/unit/remote_activity.test.js`, `tests/unit/remote_workspace_ownership.test.js` |
| remote-activity | `src/app/remote_workbench.js` | `bindRemoteWorkbench` | `tests/unit/remote_workbench_browser.test.js`, `tests/unit/remote_activity.test.js` |
| remote-activity | `src/app/remote_design_commands.js` | `createRemoteDesignCommands` | `tests/unit/remote_workspace_ownership.test.js` |
| golden-export | `src/application/export_tasks.js` | `runExportTask` | `tests/unit/export_tasks.test.js` |
| golden-export | `src/domains/netlist/golden_export_runtime.js` | `serializeGolden` | `tests/unit/export_tasks.test.js` |
| import-lifecycle | `src/domains/netlist/parse_runtime.js` | `importNetlistSources` | `tests/unit/parse_worker.test.js`, `tests/unit/import_transition.test.js` |
| import-lifecycle | `src/domains/aig/parse_runtime.js` | `importAigDocument` | `tests/unit/parse_worker.test.js` |
| import-lifecycle | `src/app/import_candidate.js` | `prepareDesignCandidate` | `tests/unit/import_transition.test.js` |
| render-generation | `src/app/workspace_candidate_render.js` | `prepareWorkspaceCandidate` | `tests/unit/workspace_candidate_render.test.js`, `tests/unit/workspace_canvas_backend.test.js` |
| render-generation | `src/app/renderer_preference.js` | `createRendererPreference` | `tests/unit/renderer_preference.test.js` |
| process-log | `src/application/log_export.js` | `exportProcessLog` | `tests/unit/process-log-controller.test.js` |
| debug-editing | `src/app/debug_editing.js` | `createDebugEditing` | `tests/unit/debug_editing.test.js`, `tests/unit/debug_editing_cancellation.test.js`, `tests/unit/remote_navigation_commands.test.js` |
| golden-export | `src/domains/netlist/layout_golden.js` | `createLayoutGolden` | `tests/unit/golden_diagnostics.test.js`, `tests/unit/layout-golden-import.test.js` |
| golden-export | `src/app/golden_controller.js` | `createGoldenController` | `tests/unit/golden_export_controller.test.js`, `tests/unit/config_export_logging.test.js`, `tests/unit/workbench-lifecycle.test.js` |
| golden-export | `src/app/remote_layout_commands.js` | `createLayoutCommands` | `tests/unit/remote_golden_commands.test.js`, `tests/unit/remote_workbench.test.js` |
| compare-search | `src/app/workbench_search_scope.js` | `createWorkbenchSearchScope` | `tests/unit/compare_search_boundaries.test.js`, `tests/unit/compare_search_navigation.test.js`, `tests/unit/search/search_partitions.test.js` |
| compare-search | `src/app/compare_search_navigation.js` | `createCompareSearchNavigation` | `tests/unit/compare_search_boundaries.test.js`, `tests/unit/compare_search_navigation.test.js`, `tests/unit/compare_search_viewport_commit.test.js` |
| import-lifecycle | `src/application/import_requests.js` | `createImportRequests` | `tests/unit/import-requests.test.js`, `tests/unit/quick-input-controller.test.js` |
| import-lifecycle | `src/app/workbench_input_bindings.js` | `bindWorkbenchInput` | `tests/unit/import-requests.test.js`, `tests/unit/quick-input-controller.test.js` |
| liberty-stream | `src/domains/netlist/liberty_source.js` | `readLibertySource` | `tests/unit/liberty_stream_import.test.js`, `tests/unit/liberty_input_lifecycle.test.js` |
| liberty-stream | `src/parser/liberty_statements.js` | `createLibertyStatements` | `tests/unit/liberty_statement_compatibility.test.js`, `tests/unit/liberty_extractor_boundaries.test.js`, `tests/unit/cell_library_inventory.test.js` |
| liberty-stream | `src/app/remote_input_source.js` | `createRemoteInputSource` | `tests/unit/liberty_stream_import.test.js`, `tests/unit/remote_workbench_browser.test.js` |
| import-lifecycle | `src/ui/quick_input_controller.js` | `createQuickInputController` | `tests/unit/import-requests.test.js`, `tests/unit/quick-input-controller.test.js` |
| render-generation | `src/render/renderGeneration.js` | `createRenderGeneration` | `tests/unit/render-generation.test.js`, `tests/unit/workbench-lifecycle.test.js` |
| render-generation | `src/app/workspace_render_controller.js` | `createWorkspaceRenderController` | `tests/unit/render-generation.test.js`, `tests/unit/workbench-lifecycle.test.js` |
| bus-signal-identity | `src/analysis/folded_attribute_coverage.js` | `foldedAttributeCoverage` | `tests/unit/bus_attribute_isolation.test.js`, `tests/unit/bus_attribute_presentation.test.js` |
| bus-signal-identity | `src/domains/netlist/bus_terminal_ranges.js` | `createResultSpanReader` | `tests/unit/bus_signal_identity.test.js` |
| bus-signal-identity | `src/domains/netlist/bus_signal_identity.js` | `resolveBusSignalIdentity` | `tests/unit/bus_inspector_identity.test.js`, `tests/unit/bus_identity_remote.test.js` |
| bus-signal-identity | `src/domains/netlist/graph_object_refs.js` | `queryGraphSignalEdges` | `tests/unit/bus_identity_navigation.test.js` |
| fanout-inspection | `src/app/netlist_object_inspection.js` | `createNetlistFanoutInspection` | `tests/unit/fanout_hub_inspection.test.js` |
| history-restore | `src/app/history_controller.js` | `createHistoryController` | `tests/unit/history_commit_migration.test.js` |
| history-restore | `src/app/state_commands_controller.js` | `createStateCommandsController` | `tests/unit/history_commit_migration.test.js` |
| process-log | `src/app/processLog.js` | `createProcessLog` | `tests/unit/process-log.test.js`, `tests/unit/process-log-controller.test.js` |
| process-log | `src/ui/process_log_controller.js` | `createProcessLogController` | `tests/unit/process-log.test.js`, `tests/unit/process-log-controller.test.js` |
| rtl-always | `src/parser/always_parser.js` | `parseAlwaysBlock` | `tests/unit/always_parser.test.js` |
| rtl-always | `src/netlist/always_graph.js` | `lowerAlwaysBlocks` | `tests/unit/always_graph.test.js`, `tests/unit/always_workspace.test.js` |
| rtl-always | `src/app/cell_recognition_log.js` | `createCellRecognitionReporter` | `tests/unit/cell_recognition_log.test.js` |
<!-- context-routes:end -->

## 查询与验证

开发期只读查询（离线、无需安装；不会按查询路径加载或执行目标模块，仅静态复用既有日志基础设施）：

```sh
node tools/context_query.mjs --file src/app/compare_search_navigation.js
node tools/context_query.mjs --symbol createCompareSearchNavigation --limit 20
```

输出区分 AST 模块依赖、端口声明、人工映射和候选/未知关系；截断与歧义需继续核对，不能解释为“没有其它依赖”。动态 actions 在 `src/app/workbench_controllers.js` 装配，沿对应 controller 的 `ports.services` 追踪；静态 import 无环不证明用例调用无环。

CLI 返回 JSON，默认每组最多 20 条（`--limit` 为 1–100），长字段明确截断。`partial` 表示歧义、截断或未知端口。失败返回非零退出码及结构化诊断，正常无引用方保持成功。符号查询仅覆盖模块级命名声明。测试候选来自 `tests/unit/` 及其子目录下 `*.test.js` 的直接 AST 引用与上表人工映射。查询、单测执行和发布统计共用[测试发现规则](../tools/unit_test_discovery.mjs)。移动测试时请同步更新上表的完整相对路径和聚焦命令。

调试先跑上述聚焦测试，完成仍遵守 [AGENTS.md 验证要求](../AGENTS.md#verification-and-fixture-policy)：普通代码改动跑 `npm test`，条件触发时跑 determinism/fixtures、`npm run test:mapped-cases`、benchmark 或 Windows release。mapped 命令串行执行原47项严格回归及47设计×三阶段×Bus/Bits的282项完整矩阵；47/47或过滤子集不能替代282/282。三阶段数据按[标准验证配置](release_acceptance.md#三阶段数据一次配置)注册一次，后续对话和隔离检出自动复用，缺失直接失败。查询结果不自动决定可省略哪些测试。

新增文档/规则跑 `npm run test:docs`；开发工具改动跑聚焦测试、`npm test`、架构与文档检查。大规模构建、测试和日志留在 `mfs-remote`，失败摘要、命令、退出码和完整日志路径带回即可；涉及用户工作流的错误验证还需实际检查 Log 详情与 JSONL。
