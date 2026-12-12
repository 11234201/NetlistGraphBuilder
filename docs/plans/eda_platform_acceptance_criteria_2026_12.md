# EDA 层次化原理图平台详细验收标准与测试矩阵（2026-12）

> 配套主计划：[eda_platform_hierarchy_and_canvas_plan_2026_12.md](./eda_platform_hierarchy_and_canvas_plan_2026_12.md) · 配套开发路线与方法：[eda_platform_development_roadmap_and_methods_2026_12.md](./eda_platform_development_roadmap_and_methods_2026_12.md)
>
> 创建日期：2026-12-09 · 最近更新：2026-12-10 · 本文档为 `WP-01`–`WP-18` + `WP-16b` 提供可客观判定的全局门禁、逐工作包验收标准（`AC-01`–`AC-18` + `AC-16b`）、失败路径与日志验收清单以及阶段退出签收标准。**Phase 0 – Phase 3 已完成合入并附实测证据**。所有测试严格遵循 [AGENTS.md](../../AGENTS.md) 与 [SKILLS_AND_RULES.md 第 7 节](../SKILLS_AND_RULES.md#7-错误日志开发与验收要求)。

---

## 1. 全局强制门禁（`G1–G7` + 新增 `N1–N4`）

任何工作包合入主干前，涉及对应代码边界的全局门禁一律为硬通过线，不得豁免、不得通过删样本或拉长超时预算“改绿”：

| 门禁 | 适用范围 | 客观通过标准 | 验证命令 / 入口 |
| --- | --- | --- | --- |
| **G1 单元与静态架构** | 全部 JS/文档变更 | 全量单测 0 失败（新增缺陷/功能聚焦测试先红后绿）；AST 检查 `unresolved=0`、`boundaryViolations=0`、`cycles=0`；文档链接 `missing=0` | `npm test`、`npm run test:architecture`、`npm run test:docs` |
| **G2 映射网表硬约束** | Parser / IR / 图投影 / Layout / 渲染 | 47/47 mapped 全节点用例全部 `PASS`、`violations=0`、`layoutStatus="routed"`、默认 `DEFAULT_LAYOUT_PROVIDER_ID`（`native-layered`） | `MAPPED_CASE_NO_COLLAPSE=1 npm run test:mapped-hard` |
| **G3 Simple 冻结零变更** | 触及 `src/layout/` 或共享渲染/路由边界 | Simple 冻结模块零改动；47 个 mapped 用例 Simple 输出几何摘要与 [冻结基线](./issue_remediation_acceptance_2026_11_25.md#g3-冻结输出对照) 100% 一致；Simple 后端锁定 `svg` | Simple 专项单测 + 冻结 SHA-256 对照 |
| **G4 置换不变性与不可变性** | 图投影 / 穿墙 / 框图 / 跨层路径 / Provider | 打乱输入模块、实例、端口、边、时序记录数组顺序后，输出拓扑与布局摘要 100% 等价；源 IR、Netlist 模型与 Session 写入抛错 | [layout-determinism.test.js](../../tests/unit/layout-determinism.test.js) + 各新增乱序单测 |
| **G5 错误日志与脱敏** | 全部新增异步、渲染、导航、远程与 Provider 边界 | 落实 [SKILLS_AND_RULES.md §7.3](../SKILLS_AND_RULES.md#73-每项变更的完成标准)：边界注入测试校验 `operation`/`code`/归属与 `details.error` 原异常（含跨 Worker 栈与 `cause`）；正常空结果与取消不记 `error`；不覆盖旧可用画布；浏览器实测打开 Process Log 详情并导出 JSONL 核对无源码/令牌泄漏 | [failure_logging.test.js](../../tests/unit/failure_logging.test.js)、[process-log-e2e.mjs](../../tests/e2e/process-log-e2e.mjs) |
| **G6 多启动器与离线交付** | Node / Python / C++ / Tcl / Windows 离线包 | 四端启动器协议通过；Windows 离线包外网请求数 `0`、ELK/Viz/Graphviz/Expat 许可证 SHA-256 与源文件一致 | `npm run test:remote-protocol`、`npm run release:windows` |
| **G7 代码预算与仓库卫生** | 全部提交 | `src/app/main.js` ≤ 420 行、控制器 ≤ 520 行（严禁上调上限）；`git diff --check` 通过；全仓跟踪文本文件 0 CRLF / 0 混合换行 | `git diff --check`、`git ls-files --eol`、`npm test` |
| **N1 Canvas 2D 性能与等价性** | Phase 2（`WP-05`–`WP-09`） | `sop_015` 初次挂载 `< 1.5s`（对照基线 ~30s）；4K 单击选区 P95 `< 25ms`（对照 122.7ms）；4K 持续帧 P95 `< 20ms`、松手恢复 `< 50ms`；`svg` 与 `canvas` 命中 100% 一致、导出 SVG 逐字节一致 | `npm run benchmark:frontend` + `tests/e2e/canvas_backend_parity_e2e.mjs` |
| **N2 DC GUI 层次正确性** | Phase 1B & Phase 3（`WP-04`, `WP-10`–`WP-12`） | 多 bit 切片/拼接、参数化多实例、转义标识符下的 Pin 穿墙、`Hierarchy Overview`、`Cross-Hierarchy Path` 全部通过；`groupCollapse` 零复活 | 新增层次单测 + `tests/e2e/hierarchy_dc_workflow_e2e.mjs` |
| **N3 低版本 Linux 与 Shell 兼容** | Phase 0 & Phase 1A & Phase 4A | 兼容发布包 `readelf` 最高 `GLIBC_` 符号 ≤ `2.17`；真实 `tclsh 8.5/8.6` 跑通 `StartGui`、DC 快捷命令、SSH 无桌面与 `OnSelection` | `tools/build_linux_compat.sh` + `tests/e2e/native_cmake_e2e.py` |
| **N4 Provider 开源隔离与安全** | Phase 4B & Phase 5（`WP-14`–`WP-17`） | 非回环 `--provider` 一律拒绝；令牌绝不出现在 `ps` 命令行、Process Log 或 JSONL；开源仓库零私有 EDA SDK 符号；`Mock Provider` 零 `.v` 文件跑通全工作流 | `tests/e2e/live_provider_e2e.mjs` + 安全注入单测 |

---

## 2. 逐工作包详细验收标准（`AC-01` ~ `AC-18`）

### Phase 0：`AC-01` – `AC-02`

#### `AC-01`（对应 `WP-01`：大图性能基线固化）
- **测试样本**：1K / 4K 合成 Netlist、`dp_020_mapped.v`、`sop_015_mapped.v`（默认 `native-layered`、`noCollapse=true`、`Whole` 模式）。
- **功能与定量断言**：
  1. 单次命令可产出包含 5 轮有效数据（预热 1 轮 + 实测 5 轮）的基线 JSON，覆盖 4 项指标：初次挂载时间（ms）、节点与多段线网单击选区 P50/P95（ms）、`Fit view` 连续平移/缩放帧间隔 P50/P95 与恢复时间（ms）、DOM 节点数与 JS Heap 读数。
  2. 记录环境指纹（输入 SHA-256、浏览器版本、窗口尺寸、DPR、OS），连续重跑 2 次同快照指标方向稳定（波动在宿主噪声容差内）。
- **失败路径与日志**：目标元素未命中、页面报错或渲染超时必须将对应样本标记为 `FAILED` 并返回非零退出码，禁止吞错计入基线。
- **验证入口**：`tools/benchmark_canvas_baseline.mjs`、`npm run benchmark:frontend`，原始结果落盘至忽略目录 `dc_runs/canvas_perf_baseline/`。

#### `AC-02`（对应 `WP-02`：Linux 低版本 glibc 构建验证矩阵）
- **功能与定量断言**：
  1. 开启 `-DNGB_STATIC_LIBSTDCPP=ON` 编译产出的 Linux 单文件 `ngb` 在低版本环境（CentOS 7 / `manylinux2014` glibc 2.17）下通过 `readelf --version-info` 核验：所有 `GLIBC_*` 最高符号版本 `<= 2.17`，且无未满足的 `GLIBCXX_*` 动态依赖。
  2. 将单文件 `ngb` 拷贝到无源码、清空 `PATH` 中 Node/Python 的目录，独立通过 CTest 全部用例（`help`/`licenses`/`native-integration`/`tcl`）。
- **失败路径与日志**：若编译产物引入超限 glibc 符号，`tools/build_linux_compat.sh` 明确打印违规符号名与版本号并以非零码退出。
- **验证入口**：`tools/build_linux_compat.sh`、`tests/e2e/native_cmake_e2e.py`。

---

### Phase 1：`AC-03` – `AC-04`

#### `AC-03`（对应 `WP-03`：Shell `StartGui`、SSH 探测与 DC 风格 Tcl 快捷封装）
- **功能与定量断言**：
  1. 在真实 `tclsh` 中调用 `::ngb::StartGui`：未传 `-state` 时自动生成用户+PID 隔离的临时状态文件，返回合法 `pairUrl` 且自动附带 `--port 0 --parent-death`。
  2. 模拟 `$env(SSH_CONNECTION)` 存在或 `$env(DISPLAY)` 缺失场景：强制附加 `--no-open`，在 `stdout` 输出单行可点击 `http://127.0.0.1:<port>/...` 提示，不尝试拉起图形浏览器。
  3. 同一 Shell 连续调用两次 `gui_start`：第二次复用已有存活进程（PID 不变），不创建僵尸进程；传入 `-replace 1` 时旧进程被按身份安全关闭并启动新进程。
  4. 7 个 DC 风格快捷命令（`gui_start`/`gui_stop`/`gui_open_module`/`gui_focus`/`gui_show_path`/`gui_load_timing`/`gui_get_selection`）端到端生效；在 GUI 选中 cell/net/port 后，`gui_get_selection -type instance` 返回准确的 Tcl 名称列表（含转义名与带空格路径）。
  5. 保留既有 `::ngb::Start`/`Status`/`Stop`/`Connect`/`Cmd` 100% 向后兼容；`tools/eda/ngb_shell.py` 通过同等 Python 冒烟测试。
- **失败路径与日志**：
  - 传入含 `2>` / `|` / `<` / `&` 的恶意路径参数被立即拒绝并抛出清晰 Tcl 错误，不拉起子进程。
  - 启动器提前退出或服务不可达时，Tcl 抛出包含原生 stderr/错误码的异常，且不残留失效状态文件；父 `tclsh` 异常 `SIGKILL` 退出后，后台 `ngb` 在 3 秒内自动终止并清理私有会话目录。
- **验证入口**：新增 `tests/e2e/ngb_tcl_shell_e2e.py`、`tests/unit/ngb_shell_python.test.js`、`npm run test:remote-protocol`。

#### `AC-04`（对应 `WP-04`：Pin 级双向穿墙）
- **测试样本**：至少 3 层层次化网表，覆盖：① 多 bit 总线端口（`[7:0]`）；② 拼接与切片连接（`.D({a[7:4], b})`）；③ 同一子模块被例化 2 次且参数不同（`WIDTH=8` vs `WIDTH=16`）；④ 转义引脚/实例名（`\u_sub#0 `）；⑤ 黑盒无定义模块；⑥ 超大子模块（默认进入 `Search-first`）。
- **功能与定量断言**：
  1. **向下穿墙**：在父模块画布双击 `hinst` 的具体 Pin → 精确进入对应 `occurrencePath` 的子模块，自动选中并居中对应 Primary Port（切片连接保留对应 `signalSpan`）；双击 `hinst` 框体非引脚区域仍保持原有下钻行为。
  2. **大子模块穿墙落地**：目标子模块处于 `Search-first` 时，向下穿墙自动以目标 Primary Port 的直连驱动/负载建立 `Focused` 视图，绝不呈现空白画布。
  3. **向上穿墙**：在带 `occurrencePath` 的子模块双击 Primary Port → Pop 回父模块并居中高亮对应 `hinst` Pin 及全部关联父层线网（多 bit 拼接不丢 bit，对齐 `B14` 回归标准）。
  4. **歧义父实例处理**：通过模块下拉框打开多实例化子模块后双击 Primary Port → 弹出 `Occurrence chooser` 供选择，选择后准确跳转至对应父实例；不盲猜父实例。
  5. **历史栈往返**：穿墙操作记为单次事务；连续按 `Alt+Left` / `Alt+Right`，模块、occurrence 路径、选中态与视口 `(x, y, scale)` 逐项无漂移恢复。
  6. **Compare 同等生效**：在 Compare A/B 任意侧双击 Pin/Port 仅影响合法目标侧，不污染 Single 隐藏状态。
- **失败路径与日志**：
  - 在顶层根模块双击 Primary Port：状态栏提示已在顶层，Process Log **不记 `error`**（仅 `info` 或无日志），历史栈无新增条目。
  - 双击黑盒 `hinst` Pin 或未绑定端口：记录 `warning`（`operation="hierarchy.step"`, `code="hierarchy.pin-unresolved"`，带 `moduleName`/`occurrencePath`/`pinName`），保留当前画布与选区不变。
- **验证入口**：新增 `tests/unit/pin_hierarchy_jump.test.js`、`tests/e2e/pin_hierarchy_jump_e2e.mjs`、`npm run test:ui-workbench`。

---

### Phase 2：`AC-05` – `AC-09`（方案二：双后端 Canvas 2D 大图渲染）

#### `AC-05`（对应 `WP-05`：`DisplayScene` 几何契约与空间索引）
- **功能与定量断言**：
  1. `DisplayScene` 为只读冻结结构，完整保留节点几何、符号规格、多 bit 总线适配器、正交导线、连接点/桥接、时序徽标和 `wireItemsByNet`/`wireItemsByEdgeId` 索引。
  2. `SceneSpatialIndex` 覆盖全部 47 个 mapped 用例：
     - `queryViewport(fullBounds)` 返回的节点/导线集合与原图 100% 相等（零漏查、零重复）。
     - 随机抽样 500 个节点中心、引脚中心、线段中点与 Split/Join 抽头点调用 `hitTestPoint`，命中率 100% 且优先级严格满足 `bus-tap > pin > node > wire`。
     - 对 `sop_015`（44,248 对象）构建空间索引耗时 `< 50ms`，单次 `hitTestPoint` 耗时 `< 0.5ms`。
  3. 对 `DisplayScene` 外部调用修改属性或数组写入方法在严格模式下抛 `TypeError`（不可变性验证）。
- **失败路径与日志**：传入缺失 `bounds` 或非法非有限坐标的图数据时，`createDisplayScene` 抛出带明确 `code` 的结构化错误，不产出损坏索引。
- **验证入口**：新增 `tests/unit/display_scene.test.js`、`tests/unit/scene_spatial_index.test.js`。

#### `AC-06`（对应 `WP-06`：`ViewportHost` 抽象与 SVG 无回归迁移）
- **功能与定量断言**：
  1. `canvas_pan_controller.js`、`wheel_gesture_controller.js`、`canvas_resize_controller.js`、`canvas_node_drag_controller.js` 与 `schematic_selection_controller.js` 全部经 `ViewportHost` 工作，不再直接依赖裸 `<svg>` DOM 实现细节。
  2. 全量既有单测、UI Workbench E2E、Compare E2E、AIG E2E 与 Multibit E2E 100% 通过，性能无退化（与 `AC-01` 基线误差在 5% 以内）。
- **失败路径与日志**：容器尚未挂载或已销毁（`dispose()` 后）收到迟到 resize/pointer/wheel 回调时安全忽略，不抛未捕获异常、不污染新工作区。
- **验证入口**：`npm test`、`npm run test:ui-workbench`、`npm run test:multibit-browser`、`npm run test:aig-views`。

#### `AC-07`（对应 `WP-07`：Canvas 2D 三层合成、DPR 与分级 LOD）
- **功能与定量断言**：
  1. 挂载 `4K` 或 `sop_015`（44,248 对象）进入 Canvas 2D 后端时，画布容器内 DOM 元素总数恒定 `<= 8`（对照 SVG 的 61,456+ 个 DOM）。
  2. 分别在 `devicePixelRatio = 1`, `1.25`, `1.5`, `2` 下验证 `<canvas>` 物理宽高精确等于 `Math.ceil(cssSize * dpr)`，且不超过浏览器安全单边上限（Canvas 尺寸绑定视口而非逻辑图全尺寸）。
  3. 切换 `scale = 0.15`（鸟瞰）/ `0.45`（中景）/ `1.0`（精读）三档缩放：
     - `< 0.25` 跳过文字与细装饰，帧时间稳定 `< 16ms`；
     - `< 0.65` 隐藏引脚/线网/时序次级文字（与 SVG 0.65 策略一致）；
     - `>= 0.65` 完整恢复所有文字、引脚与连接点/桥接。
  4. 分帧重绘期间连续触发 10 次快速滚轮或切模块：旧 `paintEpoch` 被立即取消，最终画面严格匹配最新文档与视口（0 残影、0 旧图串入）。
- **失败路径与日志**：
  - 模拟 `canvas.getContext("2d")` 返回 `null` 或派发 `contextlost` 事件：捕获边界向 Process Log 写入 `warning`（`operation="render.canvas"`, `code="render.canvas-context-lost"`, `fallbackBackend="svg"` + `details.error`），并自动无缝切换至渐进式 SVG 渲染器完成展示。
  - 若降级 SVG 亦抛错，则写入 `error` 保留原始异常栈，且保留上一可用状态不白屏崩溃。
- **验证入口**：新增 `tests/unit/canvas_viewport_host.test.js`、`tests/e2e/canvas_lod_and_fallback_e2e.mjs`。

#### `AC-08`（对应 `WP-08`：Canvas 2D 全量图形语义与视觉等价）
- **测试样本**：构造覆盖全图元的“语义全集样例”：PI/PO、`hinst`、`constant`/`implicit`、`hub`、`Rectangles` vs `Conventional`（AND/NAND/OR/NOR/XOR/XNOR/BUF/INV + 顶选端梯形 MUX）、算子圆形符号（`+`/`×`/`<<` + `unverified`）、`Buses` 模式 Split/Join 抽头位号、`Bits` 展开、连接点 vs 桥接、Critical/Annotated 时序徽标、Compare 增删改差异态，以及在研 `rtl_always` 节点（若已合入主干）。
- **功能与定量断言**：
  1. 在 Canvas 2D 与 SVG 两种后端下分别渲染上述样例：
     - Canvas 渲染过程 0 异常、0 `NaN` 坐标调用、0 `ctx.measureText` 全图热循环。
     - 通过主题令牌读取的填充色/描边色/选中色与 SVG 计算样式一致。
     - 像素级截图关键特征核验（各图元中心采样点非背景色、选中态呈 `--selected` 橙红色、Critical 时序呈关键告警色）全部通过。
  2. 点击 **Export SVG** 时，无论当前处于 `svg` 还是 `canvas` 后端，导出的 `.svg` 文件内容 **SHA-256 逐字节相等**。
- **失败路径与日志**：单个异常图元携带畸形路径或缺失样式字段时，防御性回退默认描边并记录有界 `warning`，不中断整帧绘制。
- **验证入口**：新增 `tests/unit/canvas_painters.test.js`、`tests/e2e/canvas_backend_parity_e2e.mjs`。

#### `AC-09`（对应 `WP-09`：Canvas 2D HitTest、Adjust、Compare、性能门槛与自动切换）
- **功能与定量断言**：
  1. **命中等价**：在 `svg` 与 `canvas` 两种后端下，对同一样例的 50 个坐标点（含节点、Pin、导线、Split/Join 抽头、空白处）执行真实鼠标点击与双击，得到的选中对象 `ObjectRef`、Inspector 详情与穿墙行为 **100% 一致**。
  2. **Adjust 拖拽闭环**：在 Canvas 2D 后端下拖动节点，手势期间仅 Layer 3 移动（主线程 0 布局、0 全图重绘、0 保存）；松手后触发增量重布线，空间索引更新，再次点击新位置节点与新布导线均精准命中，Undo/Redo 正常恢复。
  3. **Compare 双画布**：两侧均超阈值（双 Canvas）、一大一小（一侧 SVG + 一侧 Canvas）两种组合下，同步平移/缩放、跨侧点击居中、Focused root 同步、Split 横竖切换均 100% 正常。
  4. **自动阈值与显式覆写**（2026-12-12 更新）。Netlist Whole、Focused 和 Show Path（含跨层、Live）按每侧最终显示图的节点数 `> 1000` 或物理线段数 `> 8000` 切到 Canvas。两者均未超过时使用 SVG。独立 Overview、旧 Simple、无 DisplayScene 和 Search-first 的处理及旧 Whole 基线见[阈值评估记录](renderer_auto_thresholds_2026_12.md)。验证 `display renderer <auto|svg|canvas>` 和 UI 设置项、真实挂载与故障回退。
  5. **硬性能门槛（对照 `AC-01` 同机 5 轮中位数/P95）**：
     - `sop_015`（44,248 对象）Canvas 2D 初次挂载完成耗时 **`< 1,500 ms`**（对比 SVG ~30,000 ms，提速 ≥ 20×）。
     - Windows Chrome 4K `Whole` 图：单击节点/线网选区反馈 P95 **`< 25 ms`**（对比 122.7 ms）；持续平移/缩放帧间隔 P95 **`< 20 ms`**；松手恢复 **`< 50 ms`**；`Fit view` 下连续平移 3 秒阻塞时间 **`< 20 ms`**。
     - 5 轮反复加载/切换文档后无明显 Canvas 内存泄漏（`dispose()` 显式将离屏/前景 canvas 宽高归零释放显存缓冲）。
- **失败路径与日志**：浏览器实测触发 Canvas 降级与非法远程参数 `display renderer invalid`（返回 `INVALID_ARGUMENT`），打开 Process Log 详情并导出 JSONL 核对字段完整且无原始源码。
- **验证入口**：`tests/e2e/canvas_backend_parity_e2e.mjs`、`npm run benchmark:frontend`、`npm run test:remote-full`。

---

### Phase 3：`AC-10` – `AC-12`（DC GUI 核心层次视图）

#### `AC-10`（对应 `WP-10`：`Hierarchy Overview` 派生图算法）
- **测试样本**：含 8 个子模块 `hinst` + 2,000 个胶合叶子单元（Buffer/AND/DFF/Tie-cell）的顶层网表，含直连多 bit 总线、经 1~4 级胶合逻辑相连、环路反馈以及纯叶子无子模块网表。
- **功能与定量断言**：
  1. 输出图只包含 Primary Ports 与直接子模块 `hinst`，叶子单元数 = `0`，原 `fullGraph` 与 Netlist IR 字节级未变异。
  2. 直连边准确合并多 bit 位宽并标注 `direct`；穿过胶合逻辑的边准确标注 `glue`、信号数与 `min..max` 逻辑级数区间，且胶合单元样本数组严格受上限截断（≤ 32 条）并保留真实总数。
  3. **置换不变性（G4）**：随机打乱输入模块中的 `cells`/`wires`/`assigns` 顺序 5 次，生成的 Overview 节点、边与级数摘要 100% 相同。
  4. **预算防护**：调低 `maximumGlueVisits` 触发截断时，计算在 `< 50ms` 内安全退出，返回 `truncated: true` 与结构化诊断。
  5. **零 `groupCollapse` 复活**：`collapseLargeGroups` / `expandedGroupIds` 绝不参与 Overview 计算。
- **失败路径与日志**：无子模块设计返回确定性 `emptyReason: "no-submodules"`（业务空态，**不记 `error`**）；预算截断向工作区边界汇报 `warning`（`operation="hierarchy.overview"`, `code="hierarchy.overview-truncated"`）。
- **验证入口**：新增 `tests/unit/hierarchy_overview.test.js`。

#### `AC-11`（对应 `WP-11`：`Hierarchy Overview` 工作台与 Compare 联动）
- **功能与定量断言**：
  1. 大模块进入 `Search-first` 时，占位卡片显示 `Open Hierarchy Overview (N submodules)` 按钮，点击后秒级展示模块框图。
  2. 在 Overview 中点击某条 Glue-Abstracted 虚线边 → Inspector 展示两端 `hinst`、逻辑级数、胶合单元样本，点击 `Focus glue logic` 立即切入对应胶合门的 `Focused` 视图，按 `Alt+Left` 精确退回 Overview。
  3. 在 Overview 中双击 `hinst`（或具体 Pin）正常下钻子模块；Compare 两侧均支持切换至 `Hierarchy Overview` 并纳入 View History；远程命令 `view mode hierarchy-overview` 纳入 `workbench_commands.json` 并通过协议覆盖测试。
- **失败路径与日志**：对无子模块执行 `view mode hierarchy-overview` 返回明确可预期错误码（如 `UNSUPPORTED_FOR_MODULE`），保留当前视图不变，不崩溃。
- **验证入口**：新增 `tests/e2e/hierarchy_overview_e2e.mjs`、`npm run test:remote-full`。

#### `AC-12`（对应 `WP-12`：`Cross-Hierarchy Path View` 跨层路径专用画布）
- **测试样本**：4 层嵌套层次网表（含同模块多实例化、多 bit 端口切片、黑盒、环路及 STA 跨层关键路径报告）。
- **功能与定量断言**：
  1. 同时指定跨层 `starts` 与 `ends` 开启 `Across hierarchy`：只提取路径并集中的真实叶子门（绝不 Flatten 整棵设计树），穿过 4 层 `hinst` 与 Primary Port 连续成图，节点均保留完整 `HierarchicalObjectRef`。
  2. 同模块的两个不同实例（`u_alu_0` 与 `u_alu_1`）同时出现在路径中时，节点 ID、连接与层次分组框严格区分，绝不合并冲突。
  3. 轻量层次分组 Overlay 在 SVG 与 Canvas 2D 两种后端均正确绘制虚线底框与 `top/u_soc/u_cpu/u_alu` 标签，且离线 SVG 导出保留分组框。
  4. 点击路径图中任意逻辑门的 `Open in module`，准确跳转到该门所在的真实模块与 `occurrencePath` 并居中选中，`Alt+Left` 可退回跨层路径视图。
  5. 从 STA 关键路径列表点击 `Open path schematic` 可一键生成对应跨层路径图；乱序输入通过置换不变性检查。
- **失败路径与日志**：
  - 起点与终点间确实无路径：展示清晰空结果提示，**不记 `error`**。
  - 触发节点/深度预算或遇到方向未知黑盒：标记 `Partial`、在 `Unresolved logic boundaries` 列出原因，记录 `warning`（`operation="show-path.cross-hierarchy"`, `code="show-path.budget-truncated"`）。
  - 执行中途点击 Cancel 或切换设计：`AbortSignal` 立即中止遍历，**不记 `error`**，旧结果绝不覆盖新画布。
- **验证入口**：新增 `tests/unit/cross_hierarchy_path.test.js`、`tests/e2e/cross_hierarchy_path_e2e.mjs`。

---

### Phase 4：`AC-13` – `AC-16`（双向事件流与开源 Live Data Provider）

#### `AC-13`（对应 `WP-13`：本地 `Selection Event Stream`）
- **功能与定量断言**：
  1. 在 Node / Python / C++ 启动器上连接 `/api/workbench/events?topics=selection`：在浏览器依次点击节点、线网、多 bit 区间 `net:a[7:4]` 与 Compare B 侧对象，订阅端在 200ms 内收到严格单调递增 `eventId` 的结构化 JSON 事件（含 `sessionId`/`pageId`/`side`/`documentRevision`/`objectRef`/`occurrencePath`）。
  2. 快速连续移动鼠标（hover）不产生任何选区事件；80ms 内连续触发 5 次选区变更自动去抖合并。
  3. 断线重连携带 `Last-Event-ID` 能准确补发漏收事件且无重复。
  4. `tclsh` 中注册 `::ngb::OnSelection` 后，GUI 点选实时触发 Tcl 回调且 Shell 不卡死；调用 `::ngb::OffSelection` 后彻底关闭连接无句柄泄漏。
- **失败路径与日志**：缺少或错误的会话令牌返回 `HTTP 401`；非回环来源请求被拒绝；断线重连日志合并限频（`operation="workbench.events"`, `code="events.disconnected"`），不刷屏。
- **验证入口**：新增 `tests/e2e/selection_events_e2e.mjs`、`npm run test:remote-protocol`。

#### `AC-14`（对应 `WP-14`：开源 `Live Data Provider Contract v1` 与 DTO 校验器）
- **功能与定量断言**：
  1. `docs/design/live_data_provider_contract_v1.md` 完整覆盖 7 个只读方法、1 个事件流、完整 DTO Schema、版本协商与错误码定义，通过 `npm run test:docs`。
  2. `src/contracts/data_provider.js` 单元测试覆盖全部合法与非法 DTO：
     - 正确保留 `canonicalId`、`displayName`、`escaped`、`range`、`signalSpan`、切片拼接与 `parameterBinding`；
     - 拒绝缺失必填字段、越界位宽（如 `[99999999999999999:0]`）、非法 `sourceRevision`（`<= 0` 或非整数）及 `__proto__`/`constructor` 原型污染键。
- **失败路径与日志**：所有非法 DTO 均抛出带精确字段路径的 `ProviderDtoError`（含 `code="provider.invalid-dto"`）。
- **验证入口**：新增 `tests/unit/data_provider_contract.test.js`。

#### `AC-15`（对应 `WP-15`：启动器安全代理与前端 `ProviderClient` / DTO→IR 适配）
- **功能与定量断言**：
  1. 启动器传 `--provider http://127.0.0.1:<port>` + 环境变量 `NGB_PROVIDER_TOKEN` 启动成功，前端通过 `/api/provider/rpc` 透明通信；`ps aux` / 进程命令行检查中 **0 处出现令牌明文**。
  2. `provider_ir_adapter.js` 将模块 DTO 转为标准 Netlist IR 后，直接复用现有 `AnchorLayered` / `ELK` 布局与 SVG / Canvas 2D 渲染，产出与等价 Verilog 解析路径一致的图拓扑、多 bit 总线与转义标识。
  3. 取消进行中的大模块查询或子图追踪时，前端同步发 `design.cancelRequest`，服务端收到取消信号，旧响应到达时被 `documentRevision` / `requestId` 丢弃。
- **失败路径与日志**：
  - 传入非回环地址（如 `--provider http://10.0.0.5:8080` 或 `--provider http://example.com`）：启动器在绑定端口前直接拒绝并以非零码退出。
  - Provider 返回 500、超时或返回损坏 JSON：记录 `error`（`operation="provider.request"`, `code="provider.unreachable" | "provider.timeout" | "provider.invalid-dto"`, `details.error`），**保留此前已展示的有效画布**，且 Process Log 与导出 JSONL 中不含令牌或网表原文。
- **验证入口**：新增 `tests/unit/provider_client.test.js`、`tests/unit/provider_ir_adapter.test.js`、`tests/e2e/provider_security_proxy_e2e.mjs`。

#### `AC-16`（对应 `WP-16`：`Mock Provider`、时序新鲜度校验与全流程 E2E）
- **功能与定量断言**：
  1. 启动 `tools/mock_eda_provider.mjs` + NGB `--provider`：在**零 Verilog/Timing 磁盘文件**条件下，浏览器完整跑通：
     - 左侧层次树按需懒加载（验证仅请求展开节点，未一次性拉全树）；
     - 顶层 `Hierarchy Overview` → Pin 级向下/向上穿墙 → `Focused` 锥体（走 `design.traceSubgraph`）→ `Cross-Hierarchy Path View` → 大模块自动切 Canvas 2D → 导出离线 SVG。
  2. **时序新鲜度校验**：在 `rev 1` 加载匹配的 `TimingOverlay(rev=1)` 正常显示红/绿徽标；由 Mock Provider 触发 ECO 升级至 `rev 2` 后，界面立即弹出/常驻 `Stale timing (rev 1 ≠ current rev 2)` 警示并将旧徽标降级灰显，拉取 `rev 2` 新时序后恢复正常。
- **失败路径与日志**：版本不匹配记录 `warning`（`operation="timing.freshness"`, `code="timing.stale-revision"`，携带 `documentRevision`/`timingRevision`/`staRunId`/`corner`/`mode`）；浏览器实际打开 Process Log 并导出 JSONL 校验脱敏与字段完整。
- **验证入口**：新增 `tests/unit/timing_freshness.test.js`、`tests/e2e/live_provider_e2e.mjs`。

#### `AC-16b`（对应 `WP-16b`：开源 Yosys Reference Adapter 真实综合验证）
- **测试样本**：真实层次化多 bit RTL 设计（含参数化重复实例化、多 bit 切片与常量混拼 `{1'b0, a[3:1]}`、未连接引脚与黑盒），在真实 Yosys 会话中依次执行 `read_verilog` → `hierarchy` → `proc` → `opt` → `techmap` → `abc`。
- **功能与定量断言**：
  1. **脏 RTLIL 无损适配**：`$paramod\...` 模块名、匿名网名（`$abc$`/`_0123_`）、常量位拼接、黑盒全部通过 `src/contracts/data_provider.js` 严格校验并转为合法 Netlist IR，在 NGB 中无崩溃渲染（SVG 与 Canvas 2D 均正常）且导出 SVG 合法。
  2. **真实多版本演进与时序新鲜度**：每执行一步综合 pass 后 `sourceRevision` 递增（`rev 1 -> rev 2 -> rev 3`），前端实时收到 `revision.changed` 通知，旧时序标注立即标为 `stale`，且在刷新提示确认前不强行打断当前阅读视口。
  3. **真实双向 Shell 联动**：在浏览器中点选 Yosys 综合后的单元，`Selection Event Stream` 回传至 Yosys Tcl 回调并成功执行 `select` / `stat` 返回正确统计。
  4. **优化前后真实 Compare 压测**：以 `opt` 前（`rev 1`）与 `abc` 后（`rev 2`）直接发起 `Live Snapshot Compare`，验证契约与 `cellMapping` 结构可承载真实多对多逻辑重构，无字段缺失。
  5. **零默认依赖隔离**：未安装 `yosys` 的环境中，`npm test`、`npm run test:architecture`、`npm run release:windows` 100% 通过且零额外依赖；`examples/yosys_adapter/` 不被 `src/` 反向引用。
- **失败路径与日志**：
  - 模拟综合 pass 占用写锁返回 `PROVIDER_BUSY`：前端记录 `warning`（`operation="provider.request"`, `code="provider.busy"`），提示可重试并保留当前可用画布，不记为致命崩溃。
  - 若提供第二档 C++ Plugin，额外验证执行中取消（`design.cancelRequest`）与非回环绑定拒绝。
- **验证入口**：独立可选命令 `npm run test:yosys-adapter`（对应 `tests/e2e/yosys_adapter_e2e.mjs`），在安装有 `yosys` 的 Linux/WSL 环境中运行并归档日志至 `dc_runs/phase4_yosys_adapter/`。

---

### Phase 5：`AC-17` – `AC-18`（生态接入与进阶预留）

#### `AC-17`（对应 `WP-17`：Mapping-Aware Compare 与 Live Snapshot Compare）
- **功能与定量断言**：
  1. 在开源侧使用 Mock Provider 模拟 `rev 1` vs `rev 2`（含增/删/替换/重连/局部重构 5 类综合变化）及显式 `cellMapping`：Compare 视图准确高亮 5 类变化区域，UI 明确标注“结构映射来源：Provider Mapping（非形式化等价证明）”。
  2. 点击任意变化区域可一键进入双侧同步 `Focused` 并对照前后关键路径 Slack 差值。
  3. 对开源仓库执行关键字/头文件静态扫描，确认 **0 处公司内部 SDK、数据库类名或真实设计样本**。
- **失败路径与日志**：映射表引用已失效对象 ID 或版本不匹配时记录 `warning`（`code="compare.mapping-partial"`），自动回退启发式匹配，不阻断 Compare 展示。
- **验证入口**：新增 `tests/unit/mapping_compare.test.js`、`tests/e2e/mapping_compare_e2e.mjs`。

#### `AC-18`（对应 `WP-18`：AI 语义工具层契约与 Physical Overlay 预留）
- **功能与定量断言**：
  1. `docs/design/semantic_tool_layer_v1.md` 明确工具清单（≤ 12 个）、只读/可视化/修改三阶段权限边界与审计字段，通过 `npm run test:docs`。
  2. `src/contracts/physical_overlay.js` 具备零依赖 DTO 校验与不可变归一化单测，不引入任何现有渲染路径开销。
- **验证入口**：新增 `tests/unit/physical_overlay_contract.test.js`、`npm run test:docs`、`npm run test:architecture`。

---

## 3. 阶段退出签收清单（Go / No-Go）

每个 Phase 完成后按本表逐项签收，未全部打钩不得宣布该 Phase 完成：

| Phase | 状态 | 必过 AC | 必过全局门禁 | 实测证据摘要 / 归档路径（本地忽略目录） |
| --- | --- | --- | --- | --- |
| **Phase 0** | **已完成** (`fc7023f1`) | `AC-01`, `AC-02` | `G1`, `G7`, `N3` | 已建立前端 4 样本基线与 `build_linux_compat.sh`；归档 `dc_runs/eda_phase0_2_acceptance/` |
| **Phase 1** | **已完成** (`19879680`) | `AC-03`, `AC-04` | `G1`, `G4`, `G5`, `G6`, `G7`, `N2`, `N3` | `ngb.tcl`/`ngb_shell.py` 快捷封装 + Pin 级双向穿墙单测与 E2E 通过；归档 `dc_runs/eda_phase1_windows/` |
| **Phase 2** | **已完成** (`f6d3ab8e`, `8b41fc0c`) | `AC-05`–`AC-09` | `G1`–`G7`, `N1` | Windows 5 轮实测：`sop_015` 挂载 `6204→172.7ms`（DOM `196622→5`）、平移/缩放 `6.0ms`；`netlist_4096` 挂载 `1651→48.9ms`、点选 `13.6/13.1ms`；归档 `dc_runs/eda_phase0_2_acceptance/windows_four_case_comparison.json` |
| **Phase 3** | **已完成** (`2655a402`, `bebeebac`) | `AC-10`–`AC-12` | `G1`–`G5`, `G7`, `N2` | `Hierarchy Overview` + `Cross-Hierarchy Path View` 及多轮收口 E2E 通过；归档 `dc_runs/phase3_hierarchy_views/` |
| **Phase 4** | **待实施** | `AC-13`–`AC-16`, `AC-16b` | `G1`, `G4`–`G7`, `N3`, `N4` | `dc_runs/phase4_live_provider/`、`dc_runs/phase4_yosys_adapter/` |
| **Phase 5** | **待实施** | `AC-17`, `AC-18` | `G1`, `G4`, `G5`, `G7`, `N4` | 开源侧：`dc_runs/phase5_mapping_compare/`；私有侧由内部仓库独立签收 |
