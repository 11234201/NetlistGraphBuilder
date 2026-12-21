# 百万门级大图动态测试与 Shell–NGB 双向高速协作设计方案与实施计划

> 创建日期：2026-12-12 · 状态：**待实施（正式设计方案与阶段计划）**
>
> 配套基线文档：[项目开发约束](../../AGENTS.md) · [系统架构](../ARCHITECTURE.md) · [错误日志开发与验收规范](../SKILLS_AND_RULES.md#7-错误日志开发与验收要求) · [Live Data Provider Contract v1](../design/live_data_provider_contract_v1.md) · [EDA 平台演进主计划](./eda_platform_hierarchy_and_canvas_plan_2026_12.md) · [Shell 双向联动指南](../guide/11-shell-bidirectional-workflow.md)

---

## 1. 背景与目标

`Netlist Graph Builder`（NGB）现已完成双后端 Canvas 2D 渲染、Pin 级穿墙、`Hierarchy Overview`、`Cross-Hierarchy Path View`、Selection Event Stream 及 Live Data Provider v1 主干能力，但在面向 **10 万～100 万门级（~1M cells）真实芯片设计** 与 **EDA Shell（Tcl/Python）高频双向协作** 时，仍存在两类尚未闭环的核心缺口：

1. **大图动态联动测试缺口**：现有性能测试（[frontend_interaction_performance.mjs](../../tests/e2e/frontend_interaction_performance.mjs)、[workspace_transition_performance.mjs](../../tests/e2e/workspace_transition_performance.mjs)）只测纯前端本地文件，不经过 Shell/Broker/Provider；而现有经过 Shell/Provider 的大图测试（[yosys_qa_scenario_e2e.mjs](../../tests/e2e/yosys_qa_scenario_e2e.mjs)、[yosys_qa_helpers_large_e2e.mjs](../../tests/e2e/yosys_qa_helpers_large_e2e.mjs)）仅停留在 ~2K 门级的功能正确性校验，未覆盖 1M 级规模、未度量 Shell 指令到画布渲染的端到端延迟、未压测连续切换取代（supersede）与长耗时 Pass 并发交互。
2. **双边同步摩擦与“互等”隐患**：当前启动加载、上下文版本同步、命令队列与 Shell 客户端调用路径仍带有较强的“全量预拉取 + 同步串行阻塞”特征，在大图或单线程 EDA 内核场景下容易出现启动撞预算、频繁 `STALE_DOCUMENT`、命令排队等待甚至主线程互锁。

本方案的目标是：
- **选定可复现的 ~1M 门级开源基准用例与离线代理语料体系**，建立客观、可重复的大图动态测试基线；
- **以 EDA 工具开发者视角重构 Shell ↔ NGB 协作流**，实现“冷启动零互等、控制面非阻塞、数据面按需 ROI、读写快照隔离”；
- **给出严格遵守仓库分层与离线门禁的分阶段实施计划（`Phase S0–S4`，工作包 `LS-01`–`LS-11`）与定量验收标准**。

### 1.1 非目标与架构红线

- **不破坏单向数据流**：保持 `parser / provider -> Netlist IR -> analysis -> layout -> DisplayScene -> render -> UI`；启动器/Broker 继续只做控制面调度与有界字节转发，不解析网表 DTO。
- **不恢复已退役能力**：严禁复活 `group-collapse`、`Simple` 布局引擎或 `wireLanePitch`；所有大图场景基于 `Search-first`、`Hierarchy Overview`、`Focused`、`Cross-Hierarchy Path` 与 `Canvas 2D`（`AnchorLayered` 默认）。
- **不把百万门网表提交进 Git 仓库**：开源外部 1M 语料通过 Manifest + SHA-256 指向忽略目录或本地只读池，与 [netlist_stage_policy.mjs](../../tools/netlist_stage_policy.mjs) 同口径管理；离线/CI 环境由确定性内存生成器提供等价规模回归。
- **不引入外部运行时依赖、不突破代码规模预算**：浏览器端继续零打包纯原生 ES Module；严禁抬高 [`src/app/main.js`](../../src/app/main.js)（≤ 420 行）及既有控制器行数上限；所有新代码通过 `npm run test:architecture` 零违规、零循环依赖门禁。
- **安全与日志红线**：所有监听仅限 `127.0.0.1` / `[::1]`，会话与 Provider 令牌绝不出现在命令行、URL 查询串、Process Log 或 JSONL；所有新异步边界按 [SKILLS_AND_RULES.md §7](../SKILLS_AND_RULES.md#7-错误日志开发与验收要求) 记录结构化原异常与脱敏上下文。

---

## 2. 源码级现状审计：双边互等与同步瓶颈根因

经核对当前实现，百万门级场景下的同步摩擦与互等来自以下 5 个具体边界：

| 编号 | 所在边界 | 当前行为 | 1M 规模 / 高频联动下的实际后果 |
| --- | --- | --- | --- |
| **B1** | [`src/application/provider_document_loader.js`](../../src/application/provider_document_loader.js) | 连接/刷新时从 `topModules` 开始**串行 BFS 全量拉取**所有模块的 `design.getModuleGraph(..., includeLeafCells: true)`，硬上限 `256` 模块 / `100,000` 对象 / `1,000,000` 值 / `8M` 字符 | 大型 SoC 启动或刷新直接触发 `initial Provider module/object/value/text budget exceeded`；未超限前也会在首屏落地前耗费数十秒全量序列化与索引构建 |
| **B2** | [`src/app/provider_workspace_query.js`](../../src/app/provider_workspace_query.js) | `prepareProviderTraceRequest` 需先在 Worker 侧持有目标模块的完整 `fullGraph` 解析对象引用，再向 Provider 发起 `design.traceSubgraph` | 即便 Shell 已经拥有精确的 `canonicalId + moduleName + occurrencePath`，仍被迫先拉取整模块全图才能画一个小逻辑锥 |
| **B3** | [`src/app/remote_workbench.js`](../../src/app/remote_workbench.js)、[`tools/workbench_broker.mjs`](../../tools/workbench_broker.mjs) | 浏览器仅在最长 5 秒的 `poll` 或任务 `ack` 时捎带上报 `documentVersion`；正常处理完一个 job 后固定 `await sleep(160)`；`work` 队列串行排队不自动取代旧导航任务 | 视图异步变更后 Broker 持有过期版本，后续变更命令撞 `STALE_DOCUMENT`（现有测试甚至被迫在每条变更命令前先打 `design info` 强刷上下文）；连切视图时新命令需排队等待旧大图布局跑完 |
| **B4** | [`tools/eda/ngb.tcl`](../../tools/eda/ngb.tcl)、[`tools/eda/ngb_shell.py`](../../tools/eda/ngb_shell.py) | 每次 `::ngb::Cmd` 均 `fork/exec` 新 `ngb cmd` 进程并**同步阻塞**至渲染完成；`gui_focus -fanin -fanout` 发 2 条串行命令触发 2 次布局；`gui_show_path` 发 4～6 条往返；浏览器未配对前发命令直接报 `PAGE_NOT_CONNECTED` | Shell 提示符被长时间卡住；单线程 EDA 主线程若同步等 GUI 渲染回执，而 GUI 反向向 Provider 发 RPC 读取 DB，将直接触发**双边死锁**；SSH 远程冷启动时 Shell 与人工点开浏览器之间存在明显等待空窗 |
| **B5** | [`examples/yosys_adapter/yosys_provider.py`](../../examples/yosys_adapter/yosys_provider.py)、[`tools/workbench_events.mjs`](../../tools/workbench_events.mjs) | 真实单线程工具跑 pass 持全局锁，读请求直接返 `PROVIDER_BUSY`；前端无法预先感知 EDA 进入 busy 状态；工作台 SSE 仅覆盖 `selection`、`revision` 两个 topic，缺少 `page`/`job` 状态推送 | 现有大模型测试（[yosys_qa_helpers_large_e2e.mjs](../../tests/e2e/yosys_qa_helpers_large_e2e.mjs)）被迫先跑完所有 pass 再打开浏览器；Shell 想知道异步命令结束或浏览器已上线只能反复轮询 |

---

## 3. 百万门级（~1M）开源基准用例选型与双层语料策略

针对门级原理图工具，单纯看“总门数 ≈ 1M”不够，必须同时检验两种真实芯片形态：**深层次多核 SoC（含大量子模块、参数化多实例与黑盒 SRAM 宏）** 以及 **纯平铺单顶层百万门级网表（无层次遮蔽的极端平铺边界）**。

### 3.1 候选开源 ~1M 用例横向评估

| 候选设计 | 来源项目与协议 | 典型规模与结构特征 | 适配 Yosys / NGB 难度 | 选型结论 |
| --- | --- | --- | --- | --- |
| **`bp_quad`**（BlackParrot Quad-Core RISC-V SoC） | `The-OpenROAD-Project/OpenROAD-flow-scripts`（`flow/designs/nangate45/bp_quad`），**BSD 3-Clause** | 综合后约 **1.2M+ 标准单元实例** + **~220 个硬 SRAM 宏**；具备四核、一致性目录、L2 缓存、NoC 的完整深层次树，原生支持 ORFS `SYNTH_HIERARCHICAL=1` 保留模块层次 | **低**（ORFS 原生内置 Yosys 综合配置，可直接产出层次化 `.v` 或接 Live Provider） | **主选层次化 1M 基准** |
| **`netcard`**（ISPD 2013 / ICCAD 2015，源自 IWLS 2005） | ISPD 2013 Gate Sizing / ICCAD 2015 竞赛公开数据集（学术/研究公开基准） | **~959K–984K 标准单元**（~861K 组合门 + ~98K 触发器，~1,846 I/O；ICCAD 2015 映射版可达 ~1.49M 节点），纯平铺门级 `.v` + `.sdc` | **极低**（已有现成门级结构化 `.v` 网表，无需 RTL 综合前端） | **辅选纯平铺 1M 极限基准** |
| **`megaboom`**（Berkeley Out-of-Order RISC-V） | ORFS / Chipyard（BSD 3-Clause） | ~900K–3M 实例，超大乱序核心、重命名与发射队列极密 | 中（Chisel 生成与综合耗时、内存占用显著高于 `bp_quad`） | 列为可选扩展压测样本 |
| **`OPDB`（OpenPiton Design Benchmark）** | `PrincetonUniversity/OPDB`（核心 BSD 3-Clause） | 纯标准 Verilog，通过 FuseSoC 按 Tile 数自由伸缩（单 Tile 数十万门，多 Tile 轻松过 1M 门） | 中（需 FuseSoC 打包配置） | 列为纯 Verilog 伸缩备选 |
| **`leon3mp`**（ISPD 2012/2013 / ICCAD 2015） | ISPD/ICCAD 竞赛套件（GRLIB） | ~649K（ISPD 2013）至 ~1.24M（ICCAD 2015）节点，逻辑级数深（~59+ 层） | 低 | 列为深度 Show Path 备选样本 |

### 3.2 最终确定的“2 真实外部用例 + 1 离线确定性 1M 代理”语料体系

1. **Tier-A 主选真实层次化用例：`ORFS bp_quad`（~1.2M 实例，层次化）**
   - **上游入口**：`https://github.com/The-OpenROAD-Project/OpenROAD-flow-scripts`（目录 `flow/designs/nangate45/bp_quad`）。
   - **获取与复现方式**（在本地/专用 Linux 构建机执行，产物不入库）：
     ```sh
     # 仅执行到 Yosys 逻辑综合阶段，保留层次结构（SYNTH_HIERARCHICAL=1）产出 ~1.2M 门级 Verilog
     cd OpenROAD-flow-scripts/flow
     make DESIGN_CONFIG=./designs/nangate45/bp_quad/config.mk SYNTH_HIERARCHICAL=1 synth
     # 产物路径：results/nangate45/bp_quad/base/1_synth.v（可按需保留 1_1_yosys.v / 1_synth.sdc）
     ```
   - **核心验证价值**：同时覆盖 > 256 个层次模块、同名子核 4× 参数化多实例、~220 个黑盒 SRAM 宏、多 bit 总线、跨核长路径（`Cross-Hierarchy Path`）、`Hierarchy Overview` 模块框图、以及 Live Provider 的按需模块加载与版本刷新。

2. **Tier-B 辅选真实平铺用例：`ISPD 2013 / ICCAD 2015 netcard`（~959K–1.49M 实例，纯平铺）**
   - **上游入口**：`http://www.ispd.cc/contests/13/ispd2013_contest.html`（ISPD 2013 `netcard` 门级 `.v` 与 `.sdc`，或 ICCAD 2015 对应版本）。
   - **核心验证价值**：专门检验**单模块即 ~1M 门、无层次可退避**的极端情形——验证 NGB 在该情形下绝不尝试前端全量下载/全图布局，必须稳定停留在 `Search-first` + 服务端分页搜索 + 有界局部 `Focused Cone` / `Show Path`，且交互零卡死。

3. **Tier-C 离线 CI 确定性 1M 代理语料：`Procedural 1M Mock Provider`（随仓维护脚本）**
   - **定位**：解决内网离线环境和常规 CI 无法下载外部大文件的问题，在纯内存中按固定随机种子即时按需生成拓扑（不预先分配完整 1M DTO 字符串，只在单次 RPC 请求时动态投影对应层次页 / 模块 / ROI 子图）：
     - **层次轮廓**：`1` 顶层 + `4` Cluster + `16` Tile + `512` 叶子功能模块（总模块定义/实例树远超原 256 限制），总叶子门数 **`1,024,000`**（每子模块 ~2,000 门，另内置 1 个 `10,000` 门热点子模块用于测试 Canvas 2D Whole 切换）；
     - **语义覆盖**：包含 220 个黑盒 SRAM 宏、多 bit `[63:0]` 总线与切片拼接、参数化多实例化、跨 5 层确定性关键路径、转义标识符 `\u_pipe[0]/reg#1 `，以及可编程的 `passHoldMs` / `traceDelayMs` / `revision` 推进。
   - **本地大语料 Manifest 契约**：参照 [netlist_stage_policy.mjs](../../tools/netlist_stage_policy.mjs)，外部 `bp_quad` / `netcard` 路径不硬编码在仓库中，而是通过环境变量 `NGB_LARGE_CORPUS_MANIFEST`（或忽略目录 `dc_runs/benchmarks_1m/manifest.json`）声明 `{ name, kind, path, sha256, topModule, expectedMinCells, hierarchical }`，校验缺失时显式报告配置不足而非静默跳过。

---

## 4. EDA 工具开发者视角的百万门级协作 Flow 设计

在工业级 EDA（如 Synopsys Design Vision / Cadence Genus GUI / Siemens Visualizer）中，Shell 与 Schematic GUI 的高频配合绝不是“每次操作同步传全图、等画完再还命令行”。本方案确立 **4 条协作铁律** 与 **5 阶段标准工作流**。

### 4.1 四条架构铁律（根治双边互等）

1. **控制面非阻塞 + 最新胜出（Fire-and-Forget / Latest-Wins）**
   - Shell 侧导航与高亮命令（`gui_focus`、`gui_open_module`、`gui_show_path`、`gui_highlight`）在交互模式下默认**只等 Broker 受理回执（`accepted`，< 20ms）即返回 Shell 提示符**，绝不阻塞等浏览器布局/渲染完成。
   - 当连续发送新导航命令时，Broker 与前端自动取消（`supersede`）队列中及正在执行中的旧导航任务，不产生积压。
   - **死锁防线（严格无环等待）**：
     ```text
     EDA 主线程 ──(非阻塞投递)──► Broker ──(长轮询/推送)──► Browser 主线程 ──► Compute Worker
                                                                │
                                                  (只读快照/限时异步 RPC)
                                                                ▼
                                                    EDA Provider 读视图 / 快照
     ```
     **禁止任何情况下由 EDA 主线程在持有数据库写锁时同步等待 Browser 命令的 `committed` 回执**。
2. **数据面按需懒加载（Intent-First, Lazy Hydration）**
   - 启动连接 1M 门设计时，浏览器**绝不拉全芯片门级图**，只拉取轻量骨架（`capabilities` + `design.getInfo` + 顶层 `depth=1` 层次目录，数据量 < 100 KB）。
   - 视图落地遵循工业默认漏斗：`Hierarchy Tree / Search（服务端） → Hierarchy Overview（includeLeafCells:false） / STA Path List → Focused Cone / Cross-Hierarchy Path ROI（50–500 门） → 显式单模块 Whole（Canvas 2D + LOD 兜底）`。
3. **读写快照隔离与忙态透明降级（Snapshot Isolation + Busy Awareness）**
   - EDA 工具在优化 pass 开始时向 SSE 发送 `provider.state(busy, passName)`；若工具支持不可变快照（MVCC/CoW），旧 revision 只读查询继续零阻塞响应；若单线程工具必须加写锁，只读 RPC 立刻返回 `PROVIDER_BUSY(retryAfterMs)`，GUI 保持旧画布完全可交互（平移/缩放/选点/查属性/导出 SVG），绝不白屏或覆盖旧图。
4. **冷启动意图缓冲（Bootstrap Pending Intent）**
   - `gui_start` 启动本地服务后立即返回 `pairUrl` 与提示符；在工程师（尤其 SSH 远程）尚未点击链接配对浏览器的窗口期内，Shell 可以直接执行 `gui_focus` / `gui_show_path` / `gui_load_timing`，Broker 将最新导航意图暂存为 `Pending Intent`；浏览器一经 `join` 完成骨架初始化，自动消费并落地该意图，实现冷启动零互等。

### 4.2 端到端 5 阶段使用过程

1. **阶段 1：秒级无感冷启动（< 500ms 就绪）**
   - 工程师在 EDA Shell 执行 `gui_start --provider ...`（可附带初始目标 `-module` / `-focus` / `-overview`），Shell 立刻拿到 `pairUrl` 并恢复提示符。
   - 浏览器打开 `pairUrl` 配对后，仅请求 `getCapabilities`、`design.getInfo` 与 `getHierarchy(depth=1)`，立即呈现顶层模块树、搜索框与 `Hierarchy Overview` 入口；若存在 Broker 暂存的 `Pending Intent`，直接跳过全量模块加载，发起单次 `design.traceSubgraph` 或单模块 `getModuleGraph(includeLeafCells:false)` 落地首屏。
2. **阶段 2：Shell 意图直达（STA 路径 / 局部逻辑锥秒切）**
   - 工程师在 Shell 运行 `report_timing`，对违例路径执行单条原子命令：`gui_show_path -from regA/Q -to regB/D -through u_alu/u_add -cross_hier` 或 `gui_focus u_core/u_alu/g1234 -fanin 2 -fanout 2`。
   - Shell < 20ms 拿回 `requestId` 继续工作；浏览器取消任何在途旧导航，直接携带规范 `objectRef` 向 Provider 请求几十～几百门的局部 ROI，在 Worker 布局后于 `< 300ms` 内无闪烁切换画布。
3. **阶段 3：高频本地交互 ↔ 非阻塞选区回传**
   - 在 Canvas 2D 画布上的平移、缩放、LOD 切换、悬停 100% 保留在浏览器热路径（0 RPC、0 SSE、0 Broker 通信）。
   - 点选实例、引脚、总线位段或跨层对象后，经 80ms 去抖合并通过 `/api/workbench/events` 推送 `selection.changed`；Shell 侧通过非阻塞 socket 更新本地缓存，支持 `gui_get_selection -cached` 0ms 读取或触发自定义 Tcl/Python 回调（如打印 fanout/slack），绝不阻塞提示符或抢占前端主线程。
4. **阶段 4：长耗时综合/优化 Pass 期间并发看图与增量刷新**
   - Shell 执行 `opt` / `abc` / `place`（耗时数十秒）；Provider 推送 `provider.state=busy`，GUI 状态栏温和展示 `EDA busy (running opt)`，当前 `rev N` 画布和时序保持可用。
   - Pass 结束提交 `rev N+1` 快照后，Provider 推送 `revision.changed(N+1, summary)`；GUI 不强制打断当前阅读，只把旧时序标 `Stale` 并提示 `rev N+1 available`。工程师点击 `Refresh` 时**仅刷新当前视图的 ROI 或当前模块**，或直接打开 `Snapshots` 对比当前模块的 `rev N` vs `rev N+1`。
5. **阶段 5：百万门全局搜索与热点子模块 Whole 兜底**
   - 在顶部搜索框输入关键词时，若当前 Live Provider 声明支持 `searchObjects`，由服务端在 1M 数据库索引中分页返回 Top-K（带 `occurrencePath`、`kind`、模块归属），前端不再为搜索下载全芯片。
   - 点击搜索命中默认落地 `Focused`；若工程师明确切到某个 2K–20K 门子模块的 `Whole`，按需拉取该单模块图并由 Canvas 2D 接管渲染。

---

## 5. NGB 配合改造详细设计（按架构分层）

### 5.1 数据面契约与 Lazy-First Live Provider（`src/contracts/`、`src/application/`、`src/domains/netlist/`、`src/app/`）

#### A. Live Provider Contract v1.1 增量能力（严格向后兼容 v1.0）
保留现有 `ngb-provider/1.0` 的 7 个核心方法与全部硬上限（[live_data_provider_contract_v1.md](../design/live_data_provider_contract_v1.md)）。在 `provider.getCapabilities.capabilities` 中新增 3 个可选能力标识（旧 v1.0 Provider 未声明时客户端自动回退既有行为）：

| 新增能力标识 | 对应方法 / 事件 | 契约要点与有界预算 |
| --- | --- | --- |
| `lazyModuleGraph` | 复用 `design.getHierarchy` + 按需 `design.getModuleGraph` | 声明该能力时，浏览器启动只拉 `getCapabilities` + `design.getInfo` + 顶层 `getHierarchy(depth=1)`，不再串行 BFS 拉取全部模块 |
| `searchObjects` | 新增只读 RPC `design.searchObjects` | 参数：`{ designId, revision, rootModuleName?, occurrencePath?, query: string(1..256), kinds?: ("module"\|"cell"\|"port"\|"net")[], limit: 1..200, cursor: string\|null, requestId }`；结果：`{ designId, sourceRevision, items: searchHit[], truncated: boolean, nextCursor: string\|null }`，每条 `searchHit` 为 `objectRef + { cellType?: Id, childCount?: count }`；支持 `design.cancelRequest` 取消 |
| `providerStateEvents` | SSE 新增 `event: provider.state` | Data：`{ type: "provider.state", eventId, designId, state: "idle"\|"busy", operation?: string(<=128), retryAfterMs?: 0..60000 }`；严格有界，不携带网表原文或堆栈 |

#### B. 懒加载骨架文档与单模块 LRU 缓存
- **新增应用层模块 `src/application/provider_lazy_loader.js`**（与现有 [`provider_document_loader.js`](../../src/application/provider_document_loader.js) 并存，按能力分流）：
  - 若 Provider 声明 `lazyModuleGraph` 或 `info.moduleCount > 64`，走懒加载路径：先由 `design.getInfo` + 顶层 `design.getHierarchy(depth=1)` 构造不可变骨架 `Document`（每个模块保留元数据 stub + `hydrated: false` 标记），启动阶段跳过全量 `getModuleGraph` 与全量客户端搜索索引。
  - **按需水合（On-Demand Hydration）与 LRU 缓存**：新增 `src/domains/netlist/provider_module_cache.js`（默认有界上限：最多缓存 `16` 个完整模块或总对象预算上限，超限淘汰最久未访问且非当前展示的模块）；进入 `Hierarchy Overview` 时只请求 `design.getModuleGraph(..., includeLeafCells: false)`；进入单模块 `Whole` 或需要模块内操作时才水合完整模块。
  - **不可变性不变**：每次水合产出新的不可变 `Module` 快照，绝不原地篡改既有 `Document` 或已提交视图的源 IR。

#### C. Direct ROI Trace（跳过整模块 `fullGraph`）
- **升级 [`src/app/provider_workspace_query.js`](../../src/app/provider_workspace_query.js)**：
  - 新增规范引用快路径：当 `Focused` 根或 `Show Path` 端点已携带完整 `providerObjectRef`（来自 Shell 规范命令、服务端 `searchObjects` 命中、或跨层选区事件）时，**直接构造 `design.traceSubgraph` 请求发往 Provider**，无需先拉取所在模块的完整 `getModuleGraph` 和构建整模块 `fullGraph`。
  - 仅在用户通过旧式模糊显示名（且未携带 `providerObjectRef`）查询本模块对象时，才回退先水合单模块图解析引用。

### 5.2 控制面与 Broker / Remote Workbench 同步提速（`tools/`、`src/contracts/`、`src/app/`）

1. **主动 `context-update` 上报（消除 `STALE_DOCUMENT` 假故障）**
   - 在 [`src/app/remote_workbench.js`](../../src/app/remote_workbench.js) 订阅工作区文档/模块/视图提交事件（经 50ms 尾沿去抖），状态变化时立刻发送轻量的 `POST /__ngb/workbench { op: "context-update", context }`，Broker 实时更新 `page.context.documentVersion`。
   - 对只读查询与显式无版本前提的导航命令（如 `module open`、`focus replace`、`view mode`、`path apply` 带全量端点）允许 Broker 在 `context-update` 确认后以最新活跃文档版本执行，不再因为 5 秒轮询空窗误报 `STALE_DOCUMENT`；真正涉及旧文档增量编辑（如 `adjust`、基于旧草稿的 `path add`）继续严格执行 `STALE_DOCUMENT` 保护。
2. **移除正常路径的 `160ms` 轮询休眠**
   - 修改 [`src/app/remote_workbench.js`](../../src/app/remote_workbench.js#L364)：仅在 `healthy === false`（传输故障）时退避休眠（1500ms），正常 `poll → execute → ack` 闭环后立即发起下一次长轮询，将连续命令调度开销从 `160ms+` 降至 `< 5ms`。
3. **原子复合命令与 `--supersede` 最新胜出**
   - 在 [`src/contracts/workbench_commands.json`](../../src/contracts/workbench_commands.json)（单一真源，同步更新 Node/Python/C++ 解析表）扩展：
     - `focus replace <target> [--fanin N] [--fanout M] [--occurrence <json>] [--supersede]`：一次往返完成换根与深度设置，不再触发两次布局；
     - `path apply [--from <list>] [--to <list>] [--through <list>] [--cross-hierarchy|--local] [--supersede]`：支持原子替换起终点并直接应用，消除 4～6 次往返；
     - 新增全局可选标志 `--supersede`（仅对声明 `"supersedeable": true` 的导航/视图命令生效）：Broker 收到新命令时，自动取消该页面队列中尚未执行的同类旧导航命令，并经 `cancel` lane 中止当前正在执行中的旧导航活动（联动终止 Worker 与 `design.cancelRequest`）。
4. **冷启动 `Pending Intent` 缓冲**
   - 在 [`tools/workbench_broker.mjs`](../../tools/workbench_broker.mjs)（及 Python / C++ 启动器对应实现）为未连接页面的会话维护一个单槽 `pendingIntent`（最新写入覆盖旧槽，带 TTL 与安全体积上限）：
     - 启动器支持在 `start` 时或通过 `ngb cmd --deferred <navigation-cmd>` 写入初始导航意图；
     - 首个浏览器页面完成 `join` 且初始骨架/文档就绪后，自动领取并执行该 `pendingIntent`，同时通过事件流通知 Shell `job.completed`。
5. **扩展工作台 SSE 事件流（[`tools/workbench_events.mjs`](../../tools/workbench_events.mjs)）**
   - 在现有 `topics=selection,revision` 基础上，新增 `page`（`page.connected` / `page.disconnected` / `page.context` 轻量摘要）与 `job`（`job.accepted` / `job.completed` / `job.cancelled` / `job.failed`），仍共用同一 `127.0.0.1` + Bearer Token + `Last-Event-ID` 环缓冲通道，供 Shell 零轮询感知页面上线和异步命令完成。

### 5.3 EDA Shell 客户端非阻塞化与连接复用（`tools/eda/`）

1. **Tcl 客户端（[`tools/eda/ngb.tcl`](../../tools/eda/ngb.tcl)）**
   - 新增基于本机回环 HTTP（复用 `OnSelection` 已验证的纯 Tcl 8.5 `socket` + Bearer Token 能力，零三方库）的持久/轻量控制通道 `::ngb::FastCmd`，高频导航与查询不再每次 `fork/exec ngb` 二进制；对于仅持有 `stateFile` 而非 `StartGui` 托管的会话自动回退原 `ngb cmd` 管道，保持 100% 向后兼容。
   - `gui_focus`、`gui_open_module`、`gui_show_path` 支持：
     - 默认交互语义：使用原子复合命令 + `--async --supersede`（并支持冷启动 `--deferred`），仅等待 Broker 受理确认即返回 `requestId`，立刻释放 Tcl 提示符；
     - 显式 `-wait` 参数（或环境变量开关）保留强同步阻塞行为，供既有批处理脚本/回归测试无缝兼容。
   - 新增 `::ngb::OnPage`、`::ngb::OnJob`、本地选区镜像缓存（`gui_get_selection -cached` 零阻塞读取）及 `::ngb::WaitJob $reqId ?timeoutMs?`。
2. **Python 客户端（[`tools/eda/ngb_shell.py`](../../tools/eda/ngb_shell.py)）**
   - 对齐 Tcl 全部增量能力：支持 `cross_hier=True`（补齐当前 `CAPABILITY_UNAVAILABLE` 缺口）、`async_mode=True` / `supersede=True` / `deferred=True`、基于标准库 `http.client` 的直连免 fork 通道，以及基于后台守护线程的非阻塞 `on_selection` / `on_job` SSE 订阅器与本地选区缓存。

### 5.4 文件落点与复杂度控制（严守行数预算）

| 责任域 | 计划新增 / 修改文件 | 约束核对 |
| --- | --- | --- |
| Contract 层 | `src/contracts/data_provider.js`、`src/contracts/workbench_commands.json` | 仅扩展 Schema 与命令契约；不引入运行时依赖 |
| Application 层 | 新增 `src/application/provider_lazy_loader.js`、`src/application/provider_search.js`；增量更新 `src/application/live_provider_session.js` | 保持纯应用编排，不触碰 DOM |
| Netlist Domain 层 | 新增 `src/domains/netlist/provider_module_cache.js` | 有界 LRU，源 IR 严格不可变 |
| App / Remote 装配层 | 新增 `src/app/remote_context_sync.js`；增量更新 `src/app/remote_workbench.js`、`src/app/live_provider_input.js`、`src/app/provider_workspace_query.js` | **不增加 `src/app/main.js` 行数**；新逻辑抽离至独立小模块 |
| 启动器 / Broker 层 | `tools/workbench_broker.mjs`、`tools/workbench_events.mjs`、对应 Python (`tools/workbench_service.py` / `tools/workbench_events.py`) 与 Native C++ 控制面模块 | 以 `workbench_commands.json` 为单一真源，保持五端控制面一致，不解析网表 DTO |
| Shell 封装与基准工具 | `tools/eda/ngb.tcl`、`tools/eda/ngb_shell.py`；新增 `tools/large_corpus_policy.mjs`、`tools/mock_1m_provider.mjs`、`tools/prepare_1m_benchmarks.md` | 外部 1M 语料经 Manifest 校验，绝不提交进 Git |

---

## 6. 分阶段实施计划（`Phase S0 – S4`，工作包 `LS-01` – `LS-11`）

每个阶段均包含独立可验收的交付物、自动化门禁与失败路径日志验收，按顺序推进、逐阶段收敛。

### Phase S0：1M 语料契约与基线建档
- **`LS-01` 1M 语料 Manifest 策略与离线确定性 1M Mock Provider**
  - 实现 `tools/large_corpus_policy.mjs`（校验 `bp_quad` / `netcard` 外部语料 manifest 与 SHA-256）与 `tools/mock_1m_provider.mjs`（确定性 512 模块 / 1,024,000 实例 + 220 黑盒宏 + 10K 热点子模块 + 可注入 `passHoldMs`/`traceDelayMs`）。
  - 输出 `bp_quad`（ORFS `SYNTH_HIERARCHICAL=1`）与 `netcard`（ISPD 2013）本地准备说明与校验脚本。
- **`LS-02` 大图 Shell 联动基线探针（改造前量化摸底）**
  - 新增 `tests/e2e/large_shell_interaction_performance.mjs`（首版支持对 10K 合成图与 `soc_opt_demo_large.v` 测量当前 Shell → Paint 延迟、连续切图堆积与手势+SSE 帧间隔），在忽略目录 `dc_runs/large_shell_baseline/` 落盘改造前客观基线。

### Phase S1：消除控制面互等与同步摩擦
- **`LS-03` 主动 Context Sync 与零空转轮询**
  - 实现 `src/app/remote_context_sync.js`，接入 `remote_workbench.js` 主动去抖上报 `context-update`；移除正常完成后的 160ms 休眠；Broker 同步更新文档版本门禁策略。
- **`LS-04` 原子复合命令与 `--supersede` 最新胜出**
  - 在 `workbench_commands.json` 与 Node/Python/C++ 启动器中落地原子 `focus replace --fanin --fanout`、原子 `path apply --from --to --through` 及导航 `--supersede` 自动取消机制。
- **`LS-05` `Pending Intent` 冷启动缓冲与 `page`/`job` SSE Topic**
  - 落地未配对前意图暂存（`--deferred`）与浏览器上线自动落地；扩展 `/api/workbench/events` 支持 `page` 与 `job` 事件并补齐三端启动器协议测试。

### Phase S2：破除 256 模块天花板（Lazy-First + Direct ROI + v1.1 搜索/忙态）
- **`LS-06` Live Provider Contract v1.1 与 `provider_lazy_loader` / 模块 LRU 缓存**
  - 扩展 `src/contracts/data_provider.js` 支持 `lazyModuleGraph`、`searchObjects`、`providerStateEvents`（v1.0 100% 兼容）；落地骨架文档、按需单模块水合、LRU 淘汰与 `Hierarchy Overview` 的 `includeLeafCells: false` 路径。
- **`LS-07` Direct ROI Trace 与前端服务端搜索/忙态条接入**
  - 升级 `provider_workspace_query.js` 支持规范 `objectRef` 直连 `design.traceSubgraph` 跳过 `fullGraph`；接入顶部搜索框的服务端分页搜索（`src/application/provider_search.js`）与状态栏 `EDA busy (pass)` 温和提示。

### Phase S3：Shell 客户端非阻塞与免 Fork 通道
- **`LS-08` `ngb.tcl` 与 `ngb_shell.py` 升级**
  - 落地回环 HTTP/Socket 免 fork 控制通道、默认异步 `--async --supersede`（附 `-wait` 兼容开关）、本地选区镜像缓存（`-cached`）、`OnPage`/`OnJob` 钩子，补齐 Python `gui_show_path(cross_hier=True)` 与 SSE 订阅。

### Phase S4：1M 规模端到端动态压测与验收收口
- **`LS-09` 四套大图 Shell 动态 E2E 压测套件**
  - 完成全部 4 套专项动态 E2E/性能用例并接入持续回归与诊断审计。
- **`LS-10` 真实 `bp_quad` + `netcard` 1M 实测验收与文档收口**
  - 在 Linux 实机运行真实 `bp_quad`（~1.2M 层次化）与 `netcard`（~959K 平铺）全流程实测，生成可审计 JSON 报告（存 `dc_runs/`），同步更新 [11-shell-bidirectional-workflow.md](../guide/11-shell-bidirectional-workflow.md) 与 [live_data_provider_contract_v1.md](../design/live_data_provider_contract_v1.md)。

---

### S4 补充工作包 LS-11（2026-12-16）

- 从原始层次门级网表并行建立结构索引、运行 OpenSTA。先提供目录与 Overview，完整索引就绪后可查 module、hinst、局部锥。时序就绪后仅刷新仍有效的视图，保留用户手动导入的报告，失败时保留可用结构。
- 检查桌面首次启动时的目录等待、展开层级和时序请求。慢响应须在数据返回前复用工作区加载框。百万门实测检查索引与 STA 阶段可见、指针可穿透、未显示虚构百分比及完成后收起。保留原有手势和切换延迟门槛。
- 覆盖实例中导入后重开定义、从父层报告下钻、同定义实例的 A/B 选择与交换。目录按规范路径标识实例。实际 STA 必须绑定物理路径，单独打开子模块定义时提示选择实例。切换作用域后在下一任务发布上下文，保留过期命令保护。
- [复测记录](../progress/large_shell_1m_2026_12.md)需区分默认调度和固定 CPU、预建库和直接打开、外部预制报告和本次实际计算。保留超限轮次及修复前证据。

## 7. 定量验收标准、动态测试矩阵与错误日志验收

### 7.1 四套核心动态测试矩阵

| 测试文件（待新增） | 语料规模 | 覆盖的动态交互场景 | 核心断言 |
| --- | --- | --- | --- |
| `tests/e2e/large_lazy_bootstrap_e2e.mjs` | 1M Procedural Mock Provider（512 模块 / 1.024M 实例 / 220 黑盒）+ 可选真实 `bp_quad` / `netcard` | Shell 先 `gui_start` 并以 `--deferred` 投递 `focus`/`path` 意图，延迟 2s 后才打开浏览器配对；检验全局服务端搜索、`Hierarchy Overview` 与冷启动首屏 | 跳过全量 BFS（`getModuleGraph(includeLeafCells:true)` 调用数 = `0`）；配对到首屏 ROI 渲染完成 **`< 1,000 ms`**；浏览器 JS Heap 峰值 **`< 300 MiB`**；0 `budget exceeded` 错误 |
| `tests/e2e/large_shell_interaction_performance.mjs` | 1M Provider 下的 10K 热点子模块 Whole（Canvas 2D）+ 局部 200 门 ROI；可选真实 `bp_quad` | ① Shell 发原子 `gui_focus` / `gui_show_path` → 首帧呈现端到端延迟；② 10K Canvas 持续平移/缩放（3s）期间点选触发 SSE `OnSelection` 回传给 Tcl/Python Shell | ① Shell 投递返回 **`< 30 ms`**，ROI 首帧呈现 P95 **`< 400 ms`**；② 手势+SSE 并发帧间隔 P95 **`< 20 ms`**，TBT **`< 50 ms`**，选区事件端到端到达 Shell P95 **`< 100 ms`**，0 `fork` 堆积 |
| `tests/e2e/large_shell_supersede_storm_e2e.mjs` | 1M Provider（含 10K 子模块 + 可配 `traceDelayMs=800`） | Shell 在 500ms 内连续发出 5 条不同目标的 `gui_focus` / `module open` / `view whole`（带 `--supersede`） | 前 4 条均被取消（Worker 终止 + Provider 收到匹配的 `design.cancelRequest`）；最终画布严格匹配第 5 条目标；**0 `STALE_DOCUMENT`**；**0 `error` 日志**；无迟到旧图覆盖新画布 |
| `tests/e2e/large_provider_concurrent_pass_e2e.mjs` | 1M Provider + 真实 Yosys `soc_opt_demo_large.v`（并支持真实 `bp_quad`） | 浏览 `rev N` 大图期间，Shell 触发模拟 2s 长耗时 pass（发 `provider.state=busy` 并持写锁），期间前端持续缩放平移并主动发起一次读请求，pass 完成后收 `revision.changed(N+1)` 并显式刷新 | busy 期间画布手势 0 卡顿（帧间隔 P95 `< 20 ms`）；误触读请求记录 1 条 `warning(provider.busy)` 并保留旧画布；`rev N+1` 到达后旧时序标 `Stale`；点击 `Refresh` 仅刷新当前 ROI（`getModuleGraph` 全芯片调用数 = `0`） |

#### 7.1.1 层次浏览、同定义实例对比与时序（2026-12-16）

在四组场景之外，`npm run test:large-shell-real` 加跑下列三组。可用 `npm run test:large-shell-hierarchy` 单跑新增项。每组三轮，独立启动，逐项检查截止时间，任何一轮失败即返回非零。输入按可达实例展开计数，至少 100 万个标准单元，SRAM 宏和未知类型不计入。只打开指定层次和局部图，全芯片 Whole 仍按既有限制处理。

| 场景 | 用户操作与结果 | 核对项 |
| --- | --- | --- |
| [真实 bp_quad](../../tests/e2e/large_hierarchy_e2e.mjs) | Tcl 延迟聚焦，浏览器打开层次，后台从 Verilog 重建索引，同时平移缩放、查询、重新聚焦，打开指定 module，展开目录，点选两对同定义 hinst，各走 A→B→A | 在后台任务结束前完成手势与聚焦。新旧索引的设计身份、规模、目标须一致。检查自动加载的实例时序、图上标记、Timing 面板和 Tcl 一致，刷新遭遇忙态保留旧值，恢复后更新，再导入模块报告 |
| [Yosys 手动 Compare](../../tests/e2e/large_yosys_compare_e2e.mjs) | 同一个 Yosys 进程从读入走到 abc_clean。手选两个父模块，分别进入同一 lane 定义的不同实例，导入外部报告，手动对调 A/B 再进入 | 核对运行中门数、引脚连接、版本、根模块和实例路径。检查同名引脚与输出端口的时序始终跟随实例，交换后不重新导入 |
| [原始输入与 OpenSTA](../../tests/e2e/large_opensta_e2e.mjs) | Tcl 从 `bp_quad.v`、标准单元库、SRAM 库和 SDC 启动，准备目录与索引，等待时序时打开目标定义并进入实例。刷新、聚焦、手选两对实例并交换左右 | 无预建索引。8 个真实时钟，四个引脚的 AT、RT、Slack 逐值核对[独立报告](../../tests/e2e/opensta_reference.tcl)。校验无串值、无未绑定的假时序、无新告警 |

测试用例、平台要求、各动作上限与证据位置见[准备指南](../../tools/prepare_1m_benchmarks.md#层次浏览与时序专项)。[验收策略](../../tools/large_hierarchy_acceptance.mjs)将后台解析、连续手势、离散切图和 Shell 提交分开判定。前两组使用可控报告。[真实 STA 验收](../../tools/large_opensta_acceptance.mjs)单独检查后台分析、自动标注、作用域和数值，任何一项缺失即失败。

### 7.2 既有全局门禁延续（不得放松）

每阶段合入均需继续满足 [AGENTS.md](../../AGENTS.md) 全部既有强制门禁：
- `npm run test:brief`（全量单元 + 架构零违规）与 `npm run test:architecture`、`npm run test:docs`；
- `npm run test:remote-protocol`（Node / Python / Native 三端启动器协议一致）；
- 涉及图提取/布局/渲染变更时，继续通过 `npm run test:mapped-cases`（282/282 完整三阶段 Bus/Bits 矩阵，0 硬违规，禁止 fallback）与 `npm run benchmark:frontend`（无退化）。

### 7.3 失败路径、取消与结构化日志验收清单（遵循 `SKILLS_AND_RULES.md §7.3`）

| 场景 | 级别 | 拥有边界与 `operation` / `code` | 预期行为与旧状态保护 | 必须验证的日志与脱敏字段 |
| --- | --- | --- | --- | --- |
| Provider 正在跑 pass 返回 `PROVIDER_BUSY` | `warning` | `provider_client.js`：`operation="provider.request"`, `code="provider.busy"` | 保留当前已渲染画布与选区，状态栏提示稍后重试，支持 `retryAfterMs` | 包含 `requestId`、`commandRequestId`（若由远程触发）、`designId`、`documentRevision`、`details.error` 原异常与栈；同次不重复上报 |
| 懒加载单模块水合或 `searchObjects` 超出 32 MiB / 预算 | `warning`（部分结果）或 `error`（不可恢复） | `provider_lazy_loader.js` / `provider_search.js`：`provider.hydrate` / `provider.search`，`code="provider.budget-exceeded"` 或 `provider.search-truncated` | 合法截断返回 `truncated=true` + warning；不可交付时保留旧画布 | `details.error` 保留原始 `ProviderDtoError` 字段路径，不含任何网表正文或完整 DTO |
| `--supersede` 取代旧导航 / 用户主动取消 | `debug`（不记 `error`） | `workbench_activity.js` + `remote_activity.js`：`*.superseded` / `*.cancelled` | 旧 Worker 终止，Provider 收到 `design.cancelRequest`，旧任务迟到异常绝不挂到新视图 | 验证 `Process Log` 中 `error` 数为 `0`，`debug` 摘要带 `supersededBy` |
| `Pending Intent` 目标对象在新版中不存在或过期 | `warning` / `error` | `remote_workbench.js`：`operation="workbench.intent"`, `code="OBJECT_NOT_FOUND"` / `"STALE_DOCUMENT"` | 保留骨架视图与 `Hierarchy` 面板，向 Shell SSE `job.failed` 回传结构化错误 | 浏览器打开 Process Log 详情并导出 JSONL，核对字段一致、0 令牌与 0 源码泄漏 |
| 服务端搜索或 `context-update` 断连 / 非法回环来源 | `warning`（断连限频）/ `error`（传输故障） | `remote_context_sync.js` / `workbench_events.mjs`：`workbench.context` / `workbench.events` | 自动退避重连，`Last-Event-ID` 补发去重；日志接收端故障不遮蔽业务异常 | 连续断连限频防刷屏；`Authorization` 令牌经 `sanitizeLogDetails` 彻底脱敏 |
| Shell 管道/Socket 注入恶意重定向或损坏响应 | `error` | `ngb.tcl` / `ngb_shell.py`：`shell.cmd` / `shell.fast-cmd`，`UNSAFE_ARGUMENT` / `INVALID_RECEIPT` | 立即拒绝，不执行外部命令、不残留僵尸进程 | 抛出结构化 Tcl `-errorcode {NGB ...}` / Python `ShellError` |

---

## 8. 风险识别与缓解措施

1. **三端启动器（Node / Python / Native C++）协议漂移风险**
   - **缓解**：所有新增命令选项（`--supersede`、`--deferred`、原子 `focus`/`path` 参数）先在 [`src/contracts/workbench_commands.json`](../../src/contracts/workbench_commands.json) 声明，并在 `tests/e2e/remote_workbench_protocol.mjs` 对 Node / Python / Native 三端同时强制验证，不合入半成品单端实现。
2. **老版本 EDA Provider（仅实现 v1.0）兼容风险**
   - **缓解**：`lazyModuleGraph`、`searchObjects`、`providerStateEvents` 全部通过 `provider.getCapabilities` 显式协商；未声明时无缝保留既有 v1.0 路径，确保既有 `live_provider_e2e.mjs` 与 `yosys_adapter` 零破坏。
3. **1M 语料在开发机内存与 CI 时长膨胀风险**
   - **缓解**：常规 CI 默认运行内存开销可控、秒级完成的 `Procedural 1M Mock Provider`；真实 `bp_quad`（~1.2M）与 `netcard`（~959K）通过独立外部 Manifest 命令在专用 Linux 验收节点按需执行，既保证真实工业级证据，又不拖慢日常单测反馈周期。
4. **单线程自研 EDA 工具实现 Adapter 时的误用风险**
   - **缓解**：在配套接入文档中明确给出推荐的 **EDA 侧线程与快照范式**（主线程仅在 pass 结束的 safe-point 原子发布只读快照或轻量元数据索引；Provider HTTP 线程严禁反向阻塞主线程；长耗时 pass 开始/结束各发一条 `provider.state` 事件），确保上游工具接入时不踩死锁坑。
