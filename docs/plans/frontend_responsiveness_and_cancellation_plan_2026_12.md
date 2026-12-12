# 前端流畅性、全边界可取消与后台计算演进计划

创建日期：2026-12-12。状态：待确认方案（Draft）。

本计划承接 [前端大图交互性能改进计划](frontend_interaction_performance_2026_11.md)（该计划聚焦已挂载大图的缩放、平移与选区交互），进一步解决**所有触发图计算、解析、布局、渲染、查询与导出操作时的前端流畅性、进度可见性与随时无损取消能力**。

执行约束以 [AGENTS.md](../../AGENTS.md)、[架构设计](../ARCHITECTURE.md)、[排障与阅读路由](../DEBUGGING.md)、[项目规范与日志验收](../SKILLS_AND_RULES.md) 和 [原理图 Skill](../skills/netlist-schematic/SKILL.md) 为准。

---

## 1. 目标与核心原则

将工作台所有可能阻塞主线程或耗时超过单帧（16ms）的操作，统一升级为 **“主线程永不卡死 + 实时可见正在做什么 + 随时可中断且无损回退”** 的交互体系。

### 核心设计原则

1. **线程职责边界**：浏览器 UI、DOM 与指针/滚轮手势留在主线程；图提取、总线/Join 投影、测量、布局、路由、校验、解析、索引与大导出等纯计算全部下沉到 Web Worker 或时间片协作任务（`<= 8ms/slice`）。
2. **事务化提交（Commit-on-Ready）**：任何视图切换、参数修改、文件导入、Compare 应用或历史跳转，**在后台计算与离屏预渲染完成前不改写当前已提交状态与画布**。旧画布持续可平移、缩放、选区与查看 Inspector；取消或失败时原视图、视角、选区与历史栈 100% 无损保留。
3. **单一真相与统一调度**：不针对单个按钮打补丁。在既有 [JobCoordinator](../../src/application/job_coordinator.js)、[WorkspaceExecution](../../src/application/workspace_execution.js) 与 [ImportRequests](../../src/application/import_requests.js) 之上抽象统一的**活动任务协调层（Workbench Activity）**，让 Single、Compare、AIG、Live Provider、导入、分析、导出与远程命令共享同一套进度与取消契约。
4. **防闪烁、非模态、不打断**：极快操作（`< 180ms`）不弹出进度浮条；耗时操作以画布顶部非模态浮条（Floating Activity Pill）+ 状态栏联动呈现，不盖全屏遮罩，不弹阻塞式确认框。
5. **严守仓库架构与离线契约**：
   - 纯离线、零构建、原生 ES 模块，不新增外部运行依赖。
   - 保持单向数据流 `parser -> netlist IR -> inference -> graph extraction -> layout -> render -> UI` 与静态依赖门禁（`npm run test:architecture`）。
   - `src/app/main.js` 保持薄组合入口，不提高其行数门限。
   - 不恢复已退役的 Group-collapse 与 Simple 布局；保留 AnchorLayered 默认及失败单次降级 ELK（取消绝不触发降级）；保留 `?debug=1` 门禁。
   - 同步落地 [日志开发与验收要求](../SKILLS_AND_RULES.md#7-错误日志开发与验收要求)。

---

## 2. 全量操作边界盘点（10 大类）

以下覆盖工作台全部前端入口，标明现状瓶颈与目标改造策略：

| # | 操作边界 | 具体用户动作与主要源码边界 | 当前瓶颈 / 缺口 | 目标行为 |
| --- | --- | --- | --- | --- |
| **1** | **视图模式与聚焦** | Single/Compare 切换 `Whole` / `Focused` / `Search-first` / `Overview`；Focused 根增删替清；Fanin/Fanout/Cone 深度；AIG `Whole`/`Focused`/`Logic View`/`Standard`（[view_controls_controller.js](../../src/app/view_controls_controller.js)、[focused_roots_controller.js](../../src/app/focused_roots_controller.js)、[hierarchy_overview_transition.js](../../src/app/hierarchy_overview_transition.js)、[domain_workbench.js](../../src/app/domain_workbench.js)） | Netlist 入口**先改状态和相机再异步布局**，取消后状态已脏；布局前后重活在主线程；离屏 SVG 预渲染未传 `onProgress`；无 Cancel 入口 | 全量候选态提交；旧画布全程可交互；Worker 分阶段报进度；随时点 Cancel 或按 `Esc` 无损留在原视图 |
| **2** | **导航、搜索与历史** | 层次树切模块、选 occurrence、双击子模块 `hinst`、跨层 Pin 穿墙；搜索定位（触发跨模块或视图外 Focused reveal）；`F` 聚焦视图外节点；`Ctrl+Z` / `Alt+←/→` 历史前进后退（[module_navigation_controller.js](../../src/app/module_navigation_controller.js)、[pin_hierarchy_workbench.js](../../src/app/pin_hierarchy_workbench.js)、[search_navigation_controller.js](../../src/app/search_navigation_controller.js)、[compare_search_navigation.js](../../src/app/compare_search_navigation.js)、[focus_navigation_controller.js](../../src/app/focus_navigation_controller.js)、[history_controller.js](../../src/app/history_controller.js)） | `selectModule` / `restoreViewHistoryEntry` 立即替换 `state.currentModule` 与会话状态；历史跳到大 Whole 模块时无进度与取消 | 切模块与历史恢复候选化（历史指针仅在提交成功后移动）；连续点选搜索或连按历史自动取消中间任务 |
| **3** | **Compare 双画布** | 进入 Compare、Apply 新 A/B 模块配对、退出 Compare 回 Single、切换 Compare 输出锥、加载单侧 Verilog/Timing、Provider 历史快照双侧对比（[compare_workspace_controller.js](../../src/app/compare_workspace_controller.js)、[provider_snapshot_compare.js](../../src/application/provider_snapshot_compare.js)） | `applyCompareSelection` / `exitCompareView` 先改 `state.compare.active` 再算双侧图；双侧独立进度未聚合；无整体取消 | 双侧任务聚合为一个前景活动追踪（显示 `A: Routing · B: Layout`），任一取消或失败**原子回滚双侧与模式** |
| **4** | **展示、布局与渲染设置** | 切布局引擎（`AnchorLayered` ↔ `ELK`）、调 `Cell spacing`、开关 `Show aliases` / `Fanout hubs`、切 `Gate symbols` / `Connections`（Bus/Bits）、切 `Renderer`（Auto/SVG/Canvas）、改 `Timing` 指标/阈值、`Route net`、`Reset view overrides`（[presentation_controller.js](../../src/app/presentation_controller.js)、[workspace_render_controller.js](../../src/app/workspace_render_controller.js)、[net_routing_bridge.js](../../src/app/net_routing_bridge.js)、[golden_controller.js](../../src/app/golden_controller.js)） | 仅 `Gate symbols` / `Connections` 走了 `presentationCandidate`；其余均先改状态再重算；**ELK 跑在主线程**（[elk_runtime.js](../../src/platform/elk_runtime.js)）；切到 SVG 大图渲染无进度/取消 | 全部重算型设置走候选提交；**ELK 迁入独立 Worker**；取消绝不触发 Anchor→ELK 降级；取消时自动还原控件值 |
| **5** | **导入、粘贴、拖放与启动** | Open / Add / Paste / Drop Verilog、Timing、AIG DOT/BLIF、Level、Liberty `.lib/.lib.gz`、Load Golden JSON、服务端文件选择器、Session/Startup Manifest 恢复（[input_controller.js](../../src/app/input_controller.js)、[quick_input_controller.js](../../src/ui/quick_input_controller.js)、[netlist_feature.js](../../src/domains/netlist/netlist_feature.js)、[liberty_controller.js](../../src/ui/liberty_controller.js)、[golden_controller.js](../../src/app/golden_controller.js)） | **`parseVerilog` + `buildDesignSearchIndex` + `buildModuleFullGraph` 全在主线程同步阻塞**；AIG/Timing 解析在主线程；取消按钮散落在菜单中 | 文件读取/解析/建索引/首图布局贯通为单条可取消流水线（`Reading -> Parsing -> Indexing -> Layout -> Rendering`）；取消完整保留旧文档与旧画布 |
| **6** | **语义配置与 Debug 编辑** | Cell Config 导入/保存/删除/重置；Liberty 加载/卸载后的全图刷新；Debug（`?debug=1`）节点拖拽松手提交、调尺寸、改属性/引脚方向（[cell_config_controller.js](../../src/app/cell_config_controller.js)、[library_workspace_refresh.js](../../src/app/library_workspace_refresh.js)、[inspector_adjustments.js](../../src/app/inspector_adjustments.js)、[canvas_node_drag_controller.js](../../src/ui/canvas_node_drag_controller.js)） | Cell Config / Liberty 刷新重建全图阻塞主线程；Debug Adjust 大图松手后的局部重布线 + Scene 更新同步卡主线程 | Cell Config 变更与库刷新接入统一前景进度；Debug 松手提交的局部路由/场景重建移入 Worker 或分片，严格维持 `?debug=1` 门禁 |
| **7** | **路径与结构分析** | Show Path（当前层/跨层路径查询 + 布局 + 报告）；Reconvergence 与 AIG 结构分析（[show_path_controller.js](../../src/ui/show_path_controller.js)、[cross_hierarchy_path_workspace.js](../../src/app/cross_hierarchy_path_workspace.js)、[workspace_analysis.js](../../src/application/workspace_analysis.js)） | Show Path 查询计算同步跑在主线程；Reconvergence/AIG 分析已在 Worker，但进度展示与全局无联动 | Show Path 查询迁入 Worker 或分片并接入前景通道（与面板 Cancel 联动）；Reconvergence/AIG 分析归入**后台伴随通道**，不抢占前景视图取消 |
| **8** | **导出与快照** | `Export SVG`、`Save Golden`、Debug `Save Golden diagnostics`、Process Log JSONL / Show Path 报告导出（[golden_controller.js](../../src/app/golden_controller.js)、[svgExport.js](../../src/render/svgExport.js)） | 大图 `Export SVG` 同步拼接海量 SVG 字符串阻塞主线程；`Save Golden diagnostics` 同步跑两次 `layoutQuality` + SVG 快照 | 导出归入**独立导出通道**；SVG 序列化与诊断质量统计分片/Worker 化，带进度与取消，完成后自动下载 |
| **9** | **Live EDA Provider** | 初始快照加载、跨层 ROI 查询、层级树分页、刷新最新 revision / STA 时序更新（[provider_document_loader.js](../../src/application/provider_document_loader.js)、[provider_workspace_query.js](../../src/app/provider_workspace_query.js)、[provider_timing_commands.js](../../src/app/provider_timing_commands.js)） | 网络 RPC 等待与本地布局阶段混为一谈，用户无法区分慢在服务端还是本地渲染 | 明确区分 `Fetching from provider…` 与 `Layout / Rendering…`，共享同一 `AbortSignal`，取消同步中断 fetch 与本地 Worker |
| **10** | **高频热路径与远程命令** | Pan / Zoom / Resize / Hover / Click 选区 / Inspector 翻页 / 搜索输入 / AIG 高亮深度；SSH 远程命令（[remote_workbench.js](../../src/app/remote_workbench.js)） | 需保证后台计算期间热路径零退化；远程命令取消与浏览器手动取消需正确同步回执 | 热路径严禁进入 Worker 或触发同步重排，单帧 `< 16ms`；远程命令接入同一活动协调器，双向取消均准确结算 receipt |

---

## 3. 目标系统架构

### 3.1 线程与计算流水线切分

```mermaid
flowchart LR
  subgraph Main["主线程 (UI / 轻量交互 / 分片绘制)"]
    UI["Toolbar / Navigator / Inspector / Pan & Zoom (<16ms)"]
    Act["WorkbenchActivity 协调器\n(foreground / background / export)"]
    Tx["Candidate Transaction\n(Commit-on-Ready，旧视图保持可交互)"]
    Paint["Progressive SVG / Canvas 2D 分片绘制\n(<= 8-10ms/frame)"]
  end

  subgraph Workers["后台 Web Workers (Abort 立即 terminate)"]
    WParse["Parse & Index Worker\n(Verilog / Timing / AIG / Golden JSON)"]
    WCompute["Netlist Compute Worker\n(Query -> Bus/Join -> Measure -> AnchorLayered\n-> WireLabels/Routes/Validate -> BusJoin -> SceneData)"]
    WElk["ELK Worker\n(vendored elk.bundled.js)"]
    WGv["Graphviz Worker\n(已有 Viz.js WASM)"]
    WAnalysis["Structure / Reconvergence Workers\n(已有，后台伴随通道)"]
  end

  UI -->|"发起命令 / Cancel / Esc"| Act
  Act -->|"AbortSignal"| Tx
  Tx -->|"postMessage"| WParse
  Tx -->|"postMessage"| WCompute
  Tx -->|"explicit / fallback"| WElk
  Tx -->|"AIG layout"| WGv
  WParse -.->|"throttled progress"| Act
  WCompute -.->|"throttled progress (P0-P5, components)"| Act
  WElk -.->|"phase progress"| Act
  WCompute -->|"Graph + Scene DTO"| Paint
  Paint -.->|"batch progress"| Act
  Paint -->|"ready -> atomic install & commit"| Tx
  WAnalysis -.->|"companion progress"| Act
```

### 3.2 三通道活动模型（`src/application/workbench_activity.js`）

在 `src/application/` 新增纯应用层模块（不依赖 DOM，不导入领域私有模块或 `app/processLog.js`）：

1. **`foreground` 通道（前景视图切换与导入）**
   - 单并发槽位：新前景任务开始时自动中止上一个在途前景任务（标记 `reason: "superseded"`）。
   - 支持**复合子任务聚合**（如 Compare 的 `left` + `right`，或 `Import` 的 `read -> parse -> index -> layout -> render`），对外输出统一摘要与单一取消句柄。
   - **防闪烁延迟**：启动后延迟 `180ms`（可注入以便单测置 `0`）才对外标记 `visible: true`，短操作静默提交不闪屏。
2. **`background` 通道（后台伴随分析）**
   - 承载 Reconvergence / AIG 结构分析、Live Provider 层级树懒加载等被动任务。
   - 不参与全局 `Esc` 取消（仅在其所属面板提供取消），不覆盖前景浮条；无前景任务时在状态栏弱显示。
3. **`export` 通道（独立导出与快照）**
   - 承载 `Export SVG`、`Save Golden (diagnostics)` 等导出动作。
   - 与前景浏览互不阻塞（导出已提交快照期间用户仍可平移缩放），支持独立取消。

**不可变进度快照契约**：

```js
{
  activityId: "act:12",
  channel: "foreground",          // "foreground" | "background" | "export"
  operation: "view.mode.whole",   // 与 Process Log 对齐的稳定操作名
  title: "Switching to Whole (top)",
  phase: "layout.routing",        // 规范化阶段标识
  detail: "Routing · 4 / 12 components",
  completed: 4,                   // 可选有限数值
  total: 12,                      // 可选有限数值
  indeterminate: false,
  cancellable: true,
  startedAt: 123456.7,
  visible: true                   // 超过防闪烁阈值后为 true
}
```

### 3.3 统一候选态事务（`src/application/view_transition.js`）

提炼 `presentationCandidate`、`navigationCandidate` 与 `application/domain_workspace.js` 的共同事务模式：

1. **Begin**：保留当前 canonical 状态、画布与历史不动；创建 `AbortController` 注册到 `WorkbenchActivity(foreground)`；仅给目标按钮/控件添加 `is-pending` 弱提示。
2. **Compute & Stage**：在 Worker 中基于候选参数执行计算，在离屏容器（`prepareWorkspaceCandidate` / Canvas 后台缓冲）完成分片预渲染；旧画布全程可交互。
3. **Validate & Atomic Commit**：确认 `isCurrent() && !signal.aborted` 后，在同一同步 tick 内完成：
   - 原子安装新画布（Single 单侧或 Compare 双侧）；
   - 提交 canonical `ViewSession`、视口、选区与相关控件状态；
   - 写入一条 `ViewHistory` 并触发防抖 `persistSession()`；
   - 结束活动条，状态栏切换为就绪文案。
4. **Cancel / Supersede / Fail**：
   - `signal.abort()` → 立即 `worker.terminate()` + `cancelSchematicRender()` + `presentation.discard()`；
   - 清除 `is-pending` 并还原未提交的表单控件值（如 `cellSpacing`、`layoutProviderSelect`、`faninDepth`）；
   - 原画布、原相机、原选区、原历史栈完全保持不变。

### 3.4 非阻塞 UI 与交互约定（`src/ui/activity_indicator_controller.js`）

- **画布顶部非模态浮条（Floating Activity Pill）**：
  - 挂载于 `.canvas-workspace` 顶层叠加区域（外层 `pointer-events: none`，浮条本体 `pointer-events: auto`），绝不阻挡画布拖拽与滚轮事件。
  - 展示内容：`[旋转指示器] <title> · <detail> [进度条] [耗时 > 2s 时显示秒数] [Cancel]`。
  - 无障碍：`role="status"`、`aria-live="polite"`；`Cancel` 按钮具备明确 `aria-label`。
- **`Escape` 键分级响应**：
  1. 优先关闭当前打开的 `<dialog>`、popover 菜单或搜索下拉列表（不改变现有快捷键习惯）。
  2. 无弹层打开时，若存在可取消的 `foreground`（或 `export`）活动，则触发取消，并在状态栏给出清晰回执（如 `Cancelled switch to Whole · Kept Focused view`）。
- **大图规模软提示**：
  - 模块节点数超过 `SEARCH_FIRST_NODE_THRESHOLD` 时，`Whole` 按钮的 `title` 与 `aria-label` 显示节点量级（如 `Whole module (~14.2k nodes)`），不引入打断操作流的确认弹窗。
- **既有取消入口收敛**：
  - AIG `#cancelDomainImportButton`、Liberty `#cancelLibertyButton`、Show Path `[data-path-action="cancel"]` 保留原入口位置与语义，底层统一接入 `WorkbenchActivity`，保证状态完全一致。

---

## 4. 分阶段实施路线（Phases 0–5）

按阶段独立提交、独立验收，先交付用户体感最明显的“进度可见 + 全边界无损取消”，再逐层清空主线程计算瓶颈。

### Phase 0：基础设施 — 统一活动协调器、进度协议与非模态 UI

- **新增模块**：
  - `src/application/workbench_activity.js`：三通道活动协调器（`begin` / `update` / `cancel` / `cancelChannel` / `subscribe` / 防闪烁定时与释放）。
  - `src/ui/activity_indicator_controller.js`：画布顶部非模态活动浮条、状态栏联动、`Esc` 取消接线、目标控件 `is-pending` 态管理。
  - [index.html](../../index.html) & [styles.css](../../styles.css)：新增轻量化 `.workspace-activity-pill` 挂载节点与样式（默认 `hidden`）。
- **打通既有进度源**：
  - [native_layout_worker.js](../../src/layout/native_layout_worker.js)、[native_layout_execution.js](../../src/layout/native_layout_execution.js)、[anchor_layered/index.js](../../src/layout/anchor_layered/index.js)：增加节流进度回传（P0–P5 阶段与 `componentIndex / componentCount`，节流间隔 `>= 100ms` 或阶段切换立即上报），保持 CLI / `onPhase` 行为与布局结果 100% 一致。
  - [workspace_execution.js](../../src/application/workspace_execution.js)：打通 [job_coordinator.js](../../src/application/job_coordinator.js) 已有的 `context.reportProgress`，支持 Single 与 Compare 双侧聚合上报。
  - [workspace_candidate_render.js](../../src/app/workspace_candidate_render.js) 与 [canvas_renderer.js](../../src/render/canvas/canvas_renderer.js)：补齐离屏 `prepareSvgWorkspace` 与 Canvas 大图首帧分片绘制的 `onProgress` 回调。

### Phase 1：全量视图切换事务化（Commit-on-Ready）

将所有“先改状态再重算”的入口统一改造为候选态提交，通过新增 `src/application/view_transition.js` 共享过渡原语：

1. **视图模式与深度**：[view_controls_controller.js](../../src/app/view_controls_controller.js)（Single/Compare `Whole`、`Focused`、`Search-first`、`coneDepth`）、[focused_roots_controller.js](../../src/app/focused_roots_controller.js)（roots 增删替清、`fanin`/`fanout` 深度）。
2. **模块与导航**：[module_navigation_controller.js](../../src/app/module_navigation_controller.js)（`selectModule` / occurrence 切换）、[search_navigation_controller.js](../../src/app/search_navigation_controller.js)（跨模块定位与 Focused reveal）、[focus_navigation_controller.js](../../src/app/focus_navigation_controller.js)（`F` 视图外聚焦）。
3. **Compare 生命周期**：[compare_workspace_controller.js](../../src/app/compare_workspace_controller.js)（`enterCompareView`、`applyCompareSelection`、`exitCompareView`、`handleCompareOutputChange`），取消或失败时双侧状态与单/双模式原子还原。
4. **设置与覆盖**：[presentation_controller.js](../../src/app/presentation_controller.js)（`cellSpacing`、`useFanoutHubs`、`timingDisplayPolicy`，合并既有 `Gate symbols`/`Connections` 候选模式）、[workspace_render_controller.js](../../src/app/workspace_render_controller.js)（`handleLayoutProviderChange`）、[net_routing_bridge.js](../../src/app/net_routing_bridge.js)（`Route net`）、[golden_controller.js](../../src/app/golden_controller.js)（`resetLayoutOverrides`）。
5. **视图历史恢复**：[history_controller.js](../../src/app/history_controller.js)（异步恢复目标历史项时保留旧视图与旧历史指针，提交成功后再推进索引；连续按 `Ctrl+Z` 自动取消中间态）。
6. **AIG 对接**：[domain_workbench.js](../../src/app/domain_workbench.js) 已有独立候选工作区，直接接入 `WorkbenchActivity` 浮条与 `Esc` 取消。

### Phase 2：Netlist 计算流水线全面下沉 Worker（消灭“前后两头”卡顿）

1. **纯计算环境核查**：核查 `queryNetlistView`、`projectNetlistBuses`、`projectForeignTerminalJoins`、`measureNetlistGraph`、`placeWireLabels`、`buildWireRoutes`、`finalizeLayoutGraph`、`placeNetlistBusJoins`、`applyWorkspaceOverrides`、`createNetlistScene` 无任何隐式 DOM 依赖，并补齐纯 Worker 环境单测门禁。
2. **新增 `src/domains/netlist/workspace_compute_worker.js` 与 `src/domains/netlist/workspace_compute_runtime.js`**：
   - **Step 2A（布局后处理 + 场景编译入 Worker）**：将 `MeasuredAnchorLayoutProvider` 返回后的 `placeWireLabels` → `buildWireRoutes` → `finalizeLayoutGraph` → `addWorkspaceHeadroom` → `placeNetlistBusJoins` → `applyWorkspaceOverrides` → `createNetlistScene` 留在 Worker 内一并完成，按阶段上报进度（`Labels -> Wire routes -> Validate -> Bus joins -> Scene`）。
   - **Step 2B（布局前提取/投影/测量入 Worker，消除双倍克隆）**：Worker 按 `documentId + sourceRevision` 驻留不可变模块 IR，在 Worker 内直接完成 `query -> bus/join projection -> measure -> AnchorLayered -> post-process -> scene`，主线程仅发送轻量 query 指令并回收最终 `graph + scene` 数据。
   - **非 Worker 回退**：Node 单元测试、CLI 与基准工具保留进程内同步/异步回退，零破坏现有测试生态。
3. **Debug Adjust 局部重布线**：大图拖拽松手后的 `applyPositionedOverrides` + `createNetlistScene` 复用 Worker 或分片执行，取消时恢复拖拽前位置（不改变 `?debug=1` 门禁）。

### Phase 3：ELK Worker 化 + 解析/索引/路径查询移出主线程

1. **ELK 独立 Worker（`src/platform/elk_worker.js`）**：
   - 离线复用现有 `vendor/elkjs-0.11.1/lib/elk.bundled.js` 在独立 Worker 中运行 ELK，更新 [elk_runtime.js](../../src/platform/elk_runtime.js) 优先走 Worker；Abort 时立即 `worker.terminate()`。
   - 维持 AnchorLayered 失败后单次降级 ELK 策略，且**主动取消绝不触发降级**。
2. **解析与索引 Worker（`src/domains/netlist/parse_worker.js`、`src/domains/aig/parse_worker.js`）**：
   - 将 `parseVerilog`、`buildDesignSearchIndex`、Timing 解析与匹配、AIG DOT/BLIF 解析与归一化迁入 Worker，打通导入全链路进度（`Reading -> Parsing -> Indexing -> Preparing view`）。
   - 文件打开、追加、粘贴、拖放、服务端文件选择与 Load Golden JSON 全部接入 `ImportRequests` + `WorkbenchActivity(foreground)`，取消时完整保留旧设计、旧策略与旧画布。
3. **Show Path 查询非阻塞化**：
   - 大模块与跨层次 Show Path 查询（[path_query.js](../../src/analysis/path_query.js)、[cross_hierarchy_path.js](../../src/domains/netlist/cross_hierarchy_path.js)）迁入 Worker 或复用 [cooperative_task.js](../../src/application/cooperative_task.js) 分片执行，与 Show Path 面板 Cancel 及顶部活动条双向联动。

### Phase 4：导出异步化、Live Provider 阶段细化与远程命令对齐

1. **大导出非阻塞化（`export` 通道）**：
   - `Export SVG`（`renderSvgScene` + `createStandaloneSvg`）改为基于 `cooperative_task` 的分片拼接或 Worker 序列化，汇报边/节点序列化进度并支持取消。
   - Debug `Save Golden diagnostics`（含两次 `layoutQuality` 与 `svgSnapshot`）改为异步分片/Worker 执行并可取消。
2. **Live EDA Provider 阶段细化**：
   - 为 [provider_document_loader.js](../../src/application/provider_document_loader.js)、[provider_workspace_query.js](../../src/app/provider_workspace_query.js)、[provider_snapshot_compare.js](../../src/application/provider_snapshot_compare.js)、[provider_timing_commands.js](../../src/app/provider_timing_commands.js) 接入细粒度阶段上报（`Connecting -> Fetching -> Layout -> Rendering`），取消同步中止网络请求与本地 Worker。
3. **SSH 远程命令协同（[remote_workbench.js](../../src/app/remote_workbench.js)）**：
   - 远程长耗时命令同步呈现于活动浮条（带 `Remote:` 来源标识）；远程取消通道与浏览器手动 Cancel 走同一中止路径，准确结算取消回执，不卡死命令队列。
4. **后台伴随通道收敛**：
   - [workspace_analysis.js](../../src/application/workspace_analysis.js)（Reconvergence & AIG Structure Analysis）与 [provider_hierarchy.js](../../src/application/provider_hierarchy.js) 接入 `background` 通道，在状态栏弱提示，不干扰前景浮条与 `Esc`。

### Phase 5：性能收敛、架构门禁与文档同步

- 核对并收紧 `src/app/main.js` 行数 ceiling（`tests/unit/architecture-boundaries.test.js`）。
- 验证 Windows 离线发布包（`npm run release:windows`）包含全部新增 Worker 与 vendored ELK 许可，离线运行无外链请求。
- 同步更新 [ARCHITECTURE.md](../ARCHITECTURE.md)、[DESIGN_SPEC.md](../DESIGN_SPEC.md) 与 [DEBUGGING.md](../DEBUGGING.md)（人工路由表与排障指引）。

---

## 5. 错误日志与诊断验收矩阵（遵循 [SKILLS_AND_RULES.md §7](../SKILLS_AND_RULES.md#7-错误日志开发与验收要求)）

所有错误日志与诊断测试随对应阶段同批交付，不延后补写：

| 场景类别 | 级别 | 拥有记录边界 | `operation` / `code` 示例 | 必带上下文与恢复语义 |
| --- | --- | --- | --- | --- |
| **用户主动 Cancel / `Esc`** | `debug`（有界摘要，**不记 `error`**） | 发起用例边界（`workspace_render_controller` / `compare_workspace_controller` / `input_controller` / `golden_controller`） | `view.mode.whole`, `import.netlist`, `export.svg`；`code: "*.cancelled"` | `activityId`, `jobId`, `sessionId`, `documentId`, `documentRevision`, `phase`, `elapsedMs`, `recovery: "retained-previous-view"` |
| **被新操作 Supersede** | `debug`（**不记 `error`**） | 同上 | `code: "*.superseded"` | 同上 + `supersededBy` |
| **Worker 运行异常 / 崩溃 / 消息解码错误** | `error` | 操作拥有边界（`reportWorkspaceRenderFailure` / `handleLayoutFailure` / `input_controller` / `remote_workbench`） | `layout.provider` / `layout.provider-failed`；`workspace.compute` / `workspace.compute-failed`；`import.parse` / `import.parse-failed`；`export.svg` / `export.svg-failed` | `details.error` 经 [worker_error.js](../../src/foundation/worker_error.js) 完整保留 `name/message/stack/code/cause/diagnostic`；带 `documentId`, `documentRevision`, `moduleName`, `view`, `side`, `provider`, `requestId`, `jobId`, `phase`, `recovery: "retained-previous-view"` |
| **Worker 失败触发单次 ELK 降级** | 候选保留旧图时 `warning`，否则按既有策略 `error` | `workspace_render_controller` / `compare_workspace_controller` | `layout.provider` / `layout.provider-failed`（`outcome: "fallback"`, `fallbackProvider: "elk-layered"`） | 保留原异常与 provider 信息；**用户取消立即终止，不降级、不记 error** |
| **过期任务迟到失败/完成** | 不记当前视图 error | `JobCoordinator` / `WorkbenchActivity` / `renderGeneration` | — | 严禁把旧文档/旧模块/旧请求的错误附加到当前活动工作区，不覆盖当前状态栏 |
| **部分结果 / 预算截断** | `warning` | 原分析/路径边界 | 沿用 `show-path.budget`、`reconvergence.run.partial` | 保留既有诊断与有界样本，取消时不误报 partial |
| **日志接收端或进度订阅器异常** | 静默隔离 | `writeProcessLogSafely` / `WorkbenchActivity` | — | UI 订阅器或日志故障绝不掩盖原始异常或中断计算 |

---

## 6. 风险与关键约束控制

1. **Worker 结构化克隆（Structured Clone）开销**
   - *风险*：大网表反复在主线程与 Worker 间拷贝整张图可能引入数十至上百毫秒主线程开销。
   - *对策*：Phase 2B 让 Worker 按 `documentId + sourceRevision` 驻留不可变模块 IR，后续切视图只传轻量 query 参数；长数组保持扁平数据记录；用基准脚本实测 clone 耗时。
2. **确定性与排列无关性（Permutation Invariance）**
   - *风险*：将阶段迁入 Worker 或异步分片时若引入不稳定排序或竞态合并，会破坏既有确定性契约。
   - *对策*：所有 Worker 内算法严格保持稳定拓扑键与确定顺序；每阶段必过 determinism 与全节点 mapped-cases 门禁。
3. **既有测试的同步时序假设**
   - *风险*：视图模式切换、切模块等改为候选态异步提交后，少数旧单测可能假设调用后同步改写 `state.viewMode`。
   - *对策*：保留 `onRendered` / `onCommitted` 与 `remote_render_completion.js` 完成承诺；受影响单测显式等待提交完成；防闪烁延迟支持依赖注入控制。
4. **静态架构门禁与离线加载**
   - *风险*：跨层导入、动态拼接 Worker 路径或膨胀 `src/app/main.js` 会触发架构门禁失败。
   - *对策*：严格遵守分层落位，所有 `new Worker(new URL(..., import.meta.url), ...)` 使用静态字面量路径；每阶段执行 `npm run test:architecture`。

---

## 7. 验证与验收矩阵

| 验证层面 | 命令 / 场景 | 必须通过的断言 |
| --- | --- | --- |
| **聚焦单测** | 按阶段新增 `tests/unit/workbench_activity.test.js`、`tests/unit/view_transition.test.js`、`tests/unit/workspace_compute_worker.test.js`、`tests/unit/elk_worker.test.js`、`tests/unit/parse_worker.test.js` 等 | 三通道并发与 supersede、180ms 防闪烁、候选提交与取消回滚、Worker 堆栈/cause 透传、过期错误隔离、取消不记 error、日志接收端故障不遮蔽业务异常 |
| **全量单测 + 架构与文档门禁** | `npm run test:brief`、`npm run test:architecture`、`npm run test:docs` | 零跨层违例、零循环依赖、全部 Worker URL 静态可解析、`main.js` 行数不超限、文档链接全部有效 |
| **确定性与映射回归** | `MAPPED_CASE_NO_COLLAPSE=1 npm run test:mapped-cases` + 既有 determinism / fixture tests | 全节点 mapped 用例几何、路由、校验器 0 违规；Worker 与进程内结果严格一致 |
| **性能与流畅度证据** | `npm run benchmark`、`npm run benchmark:frontend` + 浏览器 Long Task 统计 | 大网表（如 10k+ 节点）从 Focused 切 Whole 期间，主线程长任务显著下降，pan/zoom 保持流畅，热路径零退化 |
| **真实浏览器 E2E** | Single（Focused→Whole 取消、切模块取消、调间距取消、历史取消、Export SVG 取消）、Compare（Apply/Whole 取消双侧原子回滚）、AIG（Logic View/Whole 取消）、ELK Worker 取消、Remote 命令取消 | 1) 后台计算期间旧画布可正常平移/缩放/选区；2) 活动浮条显示真实阶段与进度；3) 点 Cancel 与按 `Esc` 立即终止 Worker 并无损留在旧视图；4) **实际打开 Process Log 详情并导出 JSONL**，核对失败含 `details.error` 与完整上下文、取消不记 error |
| **离线发布包验证** | `npm run release:windows` | 新增 Worker 与 vendored ELK 许可完整打包，无外部网络依赖 |

---

## 8. 实施前待确认项

1. **进度提示落位**：采用画布顶部非模态悬浮条（>180ms 才显示，带 Cancel 与 `Esc` 取消，联动底部状态栏），还是全部收进底部状态栏？
2. **大图切换策略**：保持“无弹窗 + 按钮 tooltip 显示节点量级 + 随时 Cancel 无损退回”，还是对超大模块切 Whole 额外增加二次确认？
3. **交付优先级**：按 `Phase 0 -> Phase 1 -> Phase 2 -> Phase 3 -> Phase 4 -> Phase 5` 顺序推进，还是优先前置某一项（如大文件解析 Worker 或 ELK Worker）？
