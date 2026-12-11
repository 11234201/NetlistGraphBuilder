# EDA 层次化原理图平台演进计划（DC GUI 体验、双后端大图渲染与 Shell/Live Provider 集成）

> 创建日期：2026-12-08 · 最近更新：2026-12-10 · 状态：**Phase 0 – Phase 3 已完成合入主干**（`fc7023f1`–`bebeebac`）；Phase 4 – Phase 5 规划待实施（已纳入 Yosys 开源参考 Adapter 验证 `WP-16b`）
>
> 配套实施文档：[详细开发路线与工程方法（WP-01–WP-18）](./eda_platform_development_roadmap_and_methods_2026_12.md) · [详细验收标准与测试矩阵（AC-01–AC-18）](./eda_platform_acceptance_criteria_2026_12.md)
>
> 基线参照：`v1.8.0` 主干（已合入 [Wave 0–6 问题修复验收](./issue_remediation_acceptance_2026_11_25.md)、多 bit 总线与算子符号、182 条远程工作台命令、[`tools/eda/ngb.tcl`](../../tools/eda/ngb.tcl) 及默认 `AnchorLayered` 布局引擎）。本计划遵守 [AGENTS.md](../../AGENTS.md)、[架构边界](../ARCHITECTURE.md)、[开发与错误日志规范](../SKILLS_AND_RULES.md) 及 [Simple 冻结基线](./simple_layout_freeze_baseline.md)，并与并行演进中的 [RTL `always` 支持计划](./rtl_always_support_plan.md) 保持契约兼容。

---

## 1. 目标定位与源码基线核对

### 1.1 产品定位升级

将 `NetlistGraphBuilder` 从“离线门级网表文件查看器”升级为：

> **开源通用的 EDA 原理图可视化前端 + 可扩展 Data Provider 平台**

本计划围绕内部 EDA 工具链落地时的三个核心目标展开：

1. **看网表层次结构对标 DC GUI（Design Vision）**：补齐 Pin 级双向穿墙、独立 `Hierarchy Overview` 模块拓扑框图、以及 `Cross-Hierarchy Path View` 跨层级路径专用画布。
2. **双后端大图渲染（小中图 SVG + 大图 Canvas 2D）**：在保留完整 `Scene` 契约与无损离线 SVG 导出的前提下，根治超大规模 `Whole` 全图的 DOM 挂载超时、全图 `Fit view` 卡顿与选区全表扫描瓶颈。
3. **EDA Shell 启动无感集成与内存直连**：先通过零侵入 `start_gui` / DC 风格 Tcl 快捷封装和集群兼容矩阵实现“启动 Shell 即可一键看图”，再演进到 Selection Event Stream 双向联动，最终通过**开源 `Live Data Provider Contract` + 公司私有 `EDA Adapter`** 彻底告别“先 `write_verilog` 落盘再解析”。

### 1.2 基于当前源码的现状核对（避免重复造轮子）

经核对当前代码与历史验收记录，下表区分**已落地能力**与**真实增量缺口**：

| 能力项 | 当前仓库真实状态 | 本计划处理策略 |
| --- | --- | --- |
| 层次树、`hinst` 双击下钻、Occurrence chooser | **已实现**（[`module_hierarchy.js`](../../src/domains/netlist/module_hierarchy.js)，2000 节点 / 64 层有界保护，见 [导航教程](../guide/03-netlist-navigation-and-views.md)） | 直接复用，不重做 |
| 统一浏览历史（`Alt+Left/Right` / `Ctrl+Z`） | **已实现**（Stage 8 `R8-5`，事务化恢复模块、occurrence、viewport、selection、Focused roots、Compare 状态） | 直接复用，接入新穿墙与新视图 |
| Parent occurrence 向上查询 | **已实现基础能力**（Inspector > Hierarchy） | **升级**：补齐画布内 Pin 级双向穿墙 |
| Hierarchy-Only 模块框图 | **未实现**（且 `group-collapse` 已正式退役） | **新增**：独立派生视图 `Hierarchy Overview` |
| 跨层级路径专用画布 | **未实现**（[`show_path.js`](../../src/domains/netlist/show_path.js) 当前将 `hinst` 当作单节点不展开内部） | **新增**：按需跨层 `Cross-Hierarchy Path View` |
| 4K / 超大图前端渲染 | **Wave 6 已显著改善 4K 恢复**（缩放/平移恢复 P95 12.0/65.2ms，见 [验收记录](./issue_remediation_acceptance_2026_11_25.md)）；但 `sop_015`（44,248 项）SVG 初次挂载仍需 **~30s**，4K 单击选区扫描 `.edge` 仍 **122.7ms**，且 >10K 全图 DOM 仍存在硬天花板 | **升级（方案二）**：双后端渲染（≤ 阈值保持 SVG，超大 Whole 图切换 **Canvas 2D**） |
| `--parent-death` / `--port 0` / `--no-open` / SSH 转发 | **已实现**（见 [远程工作台指南](../guide/08-remote-workbench-and-eda.md)） | 直接复用，补齐 Shell `start_gui` 封装与低版本 glibc 构建矩阵 |
| `GUI → Shell` 选中对象查询 | **已实现主动拉取**（`selection get --json` 返回完整 `ObjectRef`） | **补充**：`Selection Event Stream` 主动事件推送 |
| 内存直连 EDA 数据库 | **未实现**（当前仅支持文件 / 文本流输入） | **新增**：开源 `Live Data Provider Contract v1` + Mock Provider（私有 Adapter 留在内部仓库） |
| 综合前后结构变化解释 | **当前 Compare 为启发式匹配** | **规划**：依托 Live Provider 的 `rev N` vs `rev N+1` 快照与可选 `cellMapping` 实现 Mapping-Aware Compare |

---

## 2. 调研补充：现有架构与工程中被忽略的 10 个关键问题

结合当前代码库审计（[`project_issue_list_2026_11_25.md`](../project_issue_list_2026_11_25.md)、[`svg_scene_renderer.js`](../../src/render/svg_scene_renderer.js)、[`schematic_selection_controller.js`](../../src/ui/schematic_selection_controller.js)、[`netlist_scene.js`](../../src/domains/netlist/netlist_scene.js)、[`linux_launcher_maintenance.md`](./linux_launcher_maintenance.md)），以下 10 类问题在前期讨论中被忽略或低估，本计划将其全部纳入硬设计约束：

1. **当前 `svg-scene.v1` 并非纯几何场景，且 UI 控制器直接耦合 SVG DOM**
   - [`svg_scene_renderer.js`](../../src/render/svg_scene_renderer.js) 输出的是 `svgElement(...)` 节点树；[`schematic_selection_controller.js`](../../src/ui/schematic_selection_controller.js) 直接执行 `container.querySelectorAll(".edge")`、`JSON.parse(sharedEdgeIds)` 和 `target.closest("[data-bus-tap-net]")`；平移/缩放/Adjust 拖拽/Compare 同步均直接读写 SVG DOM 属性。
   - **对策**：方案二绝不能只替换挂载函数，必须先抽离与 DOM 无关的 **`DisplayScene` 几何数据层** 与统一的 **`ViewportHost` 适配接口**，再分别挂载 SVG 与 Canvas 2D 后端。

2. **Canvas 2D 只能消除“渲染/挂载/交互卡顿”，不能消除超大规模平铺图的“布局耗时与堆内存”**
   - Wave 6 实测显示，`dp_020`（3,762 cell）的 `AnchorLayered` 布局耗时 **18.5s**、进程 RSS 峰值 **~1.2 GiB**；`sop_004` / `sop_015` 完整构建+拖动+聚焦耗时 **~98–99s**。
   - **对策**：区分**布局侧减规模**与**渲染侧去 DOM**。超过 10K 单元的平铺模块仍默认进入 `Search-first` / `Hierarchy Overview` / `Focused` 或由 EDA 侧 Live Provider 直接返回局部子图；只有用户显式打开大型 `Whole` 图（2K~50K）时，由 Canvas 2D 接管渲染，并在布局前明确提示规模与取消入口。

3. **Canvas 2D 必须完整承接 `v1.8.0` 全部图形语义（避免功能倒退）**
   - 仓库已上线多 bit 总线模式（`Buses` / `Bits`）、粗总线、Split / Join 总线适配器及抽头位号标签、算子圆形符号（`+`/`×`/`<<`）、`Conventional` 标准逻辑门与反相气泡、顶部选择端 MUX、连接点（junction dot）与桥接（bridge）、时序徽标（Critical/Annotated）及 Compare 差异状态；同时 RTL `always` 图形也在并行开发中。
   - **对策**：将节点符号绘制、总线适配器、导线样式和颜色令牌（从 CSS 变量读取并缓存）抽离为**共享几何/样式描述**，保证 Canvas 2D 与 SVG 后端及 [`svgExport.js`](../../src/render/svgExport.js) 视觉语义一致。

4. **跨层穿墙与框图必须严格支持多 bit 切片、拼接、参数化多实例化与转义标识符**
   - 真实综合网表存在 `.D({a[7:4], b})` 拼接连接、同模块不同参数绑定（[`parameter_occurrence.js`](../../src/netlist/parameter_occurrence.js)）及 DC/Genus 拍平转义标量网（如 `\reg[3:0] `）。历史上 `B14` 就曾出现向上追踪丢弃多位总线的缺陷。
   - **对策**：Pin 级穿墙、`Hierarchy Overview`、`Cross-Hierarchy Path View` 和 Live Provider DTO 均强制以 `canonicalId` + `escaped` + `signalSpan` + `occurrencePath` + `parameterBinding` 为身份依据，与显示名分离，严防转义名被误拆或注入 HTML/SVG。

5. **五语言远程协议维护负担与漂移风险（对应历史问题 `A04`）**
   - 当前远程工作台命令需在 Node.js、Python、C++11/17、C#、Tcl 五套代码间维护一致。若把 Live Data Provider 与事件流也在五套启动器里各自重写一遍，维护成本会失控。
   - **对策**：严格区分**控制面（Control Plane）**与**数据面（Data Plane）**。控制面继续以 [`workbench_commands.json`](../../src/contracts/workbench_commands.json) 为单一真源；数据面（Live Provider）仅在启动器层提供极薄的本地回环反代或将 `--provider` + 会话令牌注入前端配置，**不在 C++/Python/C#/Tcl 启动器中重复解析网表 DTO**。

6. **Canvas 2D 的高 DPI、Compare 双画布同步、Adjust 拖拽预览、无障碍与自动化测试**
   - 高分屏/跨屏切换 `devicePixelRatio` 变化易导致 Canvas 模糊；Compare 需双画布同步视口与跨侧点击居中；Adjust 拖拽不能每帧重绘 4 万条导线；现有 Playwright E2E 大量依赖 `.node[data-node-id]` DOM 选择器。
   - **对策**：采用 **3 层合成结构**（底图 Canvas + 选中/悬停/差异高亮 Canvas + 瞬态 Adjust Overlay）；监听 `devicePixelRatio` 变化自动重建画布缓冲；在 `ViewportHost` 上暴露统一只读检视与命中查询接口（供无障碍焦点代理、键盘导航及 E2E 测试复用），不破坏 Single/Compare 共享边界。

7. **Live Provider 下的版本一致性与时序新鲜度（ECO 脏数据误导风险）**
   - 工程师在 EDA Shell 执行 `size_cell` / `insert_buffer` / `resyn` 后，内存网表 `sourceRevision` 已递增，若界面仍叠加旧 STA Run 的 Slack 会直接误导分析。
   - **对策**：每份 `TimingOverlay` 必须绑定 `{ designId, sourceRevision, staRunId, corner, mode, unit }`；一旦网表版本变化，旧时序立即降级标示为 `Stale (rev N != rev N+1)`，禁止静默混显。

8. **内部计算集群的运行环境兼容与芯片 IP 保密红线**
   - [`linux_launcher_maintenance.md`](./linux_launcher_maintenance.md) 明确记录当前 Linux 单文件验证环境为 GCC 11.4 / glibc 2.35，未验证 CentOS 7（glibc 2.17）。若内部农场节点仍跑 CentOS 7 / RHEL 7，单文件启动将直接报 `GLIBC_2.xx not found`。
   - 芯片网表属于核心机密。
   - **对策**：建立 CentOS 7 / 低版本 glibc 容器构建与冒烟测试矩阵（静态链接 `libstdc++`/`libgcc`，核验 `objdump -T` 的最高 `GLIBC_` 符号版本）；所有服务与 Provider 强制仅绑定 `127.0.0.1`、`0600` 权限、`SO_PEERCRED`/UID 校验、会话级随机令牌、默认只读；严格遵守 `log_details.js` 脱敏，绝不将网表原文、完整图或敏感路径写入日志或 JSONL。

9. **控制文件行数天花板与静态依赖门禁约束**
   - 当前 [`main.js`](../../src/app/main.js) 为 `406/420` 行，主控制器大多在 `439–447/520` 行。
   - **对策**：所有新增能力必须按领域下沉至新模块（`src/render/canvas/`、`src/domains/netlist/`、`src/application/`、`src/ui/`），通过窄回调端口装配，**严禁上调行数天花板或破坏 `npm run test:architecture` 的零违规/零环要求**。

10. **AI / MCP 集成应构建在语义工具层之上，而非裸露 182 条 UI 命令**
    - 直接将 182 条细粒度工作台命令交给 LLM 极易造成参数幻觉、长链路失败和状态污染。
    - **对策**：后续 AI 联动放在独立的只读语义工具层（如 `inspect_object` / `trace_path` / `locate_in_gui` / `compare_revisions`），分“只读查询 → 可视化联动 → 显式确认修改”三阶段推进，不与本计划前期主干耦合。

---

## 3. 总体架构设计

### 3.1 模块 A：双后端渲染架构（SVG + Canvas 2D）

#### 3.1.1 数据流与契约解耦

保持 `parser / provider -> Netlist IR -> analysis -> layout -> DisplayScene -> RenderBackend -> UI` 单向数据流，**不修改 Parser、IR、AnchorLayered、ELK 或冻结的 Simple 布局器**：

```text
Positioned Graph (AnchorLayered / ELK / AIG)
        │
        ▼
  DisplayScene (渲染无关的结构化几何场景 + 空间索引)
    ├── nodes[]       (bounds, kind, gateKind, symbolSpec, ports[], timingBadge, busAdapter, states)
    ├── wireItems[]   (segments[], paintPoints[], net, selectionNet, sharedEdgeIds, busWidth, junctions/bridges, labelPoint)
    ├── bounds        (width, height)
    └── spatialIndex  (按固定网格分块的 node / pin / segment / busTap 索引)
        │
        ├──► [Backend = "svg"]     -> 现有 progressiveSvgRenderer + svg_scene_renderer (≤ 阈值 / Focused / Path / Simple)
        ├──► [Backend = "canvas"]  -> 新增 Canvas2dSceneRenderer + 3 层合成画布 (超大 Whole 图)
        └──► [Export SVG]          -> 始终由 DisplayScene / svgRenderer -> svgExport.js 无损导出
```

#### 3.1.2 自动切换策略与显式覆写

| 场景 | 默认渲染后端 | 说明 |
| --- | --- | --- |
| `Whole` 图且 `nodeCount <= 2000 && wireSegmentCount <= 15000` | `svg` | 实测 1K–2K 规模 SVG 足够丝滑且交互零差异 |
| `Whole` 图且 `nodeCount > 2000 || wireSegmentCount > 15000`（如 4K、`dp_020`、`sop_015`、10K+） | `canvas` | 消除 30s DOM 挂载、消除 `Fit view` 全屏卡顿、消除 122ms 选区遍历 |
| `Focused` / `Cross-Hierarchy Path View` / `Hierarchy Overview` | `svg`（超阈值可同样回退 `canvas`） | 节点数通常在 20~500 之间，SVG 体验最佳 |
| 历史兼容 `Simple` 冻结路径 | 强制 `svg` | 确保 G3 冻结对照 100% 零变动 |
| 显式设置 / 测试参数（`renderer: "auto" \| "svg" \| "canvas"`） | 按显式值 | 用于视觉一致性回归测试、性能 A/B 基准与故障降级 |

> **降级安全**：若浏览器 Canvas 2D 上下文获取失败或触发 `contextlost` 且无法恢复，自动记录结构化 Process Log `warning` 并安全回退到渐进式 SVG 后端，不崩溃、不丢失当前文档状态。

#### 3.1.3 Canvas 2D 三层合成与分级 LOD 策略

为同时满足 `Fit view` 全局鸟瞰（数万对象全在屏内）与局部放大精细阅读，Canvas 2D 拆为三层：

1. **Layer 1（底图 Canvas）**：
   - 使用与屏幕像素对齐的 `devicePixelRatio` 缓冲。
   - **分级 LOD**：
     - `scale < 0.25`（极远鸟瞰）：只绘制单元填充色块（区分普通门 / 寄存器 / `hinst` / 关键时序红框）与简化导线主干，跳过文字、引脚点、箭头、连接点与桥接。
     - `0.25 <= scale < 0.65`（中景）：绘制完整门外轮廓（含 `Conventional` 符号与算子圆）、正交导线、粗总线与连接点；隐藏引脚文字、线网标签、单元元信息与时序文字（对齐现有 SVG `0.65` LOD 语义）。
     - `scale >= 0.65`（近景阅读）：全细节绘制，包含所有引脚名、线网避障标签、Split/Join 抽头位号、时序徽标、反相气泡与门类型文字。
   - **渐进分帧渲染**：即使 50K 节点在 `Fit view` 下也能按帧预算（如每帧 ≤ 12ms）分批落盘至离屏底图或直接视口裁剪绘制，可随时被新的平移/缩放/切模块取消（接入现有 `renderGeneration`）。
2. **Layer 2（交互高亮 Canvas）**：
   - 专门绘制当前 `selection`（选中节点轮廓、选中整条线网及 `net:a[7:4]` 多 bit 子区间高亮）、`hover` 反馈、Show Path 路径高亮与 Compare 差异高亮。
   - 切换选中对象时，**无需重绘 Layer 1**，通过 `DisplayScene` 索引 `O(k)`（`k` 为该线网实际段数）直接重绘 Layer 2，将 4K 单击选区延迟从 122.7ms 降至 **< 16ms**。
3. **Layer 3（瞬态手势 Overlay）**：
   - **平移 / 缩放手势期间**：对已绘制的 Layer 1 位图直接应用轻量 CSS `transform` 预览（0 帧阻塞），手势空闲/结束时 1 帧重绘当前清晰视口（彻底消灭缩放恢复 299ms 停顿）。
   - **Adjust 节点拖拽期间**：仅在 Overlay 层渲染被拖动的 1 个节点及关联橡皮筋预览线，松手后复用现有局部增量重布线提交，更新受影响的空间索引桶并重绘视口。

#### 3.1.4 统一 `ViewportHost` 与命中检测契约

在 `src/ui/` 抽离 `ViewportHost` 接口（SVG 与 Canvas 2D 各实现一个适配器），使以下共享模块完全脱离 SVG DOM 细节：
- 视口变换与尺寸补偿：`canvas_pan_controller.js`、`wheel_gesture_controller.js`、`canvas_resize_controller.js`、`workbench_viewport_bridge.js`。
- 选区与高亮：`schematic_selection_controller.js`、`compare_workspace_controller.js`。
- 节点拖拽与校准：`canvas_node_drag_controller.js`、`nodeDragPreview.js`。
- **统一命中检测 `hitTest(clientX, clientY)`**（按优先级返回最高层命中目标）：
  1. `bus-tap`（Split/Join 抽头位号区，含 `busTapNet` / `signalSpan`）
  2. `pin`（单元/子模块 `hinst` 引脚命中圆与引脚名区域，含 `nodeId` / `pinName` / `direction` / `net`）—— **直接支撑 Pin 级双向穿墙**
  3. `node`（Port / Cell / `hinst` / Operator / Hub / Split-Join 框体）
  4. `wire`（正交线段与避障标签，含 `edgeId` / `net` / `selectionNet` / `sharedEdgeIds`）
  5. `empty`（空白画布）

---

### 3.2 模块 B：DC GUI 级网表层次调试体验

#### 3.2.1 B1：Pin 级双向“穿墙”（Hinst Pin ↔ Child Primary Port）

完全复用 [`hierarchy_connectivity.js`](../../src/domains/netlist/hierarchy_connectivity.js) 的 `ModuleConnectivityTemplate`、`HierarchicalObjectRef` 与统一 `View History`：

- **向下穿墙（Parent `hinst` Pin → Child Primary Port）**：
  - 触发：在父模块画布双击（或右键菜单 `Step into pin`）某个 `hinst` 的具体 **Pin**（非空白框体）。
  - 行为：解析目标子模块与新的 `occurrencePath = [...currentOccurrencePath, hinstCanonicalName]`，映射对应的子模块 Primary Port（保留多 bit `signalSpan` 或位切片映射）；进入子模块上下文后：
    - 若目标 Port 已在当前子模块画布中可见 → 直接选中并居中放大。
    - 若子模块为大模块默认进入 `Search-first` → 自动以该 Primary Port 的直接驱动/负载建立 `Focused` 视图并居中定位，让工程师“穿过去立刻看到内部接了什么门”。
  - 历史栈：记作单次事务，按 `Alt+Left` 完整退回父模块原视口与 `hinst` Pin 选区。
- **向上穿墙（Child Primary Port → Parent `hinst` Pin & Net）**：
  - 触发：在子模块画布双击（或右键 `Step out to parent`）某个 **Primary Port**。
  - 行为：
    - 若当前已有明确非空 `occurrencePath` → Pop 到父层 `occurrencePath`，利用 `followPortEndpoint` 定位父模块中对应的 `hinst` Pin 及所有关联父层线网（完整支持多 bit 总线、拼接 `{a, b}` 与 `assign` 别名回溯），自动居中并高亮；若父模块处于 `Search-first` 则以该 `hinst`/父层 net 建立 `Focused`。
    - 若当前是以 Module Definition 方式打开且存在多个父实例化 → 复用已有 `Occurrence chooser` 显式弹窗让用户选择父实例路径，不猜测。
    - 若已是顶层根模块 → 给出温和提示（`Already at top-level module`），不记错误日志。

#### 3.2.2 B2：独立派生视图 `Hierarchy Overview`（模块级层次框图）

遵循 `AGENTS.md`（不复活 `group-collapse`、不修改 Netlist IR），作为与 `whole` / `focused` / `search-first` 并列的独立视图模式 `viewMode: "hierarchy-overview"`：

- **落点模块**：新增 `src/domains/netlist/hierarchy_overview.js`，纳入 `netlist_graph_projection.js` 与 `view_query.js` 契约。
- **派生图内容**：
  - **节点**：仅保留当前模块的 **Primary Ports** 与直接例化的 **子模块 `hinst`**（不渲染散落叶子标准单元）；每个 `hinst` 节点显示实例名、子模块名、子模块规模摘要（叶子数 / 子 `hinst` 数）及（若有时序）边界最差 Slack。
  - **连接摘要边**：
    - **Direct 实线**：`hinst A` / Primary Port 与 `hinst B` / Primary Port 直接相连（含穿透 `assign` 别名与纯接线 Split/Join），保留合并总线位宽标签。
    - **Glue-Abstracted 虚线**：两子模块间经过当前层胶合逻辑（Buffer/Inverter/组合门/寄存器）连通。使用与 `hierarchy_connectivity.js` 相同的有界队列遍历（配置 `maximumGlueDepth`、`maximumGlueVisits` 与 `maximumSummaryEdges` 预算），在边上标注 `N signals · W bits · d1..d2 glue levels`；点击该虚线边可在 Inspector 查看穿过的胶合信号与胶合单元样例，并支持一键 `Focus glue logic` 切入局部 `Focused` 视图查看真实门电路。
  - **边界透明**：触发预算截断或遇到无定义黑盒时，显式写入 `diagnostics` 并展示 `Partial` 标识，不静默伪造连通性。
- **入口与联动**：
  - 在上下文栏视图模式切换中提供 `Overview`（仅当当前模块存在至少 1 个已定义子模块 `hinst` 时启用）。
  - 超大模块进入 `Search-first` 时，占位卡片直接提供两个主操作：**① 搜索/聚焦对象**、**② 查看层次框图（Hierarchy Overview）**。
  - 支持 Compare 双侧同时切换到 `Hierarchy Overview`，直观对比两个版本间顶层模块互连拓扑变化；支持远程命令 `view mode hierarchy-overview`。

#### 3.2.3 B3：跨层级路径专用画布 `Cross-Hierarchy Path View`

解决“关键时序路径或逻辑锥跨越 4–5 层子模块时，无法在一张图里连续排查”的核心痛点，**坚持按需局部投影、绝不做全设计 Flatten**：

- **落点模块**：扩展 `src/domains/netlist/show_path.js` 与新增 `src/domains/netlist/cross_hierarchy_path.js`。
- **触发入口**：
  1. 在 `Show Path` 查询面板勾选 `Across hierarchy`（支持指定跨越层数上限与最大逻辑门预算，默认如 `maxNodes = 256`, `maxDepth = 16`）。
  2. 在导入的 STA 时序报告/路径列表中，点击单条 Critical Path 的 `Open path schematic`。
  3. 远程命令扩展 `path apply --cross-hierarchy`。
- **核心算法与展示**：
  - 沿 `ModuleConnectivityTemplate` 与 `occurrencePath` 穿透 `hinst` 引脚和子模块 Primary Port，只提取起点到终点路径并集中的**真实叶子逻辑门、寄存器与穿过的边界端口标记**。
  - 每个投影节点保留完整的 `HierarchicalObjectRef`（含 `occurrencePath`、原模块名与 canonical ID）。
  - **轻量层次归属展示（Group Overlay）**：自动布局（`AnchorLayered` / `ELK`）仍按普通 DAG 排布以保证布线质量与零硬约束回归；在渲染阶段按连续同层次节点簇绘制极轻量背景虚线框与顶栏层次标签（如 `top/u_soc/u_cpu/u_alu`）及柔和色条，不强迫布局引擎做嵌套约束。
  - **回跳能力**：点击跨层路径画布中的任意逻辑门，Inspector 展示完整层次路径并提供 `Open in module` 按钮，一键切换回该门所属的真实模块上下文并居中定位。

---

### 3.3 模块 C：EDA Shell 启动体验与双向联动

#### 3.3.1 C1：零摩擦 Shell 启动封装与集群兼容（立即可用）

在复用现有 `--port 0 --no-open --parent-death --state-file` 与 `ready` JSON 协议的基础上，补齐内部推广的“最后一厘米”：

1. **强化 [`tools/eda/ngb.tcl`](../../tools/eda/ngb.tcl)（并配套提供薄 `ngb_shell.py` 模板）**：
   - 新增 `::ngb::StartGui`：
     - 自动在 `$TMPDIR`（或 `$HOME/.cache/ngb`）生成带用户与 PID 的唯一 `state-file`，省去开发者手动拼路径。
     - 自动识别环境：检测到 `$SSH_CONNECTION` 或无 `$DISPLAY`（Linux headless 集群）时自动启用 `--no-open`，并在终端打印带高亮/标准格式的 `pairUrl`（可直接被 VS Code Remote / Cursor / MobaXterm 自动识别并点击转发到本地浏览器）。
     - 支持 `--replace` / 复用同 Shell 已有会话，避免开发者连敲两次 `start_gui` 拉起两个孤立实例。
   - 封装 7 个 DC 风格高频快捷命令（隐藏底层 182 条命令细节）：
     - `gui_start` / `gui_stop`
     - `gui_open_module <mod>`
     - `gui_focus <inst_or_net> ?-fanin N? ?-fanout M?`
     - `gui_show_path -from <start> -to <end> ?-cross_hier?`
     - `gui_load_timing <file>`
     - `gui_get_selection ?-type instance|net|port?`（内部调用 `selection get --json`，直接返回干净的 Tcl list/dict，方便开发者写 `report_timing -through [gui_get_selection -type instance]`）。
2. **Linux 集群兼容性验证矩阵（CentOS 7 / RHEL 7）**：
   - 在 `tools/` 下增加基于低版本 glibc 容器（如 CentOS 7 / `manylinux2014` 对应 glibc 2.17）的构建脚本与校验项：
     - CMake 支持静态链接 `libstdc++` / `libgcc`（`-static-libstdc++ -static-libgcc` 可选开关）。
     - 产出后自动用 `objdump -T` / `readelf --version-info` 断言最高 `GLIBC_` 符号版本 ≤ `2.17`（面向旧集群发布包）。
     - 在低版本环境中执行 CTest + 真实 `tclsh 8.5/8.6` 冒烟。

#### 3.3.2 C2：Selection Event Stream（GUI → Shell 主动推送）

- **协议设计**：
  - 在本机回环控制服务增加只读 SSE 端点 `GET /api/workbench/events?token=...&topics=selection,revision`（或复用现有 IPC 通道，仅在有订阅者时活跃，零额外空转开销）。
  - 选区变化时推送有界事件（经过 80ms 去抖合并，不推高频 hover）：
    ```json
    {
      "eventId": 42,
      "type": "selection.changed",
      "sessionId": "s1",
      "pageId": "p1",
      "side": "single",
      "documentId": "doc-1",
      "documentRevision": 7,
      "selection": {
        "kind": "cell",
        "canonicalId": "cell:u_alu/u_add0",
        "occurrencePath": ["top", "u_soc", "u_cpu", "u_alu"],
        "moduleName": "alu",
        "signalSpan": null
      }
    }
    ```
  - 支持断线按 `Last-Event-ID` 恢复、事件去重与取消订阅；`ngb.tcl` 提供 `::ngb::OnSelection $state $callback` 异步事件钩子（基于 Tcl `fileevent` 非阻塞读流）。

---

### 3.4 模块 D：开源 `Live Data Provider Contract` + 私有 `EDA Adapter`

#### 3.4.1 开源与私有严格隔离边界

```text
┌─────────────────────────────────────────────────────────────────────────┐
│                    开源仓库：NetlistGraphBuilder                         │
│  src/contracts/data_provider.js  (版本化协议常量、DTO 校验、错误码)         │
│  src/platform/provider_client.js (HTTP/JSON-RPC 客户端、取消与超时管理)    │
│  src/domains/netlist/provider_ir_adapter.js (DTO -> Netlist IR / Timing)│
│  tools/mock_eda_provider.mjs     (开源 Mock Provider，驱动 CI 零依赖 E2E)
  examples/yosys_adapter/         (开源可选 Yosys Reference Adapter，真实综合 DB 验证)  │
└──────────────────────────────────▲──────────────────────────────────────┘
                                   │  仅本机 127.0.0.1 HTTP/JSON-RPC
                                   │  Bearer Token + 默认只读 + 无源码落盘
┌──────────────────────────────────▼──────────────────────────────────────┐
│                   公司内部私有仓库：Internal EDA Adapters                 │
│  Adapter Base (通用 JSON-RPC 服务、连接保活、锁保护、LRU 缓存)             │
│  ├── Synth Adapter (进程内直读综合 DB -> 导出拓扑/层次/ECO Mapping DTO)   │
│  ├── STA Adapter   (进程内直读时序图 -> 导出 Corner/Mode/Slack Overlay)   │
│  └── P&R Adapter   (远期：物理坐标/拥塞/估算线长 Overlay)                 │
└─────────────────────────────────────────────────────────────────────────┘
```

- **启动方式**：EDA 工具在进程内启动私有 Adapter 监听随机回环端口（`127.0.0.1:P`，生成会话令牌），随后拉起 NGB 单文件启动器并传入 `--provider http://127.0.0.1:P`（令牌通过环境变量或 stdin 传递，不暴露在 `ps` 命令行参数中！）。
- **避免五语言协议膨胀**：NGB 启动器（Node/Python/C++/Windows）仅把 `--provider` 代理到 `/api/provider/*`（附带本地令牌校验与本机地址白名单校验），**前端直接与规范化 JSON-RPC 交互**，启动器本身完全不解析网表 DTO。

#### 3.4.2 公共 Provider Contract v1 最小接口集

| 方法名 | 输入要点 | 输出要点 | 设计目标 |
| --- | --- | --- | --- |
| `provider.getCapabilities` | `{}` | `protocolVersion: "1.0"`, `providerName`, `capabilities[]`, `readOnly: true`, `limits` | 声明能力，前端按能力显隐功能 |
| `design.getInfo` | `{}` | `designId`, `sourceRevision`, `topModules[]`, `moduleCount`, `updatedAt` | 建立 Document 版本身份 |
| `design.getHierarchy` | `{ parentOccurrencePath, depth, limit, cursor }` | `nodes[]`（`instance`, `moduleName`, `canonicalPath`, `childCount`, `leafCount`, `isCycle`）, `truncated`, `nextCursor` | 千万门设计左侧树按需懒加载 |
| `design.getModuleGraph` | `{ moduleName, occurrencePath, revision, includeLeafCells }` | 完整模块 DTO：`ports[]`, `cells[]`（含 `isHinst` / `parameterBinding`）, `nets[]`（含位宽/escaped）, `connections[]`（含 `signalSpan` / 切片拼接）, `assigns[]`, `diagnostics[]` | 跳过 Verilog 生成与解析，直接转 Netlist IR；`includeLeafCells=false` 时毫秒级支撑 `Hierarchy Overview` |
| `design.traceSubgraph` | `{ queryKind: "cone" \| "path", roots/starts/ends, faninDepth, fanoutDepth, crossHierarchy, maxNodes, revision, requestId }` | 局部子图 DTO + `boundaries[]` + `truncated` | 利用 EDA C++ 内存图遍历毫秒级返回逻辑锥或跨层路径 |
| `timing.getOverlay` | `{ scope, moduleName, occurrencePath, revision, corner, mode }` | `staRunId`, `sourceRevision`, `corner`, `mode`, `unit`, `records[]`, `paths[]` | 内存直拉时序并严格绑定版本防过期 |
| `design.cancelRequest` | `{ requestId }` | `{ cancelled: true }` | 取消耗时 C++ 侧图查询，防止内存/CPU 空耗 |
| `events.subscribe`（可选） | `{ sinceRevision }` | `revision.changed`（含 `newRevision`, `changeSummary`, 可选 `cellMappingAvailable`） | 触发增量刷新或提示 `Compare rev N vs rev N+1` |

#### 3.4.3 版本一致性与 Mapping-Aware Compare 扩展接口（v1.1 预留）

- 当 `capabilities` 包含 `revisionSnapshots` 与 `cellMapping` 时，增加可选只读方法：
  - `design.getRevisionMapping({ baseRevision, targetRevision, moduleName })` → 返回对象对应表及分类（`added` / `removed` / `replaced` / `rewired` / `restructured`）。
- 前端 Compare 视图优先消费显式 `cellMapping`（明确标示为“结构映射来源：Provider Mapping”，继续与“形式化等价证明”严格区分），并支持点击变化簇一键进入局部 `Focused` 与前后 Slack 对照。

---

## 4. 分阶段实施路线图与交付里程碑

为控制风险、保持每轮改动可独立验收与回滚，拆为 **6 个阶段（Phase 0 – Phase 5）**：

| 阶段 | 主题 | 核心交付物 | 状态 / 预计周期 | 前置依赖 |
| --- | --- | --- | --- | --- |
| **Phase 0** | 基线固化与集群兼容摸底 | ① 大图渲染与选区基准脚本（覆盖 1K / 4K / `dp_020` / `sop_015`）；② 低版本 glibc（CentOS 7 / glibc 2.17）单文件构建脚本与验证环境 | **已完成**（`fc7023f1`） | 无 |
| **Phase 1** | 最快出体感：Shell 封装 + Pin 级双向穿墙 | ① `ngb.tcl` / `ngb_shell.py` 快捷封装与 SSH 自动识别；② 画布 Pin 级命中与双向穿墙（Hinst Pin ↔ Child Primary Port） | **已完成**（`19879680`） | Phase 0 |
| **Phase 2** | 方案二核心：DisplayScene 解耦 + 双后端 Canvas 2D 大图渲染器 | ① `DisplayScene` + `ViewportHost` 解耦；② Canvas 2D 三层合成、空间索引、分级 LOD、v1.8.0 图形全覆盖；③ `sop_015` 挂载 `6204→172.7ms`、DOM `196622→5`、平移/缩放 `6.0ms` | **已完成**（`f6d3ab8e`, `8b41fc0c`） | Phase 1 |
| **Phase 3** | DC GUI 核心层次视图：`Hierarchy Overview` + `Cross-Hierarchy Path View` | ① 独立派生视图 `Hierarchy Overview`；② `Cross-Hierarchy Path View` 跨层路径画布、STA 直达与轻量分组 Overlay | **已完成**（`2655a402`, `bebeebac`） | Phase 2 |
| **Phase 4** | 双向闭环、开源 Provider 契约与 Yosys 参考适配验证 | ① 本地 `Selection Event Stream`（SSE + Tcl 回调）；② 开源 `Live Data Provider Contract v1`、安全代理、DTO→IR 适配、时序新鲜度与 `Mock Provider`；③ 可选开源 **Yosys Reference Adapter（`WP-16b`）** 真实综合 DB 压力验证（零默认依赖） | 待实施（3–4 周） | Phase 1、Phase 3 |
| **Phase 5** | 内部私有 Adapter 与进阶生态（私有仓库为主） | ① 内部私有仓库落地首个真实自研 EDA Adapter（不落盘直读内存 DB）；② Live Snapshot Compare（`rev N` vs `rev N+1`）与 Mapping-Aware Compare；③ 按需评估 Physical Overlay 与只读 AI 语义分析工具层 | 待实施（按内部排期） | Phase 4 |

> **关键解耦点**：Phase 1 与 Phase 4b（契约文档/Schema 起草）可提前并行启动；Phase 2 的 Canvas 2D 必须严格通过视觉一致性和性能门禁后再扩大到默认阈值启用。

---

## 5. 错误日志、失败路径与验收门禁

严格执行 [AGENTS.md](../../AGENTS.md) 与 [SKILLS_AND_RULES.md 第 7 节](../SKILLS_AND_RULES.md#7-错误日志开发与验收要求)，日志与失败路径验收与功能代码**同批交付**。

### 5.1 新增失败与边界场景日志矩阵

| 场景 | 拥有边界 | 级别 | `operation` / `code` | 必须携带的脱敏上下文与处理结果 |
| --- | --- | --- | --- | --- |
| Canvas 2D 初始化失败或 `contextlost` | `workspace_render_controller` / Canvas Host | `warning`（降级成功）或 `error`（降级亦失败） | `render.canvas` / `render.canvas-context-lost` | `view`, `moduleName`, `requestId`, `nodeCount`, `fallbackBackend: "svg"`, `details.error`；不丢文档、保留可用画布 |
| Pin 级穿墙目标端口缺失或无父上下文 | 导航控制器 | `info`（顶层无父）/ `warning`（端口未绑定） | `hierarchy.step` / `hierarchy.pin-unresolved` | `moduleName`, `occurrencePath`, `pinName`, `outcome: "kept-current-view"`；不污染历史栈 |
| `Hierarchy Overview` 胶合摘要触发预算截断 | `hierarchy_overview` → 工作区边界 | `warning` | `hierarchy.overview` / `hierarchy.overview-truncated` | `moduleName`, `hinstCount`, `visitedGlueNodes`, `budget`, `outcome: "partial-result"` |
| `Cross-Hierarchy Path View` 超预算 / 含未解析方向边界 | `cross_hierarchy_path` → Show Path 边界 | `warning`（部分结果） / `info`（无路径） | `show-path.cross-hierarchy` / `show-path.budget-truncated` | `startsCount`, `endsCount`, `crossedLevels`, `unresolvedCount`, `outcome: "partial-result"`；无路径绝不记 `error` |
| Live Provider 连接失败、超时、鉴权失败、写锁繁忙或非法 DTO | `provider_client` → 导入/查询边界 | `warning`（`PROVIDER_BUSY` 可重试）/ `error` | `provider.request` / `provider.unreachable` \| `provider.timeout` \| `provider.busy` \| `provider.invalid-dto` | `providerMethod`, `requestId`, `documentRevision`, `httpStatus`, `details.error`；**禁止记录令牌或原始网表体**；保留旧可用画布 |
| Live Provider 时序快照与当前网表版本不一致 | 时序叠加边界 | `warning` | `timing.freshness` / `timing.stale-revision` | `documentRevision`, `timingRevision`, `staRunId`, `corner`, `mode`, `outcome: "marked-stale"` |
| 主动取消或被新请求替代（渲染 / 跨层追踪 / Provider RPC） | 对应协调边界 | `debug`（或不记录） | `*.cancelled` | 绝不记 `error`，绝不覆写新会话状态 |
| `Selection Event Stream` 断线重连 | 远程连接控制器 | `warning`（限频合并） | `workbench.events` / `events.disconnected` | `sessionId`, `lastEventId`, `retryAttempt`；连续重连合并，不刷屏 |

### 5.2 分项定量验收标准（在现有 `G1–G7` 门禁之上追加）

所有阶段均须先通过既有全局门禁：**G1**（`npm test`、`npm run test:architecture`、`npm run test:docs`）、**G2**（`MAPPED_CASE_NO_COLLAPSE=1 npm run test:mapped-hard` 47/47 零违规）、**G3**（Simple 冻结零变更）、**G4**（输入置换不变性与不可变集合）、**G5**（Process Log 边界注入测试 + 浏览器 JSONL 脱敏核对）、**G6**（多启动器协议与 Windows 离线包无外网请求）、**G7**（`main.js ≤ 420` 行、控制器 `≤ 520` 行、全仓 LF 换行）。

并追加以下 **4 项新增硬门禁**：

1. **门禁 N1（Canvas 2D 大图性能与视觉一致性）**：
   - `sop_015`（44,248 对象）Canvas 2D 初次渲染完成时间从现有 SVG 的 ~30s 降至 **< 1.5s**（不含自动布局时间）。
   - Windows Chrome 下 4K `Whole` 全图：单击选区反馈 P95 从 122.7ms 降至 **< 25ms**；平移/缩放持续帧 P95 **< 20ms**，松手恢复 **< 50ms**；`Fit view` 鸟瞰平移不发生 > 50ms 阻塞。
   - 同一验证样本（含 `Conventional` 门形、算子符号、多 bit `Buses`/`Bits` Split-Join、连接点、时序徽标与 Compare 差异）在 `svg` 与 `canvas` 后端间做几何命中点与离线导出 SVG 摘要比对：命中对象 100% 一致、导出 SVG 逐字节一致。
2. **门禁 N2（DC GUI 层次交互正确性）**：
   - 覆盖多 bit 拼接端口、参数化多实例化模块与转义标识符的 Pin 级双向穿墙单测 + E2E 全部通过，`Alt+Left/Right` 往返视口/选区零漂移。
   - `Hierarchy Overview` 与 `Cross-Hierarchy Path View` 通过输入数组乱序置换不变性测试，预算截断产生稳定 `Partial` 诊断，且 `groupCollapse` 零复活。
3. **门禁 N3（Shell 集成与低版本 Linux 兼容）**：
   - `ngb.tcl` 的 `StartGui`、DC 风格快捷命令、SSH 无桌面模式及 `OnSelection` 事件流在真实 `tclsh` 下通过 E2E（含管道重定向字符注入拦截）。
   - Linux 单文件发布构建在低版本 glibc 环境（目标 glibc 2.17 / CentOS 7 容器）编译并独立运行通过，`readelf` 符号版本校验无超限 glibc 依赖。
4. **门禁 N4（Provider 开源/私有隔离与安全）**：
   - 开源 `Mock Provider` 不依赖任何 Verilog 文件即可完整驱动 Single、层次树懒加载、Pin 穿墙、Focused、Cross-Hierarchy Path、Timing 新鲜度告警与 Compare。
   - 安全测试验证：非回环地址 `--provider` 默认拒绝、令牌不出现在命令行/日志/JSONL、Provider 异常或超时不破坏旧画布、开源仓库静态扫描零私有内部符号。

---

## 6. 明确不做的事项（Scope Guardrails）

为防止范围蔓延、破坏仓库简洁性，本计划明确**不做**：

- **不复活 `group-collapse`**：任何层次化视图一律采用独立派生图投影，不向 `Whole` 图加入节点折叠/展开状态机。
- **不做全设计 Flatten**：跨层追踪仅面向用户指定的路径或受限逻辑锥按需展开。
- **不修改冻结的 Simple 布局器**：Simple 保持只读与纯 SVG 渲染。
- **不引入前端打包器、npm 运行时依赖或 WebGL 重型引擎**：Canvas 2D 后端保持纯原生 ES Modules 与 100% 离线运行。
- **不在开源仓库耦合任何公司内部 EDA SDK、数据结构或真实设计网表**：私有适配代码严格存放在内部私有仓库。
- **不把 182 条底层 UI 命令直接当作 Data Provider 接口或直接暴露给 LLM**。
