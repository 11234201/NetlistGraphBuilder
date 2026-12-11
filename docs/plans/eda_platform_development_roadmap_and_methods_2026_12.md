# EDA 层次化原理图平台详细开发路线与工程实施方法（2026-12）

> 配套主计划：[eda_platform_hierarchy_and_canvas_plan_2026_12.md](./eda_platform_hierarchy_and_canvas_plan_2026_12.md) · 配套验收标准：[eda_platform_acceptance_criteria_2026_12.md](./eda_platform_acceptance_criteria_2026_12.md)
>
> 创建日期：2026-12-09 · 最近更新：2026-12-10 · 适用基线：`v1.8.3` 主干（**Phase 0 – Phase 3 `WP-01`–`WP-12` 已完成合入**；Phase 4 已补充可选开源 **Yosys Reference Adapter `WP-16b`**）。本文档定义 **Phase 0 – Phase 5 共 19 个可执行工作包（`WP-01`–`WP-18` + `WP-16b`）** 的依赖顺序、代码边界、数据结构、核心算法、降级策略与回滚方案。所有改动严格遵守 [AGENTS.md](../../AGENTS.md)、[架构边界](../ARCHITECTURE.md)、[错误日志规范](../SKILLS_AND_RULES.md#7-错误日志开发与验收要求) 与 [Simple 冻结基线](./simple_layout_freeze_baseline.md)。

---

## 1. 开发路线总览与工作包依赖拓扑

```mermaid
flowchart LR
  P0["Phase 0: 基线与低版本 Linux 矩阵 (WP-01..02)"]
  P1A["Phase 1A: Shell 启动封装与 DC 快捷 Tcl (WP-03)"]
  P1B["Phase 1B: Pin 级双向穿墙 (WP-04)"]
  P2A["Phase 2A: DisplayScene 与 ViewportHost 解耦 (WP-05..06)"]
  P2B["Phase 2B: Canvas 2D 三层合成与全语义绘制 (WP-07..08)"]
  P2C["Phase 2C: HitTest / Adjust / Compare 集成 (WP-09)"]
  P3A["Phase 3A: Hierarchy Overview 派生视图 (WP-10..11)"]
  P3B["Phase 3B: Cross-Hierarchy Path View (WP-12)"]
  P4A["Phase 4A: Selection Event Stream (WP-13)"]
  P4B["Phase 4B: Public Provider Contract 与代理 (WP-14..16)"]
  P4C["Phase 4C: Yosys 开源参考 Adapter 验证 (WP-16b)"]
  P5["Phase 5: 私有 Adapter / Snapshot Compare / 语义工具 (WP-17..18)"]

  P0 --> P1A
  P0 --> P1B
  P0 --> P2A
  P1B --> P2A
  P2A --> P2B
  P2B --> P2C
  P2C --> P3A
  P2C --> P3B
  P1B --> P3B
  P1A --> P4A
  P1B --> P4B
  P3A --> P4B
  P3B --> P4B
  P4A --> P4C
  P4B --> P4C
  P4C --> P5
```

### 1.1 工作包总表（`WP-01` ~ `WP-18` + `WP-16b`）

| ID | 阶段 | 工作包名称 | 状态 | 主要落点边界（既有链接 / 拟新建模块） | 前置依赖 | 验收映射 | 独立回滚粒度 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `WP-01` | Phase 0 | 大图挂载 / 选区 / Fit 性能基线固化 | **已完成** (`fc7023f1`) | `tools/benchmark_canvas_baseline.mjs`、`tests/e2e/frontend_interaction_performance.mjs` | 无 | `AC-01` | 独立测试脚本 |
| `WP-02` | Phase 0 | Linux 低版本 glibc（CentOS 7 / 2.17）构建验证矩阵 | **已完成** (`fc7023f1`) | `native/CMakeLists.txt`、`tools/build_linux_compat.sh`、[Linux 启动器指南](../../docs/LINUX_SINGLE_FILE_LAUNCHER.md) | 无 | `AC-02` | 独立 CMake 开关与脚本 |
| `WP-03` | Phase 1 | Shell `StartGui`、SSH 探测与 DC 风格 Tcl 快捷封装 | **已完成** (`19879680`) | [`tools/eda/ngb.tcl`](../../tools/eda/ngb.tcl)、`tools/eda/ngb_shell.py` | `WP-02` | `AC-03` | 仅限 `tools/eda/` |
| `WP-04` | Phase 1 | Pin 级双向穿墙（Hinst Pin ↔ Child Primary Port） | **已完成** (`19879680`) | [`hierarchy_connectivity.js`](../../src/domains/netlist/hierarchy_connectivity.js)、`src/app/pin_hierarchy_navigation.js`、[`selection_navigation_controller.js`](../../src/app/selection_navigation_controller.js) | `WP-01` | `AC-04` | 独立导航处理器 |
| `WP-05` | Phase 2 | 渲染无关 `DisplayScene` 几何契约与空间索引 | **已完成** (`f6d3ab8e`) | `src/render/display_scene.js`、`src/render/scene_spatial_index.js`、[`svgRenderer.js`](../../src/render/svgRenderer.js)、[`netlist_scene.js`](../../src/domains/netlist/netlist_scene.js) | `WP-01`, `WP-04` | `AC-05` | 保留旧 SVG 路径适配 |
| `WP-06` | Phase 2 | 统一 `ViewportHost` 接口与 SVG 适配器无回归迁移 | **已完成** (`f6d3ab8e`) | `src/ui/viewport_host.js`、`src/ui/svg_viewport_host.js`、[`canvas_pan_controller.js`](../../src/ui/canvas_pan_controller.js)、[`schematic_selection_controller.js`](../../src/ui/schematic_selection_controller.js) | `WP-05` | `AC-06` | 适配器层切回直连 |
| `WP-07` | Phase 2 | Canvas 2D 三层合成引擎、DPR 管理与分级 LOD | **已完成** (`f6d3ab8e`, `8b41fc0c`) | `src/render/canvas/canvas_viewport_host.js`、`src/render/canvas/canvas_renderer.js`、`src/render/canvas/canvas_theme_tokens.js` | `WP-06` | `AC-07` | 默认后端开关置 `svg` |
| `WP-08` | Phase 2 | Canvas 2D 全量图形语义（v1.8.0 门形/算子/多 bit 总线/时序） | **已完成** (`f6d3ab8e`) | `src/render/canvas/canvas_scene_painter.js`、`src/render/canvas/canvas_primitive_painter.js` | `WP-07` | `AC-08` | 随 `WP-07` 开关控制 |
| `WP-09` | Phase 2 | Canvas 2D HitTest、Adjust Overlay、Compare 同步与自动阈值切换 | **已完成** (`f6d3ab8e`, `8b41fc0c`) | `src/render/canvas/canvas_drag_overlay.js`、`src/render/render_backend_policy.js`、[`workspace_render_controller.js`](../../src/app/workspace_render_controller.js) | `WP-08` | `AC-09` | 后端选择器降级 `svg` |
| `WP-10` | Phase 3 | `Hierarchy Overview` 派生图算法与胶合连接摘要 | **已完成** (`2655a402`, `bebeebac`) | `src/domains/netlist/hierarchy_overview.js`、[`view_query.js`](../../src/contracts/view_query.js)、[`view_policy.js`](../../src/foundation/view_policy.js)、[`netlist_graph_projection.js`](../../src/domains/netlist/netlist_graph_projection.js) | `WP-09` | `AC-10` | 新 `viewMode` 分支隔离 |
| `WP-11` | Phase 3 | `Hierarchy Overview` 工作台入口、Search-first 引导与 Compare 联动 | **已完成** (`2655a402`, `bebeebac`) | `src/ui/hierarchy_overview_controls.js`、[`moduleWorkspace.js`](../../src/app/moduleWorkspace.js)、[`workbench_commands.json`](../../src/contracts/workbench_commands.json) | `WP-10` | `AC-11` | 隐藏 UI 入口即可回退 |
| `WP-12` | Phase 3 | `Cross-Hierarchy Path View` 跨层路径投影与轻量分组 Overlay | **已完成** (`2655a402`, `bebeebac`) | `src/domains/netlist/cross_hierarchy_path.js`、[`show_path.js`](../../src/domains/netlist/show_path.js)、`src/render/hierarchy_group_overlay.js` | `WP-04`, `WP-09` | `AC-12` | `crossHierarchy` 选项隔离 |
| `WP-13` | Phase 4 | 本地 `Selection Event Stream`（SSE）与 Tcl 异步事件回调 | 待实施 | `tools/workbench_events.mjs`、`tools/workbench_events.py`、`native/launcher/WorkbenchEvents.h`、[`tools/eda/ngb.tcl`](../../tools/eda/ngb.tcl) | `WP-03` | `AC-13` | 仅监听显式开启端点 |
| `WP-14` | Phase 4 | 开源 `Live Data Provider Contract v1` 契约与 DTO 校验器 | 待实施 | `src/contracts/data_provider.js`、`docs/design/live_data_provider_contract_v1.md` | `WP-10`, `WP-12` | `AC-14` | 纯契约新增，零侵入 |
| `WP-15` | Phase 4 | 启动器本地安全代理与前端 `ProviderClient` / DTO→IR 适配层 | 待实施 | `src/platform/provider_client.js`、`src/domains/netlist/provider_ir_adapter.js`、启动器 `--provider` 代理 | `WP-14` | `AC-15` | 仅 `--provider` 激活 |
| `WP-16` | Phase 4 | 开源 `Mock Provider`、时序新鲜度（Stale Revision）与全流程 E2E | 待实施 | `tools/mock_eda_provider.mjs`、`src/timing/timing_freshness.js`、`tests/e2e/live_provider_e2e.mjs` | `WP-15` | `AC-16` | 独立工具与测试套件 |
| `WP-16b` | Phase 4 | 开源 **Yosys Reference Adapter** 真实综合 DB 参考适配与压力验证 | 待实施 | `examples/yosys_adapter/`（轻量外部进程版 + 可选 C++ Plugin 骨架）、`tests/e2e/yosys_adapter_e2e.mjs` | `WP-13`, `WP-16` | `AC-16b` | 独立可选目录，零核心依赖 |
| `WP-17` | Phase 5 | 内部私有仓库首个真实 EDA Adapter 接入模板与 Live Snapshot Compare | 待实施 | 开源侧：`src/domains/netlist/mapping_compare.js` + 适配文档；私有侧：内部 EDA Adapter 仓库 | `WP-16b` | `AC-17` | 私有仓独立发布 |
| `WP-18` | Phase 5 | 只读 AI 语义工具层契约与 Physical Overlay 扩展接口预留 | 待实施 | `docs/design/semantic_tool_layer_v1.md`、`src/contracts/physical_overlay.js` | `WP-16` | `AC-18` | 独立设计/契约模块 |

---

## 2. 全程硬性工程约束与开发纪律

在实施任何一个工作包之前，开发与审查必须逐项核对以下红线：

1. **严格分层与 AST 门禁**：
   - 依赖方向必须保持 `contracts / foundation -> parser / netlist / timing / infer / analysis -> domains -> layout -> render -> application -> ui -> app`，每次提交执行 `npm run test:architecture`（要求 `unresolved=0`、`boundaryViolations=0`、`cycles=0`）。
   - `src/render/canvas/` 只依赖 `src/render/display_scene.js`、`src/render/scene_spatial_index.js`、`src/foundation/` 与 `src/contracts/`，**禁止反向导入 `src/app/` 或 `src/domains/`**；领域特有符号配置通过纯数据 `symbolSpec` 传入。
2. **文件行预算红线**：
   - `src/app/main.js` ≤ 420 行（当前 406 行），各 `src/app/*_controller.js` ≤ 520 行。新增业务编排一律新建小型专职模块（如 `src/app/pin_hierarchy_navigation.js`），通过 `workbench_controllers.js` 窄回调注入，严禁在 `main.js` 塞入算法或调度逻辑。
3. **不修改冻结边界与退役能力**：
   - `src/layout/simple*.js` 及 Simple 25 个专属模块保持只读零改动；Simple 渲染固定走 `svg`，确保 G3 冻结 SHA-256 47/47 逐字一致。
   - `groupCollapse` 不得在 `Hierarchy Overview` 或任何新路径复活。
4. **Single 与 Compare 必须共用边界**：
   - `ViewportHost`、`Canvas2dSceneRenderer`、`Pin` 级穿墙、`Hierarchy Overview` 与 `Live Provider` 均通过共享工作区控制器实现，严禁复制一份到 Compare 处理函数。
5. **与并行 `rtl_always` 开发解耦**：
   - `DisplayScene` 的节点描述符保留对通用结构节点（含 `always` 组合/时序块与算子）的扩展槽位，不硬编码旧节点类型集合；实现 `WP-05`–`WP-08` 时先合并或同步读取 [`netlist_scene_presentation.js`](../../src/domains/netlist/netlist_scene_presentation.js) 的最新符号枚举。
6. **错误日志与失败路径同批提交（[SKILLS_AND_RULES.md §7](../SKILLS_AND_RULES.md#7-错误日志开发与验收要求)）**：
   - 每个工作包在提 PR/合入前，必须同步交付结构化 `details.error` 日志、取消不记 `error`、旧画布保留验证，以及脱敏 JSONL 校验。

---

## 3. 分阶段详细开发方法（`WP-01` ~ `WP-18`）

### Phase 0：基线固化与低版本 Linux 兼容摸底

#### `WP-01`：大图挂载 / 选区 / Fit 性能基线固化
- **方法**：
  1. 基于现有 `tests/e2e/frontend_interaction_performance.mjs` 扩展 4 组固定指标采集，输出结构化 JSON 到忽略目录 `dc_runs/canvas_perf_baseline/`：
     - **初次挂载耗时（Mount Time）**：从 `commitCurrentGraph` 进入渲染器到完成态回调触发（重点测量 `4K`、`dp_020`、`sop_015` 44,248 对象）。
     - **单击选区延迟（Click Selection P50/P95）**：分别测单击节点与单击高扇出多段线网（当前 SVG 4K 为 122.7ms）。
     - **全图 `Fit view` 下连续平移/缩放帧间隔（P50/P95）与松手恢复延迟**。
     - **内存高水位（JS Heap Used / DOM Node Count）**。
  2. 记录每次测量的输入 SHA-256、Chrome 版本、DPI 缩放比与操作系统，确保 Phase 2 上线 Canvas 2D 后可以做同机、同口、5 轮交替对照。

#### `WP-02`：Linux 低版本 glibc（CentOS 7 / 2.17）构建验证矩阵
- **方法**：
  1. 在 `CMakeLists.txt` 中为 Linux 单文件目标新增可选编译选项 `NGB_STATIC_LIBSTDCPP`（默认 `OFF`，兼容发布构建开启 `-static-libstdc++ -static-libgcc`），避免目标集群缺失高版本 `GLIBCXX_3.4.29+`。
  2. 新增 `tools/build_linux_compat.sh`：
     - 支持在 CentOS 7 / `manylinux2014`（glibc 2.17）容器或兼容工具链中执行 `cmake` + 编译 + `ctest`。
     - 编译后自动运行 `readelf --version-info ngb` / `objdump -T ngb`，解析所有 `GLIBC_*` 依赖符号并断言最大版本 ≤ `2.17`（可通过 `--max-glibc` 覆写）。
     - 在清空 `PATH` 中 Node/Python 的干净环境下运行独立二进制冒烟（含 `start` / `status` / `cmd` / `stop` / `--parent-death` 与 `tclsh`）。

---

### Phase 1：最快落地体感（Shell 启动封装 + Pin 级双向穿墙）

#### `WP-03`：Shell `StartGui`、SSH 自动探测与 DC 风格 Tcl 快捷封装
- **方法**：
  1. 在 [`tools/eda/ngb.tcl`](../../tools/eda/ngb.tcl) 中保持已有 5 个底层过程（`Start`/`Status`/`Stop`/`Connect`/`Cmd`）100% 向后兼容，新增高层会话管理与 DC 风格过程：
     - `::ngb::StartGui ?-binary path? ?-state path? ?-netlist path? ?-timing path? ?-module name? ?-replace 0|1? ?-headless auto|0|1?`
       - **状态文件默认策略**：未传 `-state` 时自动生成 `[file join $tmpDir "ngb-$user-[pid].state"]`（优先取 `$env(TMPDIR)`，否则 `/tmp`），并将该路径存入 `::ngb::defaultState`，后续快捷命令免传 `$state`。
       - **SSH / 无桌面自动探测**：`-headless auto` 时检查 `[info exists ::env(SSH_CONNECTION)]`、`$::env(SSH_TTY)` 或 Linux 下缺失 `$::env(DISPLAY)`；无桌面时强制 `--no-open`，在 `stdout` 打印清晰单行配对提示（含完整 `http://127.0.0.1:<port>/...` 以便 VS Code Remote / Cursor / MobaXterm 自动转发端口）。
       - **复用与防重入**：同一 Shell 重复调用 `gui_start` 时先调用 `::ngb::Status` 检查存活；已存活则直接回显原 `pairUrl` 并聚焦，不重复拉起孤立进程；传入 `-replace 1` 时走 `--replace` 安全替换。
     - **7 个 DC 风格快捷命令**（可在 `::ngb::ExportShellCommands` 中一键导入全局命名空间，避免污染不希望导出的环境）：
       - `gui_start` / `gui_stop`
       - `gui_open_module <module>`
       - `gui_focus <inst_or_net> ?-fanin N? ?-fanout M?`
       - `gui_show_path -from <list> -to <list> ?-cross_hier?`
       - `gui_load_timing <file>`
       - `gui_get_selection ?-type instance|net|port? ?-raw?`（调用 `selection get --json`，内置纯 Tcl 8.5 兼容最小 JSON 提取，不引入 Tcllib，默认返回规范对象名列表，`-raw` 返回完整 dict）。
  2. 严格复用 `S06` 的管道注入校验 `regexp {^(2?>|[<|&])} $value`，绝不将未转义路径拼入 shell。
  3. 配套提供薄封装 `tools/eda/ngb_shell.py`（纯标准库，零三方依赖），供 Python 驱动的内部综合/验证框架以相同语义调用。

#### `WP-04`：Pin 级双向穿墙（Hinst Pin ↔ Child Primary Port）
- **核心数据结构复用**：
  - 直接复用 [`src/contracts/object_ref.js`](../../src/contracts/object_ref.js) 中已有的 `terminalId` 与 `occurrencePath` 字段。
  - 在 [`src/domains/netlist/netlist_scene_presentation.js`](../../src/domains/netlist/netlist_scene_presentation.js) 中确保 `hinst` 引脚与 Primary Port 节点带有稳定语义属性：
    - `hinst` 引脚：`data-pin-name`、`data-pin-direction`、`data-hinst-target-module`（已有或补齐）。
    - Primary Port 节点：`data-port-name`、`data-port-direction`。
- **算法与交互方法**（新建 `src/domains/netlist/pin_hierarchy_jump.js` 纯查询模块 + `src/app/pin_hierarchy_navigation.js` 编排模块）：
  1. **向下穿墙（双击 `hinst` 具体 Pin）**：
     - 入口拦截：在画布双击事件中优先调用 Pin 命中判定（SVG 下检查 `event.target.closest("[data-pin-name]")`；Phase 2 后统一走 `ViewportHost.hitTest` 返回 `kind === "pin"`）。若命中 `hinst` 框体空白区，仍走原双击下钻子模块逻辑，零破坏。
     - 目标解析：调用 `resolveStepIntoPinTarget(design, templates, currentContext, hinstNode, pinName, signalSpan)`：
       - 计算子模块 `childOccurrencePath = [...currentOccurrencePath, hinstCanonicalName]` 与 `childModuleName`。
       - 通过 `getOccurrenceConnectivityTemplate` 找到对应的子模块 Primary Port（支持多 bit 向量与切片区间，记录 `targetPortId` 及若为部分位切片时的 `signalSpan`）。
       - 若子模块定义缺失（黑盒）或该 Pin 未绑定到真实子端口 → 返回 `{ ok: false, reason: "blackbox" | "unresolved-pin" }`，状态栏提示并记录 `warning`，不切换模块、不写入历史栈。
     - 视图提交：包裹在单次 `runViewHistoryTransaction({ label: "Step into hinst pin" })` 中：
       - 切换至目标子模块与 `childOccurrencePath`。
       - 若子模块进入 `whole` 且目标 Port 已绘制 → 选中该 Port 并调用居中缩放。
       - 若子模块因规模大进入 `search-first` → 自动以该 Primary Port 直接相连的驱动/负载 net 建立 `focused`（深度默认 `fanin=1, fanout=1`）并高亮该 Port。
  2. **向上穿墙（双击子模块 Primary Port）**：
     - 目标解析：调用 `resolveStepOutPortTarget(design, templates, hierarchyRoots, currentContext, portNode)`：
       - 情况 1：当前位于顶层根模块（`occurrencePath.length === 0` 且无父实例化）→ 返回 `{ ok: false, reason: "already-at-top" }`，温和提示，不记错误日志。
       - 情况 2：当前无 `occurrencePath`（通过模块名下拉直接打开）且 `findModuleOccurrences` 找到 `> 1` 个父实例 → 返回 `{ ok: false, reason: "ambiguous-parent", occurrences }`，复用现有 `occurrence_choice_panel.js` 弹窗让用户选择，选中后再继续执行向上穿墙。
       - 情况 3：存在唯一或当前 `occurrencePath` → 弹出最后一层得到 `parentOccurrencePath` 与 `hinstCanonicalName`，复用 `followPortEndpoint` 找回父层 `hinst` 引脚及全部关联父层线网（含多 bit 拼接与 `assign` 别名），包裹在 `runViewHistoryTransaction({ label: "Step out to parent pin" })` 中切回父模块并居中高亮 `hinst` Pin（父模块为 `search-first` 时自动聚焦该 `hinst` 与父层线网）。
  3. **Compare 兼容**：传入 `side` 上下文，确保在 Compare A/B 任意侧双击 Pin/Port 只在对应侧执行穿墙与历史记录（受 Compare 同步策略约束）。

---

### Phase 2：方案二核心（`DisplayScene` 解耦 + 双后端 Canvas 2D 大图渲染器）

Phase 2 严格按 **“先抽象、再迁移 SVG 验证零回归、再实现 Canvas 2D、最后联调交互与切换阈值”** 四步推进，保证任何一步都可单独测试。

#### `WP-05`：渲染无关 `DisplayScene` 几何契约与空间索引
- **方法**：
  1. 新建 `src/render/display_scene.js`，定义不可变数据结构 `DisplayScene`（`kind: "display-scene.v1"`）：
     - `bounds: { width, height }`、`ariaLabel`、`domainId`、`layoutProvider`
     - `wireCrossingStyle: "junctions" | "bridges"`
     - `nodes[]`：每项保留纯几何与展示描述（`id`, `x`, `y`, `width`, `height`, `kind`, `gateKind`, `title`, `label`, `displayLabel`, `symbolSpec`（门形/算子圆/反相气泡/MUX 梯形/端口五边形/Hub 圆/BusAdapter 抽头几何）, `ports[]`（每引脚相对与绝对坐标、方向、标签、反相气泡）, `timingBadge`（文本、严重级别、坐标）, `compareState`, `busWidth`, `isHinst`, `targetModuleName`）。
     - `wireItems[]`：直接复用 [`svgRenderer.js`](../../src/render/svgRenderer.js) 中已有的 `createWireRenderItems` 纯几何结果（`id`, `points`, `paintPoints`, `net`, `selectionNet`, `routeSelectionNet`, `sharedEdgeIds`, `strokeWidth`, `className`, `label`, `labelPoint`, `arrowPoints`, `junctionPoints`, `bridgeArcs`, `busWidth`）。
     - `indexes`（延迟构建并随 `DisplayScene` 弱缓存）：
       - `nodeById: Map<string, SceneNode>`
       - `wireItemsByNet: Map<string, SceneWireItem[]>` & `wireItemsByEdgeId: Map<string, SceneWireItem[]>`（**彻底消灭 `querySelectorAll(".edge")` + `JSON.parse(sharedEdgeIds)` 全表扫描！**）
  2. 新建 `src/render/scene_spatial_index.js`：
     - 基于固定网格分桶（推荐格宽 `cellSize = 256` 逻辑像素）构建静态只读空间索引（单次线性构图 `O(N + E)`，对于 `sop_015` 44K 对象耗时 < 15ms）。
     - 分别索引四类图元的包围盒：`nodes`、`pins`（按引脚中心 ± 命中半径 8px）、`wireSegments`（每条水平/垂直线段按经过的网格桶登记，避免超长对角包围盒误命中）、`busTaps`（Split/Join 抽头标签框）。
     - 提供两个核心只读查询：
       - `queryViewport(rect)`：返回当前可视区域（含可配置 margin）内去重后的节点索引集合与导线索引集合。
       - `hitTestPoint(x, y, tolerance)`：仅扫描点所在 1 个网格桶内的候选图元，按精确几何距离与优先级（`bus-tap > pin > node > wire`）返回命中结果，时间复杂度 **O(1)** 均摊。
  3. 让现有 [`svgRenderer.js`](../../src/render/svgRenderer.js) 与 [`netlist_scene.js`](../../src/domains/netlist/netlist_scene.js) 产出包含 `displayScene` 的场景对象（保持 `createSvgScene` 和 `svgExport.js` 100% 兼容）。

#### `WP-06`：统一 `ViewportHost` 接口与 SVG 适配器无回归迁移
- **方法**：
  1. 新建 `src/ui/viewport_host.js`，定义窄接口 `ViewportHost`：
     ```js
     // ViewportHost 契约方法
     {
       backend: "svg" | "canvas",
       mountElement,
       getContentBounds(),           // { width, height }
       getViewportRect(),            // { left, top, width, height }
       setTransform(transform),      // { x, y, scale }
       getTransform(),
       setGesturePreview(kind, active), // "pan" | "wheel" | "drag"
       setSelection({ nodeIds, netName, edgeIds }),
       setHighlights(highlightSpec), // hover / compare / show-path
       hitTest(clientX, clientY),    // -> { kind, nodeId, pinName, netName, signalSpan, ... }
       screenToScene(clientX, clientY),
       sceneToScreen(x, y),
       beginNodeDragPreview(nodeId, connectedEdgeIds),
       updateNodeDragPreview(dx, dy),
       endNodeDragPreview(),
       dispose()
     }
     ```
  2. 新建 `src/ui/svg_viewport_host.js`：把现有对 `<svg>` DOM、`viewBox.baseVal`、`schematicViewportRect`、[`schematic_selection_controller.js`](../../src/ui/schematic_selection_controller.js) 的 DOM 读写与 `nodeDragPreview.js` 封装进 `SvgViewportHost`。
  3. 改造 [`canvas_pan_controller.js`](../../src/ui/canvas_pan_controller.js)、`wheel_gesture_controller.js`、`canvas_resize_controller.js`、`canvas_node_drag_controller.js` 与 `compare_workspace_controller.js` 消费 `ViewportHost`（保留对老测试的兼容包装，先在纯 SVG 模式下跑通全部 1,500+ 单测与全部浏览器 E2E，验证 0 回归）。

#### `WP-07`：Canvas 2D 三层合成引擎、DPR 管理与分级 LOD
- **方法**：
  1. 新建 `src/render/canvas/canvas_theme_tokens.js`：
     - 挂载或主题切换时从 `getComputedStyle(mountElement)` 一次性读取并缓存现有 [`styles.css`](../../styles.css) 的 CSS 变量（节点填充、描边、`--selected`、时序关键红、普通时序色、总线色、文字字体与颜色），确保 Canvas 2D 视觉配色与 SVG 完全统一、无硬编码皮肤漂移。
  2. 新建 `src/render/canvas/canvas_viewport_host.js` 与 `src/render/canvas/canvas_renderer.js`：
     - **三层 DOM 结构**（挂载在 `mountElement` 内，绝对定位叠放，总 DOM 节点数恒为 **≤ 5 个**，无论图有 4K 还是 50K 单元！）：
       1. `<canvas class="schematic-canvas-base">`（Layer 1：底图）
       2. `<canvas class="schematic-canvas-overlay">`（Layer 2：选中/悬停/Path/Compare 高亮）
       3. `<canvas class="schematic-canvas-gesture">`（Layer 3：Adjust 拖拽中单个节点及预览橡皮筋线）
       4. `<div class="schematic-a11y-proxy" role="img" tabindex="0" aria-label="...">`（无障碍与键盘焦点代理，供快捷键和屏幕阅读器使用）。
     - **高 DPI 与尺寸监听**：
       - 同步 `window.devicePixelRatio`（含 `matchMedia` 监听跨屏 DPR 变化），按 `Math.ceil(cssWidth * dpr)` 设置 canvas 物理像素并通过 `ctx.setTransform(dpr, 0, 0, dpr, 0, 0)` 绘制，保证 Retina/125%/150% Windows 缩放下线条与文字锐利清晰。
       - 防御浏览器最大 Canvas 尺寸上限（如 Chrome 单边 16,384px）：Canvas 尺寸始终只等于**可视视口尺寸（如 1440×900）**，绝不按整张大图逻辑尺寸（如 40,000×20,000）创建超大 Canvas！每次仅绘制当前视口投影范围内的图元。
     - **三档 LOD 与可取消分帧绘制**：
       - `scale < 0.25`（鸟瞰）：单元简化为彩色填充矩形（区分 `hinst`/寄存器/普通门/关键时序），导线按 1px 简化绘制（跳过连接点、桥接、箭头与全部文字）。
       - `0.25 <= scale < 0.65`（中景）：完整门外轮廓、粗总线、连接点；隐藏所有次级文字（引脚名、线网标签、元信息、时序字）。
       - `scale >= 0.65`（精读）：100% 全细节绘制。
       - **分帧切片调度**：单次重绘若可见图元 > 6,000（如 44K 全图 `Fit view`），以时间片（每帧 ≤ 10ms）通过 `requestAnimationFrame` 分批画完，期间任何新平移/缩放/切模块立即递增 `paintEpoch` 取消旧批次，永不卡死主线程。
     - **手势期间零阻塞策略**：
       - 持续平移或滚轮缩放期间，先对当前 Layer 1 位图应用瞬态 CSS `transform: translate(...) scale(...)` 预览（帧率锁定 60fps），并在空闲 80–120ms 或松手瞬间执行清晰重绘；若视口内可见图元数 < 1,500（局部放大时），直接每帧实时清晰重绘，完全无模糊过渡。

#### `WP-08`：Canvas 2D 全量图形语义（100% 覆盖 v1.8.0 与并行特性）
- **方法**（拆分为三个职责单一的纯绘制器，每文件控制在 300 行以内）：
  1. `src/render/canvas/canvas_node_painter.js`：
     - 端口（`input`/`output`/`focus-input`/`focus-output` 五边形）、`constant`/`implicit`、`hub` 实心圆、`hinst` 双边框/头部标识。
     - `Rectangles` 与 `Conventional` 标准门形（AND/NAND/OR/NOR/XOR/XNOR/BUF/INV 贝塞尔曲线路径 + 反相气泡 + 顶部选择端梯形 MUX）。
     - 算子圆形符号（`+`、`×`、`<<` 等）及 `unverified` / `interface mismatch` 标记；兼容并行开发的 RTL `always` 节点轮廓。
     - 引脚小圆点、引脚标签、单元类型/实例名截断（复用既有测量宽度，禁止在每帧调用 `ctx.measureText` 扫全图！）。
     - 时序徽标（`timing-critical` / `timing-annotated` 带白色描边halo增强可读性）与 Compare 差异边框色。
  2. `src/render/canvas/canvas_bus_painter.js`：
     - 绘制 Split / Join 总线适配器主干、分支抽头线与抽头位号标签（`[7:4]`、`[3:0]`）。
  3. `src/render/canvas/canvas_wire_painter.js`：
     - 批量按样式分组绘制正交线段（减少 `ctx.strokeStyle` / `ctx.lineWidth` 状态切换次数）：普通细线、3px 粗总线（`bus-wire`）、时序高亮线、连接点圆点（`junctions`）或跨线桥接半圆弧（`bridges`）、方向箭头与已避障线网标签。
     - 在 Layer 2（高亮层）支持按 `wireItemsByNet` / `wireItemsByEdgeId` 只重绘被选中的单条线网或 `net:a[7:4]` 子区间线段及选中节点外轮廓（2.6px `--selected`）。

#### `WP-09`：Canvas 2D HitTest、Adjust Overlay、Compare 同步与自动阈值切换
- **方法**：
  1. `src/render/canvas/canvas_hit_test.js`：把屏幕 `(clientX, clientY)` 经当前 `transform` 转为场景坐标 `(sx, sy)`，设置与缩放无关的屏幕命中容差 `sceneTolerance = 6 / Math.max(scale, 0.25)`，查询 `SceneSpatialIndex.hitTestPoint` 返回统一命中对象（含 `pin` 与 `bus-tap`）。
  2. `src/render/canvas/canvas_drag_overlay.js`：
     - Adjust 拖拽按下时：隐藏 Layer 1 中该被拖节点（或置半透明），在 Layer 3 仅绘制该 1 个移动中节点及关联端点的实时橡皮筋线（每帧耗时 < 0.5ms）。
     - 松手后：走现有增量重布线管线更新 `graph` → 更新 `DisplayScene` 对应节点与重布边并增量刷新受影响的网格桶 → 重绘 Layer 1 & Layer 2。
  3. **自动后端切换与降级**：
     - 在 [`workspace_render_controller.js`](../../src/app/workspace_render_controller.js) 与 `compare_workspace_controller.js` 共用的渲染入口引入 `resolveRenderBackend(graph, preference)`：
       - `Simple` 冻结布局器强制 `"svg"`。
       - 显式偏好为 `"svg"` 或 `"canvas"` 时尊重偏好（支持 UI 设置项、URL/CLI 测试参数及远程命令 `display renderer <auto|svg|canvas>`）。
       - `"auto"` 默认规则：`viewMode === "whole" && (nodeCount > 2000 || wireSegmentCount > 15000)` 选 `"canvas"`，否则 `"svg"`。
     - 监听 `webglcontextlost` 对应的 `contextlost` 事件及 `getContext("2d") === null` 异常：触发时记录 Process Log `render.canvas-context-lost` 并无缝重建为 `SvgViewportHost`。
  4. **导出与 E2E 可测试性**：
     - `Export SVG` 始终调用现有 [`svgExport.js`](../../src/render/svgExport.js)（读完整 `graph`/`DisplayScene`），与前端是否为 Canvas 2D 无关。
     - 在 `mountElement` 上提供只读调试钩子（如 `mountElement.__ngbViewportInspect()`，仅返回当前后端类型、可见节点数、当前选区与 `hitTest` 代理），使 Playwright E2E 无需穿透私有闭包即可验证 Canvas 2D 的精准命中与几何一致性。

---

### Phase 3：DC GUI 核心层次视图（`Hierarchy Overview` + `Cross-Hierarchy Path View`）

#### `WP-10`：`Hierarchy Overview` 派生图算法与胶合连接摘要
- **契约扩展**：
  - 在 [`src/contracts/view_query.js`](../../src/contracts/view_query.js) 与 [`src/foundation/view_policy.js`](../../src/foundation/view_policy.js) 的 `VIEW_MODES` 中加入 `"hierarchy-overview"`。
  - 在 `persistence/` 的 session codec 中保持版本向后兼容（不支持该模式的旧快照正常回退 `"whole"`）。
- **算法方法**（新建 `src/domains/netlist/hierarchy_overview.js`）：
  1. **输入**：当前模块的不可变 `fullGraph`、模块库 `moduleLibrary`、预算配置（默认 `maximumGlueDepth = 6`, `maximumGlueVisits = 4096`, `maximumSummaryEdges = 2000`）。**绝不修改 `fullGraph` 或 Netlist IR**。
  2. **锚点集合（Anchors）**：
     - 当前模块的 Primary Ports（`input` / `output` / `inout`）。
     - 当前模块内所有引用真实子模块定义的 `hinst` 实例（按稳定拓扑键 `canonicalId` 排序，确保置换不变性）。
     - 若模块内不存在任何子模块 `hinst` → 返回 `{ emptyReason: "no-submodules" }`，UI 禁用或提示改用 `Whole`/`Focused`。
  3. **有界连通摘要遍历**：
     - 以每个 Anchor 的输出端口为起点，在当前层 `fullGraph` 的叶子节点（非 Anchor cell）中做有界广度优先搜索（BFS，基于整数深度队列，不越过其他 `hinst` 边界，跳过常量 tie-cell 的无意义扇出爆炸）：
       - 深度为 `0`（仅经过 wire / `assign` alias / 纯接线 Split-Join）到达另一 Anchor → 归类为 **Direct 连接**，合并同对 `(srcAnchor, dstAnchor)` 的位宽与信号列表。
       - 深度 `1..maximumGlueDepth`（穿过叶子胶合逻辑门/寄存器）到达另一 Anchor → 归类为 **Glue-Abstracted 连接**，记录最小/最大逻辑级数 `minGlueDepth..maxGlueDepth`、聚合信号数、位宽估计与有界胶合单元样本（最多保留 32 个样本 ID + 总数，防止内存膨胀）。
     - 达到 `maximumGlueVisits` 或 `maximumSummaryEdges` 时立即停止并记录结构化诊断 `hierarchy.overview-truncated`（视图标为 `Partial`）。
  4. **输出**：标准 `SchematicGraph` 兼容派生图（`view: { mode: "hierarchy-overview", summaryStats, truncated }`），直接交给现有 `AnchorLayered` / `ELK` 布局与 `DisplayScene` 渲染——无需对布局器做任何特殊魔改！

#### `WP-11`：`Hierarchy Overview` 工作台入口、Search-first 引导与 Compare 联动
- **方法**：
  1. 新建 `src/ui/hierarchy_overview_controls.js`：在上下文栏模式切换增加 `Overview` 选项（无子模块时置灰并带 tooltip 说明）。
  2. 在 `workspace_candidate_render.js` 的 `Search-first` 大模块占位卡片中，当检测到当前模块含 `hinst` 时，直接显示主操作按钮 **`Open Hierarchy Overview (N submodules)`**，一秒鸟瞰架构。
  3. 在 Inspector 中支持点击任意 Glue-Abstracted 虚线边：展示两端的 `hinst`、信号计数、逻辑级数区间、胶合单元样本列表，并提供一键 **`Focus glue logic`** 按钮（以该批胶合单元种子直接切换至局部 `Focused` 视图）。
  4. 扩展 [`workbench_commands.json`](../../src/contracts/workbench_commands.json)：`view mode hierarchy-overview`，并确保 Compare A/B 两侧均可独立或同步切换至 `Hierarchy Overview` 并纳入 `View History`。

#### `WP-12`：`Cross-Hierarchy Path View` 跨层路径投影与轻量分组 Overlay
- **算法方法**（新建 `src/domains/netlist/cross_hierarchy_path.js`，扩展 [`show_path.js`](../../src/domains/netlist/show_path.js)）：
  1. **严格按需展开，绝不做全设计 Flatten**：
     - 输入：`design`、`ModuleConnectivityTemplate` 注册表、`starts[]`、`ends[]`（均支持 `HierarchicalObjectRef` 跨层端点）、预算限制（默认 `maximumVisibleNodes = 256`, `maximumCrossedLevels = 16`, `maximumVisitedStates = 8192`）及 `AbortSignal`。
     - 状态表示：每个图节点状态由 `(occurrencePathKey, localNodeId)` 唯一标识，避免同模块多实例状态合并冲突。
     - **正向 + 反向双向剪枝**：
       - 若同时提供 `starts` 与 `ends`：先从 `starts` 正向穿透 `hinst` Pin → 子模块 Primary Port / 子模块输出 Port → 父模块 `hinst` Pin 做有界前向可达集计算，再从 `ends` 反向穿透做后向可达集计算，取交集得到真实跨层路径并集（极大压缩无关分支）。
       - 仅提供一端时：沿指定方向穿透展开至自动边界或触达深度/节点预算。
     - 遇到黑盒、方向未知引脚或触发预算截断时，写入 `Unresolved logic boundaries` 与 `Partial` 诊断，不伪造连通性。
  2. **派生图投影与轻量层次分组 Overlay**：
     - 将交集中的真实叶子单元投影为标准派生图（节点 ID 编码 `occurrencePath` + `localId`，显示标签保留叶名 + 层次副标题，每个节点携带完整原 `HierarchicalObjectRef` 供一键 `Open in module` 回跳）。
     - 布局仍直接复用 `AnchorLayered` / `ELK`（零布局器侵入）。
     - 新建 `src/render/hierarchy_group_overlay.js`（同时支持 SVG 与 Canvas 2D）：在布局完成后，按同 `occurrencePath` 聚类计算节点外接矩形并绘制低饱和度虚线底框、左侧色条及左上角层次路径标题（如 `top/u_soc/u_cpu/u_alu`）；若同类节点被布局打散为多个不相邻簇，则按连通/邻近簇分段画框避免巨型框遮挡全图。
  3. **STA 关键路径直达**：若当前导入了跨层时序报告路径列表，在时序面板增加 `Open path schematic` 按钮，直接把该路径的起点/途经点/终点喂给 `cross_hierarchy_path.js` 一键出图。

---

### Phase 4：双向闭环与开源 `Live Data Provider Contract v1`

#### `WP-13`：本地 `Selection Event Stream`（SSE）与 Tcl 异步事件回调
- **方法**：
  1. 在控制服务端（Node `tools/workbench_events.mjs`、Python `tools/workbench_events.py`、C++ `native/launcher/WorkbenchEvents.h`）统一提供轻量只读 SSE 端点：
     - `GET /api/workbench/events?topics=selection,revision`（强制校验已有会话 token 与 `127.0.0.1` 回环来源，支持 `Last-Event-ID` 头部从环形缓冲区补发最近 128 条事件）。
     - **前端发射节流**：前端选区提交后由远程工作台桥接层以 80ms 去抖推送至本地服务，高频 hover 绝不推送；无订阅者时前端不发多余请求。
  2. 在 [`tools/eda/ngb.tcl`](../../tools/eda/ngb.tcl) 增加 `::ngb::OnSelection $state $callback` 与 `::ngb::OffSelection $state`：
     - 使用 Tcl 原生 `socket 127.0.0.1 $port` + `fconfigure -blocking 0` + `fileevent readable` 非阻塞接收 SSE 数据帧，解析后以 dict 回调业务 Tcl proc，完全不阻塞 EDA Shell 交互提示符。

#### `WP-14`：开源 `Live Data Provider Contract v1` 契约与 DTO 校验器
- **方法**：
  1. 编写规范文档 `docs/design/live_data_provider_contract_v1.md`，明确定义：
     - 协议版本（`ngb-provider/1.0`）、JSON-RPC 2.0 报文格式、标准错误码（`PROVIDER_UNREACHABLE`, `PROVIDER_TIMEOUT`, `PROVIDER_BUSY`, `PROVIDER_UNAUTHORIZED`, `STALE_REVISION`, `OBJECT_NOT_FOUND`, `BUDGET_EXCEEDED`, `CANCELLED`）。其中 `PROVIDER_BUSY` 用于真实单线程 C++/Tcl 综合工具正在执行优化 pass 独占写锁时的可重试告知。
     - 7 个核心只读方法（`provider.getCapabilities`, `design.getInfo`, `design.getHierarchy`, `design.getModuleGraph`, `design.traceSubgraph`, `timing.getOverlay`, `design.cancelRequest`）与 1 个可选版本推送流（`events.subscribe`）的完整请求/响应 JSON Schema。
     - **关键建模字段**（防止真实芯片网表失真）：每个对象强制携带 `canonicalId`、`displayName`、`escaped`；线网/端口携带 `range: { msb, lsb }` 与 `signalSpan`；引脚连接支持切片与拼接数组；`hinst` 携带 `parameterBinding`；`timing.getOverlay` 强制携带 `sourceRevision`、`staRunId`、`corner`、`mode`、`unit`。
  2. 新建 `src/contracts/data_provider.js`：纯 JS 零依赖的运行期 DTO 校验与归一化器，拒绝非法字段、越界位宽与原型污染键，并抛出带精确字段路径的 `ProviderDtoError`。

#### `WP-15`：启动器本地安全代理与前端 `ProviderClient` / DTO→IR 适配层
- **核心防漂移架构（解决 `A04`）**：
  - 启动器（Node / Python / C++ / Windows）**绝不解析网表 DTO**！只增加最小参数 `--provider <url>`（以及从环境变量 `NGB_PROVIDER_TOKEN` 或 `--provider-token-fd` 读取令牌，**严禁将令牌作为明文 CLI 参数传入以防 `ps` 泄漏**）：
    1. 启动校验：强制解析 `<url>` 仅允许 `http://127.0.0.1:<port>` 或 `http://[::1]:<port>`（拒绝任意非回环 IP/域名，防 SSRF）。
    2. 透明转发：将前端发往 `/api/provider/rpc` 与 `/api/provider/events` 的已鉴权请求透传给 `<url>`，自动注入 `Authorization: Bearer <token>`，强制单次响应大小上限（如 32 MiB）与超时取消。
- **前端接入**：
  1. 新建 `src/platform/provider_client.js`：封装 JSON-RPC 调用、`AbortController` 联动 `design.cancelRequest`、超时保护与结构化错误包装。
  2. 新建 `src/domains/netlist/provider_ir_adapter.js`：将经过 `data_provider.js` 校验的模块 DTO 转换为符合 [`src/contracts/document.js`](../../src/contracts/document.js) 与 Netlist IR 的不可变 `Module` / `Design` 对象（**完全不修改下游分析、布局与渲染层**）；支持 `design.getHierarchy` 懒加载模式挂载到 `module_hierarchy_controller.js`。

#### `WP-16`：开源 `Mock Provider`、时序新鲜度校验与全流程 E2E
- **方法**：
  1. 新建 `src/timing/timing_freshness.js`：比对当前 `DocumentEnvelope.sourceRevision` 与 `TimingOverlay.sourceRevision`。一旦网表版本前进（如 ECO 后 `rev 10 -> rev 11`），立即在时序面板与画布状态条显示 **`Stale timing (rev 10 ≠ current rev 11)`** 警示并将旧徽标降级为灰显/禁用误导性红标，直至拉取到匹配版本的新时序快照。
  2. 新建 `tools/mock_eda_provider.mjs`：纯 Node.js 标准库实现的虚构层次化 EDA 内存服务端（内置多层次、多 bit 总线、参数化多实例、转义名、可模拟 ECO 版本递增 `rev 1 -> rev 2`、可模拟慢查询取消与故障注入）。
  3. 编写 `tests/e2e/live_provider_e2e.mjs`：用 `--provider` 启动真实服务 + 浏览器，不加载任何 `.v` 文件，完整跑通层次树懒加载 → `Hierarchy Overview` → Pin 级穿墙 → `Focused` → `Cross-Hierarchy Path` → 时序新鲜度告警 → 故障恢复全链路。

#### `WP-16b`：开源 Yosys Reference Adapter（真实综合 DB 参考适配与压力验证）
- **立项目标**：避免只用 Mock Provider 造成“契约过度理想化、一接公司内部真实综合工具就返工”。利用开源 Yosys（ISC 许可，零涉密风险）的真实内存网表（`RTLIL::Design / Module / Cell / Wire / SigSpec`）与真实优化序列，端到端压测 `Contract v1`、Shell 联动与优化前后 Compare，并作为开源/内部接入的官方参考模板。
- **隔离红线**：
  - 严格存放在独立目录 `examples/yosys_adapter/`，**绝不进入 NGB 核心 `src/`，也不纳入默认 `npm test` 或离线发布包依赖**。
  - 提供独立可选测试入口（如 `npm run test:yosys-adapter`），检测到宿主安装有 `yosys` 时执行。
- **两档渐进实施方法**：
  1. **第一档（必做，轻量外部进程版）**：`examples/yosys_adapter/yosys_provider.py`（或 `.mjs`，零三方包依赖），驱动真实 Yosys 交互式会话（通过 `pyosys` 或 Yosys Tcl/JSON 内存通道），暴露完整的 `Live Data Provider Contract v1`：
     - 支持在真实综合流程 `read_verilog` → `hierarchy` → `proc` → `opt` → `techmap` → `abc` 每一步自动递增 `sourceRevision` 并推送 `revision.changed`；
     - 完整转换真实 RTLIL 边角数据：`$paramod\...` 参数特化模块、匿名网名（`$abc$`/`_0123_`）、多 bit `SigSpec` 混合常量/切片拼接（`{1'b0, a[3:1], 1'bz}`）、悬空未连引脚与黑盒；
     - 保留历史版本快照（`rev 1`、`rev 2`、`rev 3`）并基于线网/单元名保留信息生成真实 `cellMapping` 供 Phase 5 `Live Snapshot Compare` 与 `Mapping-Aware Compare` 压测；
     - 打通 `Selection Event Stream`：浏览器点选单元后通过 Tcl 回调向 Yosys Shell 发送 `select` / `stat`。
  2. **第二档（可选进阶，C++ 进程内 Plugin 骨架）**：`examples/yosys_adapter/cpp_plugin/`（`yosys -m ngb_provider.so`），直接读取进程内 `RTLIL::Design*` 起回环服务，用于专项验证单线程 C++ EDA 主循环下的写锁保护、`PROVIDER_BUSY` 语义、请求取消与零落盘大图序列化性能，为公司内部私有 C++ EDA Adapter 提供 1:1 同构参考。

---

### Phase 5：内部生态接入与进阶能力（开源预留 + 私有仓库落地）

#### `WP-17`：私有 EDA Adapter 接入指引与 Live Snapshot / Mapping-Aware Compare
- **开源仓库交付**：
  1. 新增 `src/domains/netlist/mapping_compare.js`：扩展现有 Compare 匹配流水线，当数据源提供 `cellMapping`（或可选导入的 JSON 映射文件）时，优先消费显式对象对应关系并按 5 类展示变化：`added` / `removed` / `replaced` / `rewired` / `restructured`；UI 明确标示“**结构映射（非形式化等价证明）**”。
  2. 支持从 Live Provider 直接选择同一设计的 `rev N`（A 侧）与 `rev N+1`（B 侧）发起双视图对比，并同步对照前后关键路径 Slack 变化。
  3. 提供一份虚构 EDA 工具的 C++ / Python 胶水接入示例文档（放在 `docs/guide/`，不含任何公司内部符号）。
- **公司私有仓库交付（独立于本仓库）**：
  - 实现 `Adapter Base`（回环 HTTP/JSON-RPC 服务、读写锁、内存快照隔离、日志脱敏）与针对公司自研综合/STA 工具的具体 Adapter，将内存 DB 映射到 `Contract v1`。

#### `WP-18`：只读 AI 语义工具层契约与 Physical Overlay 扩展预留
- **方法**：
  1. 编写 `docs/design/semantic_tool_layer_v1.md`：在现有 182 条命令和 Provider Contract 之上定义不超过 12 个高层语义工具（如 `find_critical_paths`, `inspect_object`, `trace_logic_cone`, `open_cross_hierarchy_path`, `compare_revisions`, `locate_and_highlight`），严格分三阶段授权（Phase A 纯只读查询 → Phase B 只读可视化定位 → Phase C 显式确认修改，默认关闭）。
  2. 新建 `src/contracts/physical_overlay.js`：预留只读物理属性 DTO（坐标、估算线长、拥塞度、单元密度），作为第二阶段物理设计开发者接入入口，不影响当前逻辑视图管线。

---

## 4. 开发与合并节奏建议

1. **禁止“大爆炸分支”**：按 `WP` 粒度独立提交与评审，每完成一个 `WP` 即运行对应聚焦测试 + `npm test` + `npm run test:architecture` + `npm run test:docs`。
2. **并行轨道建议**：
   - **轨道 1（立即可给内部团队试用）**：`WP-02`（低版本 glibc 构建） + `WP-03`（Shell `StartGui` 与 DC 快捷 Tcl） + `WP-04`（Pin 级双向穿墙）。
   - **轨道 2（渲染核心攻坚）**：`WP-01` → `WP-05` → `WP-06` → `WP-07` → `WP-08` → `WP-09`。
   - **轨道 3（契约先行）**：在轨道 2 推进期间，即可并行完成 `WP-14`（Provider Contract v1 文档与 Schema 评审），让内部 EDA 团队提前对齐接口。
3. **阶段退出严格按门禁签收**：每个 Phase 结束必须完成 [验收标准文档](./eda_platform_acceptance_criteria_2026_12.md) 中的对应 `AC` 与定量性能/日志核对，并将实测原始报告归档在本地忽略目录 `dc_runs/`，将结论摘要回填验收文档。
