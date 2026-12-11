# 有符号世界坐标与自由画布执行计划

创建日期：2026-12-10。检视基线：`c2f6d47e78a13977b9d9081368ac2eaa17c7c0e0`（v1.8.3）。

状态：**S0～S5 已通过各自阶段退出条件；S6 已通过用户收缩后的功能出口**：仅修复已确认的挂载重复测量问题，其他性能差异记录未决，不再追加压测、测量方法研究或算法优化。原性能阈值及失败数据保留，不声称已全部通过。`7035...` 的完整正确性结果是源码检查点，最终挂载修复单独记录针对性验证，不能沿用检查点冒称全量复验；实际证据见第 10 节。

## 1. 目标、检视顺序与范围

目标是让 `(0,0)` 成为稳定的世界坐标参考点，内容可以向左、右、上、下扩展。跨过原点时不截断坐标、不整体平移其它对象、不让画面跳动。继续采用屏幕坐标方向：**X 向右、Y 向下**；本任务不反转 Y 轴。

初步检视计划按以下顺序执行，后续章节是据此核对源码后的完整实施方案：

1. 追踪 provider → 工作区偏移 → overrides → 局部路由 → validator，区分自动布局初始坐标与交互世界坐标。
2. 追踪图边界 → SVG Scene / DisplayScene → SVG / Canvas Host → 投影、裁剪、命中、导出。
3. 追踪 UI / 远程移动、吸附、提交/取消、Single / Compare 与视口同步。
4. 核对 Golden、Session、历史、模块工作区与缓存，确定 topPadding 的兼容边界。
5. 确定实施依赖、失败处理、回归集合和可量化验收标准。

本次计划包含有符号几何边界、视口重投影、两种渲染后端、局部布线、自动 Join、相关导出、Debug 编辑、旧档兼容，以及新工作区退出 topPadding 补偿。

保持现有产品范围：

- Adjust、拖动、resize、属性/引脚编辑仍默认关闭，只能由 `?debug=1` 授权；旧档恢复负坐标不要求 Debug。远程编辑继续同时检查 Debug、Adjust 与目标工作区。
- 保留 AnchorLayered 默认、单次 ELK 降级、主动取消不降级；不要求 provider 首次布局围绕原点居中。provider 初始正坐标、布局 margin 和正常规范化仍然合法。
- 保留 Focused 顺序组、共享测量/几何/吸附/路由/空间索引、独立 SVG 导出与普通 Golden 保存。
- 不恢复 Simple、group collapse，不扩展普通 Session 为完整的手工几何存档，不增加无限尺寸 Canvas 位图、地图瓦片系统、坐标轴/标尺或新的布局引擎。
- “自由扩展”指没有象限与内容矩形造成的编辑限制，不承诺数学无限精度；非有限数、溢出及不可用尺寸仍须在拥有边界处理。

## 2. 源码检视结果与修改边界

下表行号对应上述基线。结论来自静态调用链核对；渲染侧另用轻量 Scene/投影探针确认：输入负原点时 Scene 丢失 x/y，而共享投影数学可以往返负坐标。实际浏览器效果与性能仍待实施阶段验证。

| 边界 | 已确认的行为与证据 | 实施要求 |
| --- | --- | --- |
| 拖动位移 | [nodeDrag.js](../../src/ui/nodeDrag.js) 第 8–11 行把坐标限制为至少 16 | 删除世界位置下限，保留精度、吸附和 pointer 生命周期 |
| UI / 远程坐标 | [canvas_node_drag_controller.js](../../src/ui/canvas_node_drag_controller.js) 第 107–110 行再次限制为至少 16；[remote_layout_commands.js](../../src/app/remote_layout_commands.js) 的移动命令复用它 | 收敛到非 DOM 的共享位置归一化；负数合法，非法数字不能因取消 clamp 被放行 |
| 覆盖后的重布线 | [positionedRouting.js](../../src/layout/positionedRouting.js) 第 121–138 行在负 bounds 出现后整体平移节点、边和物理线树 | 去掉交互覆盖路径的重基底；未移动对象保持世界坐标 |
| 权威路由校验 | [layoutValidator.js](../../src/layout/layoutValidator.js) 第 255–260 行把负 x/y 视为越界，最终图默认启用此检查 | 基于显式 signed bounds 校验逻辑边和 wireRoutes，不能关闭 bounds 检查 |
| 几何 bounds | [nodeGeometry.js](../../src/layout/nodeGeometry.js) 的 `computeBoundsWithRoutes` 已支持负节点、折线、物理线段、junction 和可见导线标签 | 复用；`computeSafeLayoutExtent` 只有 width/height，须保留为旧零原点适配或替换其调用，不能当作 signed 矩形 |
| 自动 Join | [netlist_bus_adapter_placement.js](../../src/domains/netlist/netlist_bus_adapter_placement.js) 第 48 行直接拒绝负候选 | 放开符号条件，保留碰撞、路由合法性、64 条候选边预算和失败回退 |
| 顶部补偿 | [layoutWorkspace.js](../../src/app/layoutWorkspace.js) 第 29、35–49 行在 provider 后平移全部几何；[layoutPolicy.js](../../src/layout/layoutPolicy.js) 默认 160、范围 0–800 | 先建立兼容导入，再令新工作区默认 0；旧基底不能直接跟随新默认 |
| SVG Scene | [svgRenderer.js](../../src/render/svgRenderer.js) 第 48 行只传 width/height；[svg_scene_renderer.js](../../src/render/svg_scene_renderer.js) 第 14、33 行丢原点并固定零原点 viewBox | 显式传递和消费 x/y；同步渲染、渐进计划与导出一致 |
| Canvas Scene / Host | [display_scene.js](../../src/render/display_scene.js) 第 22 行、[canvas_viewport_host.js](../../src/render/canvas/canvas_viewport_host.js) 第 23 行同样丢原点 | DisplayScene、投影、绘制和命中使用同一矩形 |
| Canvas 裁剪 | [canvas_renderer.js](../../src/render/canvas/canvas_renderer.js) 第 93–95 行的全图可见快路径假定 `0..width/height` | 改为真实四边；继续使用稀疏索引和有界可视区查询 |
| 层次叠加框 | [hierarchy_group_overlay.js](../../src/render/hierarchy_group_overlay.js) 第 47–48 行把框原点限制为非负 | 框/标题可跨原点，并纳入完整呈现边界 |
| Show Path SVG | [svgExport.js](../../src/render/svgExport.js) 第 76、92–95 行依赖零原点整数 viewBox 正则及报告坐标 | 改用结构化 bounds，报告相对真实 bottom 放置，仅扩大导出范围 |
| 共享投影 | [viewport.js](../../src/foundation/viewport.js) 第 172–195 行已支持非零原点；SVG Host、对象居中、resize 已有相关支持 | 扩展共享基础，不另写一套负坐标投影 |
| bounds 变化后的相机 | [canvas_controller.js](../../src/app/canvas_controller.js) 第 191–201 行、[compare_canvas_controller.js](../../src/app/compare_canvas_controller.js) 第 185–195 行重挂后复用旧 transform；resize 只处理容器变化 | 提交前按旧/新 Scene frame 重投影，保持世界锚点和实际屏幕倍率 |
| Compare 同步 | [compare_canvas_controller.js](../../src/app/compare_canvas_controller.js) 第 200–205 行原样复制 transform | 两侧原点/尺寸不同时需要按共享手势语义转换，不能把相等 raw transform 当作相等屏幕运动 |
| 缩放限制与 LOD | [viewport.js](../../src/foundation/viewport.js) 第 95–99 行、[remote_viewport_commands.js](../../src/app/remote_viewport_commands.js) 使用相对 scale 下限；SVG 的 [state_commands_controller.js](../../src/app/state_commands_controller.js) 和 Compare 按 raw scale 隐藏文字，Canvas 按实际投影倍率 | reframe 后下一次缩放不能被强行钳回旧范围；同实际倍率下 LOD 保持一致 |
| 存档和历史 | [layout_golden.js](../../src/domains/netlist/layout_golden.js) 已接受有限负位置；[sessionState.js](../../src/app/sessionState.js) 的普通快照没有 Single 节点位置/尺寸；[viewHistory.js](../../src/app/viewHistory.js) 保存内存历史几何 | 分别验收实际已有能力；Golden 加载当前执行 Fit，不保存 camera，不借本任务改变此契约 |
| 旧几何恢复 | [golden_controller.js](../../src/app/golden_controller.js) 第 135–190 行与 [golden_geometry.js](../../src/domains/netlist/golden_geometry.js) 保留旧投影迁移、合法路由回退 | 继续保留，不为兼容跳过 validator；缺 policy 不能继承当前文档的任意偏移 |
| 缓存和状态 | [moduleWorkspace.js](../../src/app/moduleWorkspace.js) 的自动产物身份已包含 layoutPolicy；ViewSession 的 override Map 快照保护不等于有限数校验 | 保留 policy 缓存依赖；新增 frame 元数据走 canonical 状态/快照边界，不增加全局副本 |

无需重写的共享能力：负桶已经可用的布局/渲染空间索引；已能处理负值的网格吸附；有合法 provider 适配用途的 `translateLayoutGeometry`；Focused 成员/顺序组；源图不可变保护；Worker、任务代际与渐进取消机制。AIG 使用公共 Scene，其 width/height-only 输入须默认原点为 0，不改变 AIG 布局。

## 3. 推荐采用的契约与决策

### 3.1 世界几何、内容边界、呈现范围分离

统一矩形数据形式为 `{ x, y, width, height }`：x/y 为有限有符号数，width/height 为有限非负跨度，right/bottom 按加法推导，不同时维护第二套可写四边。

- `PositionedGraph.bounds` 表达世界几何包络。节点、逻辑折线、物理线树、junction、可见导线标签仍使用原世界坐标。
- Scene / DisplayScene 的 `bounds` 表达完整呈现范围，可因引脚、文字、气泡、线宽、层次标题等外伸而更大。展示侧负责补充图元包络，布局侧不依赖 SVG DOM 的 `getBBox()`。
- Fit/导出留白只扩大相应呈现矩形，不通过移动节点制造编辑空间。已有 provider/routing 的 `margin` 继续遵循其原契约，不与新增呈现留白混成同一个调参项。
- 最小呈现和留白按内容跨度向外扩张，不强行把 `(0,0)` 并入范围。远离原点的全负图，与平移到原点附近的同图，Fit 实际倍率应相同。
- 公共旧输入缺 x/y 时按 `(0,0)` 适配；只有 width/height 的 provider 图仍按旧 extent 解释。新显式 bounds 存在时以其为准，width/height 兼容投影必须等于该矩形的跨度，不能有的消费者当 span、有的当绝对 right/bottom。
- 空图和零跨度图统一转换成可投影的有限呈现矩形；当前 640×420 最小呈现策略集中计算一次，SVG 与 Canvas 不各扩张一次。原始几何允许零跨度，禁止除零/NaN。
- 仅在布局/覆盖提交、Scene 创建等已有低频边界计算包络；利用已有测量和展示度量，不为求 bounds 提前遍历全部惰性 `readNodes/readEdges`、生成所有 SVG 图元/字符串或挂载全图 DOM。pointer/wheel 热路径只变换预览。
- S1 起仍启用的 legacy `addWorkspaceHeadroom` 必须同步转换/重算显式 bounds 及其 width/height 投影，不能只移动几何、改旧 height 后留下过期 bounds。几何包络与用于解释旧 camera 的零原点参考矩形分别按其契约计算。
- 保留已验证 autoGraph 的缓存/增量路由快路径；不为 signed bounds 在每次覆盖提交强加全图重新验证。新增候选继续接受原有精确校验，专项测试另用完整 validator 审计；禁止的是为绕过负坐标问题新增关闭检查的补丁。

### 3.2 保留现有 viewport 形状，用共享重投影保持相机

本次选择保留 ViewSession 的 `{x,y,scale}` 作为唯一可写视口状态，**不全面改写为新的绝对 camera 存储格式**。

新增 foundation 纯函数，接收旧/新 viewBox、容器 rect、旧/新屏幕锚点与 transform，保持指定世界锚点对应到目标屏幕点，以及实际 `CSS px / world unit`。优先复用 `createViewportProjection`；不能只比较 raw scale，因为基础 Fit 比例也会随 bounds 变化。同容器内容变化使用同一屏幕锚点；容器 resize/侧栏开合使用各自容器中心，维持已有“中心世界点和阅读倍率不变”的契约。

- 同一工作区覆盖提交、bounds 扩大/缩小、SVG↔Canvas 切换：重投影保持当前屏幕映射，不隐式 Fit。
- 显式 Fit、新工作区首次打开、Golden 成功加载：按目标内容执行 Fit；identity 仍表示 Fit 当前呈现矩形，不表示世界原点固定在屏幕中心。
- Search / `F` / Zoom to selection：负位置对象通过已有共享对象居中计算定位。
- 重投影不钳制有效 camera。缩放步进/上下限换算与 LOD 统一走共享的实际屏幕倍率策略，不能在旧 raw scale=0.25 或 SVG raw scale=0.65 处突然跳变。Fit 或 reframe 产生策略范围外的有效倍率时，后续手动缩放须按方向连续步进或在边界停止，不能反向放大/缩小；不得增加一套按世界坐标绝对值变化的 zoom 限制。
- viewport、graph、Scene 和 overrides 在同一成功提交边界生效；旧任务失败/取消不提交新 frame 或相机补偿。
- 需要恢复 camera 的 Session、内存历史及 Compare Show Path 快照，在原 transform 旁保存必要的纯数据 `viewportFrame`。模块工作区目前只保存几何/查询，不保存 camera，本轮保持其现有模块切换 Fit/导航规则，不增加逐模块 camera 记忆。普通 Golden 不新增 camera。
- 旧档缺 frame 时，先按旧零原点 extent、最小呈现和其 legacy topPadding 重建旧参考矩形，再转到新 Scene；不能把旧 transform 直接解释成新 frame。若旧投影/拓扑已无法对应，沿已有恢复策略明确 Fit/回退及必要诊断，不伪造像素一致。

`viewportFrame` 的 v1 结构固定为：

```js
{ version: 1,
  viewBox: { x, y, width, height },       // 世界单位，解释同一次提交的 transform
  viewportSize: { width, height } }      // 捕获时容器的 CSS px，不含 DPR/client 偏移
```

frame 仅保存参考基准，不另存中心或缩放真值。ViewSession 中 transform 与 frame 经同一 canonical 命令原子更新，legacy 投影仍只读；判等包含 frame，不能因三项 transform 数值相同而短路 frame 更新。frame 单独变化不推进 computationRevision、不触发布局、不进入布局缓存键、不新增用户历史；按既有低频提交/保存生命周期处理。

参考 viewBox 和 viewportSize 的跨度必须为正有限数。未挂载或隐藏容器没有有效尺寸时延迟重投影，不用 0/NaN 造 frame。新快照在有有效 camera 时写 frame；同尺寸恢复保持屏幕映射，不同尺寸恢复保持保存时中心世界点和实际 CSS 倍率。旧档无 viewportSize，无法知道旧窗口的绝对像素倍率，按当前容器解释旧 transform 后转换，验收其现有恢复语义。

frame 缺失走 legacy 适配；frame 字段存在但版本未知或矩形/尺寸非法时，不静默当 legacy：存档仍恢复其它有效内容，camera 明确回退 Fit 并记录一次有界 `viewport.frame-invalid` warning。显式运行期非法 frame 则由拥有命令/挂载的边界失败处理，不把损坏状态写入 canonical session。

### 3.3 Compare 的联动语义

保留两个独立视口和所有现有开关。Sync pan / zoom 联动的是**相同 CSS 平移增量和相同实际倍率变化比例**，经两侧各自 frame 换算；各侧保留自己的世界锚点，不强制变成相同绝对世界中心。`Center match on click` 继续独立负责匹配对象居中。

这需要同步审查手势预览、结束提交、工具栏缩放、Fit 与历史恢复：Fit 各侧适配自己的内容；恢复已保存的两侧 camera 时不再额外广播一次手势；一侧仅因内容 bounds 改变而发生的数值重投影，不得被误当作用户平移同步到另一侧。该语义在实施时同步写入设计规范和用户指南。

鼠标缩放以源侧指针在容器中的归一化位置作为目标侧对应锚点；无 `--at`/工具栏缩放用各侧中心。先按两侧共享缩放规则计算可接受倍率区间，再取双方都能执行的共同 factor；任一侧到边界时两侧共同停止该方向，不能分别 clamp 后悄悄失去联动比例。重投影后处于策略范围外的有效倍率也遵循连续步进规则。

### 3.4 topPadding 采用最小兼容方案

本次不为了负坐标单独升级 Session / Golden 容器版本，也不新增可切换的坐标 profile。保留 `spacing.topPadding` 作为内部兼容字段，规则固定如下：

1. 新工作区默认 0，不再把自动图统一下移来制造编辑余量；不增加新的设置控件。具体入口是**非存档恢复、非 append 的新设计替换加载**：只将 topPadding 归 0，保留 cellSpacing 等有效偏好。当前 `input_controller` / `resetDesignWorkspace` 不重置 layoutPolicy，实施时必须补齐此入口，而非只改常量。`loadDesign` 的 restore 参数也可能只是 `{moduleName}` 启动导航提示，不能按参数有无判定存档恢复；须显式区分导入意图。追加设计文件/Compare merge、同文档模块切换、Focused、Compare 和 Reset 继续沿用当前 p，不因 document revision 变化误判为全新设计。
2. 新 Session / Golden 始终显式写出 0 或该旧工作区实际沿用的 p。不能删除字段后靠“缺失”猜测新旧坐标语义。
3. 旧 Session v1/v2、Golden v1–v5 缺 policy 或缺 topPadding 时，在 **Netlist 导入边界**补旧默认 160；旧显式 p 按原 0–800 数值转换/归一化语义保留，含明确的 0，非法非有限输入仍回落旧默认 160，不能误用新默认 0。公共 ViewSession / AIG 不应用此迁移。
4. legacy 自动基底仍在 provider 后按 p 平移，再运行自动 Join。绝对 override 坐标不加不减；只恢复已有节点/投影能对应的几何。
5. Reset 回到该工作区对应的自动基底。加载旧档后不得自动把 p 清成 0；已有内存 graph/autoGraph 不做运行中全局坐标迁移。
6. 同一导入缺省必须产生相同 policy，不能取决于导入前打开的文档。p 保留在规范化 policy 中，因此继续参加现有自动图缓存身份；不另存一份未纳入缓存的 offset。
7. 如果未来要求连旧档再保存也不写 topPadding，必须另立明确的坐标 profile/version 迁移任务。本轮不混用两种方案。

## 4. 风险与对应处理

| 风险 | 后果 | 处理与验证 |
| --- | --- | --- |
| 只改一个 clamp | 仍卡住或重布线后跳回 | 两处 UI、远程、路由重基底、validator 按依赖一起覆盖 |
| 把跨度当零原点 extent | 全负图、远离原点的图被裁切 | 显式矩形贯穿 graph→Scene→Host→export；旧输入单独适配 |
| 内容范围改变基础 Fit | 未移动节点的屏幕位置和倍率跳动 | 共享重投影；扩张与缩小都测，不能只检查世界坐标 |
| Scene 只统计节点框 | 长标签、引脚、桥/连接点、层次标题或报告被裁切 | 完整图元包络与固定浏览器视觉样例 |
| 新 Join 候选开始生效 | 原点附近自动几何/软指标变化 | 保留原预算与硬约束，做新旧几何差异审查及 47 mapped；不能把所有变化都当回归或都忽略 |
| 取消重基底破坏共享树 | 自动图或未受影响组件被原地修改 | 冻结输入、对象/几何不变检查、置换与平移等价测试 |
| 非法输入经 Number coercion 变成 0 | 位置被悄悄重置、索引污染 | 命令拒绝与旧档容错分别测试；有限数归一化仍在拥有边界 |
| topPadding 缺省跟着默认变成 0 | 旧 Session camera、旧部分覆盖漂移 | 先建立 legacy 缺省导入；保留原绝对坐标与实际 p |
| frame 元数据没有一起保存 | Undo/Redo、Compare 快照或刷新后跳动 | 已有 camera 快照一并保存/恢复；模块工作区仍沿现有导航规则 |
| 相对缩放限制/LOD 随 frame 改变 | 下一次缩小反而放大，或未缩放就隐藏文字 | 统一实际倍率规则、连续步进；补边界状态与 LOD 两后端测试 |
| raw transform 同步跨不同 frame | Compare 一侧跳动、隐藏 Single 被污染 | 按屏幕增量/倍率换算，区分数值重投影与用户动作 |
| 按世界范围铺位图/扫描空桶 | 坐标远离原点后内存/耗时暴涨 | Canvas 仅按视口×DPR 分配，稀疏索引继续按对象量工作 |
| 半提交或迟到回调 | 新几何配旧 camera，错误串到新文档 | 同事务/代际提交；失败、取消、Debug 失效均保留原有效状态 |

## 5. 分阶段执行与退出条件

以下顺序是依赖顺序。每阶段先补所拥有边界的失败验证，再实现、检视修复、运行适用测试；保留清楚的独立提交，不能依赖最后一次总测才发现前面契约不成立。

| 阶段 | 工作与主要落点 | 阶段退出条件 |
| --- | --- | --- |
| S0 基线与样例 | 固定源码 revision、provider、浏览器/系统/DPR、测试语料、正坐标导出与交互基线；建立 signed 专项样例和旧档矩阵 | 每个样例有明确预期；正坐标现状可复现；记录已知旧断言，不将已有失败记为新通过 |
| S1 矩形与投影基础 | 增加共享矩形归一化与 frame 重投影纯函数（拟放 `foundation/`）；贯通 graph bounds / validator；旧 extent fallback、零跨度策略及仍启用的 headroom/bounds 同步 | signed 几何可校验；缺 x/y 旧输入不变；p=160/800 下 bounds 有效；数学投影和重投影测试通过；此时不放开产品拖动 |
| S2 Scene、两后端与导出 | 增加 SVG Scene / DisplayScene、Canvas Host/culling、层次框、渐进计划、SVG 导出与 Show Path 报告支持；呈现包络低频计算且保留惰性 | signed Scene 可完整显示、命中和离线导出；旧 AIG/零原点输入兼容；正式工作区切换新 frame 与 S3 一起启用 |
| S3 工作区相机与恢复 | 将共享重投影接入 Single/Compare 挂载、后端切换、bounds 变化与 resize；Session/内存历史/Compare 快照的 frame；Compare 联动、zoom 限制与 LOD 适配 | 几何/frame/camera 原子提交；旧 camera 转换通过；后续缩放连续；LOD 按实际倍率；取消/过期不提交；Fit 与重投影区分清楚 |
| S4 放开编辑与共享路由 | 移除两处位置下限、统一 UI/remote 坐标归一化、移除覆盖重布线的全图重基底、允许 Join 负候选；保持 Debug 门禁、吸附、有限数/尺寸规则；同步替换负覆盖重基底的旧测试 | 鼠标/远程可跨原点；未动组件世界/屏幕不漂移；路由硬违规 0；旧档负坐标恢复不要求 Debug |
| S5 退出新顶部补偿 | 先补 Session/Golden legacy topPadding 缺省，再令新默认为 0 并接入非存档恢复、非 append 的新设计入口；区分启动导航提示与存档；新档显式记录真实 p；同步替换默认 160 旧测试，检查 cache、Reset、缺 policy、重复导入 | 新图无顶部补偿，旧档800→新网表为0、append/merge仍沿原p；旧图绝对坐标与基底按矩阵恢复；普通/诊断 Golden 恢复一致，普通保存仍不计算额外诊断 |
| S6 统一审查与交付 | 保留已完成的正确性与性能证据；剩余仅修复已确认的挂载重复测量并作针对性验证；同步文档和提交范围 | 按最新收缩范围收尾；性能 flags 明确未决，不冒称原阈值全过；检查点与最终针对性验证分别标识；只提交显式路径，发布包标明对应源码 |

S1 可先建立接受 signed 数据的基础。S2/S3 是一个完整的可发布切换：S2 可先以兼容输入建立能力和测试，但不能先让正式工作区使用新 Scene frame、再原样套旧 transform；新 frame 在 S3 适配完成后一起启用。S4 必须等待二者。S5 默认变化必须等待 legacy 导入测试先通过。旧断言在拥有阶段同批更新，不留到 S6。阶段不得通过临时关闭 validator、去掉测试或放宽搜索预算来推进。

回滚以完整阶段为单位：保留 legacy decoder 和显式 topPadding 写出，不反向改写用户文件。若已写出 signed 存档，回退旧运行时不能保证相同渲染，故 signed 交互启用后不得只回滚 Scene/validator；需把交互、图契约、相机和渲染作为整体恢复，先修复再发布。既有离线包保持原样，构建新包不覆盖用户存档。

## 6. 验收标准

### 6.1 功能、几何与视口

| ID | 必须通过的断言 | 证据层级 |
| --- | --- | --- |
| AC-01 四向扩展 | 节点可到 `(0,0)`、`(-24,20)`、`(20,-24)`、`(-240,-180)`，并可继续跨原点往返；支持全负内容、跨原点线网、单节点、空图、极宽/极高图 | 纯几何 + 真实 provider 工作区 + 浏览器 |
| AC-02 世界坐标稳定 | 只移动一个组件，另一独立组件的节点、逻辑折线、物理树、标签逐值不变；provider 自动图、输入 override 不变；Reset 精确恢复 autoGraph | 冻结输入单测，Single/Compare 两条路径 |
| AC-03 路由合法 | signed 图的逻辑边、wireRoutes 都接受实际 bounds 校验；正交、引脚接入、本体保护、避障、异网不共线规则全部保留，硬违规 0 | validator、fixture、真实 AnchorLayered/ELK 集成 |
| AC-04 原点无算法特权 | 对同一 positioned 图与所有覆盖整体平移 `(±1000,±1000)` 四组整数位移，逆平移后路由/标签/验证摘要一致；置换节点/边数组后结果一致 | 固定种子平移和 permutation 单测；不对重新自动布局的 raw graph 强加这一性质 |
| AC-05 完整呈现 | 节点、外侧 pin/label、宽字符导线标签、气泡/连接点/桥、层次框标题、时序徽标和 Show Path 报告均在相应呈现/导出范围内；signed/小数 viewBox 可导出，无 NaN/Infinity | Scene 包络单测 + 两后端截图与独立 SVG 打开 |
| AC-06 相机稳定 | 内容 bounds 扩张/缩小后，未移动可见参考点的屏幕漂移 ≤1 CSS px，实际倍率相对变化 ≤0.1%；连续跨原点往返 20 次最终漂移仍 ≤1 CSS px | 浏览器同时量测 world→screen、实际像素倍率；不是只比 raw transform |
| AC-07 投影与手势 | 负原点、上下/左右 letterbox 下，screen→world→screen 数学误差 ≤1e-8 CSS px；滚轮/pan/后端切换相对预期锚点误差 ≤1 CSS px；resize/侧栏开合保持中心世界点与倍率，误差相对新容器中心量测；DPR=1/1.25/1.5/2 | 纯函数 + 浏览器；保留原 SVG 向量、合成概览、Canvas retained preview 三条路径 |
| AC-08 命中与后端一致 | 每种后端至少 50 个固定点，覆盖 node/pin/bus tap/wire/空白及负区域，ObjectRef 100% 一致；增量索引查询等于完整重建；同一 committed Scene 从两后端导出的 SVG SHA-256 相同 | 扩展现有 backend parity；排除文件名/不稳定元数据后不得有几何差异 |
| AC-09 Compare 隔离 | SVG/SVG、Canvas/Canvas、SVG/Canvas、Canvas/SVG 四组合；两侧有不同原点/尺寸。同步增量、归一化缩放锚点、共同有效 factor 正确，覆盖一侧到上下限；独立时互不影响；编辑不改变另一侧世界几何或隐藏 Single；Fit、匹配居中、历史恢复分别验证 | 真实浏览器和 session/command 边界单测 |
| AC-10 自动 Join | 原点附近 top/left pin 与负象限 consumer 可生成合法 Join；保留碰撞、候选失败回退、64 条边预算；正常空结果不记 error | multibit 工作区集成与失败注入 |
| AC-11 缩放与 LOD 连续 | 构造 reframe 后 raw scale 低于 0.25 的有效视口，下一次 wheel/工具栏/remote 缩小不能反向放大、缩放不能跳过既定单步；同实际倍率下 reframe/后端切换不改变文字显隐；Fit 与 maxScale 对整体平移图保持相同实际倍率 | zoom/LOD 边界单测与真实浏览器 |

上述数值为本计划的验收门槛，尚未实测达成。不得因 implementation 输出不同而直接放宽阈值；若有底层精度证据需调整，先记录原因和测量方法并审查计划。

### 6.2 存档与恢复矩阵

| 输入 / 场景 | 必须保持的行为 |
| --- | --- |
| 旧 Session v1/v2：p=0/160/800、缺 policy、缺 topPadding | 缺省补旧 160，显式值按旧范围处理；模块/查询和 camera 依据旧 frame 转换后恢复。普通 Session 仍不额外承诺 Single 节点覆盖持久化 |
| 旧 Golden v1–v5：完整/部分几何、缺 policy、有旧诊断字段 | 可对应且可路由的节点按原绝对坐标恢复；不统一 ±160、不授予 Debug；普通与旧完整诊断文件恢复相同几何；加载继续 Fit |
| 旧 bus adapter / ambiguous geometry / 不可路由几何 | 保留现有有界过滤、projection 迁移或自动基底回退与明确 warning；不得把负坐标本身作为回退理由 |
| 新 signed Golden：四象限、小数、原点 | 普通和 Debug 诊断导出恢复一致；Golden 现有 0.1 坐标量化保持，每轴单次往返误差 ≤0.05，重复保存稳定，不宣称字节级无损；普通保存仍无 edges/diff/quality/svgSnapshot |
| 新建工作区与旧档再保存 | 非存档恢复、非 append 的新设计 p=0，含“旧档800→新网表0”及带启动目标模块提示的替换导入，保留其它有效偏好；append/Compare merge、同文档模块/Focused/Compare/Reset 不改 p；新 Session/Golden 显式写真实 p；旧档再保存仍为同一兼容基底 |
| Undo/Redo、模块切换、Compare Show Path 快照 | 已有几何快照保留负坐标与选区；已有 camera 快照连同 viewportFrame 恢复；模块工作区不增加 camera 记忆；成功手势一条历史，取消零条，无额外平移或跨 session 污染 |
| frame 元数据与容器变化 | 同尺寸恢复保持映射，不同尺寸保持中心世界点和保存时 CSS 倍率；旧档无尺寸按既有当前窗口解释。缺 frame 走 legacy，未知版本/坏 frame 明确警告并仅回退 camera；未就绪容器延迟转换；frame-only 更新不被判等短路、不触发布局/额外历史 |
| 默认页面 / Debug / remote | 默认仍拒绝编辑与诊断导出；旧负坐标 Golden 可正常恢复。Debug 下鼠标移动与 `adjust move` 使用相同坐标规则；远程失败只由 owning command 边界记录一次 |

为同一缺省旧档分别从 p=0 和 p=800 的当前工作区发起导入，结果必须相同。对带 camera 的旧档先验证可重建的同一源/投影路径；只有现有迁移本来已无法对应的输入才允许明确回退，不能用 Fit 掩盖普通兼容失败。

### 6.3 性能与算法预算

本节保留原始门槛及测量口径。按用户最新决定，本轮不再为消除其余性能 flags 追加压测、方法研究或算法优化；S6 剩余工作仅修复已确认的挂载重复测量，针对性验证结果另记。未决差异不会改写为通过，几何正确性、旧档兼容、Debug 门禁及有界路由等约束继续保持。

- 语料包含 1024/4096 级链、`dp_020`、`sop_015`、稀疏远坐标图，以及全部 47 mapped；默认 provider 来自 `DEFAULT_LAYOUT_PROVIDER_ID`，保留显式活跃 provider 覆盖并记录实际选择。
- 同机、同浏览器、同 provider、同输入、同呈现模式，预热后正负坐标分别运行 5 轮；记录 median/P95、峰值内存、Scene/index 数量、挂载、命中、手势与恢复耗时。大型测量串行，避免并行争抢制造噪声。
- 新实现的正坐标基线，和旧实现同语料相比，布局、覆盖提交/路由、Scene/索引构建、挂载、交互 P95、峰值内存均不得出现未解释的 >10% 回归；≤5ms 的短指标允许最多 0.5ms 绝对抖动。该相对门槛不覆盖现有已生效的更严格门禁。
- 同一图整体移到 `±1e6` 范围，索引记录数、Canvas backing buffer 大小、路由候选预算不得随绝对坐标/空白面积增加；对应阶段耗时/内存沿用上述相对门槛。
- pointer/wheel 期间 provider 调用、整图/Scene 重建、持久化次数为 0；每动画帧至多一次轻量预览；释放后一个有效手势只提交一次覆盖和重布线。新增 bounds 计算不进入热路径。
- 不新增与离原点距离、图规模挂钩的重试循环，不扫描空白网格或进行全图两两扫描；原 route limits、Join 预算、渐进渲染及取消能力必须保留。

## 7. 失败日志与状态处理

复用 [日志开发规范第 7 节](../SKILLS_AND_RULES.md#7-错误日志开发与验收要求)，在实际拥有用例生命周期的边界记录一次。纯矩形/投影/路由函数抛出带明确 code 的异常或返回结构化诊断，不自行写 Process Log。

| 场景 | 拥有边界与分类 | 必须验证 |
| --- | --- | --- |
| 显式移动位置非有限、null/空串等非法输入 | UI/命令输入边界拒绝；远程保留 `INVALID_ARGUMENT`，由 remote workbench 记录原异常 | overrides、camera、history 不变；负值/0/-0 不误拒绝 |
| 新 Scene bounds 非有限、尺寸溢出、无效 frame | 创建/挂载用例；沿既有 render failure operation/code，附错误自身的几何诊断 code | 保留原异常/cause、document/session/side/job；旧有效画布保留，候选不半提交 |
| 存档 frame 版本未知或损坏 | 所属 Session/历史恢复边界，`viewport.frame-invalid` warning，camera 回退 Fit | 其它有效文档/几何仍恢复；不静默套 legacy；原始异常与恢复结果可查 |
| signed 重布线失败或挂载失败 | 既有 adjusted drag / workspace render failure 边界 | graph/overrides/frame/camera 原子回滚或不提交；失败不伪装成保存成功 |
| 旧 Golden 不可对应/不可路由 | 现有 `golden.restore` 的迁移/`golden.geometry-reset` 警告 | 原兼容回退保持；有效负坐标不触发该警告 |
| SVG / Show Path / Golden 导出失败 | `export-svg` / `svg.export-failed`、`export-golden` / `golden.export-failed`；remote capture 交给远程边界 | 原异常与所属工作区一致；失败一次；普通 Golden 不为诊断增加计算 |
| Canvas 故障 | 复用现有 Canvas→SVG 降级边界与原错误上下文 | 降级后使用相同 signed frame，几何与 camera 不丢失 |
| 手势取消、切文档、切后端、Debug 失效、请求过期 | 现有 gesture/job/generation 生命周期正常取消 | 不提交、不保存、不追加历史、不把旧错误记到新文档；无新增 error 噪声 |

新增/改变的工作流须真实打开 Log 详情并复制或导出 JSONL，核对 operation/code、原始 error/stack/cause、可用的 document/session/side/request/job、处理结果及脱敏后字段。不得记录源码、完整图/Scene/Session；日志故障不能遮蔽原异常。仅断言日志条数或 console 调用不足以通过。

## 8. 测试、文档与发布执行清单

### 8.1 聚焦测试落点

- 几何/路由：`positioned-routing.test.js`、`positioned_wire_label_bounds.test.js`、`positioned_wire_label_invalidation.test.js`、`orthogonal-routing.test.js`、`spatial-index.test.js`、`foreign_net_spatial_index.test.js`、`multibit_bus_adapter_workspace.test.js`、`layout-workspace.test.js`、`measured_layout_boundary.test.js`。
- 渲染/投影：`viewport.test.js`、`viewport_host.test.js`、`canvas_viewport_host.test.js`、`svg-scene-renderer.test.js`、`display_scene.test.js`、`scene_spatial_index.test.js`、`schematic-viewport.test.js`、`canvas-resize-controller.test.js`、`workspace_canvas_backend.test.js`；同时扩展 remote zoom、SVG/Canvas LOD 与 Compare 边界测试。
- 交互/兼容：`node-drag.test.js`、`canvas-node-drag-controller.test.js`、`layout-policy.test.js`、`layout-golden-import.test.js`、`golden_diagnostics.test.js`、`golden_export_controller.test.js`、`session-codec.test.js`、`view_state_migration.test.js`、`history_commit_migration.test.js`、`remote_golden_commands.test.js`、`remote_navigation_commands.test.js`。
- 若需要新文件，建议新增 `tests/unit/signed_world_bounds.test.js`、`viewport_reframe.test.js`、`signed_coordinates_compat.test.js` 与 `tests/e2e/signed_coordinates_e2e.mjs`；这些为拟建测试，不是当前已存在的命令入口。单测保留在 runner 发现的顶层目录。

必须替换而非简单删除的旧语义断言：`positioned-routing` 中移动负坐标导致其它组件整体偏移；`positioned_wire_label_bounds` 中强求 top=0、label 正坐标和零原点 viewBox；`layout-workspace` 中默认统一加 160。分别改成稳定世界坐标、完整 signed 包络、新默认 0 和 legacy p 明确兼容。保留显式平移 helper 与负桶测试。

### 8.2 验证命令和执行位置

实施时构建、完整测试、mapped、浏览器和 benchmark 优先用 `mfs-remote`，工作与输出放 `/home/wzh/my_code/netlistGraphBuilder/` 下的隔离任务目录；日志、截图和中间数据留 `dc_runs/`，带回小型结果。Windows 发布编译/本机 GUI 专项只在确实需要 Windows 时本地运行并说明原因。

现有命令（Linux shell 中执行，聚焦测试按阶段选择，完成后执行全量）：

```sh
node --test tests/unit/positioned-routing.test.js tests/unit/positioned_wire_label_bounds.test.js tests/unit/layout-workspace.test.js tests/unit/layout-policy.test.js
node --test tests/unit/viewport.test.js tests/unit/svg-scene-renderer.test.js tests/unit/display_scene.test.js tests/unit/canvas_viewport_host.test.js tests/unit/scene_spatial_index.test.js
node --test tests/unit/layout-determinism.test.js tests/unit/layout-fixtures.test.js
npm run test:brief
npm run test:architecture
npm run test:docs
MAPPED_CASE_NO_COLLAPSE=1 npm run test:mapped-cases
npm run benchmark
npm run benchmark:interaction
npm run test:debug-editing-browser
npm run test:signed-coordinates-browser
npm run test:workbench
npm run test:ui-workbench
npm run test:show-path-browser
npm run test:hierarchy-browser
node tests/e2e/canvas_backend_parity_e2e.mjs
node tests/e2e/canvas_visual_semantics_e2e.mjs
node tests/e2e/canvas_lod_and_fallback_e2e.mjs
npm run test:aig-views
npm run test:multibit-browser
NGB_CANVAS_BASELINE=1 NGB_CANVAS_BACKEND_PAIR=1 NGB_INTERACTION_RUNS=5 npm run benchmark:frontend
```

浏览器命令复用远端已有 Playwright/Chrome 配置，不给离线运行时引入新依赖。signed 专项新 E2E 建立后须单独运行并纳入稳定验证入口；普通 mapped 全通过不能替代负坐标验收。全量单测含 determinism/fixture，阶段聚焦后不必无理由重复全量。

### 8.3 正式文档与最终交付

实现时同步更新 [ARCHITECTURE](../ARCHITECTURE.md)、[DESIGN_SPEC](../DESIGN_SPEC.md)、[DEBUGGING](../DEBUGGING.md)、受影响的用户指南、远程命令说明及相关存档/导出说明。只更新发生变化的契约；历史冻结报告和其它聊天的未跟踪计划保持原样，不把本计划状态提前写成已实现。

最终交付必须包含：

1. 本计划各阶段/AC 的实际通过记录、命令、环境、退出码、日志路径及未通过项；不以静态检视替代运行验收。
2. 四象限、全负内容、跨原点前后不漂移、Compare 混合后端、SVG/Show Path 导出和旧档恢复的可复核证据。
3. 对正常空结果、失败、取消、降级、日志详情与 JSONL 的核验；47 mapped 全节点全部通过、硬违规 0，架构零违规/零环。
4. 同机性能对照及软几何变化说明，不隐瞒 Join 新候选引起的差异，不通过调大预算或缩减样例验收。
5. Windows 自包含离线包须标明实际验证的源码检查点及 SHA-256；现有 `c319...` 包属于 `7035...` 检查点，最终源码变更后不得称为最新验收包。若另行交付最终源码的新包，仍须核对启动 smoke、静态资源、vendored ELK 与许可证；不把旧包结果移记到新源码，发布产物不进源码提交。
6. Git 提交前后检查状态，仅显式暂存本任务相关路径，检视并修复发现的问题；计划/实现/验收状态可追溯。提交与发布在后续实现授权范围内执行，本轮仅编写计划。

## 9. 本轮计划编制记录

- 已按布局/路由、渲染/视口、存档/交互三条边界完成只读检视，并将交叉风险合并。
- 推荐采用显式 signed bounds + 保留 viewport 形状的共享重投影 + 新默认 0/旧偏移兼容字段方案；尚未实施，也未实测宣称达到验收阈值。
- 本轮仅新增本计划并在总计划登记入口；不改运行时代码、不改现有三份未跟踪 EDA 平台计划、不创建功能提交。
- 已经布局、渲染、存档三条边界独立复核并修订：补齐 legacy headroom 的 bounds 同步、S2/S3 联合启用、缩放/LOD 连续性、Compare 缩放锚点/限制、frame v1 原子恢复，以及新设计/append/启动导航提示的导入区分。
- 本轮仅文档，运行轻量本地链接检查以避免不必要的远端同步；`npm.cmd run test:docs` 通过（1397 个相对链接、缺失 0；不验证外部 URL/锚点）。`git diff --check`、新计划空白/UTF-8 无 BOM 检查、现有聚焦测试路径核对通过。未运行 runtime 单测、浏览器、mapped、benchmark 或发布构建，这些是后续实施验收。

## 10. 分阶段实施记录

### S0：基线与样例（2026-12-10）

- 源码固定为 `c2f6d47e78a13977b9d9081368ac2eaa17c7c0e0` 的 Git archive。远程目录 `/home/wzh/my_code/netlistGraphBuilder/signed-world-20261210-baseline` 保留原实现，`signed-world-20261210-work` 用于阶段验证；原有目录未覆盖。
- 环境：Linux 6.2.0-32-generic x86_64、Node v24.16.0、npm 12.0.2、Chrome 146.0.7680.164。Playwright 使用服务器已有开发依赖，不增加运行时依赖；浏览器实测 DPR 1/1.25/1.5/2 与请求一致，记录在 `dc_runs/s0/browser-environment.json`。
- 新增 [signed 专项源样例与矩阵](../../tests/fixtures/signed_world/README.md)，包含独立组件、向量/长标签和层次实例；冻结四向、全负、远坐标、空/单/极宽高以及 Session v1/v2、Golden v1–v5 的兼容预期。现有 clamp/rebase 断言在 S4 前保留。
- `BENCHMARK_SIZES=1024,4096 BENCHMARK_RUNS=5 npm run benchmark` 退出 0，provider=`native-layered`，两种规模均 routed、硬违规 0。layout median 为 254.5/1257.1 ms，SVG 为 48.6/190.5 ms，pipeline 为 344.2/1582.5 ms。原始输出 `dc_runs/s0/benchmark.log`；这些为 median，不冒充 P95。
- `npm run benchmark:interaction` 独立 5 轮全部退出 0；1024/4096 的 base median 为 551.4/1945.0 ms，move 为 39.3/2190.4 ms，warm move 为 31.6/2160.3 ms，Focused 为 23.2/20.8 ms。4096 的缓存容量/重算行为属于原基线。输出 `dc_runs/s0/interaction-*.log` 与 `interaction-summary.json`。
- 上次提交的完整单测和 mapped 日志已复核：`golden-cleanup-20261210/dc_runs/logs/full-unit.log` 为 2881 项、2880 pass、1 平台 skip、fail 0；`mapped.log` 为 47/47、硬违规 0、全节点、provider=`native-layered`。这是上次验证证据，不是本阶段重新执行。
- frontend 双后端 5 轮的基线已分批补齐：先前的 1024/4096 链 20 个样本，加上 `dp_020` / `sop_015` 的 20 个样本，共 40 个 measured 样本。后者报告 `dc_runs/s0/frontend-mapped-rerun/report.json` 为 passed、errors=0、provider=`native-layered`、Chrome 146.0.7680.164。首次重启因未设置已有 Chrome 路径在零样本时失败，报告保留；补齐运行的 SSH 在报告完成后连接重置，已用独立读取核实报告完整及服务正常停止，不将传输退出码当作测量结果。S0 已固定源码、环境、样例、预期及可复现的正坐标布局/交互基线。

### S1：矩形与投影基础（2026-12-10）

- 新增 `foundation/world_bounds.js`，显式 bounds 严格归一化并优先于旧 extent，拒绝非法数字、负跨度和边界加法溢出。`computeWorldBoundsWithRoutes` 在既有一次几何遍历中执行严格校验；旧 helper 的默认兼容语义不变。
- validator 的逻辑边与物理线树按实际四边校验；finalizer 同步显式 bounds 的 width/height 投影，覆盖缓存快路也进行 O(1) 的矩形契约检查，未增加全图审计。现阶段覆盖结果仍保留旧重基底；尚未开放负坐标编辑。
- legacy headroom 的过渡包络保留 origin、height 增加 p，并同步 width/height。这是包含兼容顶部留白的包络，不是紧包络；p=160/800 的几何有效、源图不变。Scene 与旧 camera 参考矩形的分离在 S2/S3/S4 接续完成。
- 新增共享 `getReframedViewportTransform`，保持指定世界锚点与实际 CSS 倍率，支持 signed frame、resize 中心、显式 client 锚点；不钳制有效 raw scale。隐藏/零尺寸容器须延迟处理，非法 frame/中间溢出抛原始结构化异常，不由纯函数写日志。该阶段尚未接入生产挂载。
- 三条边界交叉检视后修复了 finalizer 投影不一致、缓存快路对坏 bounds 的绕过以及非有限几何被旧包络忽略的问题。新增 19 项专项测试；旧拖动、rebase、padding 默认测试仍保留。
- 远程工作目录 `signed-world-20261210-work` 只同步 S1 文件，与本地正在准备的 S2/S3 隔离。`dc_runs/s1/focused.log`：70/70；`unit.log`：2900 项、2899 pass、1 平台 skip、fail 0；`architecture.log`：498 modules / 1318 edges，unresolved / boundary violations / cycles 均 0；`docs.log`：1318 相对链接、缺失 0；所有命令退出 0。全量单测包含 determinism/fixture。
- `MAPPED_CASE_NO_COLLAPSE=1 npm run test:mapped-cases` 退出 0，47/47、违规 0、provider=`native-layered`，maxLayout 17437 ms、maxHeap 643 MiB，日志 `dc_runs/s1/mapped.log`。
- 两轮独立 benchmark 曾出现 4096 layout median 超过 10% 的差异，未直接接受。随后在同一 Node 进程、固定 CPU 4、双方预热和计时外显式 GC 下，对 A=原基线 / B=S1 执行 AB/BA 五轮交错。第一次 layout median 差 5.92%，但单轮尾部导致 P95 差 16.59%；该轮多个未改动阶段也同时变慢，原日志保留，未记作全部性能通过。
- 带 GC observer 的完整受控复测：1024 layout median/P95 为 -0.76%/-1.45%，4096 为 +8.90%/+9.55%；4096 SVG median/P95 为 -1.75%/-4.25%，sampled heap 差在 +1.73% 内；每轮 SVG hash 一致、违规 0。双方 4096 layout 每轮均有 10 次 GC，不能把前次尾部武断归因给 GC。未改动 parse 的波动另记为测量限制；本阶段已改动布局/呈现指标的受控复测未超过既定门槛，S6 继续统一对照，不隐藏先前结果。证据为 `dc_runs/s1/benchmark*.log`、`interleaved_ab.log`、`interleaved_ab_gc.log`。
- S0 的 frontend 已完成 1024/4096 双后端各五轮，共 20 个完整样本；为阶段验收主动中断后续 mapped 批次，未把中断记为通过。剩余 dp_020/sop_015 单独续跑；`frontend-partial-run.json` 保留原因。free_canvas 三个正坐标工作区均 routed、违规 0，几何与 SVG hash 留在基线的 `dc_runs/s0/positive-export-baseline.json`。
- 本阶段为基础契约，无新增异步用户工作流；失败专项验证原异常 code/stack 和有界诊断，既有 owning 日志回归随全量单测通过。生产挂载/恢复的新增日志与真实 JSONL 验收归 S2/S3；Windows 包统一在 S6 构建，不覆盖既有离线包。
- 提交前继续分解开销的 micro 检视发现真实局部回归：4096 包络 median 0.704→3.624 ms、P95 0.713→4.183 ms；validator median 6.681→7.878 ms、P95 7.350→8.105 ms。包络超出短指标 0.5 ms 容差，当时暂停提交并修复，不能只看总布局。原始结果留 `dc_runs/s1/micro.log`。
- 修复恢复旧包络 collector 原函数体，严格校验采用独立单遍 walker，继续共享标签规则和矩形 normalizer；没有第二遍扫描、规则豁免或预算增加。新增 50 组有限几何及反序输入等价验证。优化后包络 median/P95 为 A=1.011/1.022 ms、B=1.010/1.013 ms；bounds-only validator 为 8.447/9.064→8.255/9.204 ms。聚焦复验 76/76。
- 最终 S1 源码重新运行：`unit-final.log` 为 2901 项、2900 pass、1 平台 skip、fail 0；`architecture-final.log` 全零违规；`mapped-final.log` 47/47、违规 0、maxLayout 22327 ms、maxHeap 638 MiB。`benchmark-final.log` 完成、违规 0，但其所有阶段较早先基线明显变慢，不据此宣称性能通过。
- 后续因果检视均保留原始失败结果：两份字节相同源码 A/A 的 layout 中位差为 +4.61%，未改动 graph 阶段可偏移 -17.88%；最终真实单根独立 child A/B（CPU4、每 child 2 次预热、5 轮 AB/BA）的 4096 layout median/P95 为 +10.40%/+3.57%，pipeline 为 +7.13%/+1.98%，生命周期 maxRSS 为 +2.48%/+0.91%。layout median 仍略超全局 10% 门槛，**不记为全局性能验收通过**，也不从 A/A 差异中相减造净值。
- 插桩诊断没有复现 native core 变慢（代码 53 个文件 SHA 一致），一度把差异定位到 finalize；进一步用同一 4096 图、未插桩默认完整审计（没有关闭 obstacle/overlap/bounds）验证，A median/P95=292.859/324.583 ms，B=287.147/296.745 ms，GC=0，输入/诊断哈希一致且输入不变。CPU 热点均在未改空间索引，新 bounds checker 不在前 25。没有证据支持继续盲改校验器。证据为 `post_opt_interleaved_ab_gc.log`、`aa_control_interleaved_gc.log`、`independent_root_ab_gc.log`、`instrumented_root_ab.log`、`full_validator_ab.log` 与其 manifest/CPU profile。
- S1 按第 5 节自身退出条件完成：signed 几何/旧 extent/p=160/800/数学重投影均通过，产品拖动仍未放开；已发现的局部热路径回归已修复并复验。整体性能的测量差异和 S2/S3 冷 Scene 新开销继续作为 S6 未决项处理，阈值不变，后续不得把本阶段提交当作全部 AC 的通过证据。

### S2/S3：完整呈现与相机联合切换（2026-12-10～11）

- Scene / DisplayScene / SVG / Canvas 保留 signed origin，呈现包络覆盖实际文字、引脚、装饰、层次标题与导线；构造包络不读取惰性 SVG 图元。布局包络与呈现包络分开，AIG 的旧 width/height-only 输入继续按零原点适配。
- 工作区挂载预计算 frame/camera，并与多侧候选安装一起提交；失败恢复原 DOM、Canvas Host 和 canonical camera。Session、内存历史及已有 Compare camera 快照保存参考 frame；模块工作区不增加 camera 记忆，Golden 不增加 camera 持久化。
- Compare 使用 CSS 平移增量、公共缩放比例及归一化锚点；有效但超出手动范围的 raw scale 连续向范围内缩放。两后端使用实际 CSS 倍率的统一 LOD。
- 独立审查发现并正在复验的缺陷包括：极小 scale 被 SVG 三位小数截断、Compare rollback 的 bridge 参数错误、普通手势 identity 被误判为 Fit、异步导航的内存历史丢失 pending Fit 意图，以及 Canvas 未实现已用于包络计算的 `textLength`。这些不能以此前单测通过代替真实接线与绘制验证。
- 远端 `signed-world-20261210-integration/dc_runs/s23` 保留每次快照的日志。早期全量单测为 2952 项、2951 pass、1 平台 skip；architecture 为 506 modules / 1355 edges、全零违规；优化后的聚焦复验 96/96。真实 `gate,session` 浏览器专项通过同/异容器恢复、坏 frame 只 Fit camera、Log 详情及下载 JSONL；后续修改仍须重新验证，以上不冒充最终快照的通过证据。
- 原冷阶段对照 v1 的四个固定输入全部完成 5 次预热和 5 次测量，几何与 SVG 内部内容 hash 一致，但 Scene/Plan/Display 存在明显新增开销，4096 链完整 SVG 一度增加 15.7%；原始失败报告保留在 `cold_phase/`。优化后的 v2 改为一次普通冻结输入，每个样本仍创建全新 Scene/Display/index 并验证身份与源 hash，不使用跨样本产物缓存，不与 v1 混合。
- v2 的 1024 smoke 仍未通过：Scene median 3.945→9.959 ms、coldPlan 3.915→10.507 ms、Display 6.512→7.674 ms；SVG 45.634→44.349 ms。当前正在按 CPU profile 定向优化实际呈现度量；未提前启动 signed 大矩阵，未将未测项或失败记为通过。第 6.3 节阈值不变。
- 按 profile 修正了把不可见 metadata 算入 conventional 包络的重复工作，并共享实际 operator、pin、timing 文字描述；真实图元矩阵还补齐了未知 operator 降级、窄 bus rail/tap 和 tiny hub 的外伸。`render_review_focused.log` 74/74；新 v2 smoke 为 Scene 3.608→6.626 ms、Plan 3.560→6.561 ms、Display 6.349→7.789 ms、SVG 38.849→43.719 ms。虽降低开销，仍未通过全局门槛，不能把 Scene+Display 总成本转移或归零；四正图与 signed 大矩阵仍待 S6。报告 `cold_phase_v2_policy_smoke_20261211_0739/` 保留每次 raw 样本与源指纹。
- 第一轮完整 review 单测为 3004 项、2998 pass、5 fail、1 平台 skip；发现并修复旧格式/引用断言与 Compare 责任预算（完整请求生命周期提取，未上调预算）。真实浏览器另发现 composition 提前读取尚未初始化的 session getter，已改为窄惰性读取并增加 TDZ 回归；不能只凭模块单测声明启动可用。修复后的跨层聚焦 `review_fixes_focused.log` 为 88/88，包含 Single/Compare 普通 SVG 候选失败/取消、首幅 progressive、camera/metadata rollback、真实 bridge 和 pending Fit 保存恢复。
- 最终 `review_fixes_unit.log`：3015 项、3014 pass、1 平台 skip、fail 0，退出 0（包含 determinism/fixture、责任预算与完整静态依赖检查）。`review_fixes_gate_session.log`：SVG/Canvas 同尺寸与异尺寸恢复、旧 extent、未知版本/坏尺寸回退、Debug 与诊断门禁、原始 warning 的 Log 详情及真实下载 JSONL 全过；初次 browser boot 的 TDZ 失败日志保留，没有删掉失败报告。
- `canvas_backend_parity_e2e.log`、`canvas_visual_semantics_e2e.log`、`canvas_lod_and_fallback_e2e.log` 均退出 0：50 点命中与 SVG SHA 一致、调整/撤销/重做、双侧和混合后端 pan/zoom、context-loss 降级、Timing/选区像素、DPR 1/1.25/1.5/2 及 5 次资源释放。普通 SVG 的首幅保持可见渐进，已有有效 Single/Compare 替换采用相同惰性预算的 detached 候选，失败与取消保留旧 graph/DOM/frame/camera 和 inspection 元数据。
- `review_fixes_mapped.log`：47/47、failed=0、违规 0、全节点、provider=`native-layered`，maxLayout=17013 ms、maxHeap=661 MiB，退出 0。S2/S3 按第 5 节自身出口联合完成；尚未放开编辑坐标、改变 topPadding 默认值或宣称第 6.3 节全部性能通过。后续 S4/S5/S6 仍须完成各自验收和提交。
- 最终 `review_fixes_architecture.log` 为 511 modules / 1370 edges，unresolved / boundary violations / cycles 均 0；`review_fixes_docs.log` 为 1400 个相对链接、缺失 0，两项退出 0。本地 `git diff --check` 通过，既有三个未跟踪 EDA 计划不进入本次提交。

### S4：signed 编辑、共享路由与 legacy 参考（已通过阶段出口）

- S2/S3 联合提交为 `f697dc3a` 后才应用本阶段。UI/remote 共享有限位置 normalizer，移除两处 16 下限；局部路由不再整体平移未动组件，严格包络只计算一次。自动与覆盖图使用 tight signed bounds，旧零原点 extent/translation 只用于旧相机重建；topPadding 默认仍为 160，旧 p=0/160/800 的实际几何语义保持。
- 精度审查发现旧空间索引在不可安全递增的 bucket key 上可能不终止；在拥有边界拒绝不可表示的 key，复用已验证 range，保留大查询的 occupied-bucket fallback。显式非法位置或索引精度错误保留原始结构化异常；不引入任意世界坐标上限或调大路由预算。
- 远程 `legacy_join_camera_probe.log` 真实对照确认：全非负 provider 的 p=0 旧 Join 留在 (200,30)，新负候选为 (391,-18)；若用新候选重建旧参考，extent 从 700×500 误变为 640×420、T=(0,18)，未动 core 屏幕点漂移 (-10.921875,+34.78125) px。p=160/800 的正候选旧/新参考一致，误差小于 1.2e-13。不能仅以 Join 的软几何变化解释旧相机漂移。
- 对此从 canonical 缺 frame 的 archive 意图派生临时 `legacyJoinPlacement`，仅首次旧相机重建沿用原本跳过负自动候选的决策；共享 signed 路由、显式负覆盖与 Golden 绝对坐标不受限制。只把该布尔值纳入自动产物身份，不持久化、不加入已挂载工作区身份，不因 frame-only 提交主动重算。Single、Compare 每侧及 public workspace wrapper 均须贯通，避免新增第二遍布线或静默 Fit。
- 远端隔离目录为 `signed-world-20261211-s4`，基底是 S2/S3 提交的 Git archive。首轮 focused 97 项出现 5 个失败：方向查询的负 padding 被错误排序、缺失的窄 DOM test port，以及 optional undefined 字段的 DTO 断言。已保留负 padding 的原端点顺序及严格精度校验，不改原 parity 断言；修复后 `focused_fixes.log` 114/114 通过，包含旧参考的真实 CSS 点/倍率和缓存/混合 Compare 接线。
- 全量首轮 3051 项、3045 pass、5 fail、1 平台 skip。新 strict headroom 暴露过期 provider 完成前的取消检查顺序，已在拥有完成边界先处理 AbortError；mapped benchmark 的候选框曾错误读取 structural fullGraph 的缺省尺寸，现改读 committed 节点尺寸，保留原 move target。`cancellation_benchmark_focused.log` 22/22，Native/ELK 均通过。非法几何的完整有序 validator 诊断仍在复验，不通过删除坏点或放宽硬规则推进。
- validator 修复保留原硬违规、顺序及 caps，仅阻止非有限段进入 strict 索引；旧 reference 只绑定同目录冻结旧索引，避免 oracle 被活动实现改变。`validator_focused.log` 13/13，含 40 轮坏点 differential、逻辑/物理 NaN、determinism 与全部仓库 fixture。
- 真实编辑浏览器已通过四向/鼠标跨原点、20 次往返、Undo/Redo、失败原异常 Log/JSONL、resize、低 raw scale 连续 zoom 与后端切换；SVG 最大漂移 0.000030518 CSS px、相对倍率误差 1.05e-8，Canvas 为 1.61e-13 px / 1.12e-16。错误自动展开 Log 的独立 resize 与 SVGPoint 的一单位差值量化曾导致测试误报，现固定错误检查的视口前提、用较长实际映射线段测倍率；1px / 0.1% 阈值未改。
- Compare 真正调整路径暴露了旧 nested port 缺少 active 依赖：用注入的窄 active query 修复，不扩张 legacy state 面；新增 active/stale 实际候选单测通过。四种 SVG/Canvas 配对的 CSS pan、归一化 zoom anchor、共同上限和隔离均已通过。signed DPR 的固定 50 点发现 Canvas 虚构 primary port pin 的命中差异，正在拥有 descriptor 边界修复，未过滤冲突点或降低验收门槛。
- DPR 差异已在共享显示 descriptor 中按真实 SVG 的 `hasHierarchyPinTargets` 能力修复，普通端口不再抢占相邻导线；保留真实层次/blackbox pin 与独立 bus tap。原两样例没有可导航 pin，额外加入已有 `signed_hierarchy`，原点集与阈值不变。`signed_dpr_fixed_hierarchy/report.json` 为 DPR 1/1.25/1.5/2 × 三样例、600/600 固定点一致，node/pin/port/wire/bus-tap 全覆盖；全部负坐标未重基底、SVG SHA 一致、backing buffer 均为 ceil(viewport×DPR)，无 pageerror。新增 8 world-unit 原冲突边界单测与原 4-unit 断言均通过。
- `unit_review_final.log` 为 3055 项、3054 pass、1 平台 skip、fail 0，退出 0；`architecture_final.log` 为 512 modules / 1376 edges、全部违规与环为 0；`docs_final.log` 为 1400 个相对链接、缺失 0。该快照后仍在补查旧 archive 自动产物存续期间的后续独立组件编辑，最终提交前对新增修复再验证。
- 后续编辑探针确认：旧合法正坐标 consumer 覆盖 y=32 在 frame 提交后重放，可能把未编辑组件的 Join 从 (200,30) 改为 (391,-16)。已在派生自动产物上保留可快照复制的放置策略，未显式给 flag 的覆盖沿用它；新自动请求重新派生并清除 provider 夹带标记。Single/Compare 的真实编辑处理器与 immutableSnapshot 均纳入专项，不向 Session/Golden 新增字段。原失败/对照日志 `legacy_auto_graph_lifetime_probe*.log` 保留；保留策略的屏幕误差为 2.85e-14 px。
- 独立审查还确认旧 SVG 与 Canvas 都对零原点 extent 做 ceil；原转换若使用 700.1×500.1 原跨度，会相对旧 701×501 的实际 viewBox 产生约 0.18% 倍率差。现只在缺 frame 的 legacy 分支恢复旧 ceil，当前 signed frame 保留小数；新增宽限/高限/最小尺寸及旧 metadata/fallback 的独立映射测试。
- `mapped_final.log` 47/47、failed=0、违规 0、全节点、provider=`native-layered`，maxLayout=16858 ms、maxHeap=826 MiB，退出 0。`benchmark_final.log` 为 1024/4096 各 5 轮、两种规模均 routed/违规 0；layout median 260.9/1544.3 ms、SVG 57.6/221.8 ms、pipeline 379.2/1888.4 ms，另完成 5 轮 `interaction-*.log`。这些阶段回归结果不冒充同机交错 A/B 的性能通过；全局性能与 sampled heap 波动仍按 S6 原门槛审查。
- 最终兼容补强的 `lifetime_ceil_focused.log` 26/26；`unit_accepted.log` 为 3061 项、3060 pass、1 平台 skip、fail 0；`architecture_accepted.log` 512 modules / 1376 edges、unresolved / boundary violations / cycles 均 0；`docs_accepted.log` 1400 个相对链接、缺失 0，全部退出 0。独立只读检视发现的 legacy ceil 已修复并复核，其余指定边界无新增阻断。S4 自身出口通过；S5 与 S6 全局性能/交付继续执行。

### S5：新工作区退出顶部补偿（已通过阶段出口）

- S4 提交为 `88cace8b` 后才启用新默认 0。旧 Session/Golden 缺省迁移只放在 Netlist 拥有的导入边界；显式旧 p、绝对覆盖、共享 codec/AIG 与 Debug 能力保持各自契约。新网表替换、真实 append/Compare merge、启动模块提示与真实 archive 意图区分处理。
- 新增稳定浏览器入口 `npm run test:signed-coordinates-browser`；覆盖普通/诊断 Golden、四象限、旧 camera 与 frame、两后端与 DPR、追加 p=800 保留及新网表 p=0。阶段通过记录须等待正式源码的远程实际运行，不以 draft 静态检查代替。
- 远端隔离目录为 `/home/wzh/my_code/netlistGraphBuilder/signed-world-20261211-s5`，从已验证 S4 源复制后同步本阶段显式文件，未覆盖 S0/S1/S2-S3/S4 的证据。首轮 focused 为 137 项、135 pass、2 fail：真实桥使旧测试直接修改只读 Compare 投影不再合法，旧 preferences mock 也缺少现在必须调用的策略 setter。现使用真实 focus/selection commands 和 state commands，保留原 merge Undo/Redo、失败/取消、持久化时序及旧 collapse notice 断言；`focused_fixed.log` 137/137。首轮 full unit 的另两处 preferences mock 同样修复，未给产品代码增加可选调用来绕过接线。
- 独立审查修复两个取消边界：AIG→Netlist 的 `onDesignParsed` 返回后检查相同请求 signal，再退出原领域；启动失败后的内置示例回退也传入同一 signal，窄处理预期取消/过期、保留非取消原异常传播。真实 Input/Single bridge/WorkspaceRenderController/RenderGeneration 测试确认迟到 commit/error/settled 不提交、不增历史和错误；原 transport/render 错误分别由拥有边界记录一次，stack/cause 和 JSONL 保留。`review_focused.log` 43/43、`preference_focused.log` 22/22，全部退出 0。
- 最终 `unit_accepted.log`：3081 项、3080 pass、1 平台 skip、fail 0；`architecture_accepted.log`：513 modules / 1380 edges，unresolved / boundary violations / cycles 均 0；`docs_accepted.log`：1400 个相对链接、缺失 0，全部退出 0。`mapped.log` 为 47/47、failed=0、违规 0、全节点、provider=`native-layered`，maxLayout=17153 ms、maxHeap=834 MiB，退出 0。
- 完整 `npm run test:signed-coordinates-browser` 退出 0，报告 `dc_runs/s5/signed_browser/report.json`：默认/Debug 门禁、两后端 20 次跨原点往返、普通/诊断和全负 Golden、±1e6 Fit 与固定 backing buffer、p800→append800→新网表0、Session 同/异尺寸/legacy extent/坏 frame Log/JSONL、Compare 四种后端配对均过。SVG 最大漂移 0.000030518 CSS px、相对倍率误差 1.05e-8，Canvas 为 1.14e-13 px / 1.12e-16；四档 DPR × 三样例 600/600 命中一致，各样例 SVG SHA 跨后端/DPR 一致。README、拥有文档、指南与稳定测试入口已同步，独立检视发现项均修复后复验。S5 自身出口通过，S6 全局性能、其它产品浏览器门禁及 Windows 交付尚未完成。

### S6：统一复核与交付（功能出口通过，性能差异未决）

- 用户最新决定：停止新增性能实验、conditioning 方法研究及 matched hit replay；已完成的证据和 ignored 草案保留，剩余只修复本次坐标修改直接引入、已确认的挂载重复测量。其它性能差异作为未决项交代，不再追加压测或算法优化，也不把本轮收尾写成原性能阈值全部通过。最终挂载修复按下述针对性验证收尾，不要求再运行旧性能矩阵。
- S5 提交为 `95c5a716`，远端工作目录 `/home/wzh/my_code/netlistGraphBuilder/signed-world-20261211-s6`；独立性能实验位于 `signed-world-20261211-s6-profile`，所有旧基线与阶段证据保持原样。实验 patch 暂存 ignored `dc_runs/s6_draft`，未达到目标的 WeakMap/array、scalar、descriptor、caption proof、packed、collector 和 bounds/scratch 构造器尝试没有进入正式源码。
- 20 项产品浏览器门禁首轮 `browser_gates_v1` 完整执行，14 pass / 6 fail，保留独立日志和严格汇总。确认的测试前提问题包括：完整精度 camera 序列化的 ulp 差异、overview 保留 primary port 标签、派生图保留阅读 camera 后必须显式 Fit 才点击新分支，以及可选截图辅助额外执行 Fit 改变历史。未放宽路由或视口门槛，也未把 timeout 删除当作通过；修正后的完整重跑与其余历史问题仍在验证。
- UI 定向诊断证实 root toolbar 从 40px 收起后，SVG rect 从 top=200/height=544 变为 top=160/height=584，中心从 y=472 变为 452，CTM 仅随中心移动 -20px、倍率不变。共享浏览器断言依据 AC-07 比较相对各自视口中心的三点映射，保留 1e-6 CSS px / 1e-12 相对倍率精度；容器不变时校正为 0。原始记录 `ui_rect_diagnostic_20261211_center` 保留。
- Compare 搜索发现真实候选提交缺陷：挂载阶段先重投影 camera，旧 navigation key 将它误判为查询过期，随后静默跳过 roots 提交；图已变更而 canonical query/history 仍旧。失效键现只跟踪实质查询、选择和不可变 override/policy 引用，保留文档/模块/同步/请求代际保护；安装器在原子安装前检查有效性，获准的同步提交不再二次自失效。`compare_search_frame_focused.log` 26/26 与 `compare_search_frame_e2e.log` 原有 9 个浏览器场景通过，覆盖真实 bridge/execution/provider、Back/Forward、产物身份复用、七类实质变更取消及原异常只记一次。
- 首轮六项浏览器失败已逐项复验：Show Path、LOD/fallback、Symbol routing 在 `browser_gates_v2` 通过；完整 UI 10 场景、跨层路径、Vector MUX 在 `browser_gates_v3` 通过。LOD 断言读取最终实际绘制 buffer，并用真实 Session camera 恢复对照 SVG；层次点击先显式 Fit，截图辅助不再新增历史，Vector MUX 经真实 wheel 达到 full detail 后点击实际标签。旧失败报告保留，当时的分批通过不冒充完整快照验收；随后 `7035...` 检查点的统一门禁完成记录见下文，最终挂载修复另记针对性验证。
- 性能 v4 保持普通冻结输入、每样本全新 Scene/Display/index、5 次预热和 5 次测量；增加联合 Scene+Display 与 heap/external/ArrayBuffers 记录，external 已包含 buffers，不双计。chain1024 的 baseline/control Scene median 为 3.764/6.916 ms，联合为 10.158/13.956 ms，尚未通过；packed 降低保留内存但 Scene 6.616、联合 13.484 ms，不能把成本移位或只报 heap。分解诊断把约 3.138 ms 的新增开销定位到完整 paint pass（node 1.230、wire 1.914 ms），不是原布局时间；warm20 与单一 rect 构造器也未解决差额。所有诊断计时与原门禁分开，不替代失败报告；当时待完成的统一矩阵与前端对照结果见后文，本条不新增收尾后的测量要求。
- 7035 检查点当时选择了 `svgRenderer.js` 的固定 own-field 物理导线临时记录（收缩范围后撤回，最终源码不保留此优化）：局部 v4 的 Scene median/P95 为 5.309/5.449 ms，联合为 12.528/12.775 ms，完整 SVG 为 42.362/45.049 ms；输入及 SVG inner hash 与 control 相同。追加普通 gate 单 caption、去掉中间数组和二者组合的边际收益不稳定，均未纳入正式源码；原生 flatMap/map 的稀疏与长度快照语义继续保留。候选审查发现的非数组 segments 静默成功只出现在未采纳循环版本，最终实现仍抛原 TypeError，专项测试保留这一失败边界。不把局部降低开销写成全局通过；已完成的统一测量以其冻结源码检查点标识，不再为后续收尾追加测量。
- 正式五轮独立 child 的 `final_layout_override_ab` 已完整完成，双方 DEFAULT provider、显式同一 p160/cell8、canonical layout/automatic/override 几何相同、硬违规 0，但仍有性能复核标记。4096 layout median/P95 为 2066.354/2459.713→2559.916/2645.827 ms，覆盖路由为 480.389/502.166→630.389/645.670 ms，headroom 为 3.949/4.548→11.726/12.404 ms；pipeline median +21.03%，P95 +6.33%。layout 记录的 GC median 仅多 8.214 ms；SVG/headroom/override 的 observer 记录为 0，但部分 phase 内 managed heap 下降，可能存在 observer 交付/并发 sweep 时序，不能据此断言实际没有 GC。覆盖路由双方五轮完全分离，CPU 增量与 wall 相符，不能用单一尾部或主机等待解释。生命周期 RSS 与 retained managed 未超过 10%。这些结果保留原样，差异继续记录未决；按范围收缩决定不再追加归因实验，不能宣布 S6 性能通过。
- 源码指纹 `7035a3524a9666b100bb6bc2efcba09fd9d84614a1c06f7a211f9d1f86ed5406` 的完整正确性检查点 `final_correctness` 已退出 0：unit 3103 项、3102 pass、1 平台 skip、fail 0；architecture 513 modules / 1380 edges，unresolved / boundary violations / cycles 均 0；docs 1400 个相对链接、缺失 0；47 mapped-hard 全节点、provider=`native-layered`、硬违规 0，maxLayout=17255 ms、maxHeap=883 MiB。完整 20 项产品浏览器门禁及额外 Compare 搜索 9 场景全过，原 v1/v2/v3 失败及修复证据继续保留。这些结果只对应 `7035...`，不代表其后挂载修复源码已重跑相同全量集合。
- 同一 `7035...` 检查点的完整 signed browser 五部分全过：跨原点 20 次最大漂移 0.000030518 CSS px；Session/Golden、p800→append800→新设计0、原 warning Log/JSONL、Compare 四种后端配对均过；DPR 1/1.25/1.5/2 × 三样例 600/600 命中，SVG SHA 与 backing 预算一致。常规 benchmark 1024/4096 各 5 轮全部 routed/违规 0，layout median 264.8/1371.2 ms、SVG 46.9/182.0 ms；它不替代上述仍有标记的匹配策略 A/B。新增编译/文字度量 12 项 focused 原先有一个 fixture 将 route-wide membership 误写成 segment membership，修正预期后 12/12，未修改运行时规则，原失败日志保留。
- `final_cold_matrix_r1` 已完成四图 × 正坐标 / 整体 +1e6 / 整体 -1e6 × 八阶段，各自 5 次预热和 5 次测量；hard failures=0，原门槛下 time flags=31，未记作全部性能通过。正坐标几何与 SVG inner hash 均与 S0 相同；平移后逆向几何 hash、Scene/Display 数量、索引 capacity/inserted records 不变，最大跨度误差约 1.75e-10、原点误差约 2.33e-11 world units。进程生命周期 RSS 高水位为 baseline 1915547648、current 1909735424、+1e6 1915977728、-1e6 1916190720 bytes，平移约增加 0.33%，没有按绝对坐标扩大。
- 四图 Scene+Display 的稳定新增 retained managed 约 0.565/2.252/13.827/12.006 MB，须作为完整 paintBounds 每记录存储的真实新增成本记录。索引 phase 的负 retained 差分混有上一份 Scene/Display 在 action 后才回收的效应，例如 sop_015 的 baseline 五次为 -51.696/+0.796/-51.666/+0.763/-51.698 MB，不能把中位差当成新增 52 MB 索引。该项 raw 数、P95、observed、绝对 heap 与 RSS 均保留，各自不是同一内存口径。pin 能力修正还减少了实际 inserted records，不能把全部索引提速当成等工作量优化。
- 定向 Inspector 只用于归因：layout 2614.6→2640.1 ms、override 752.5→664.1 ms，没有重现原匹配策略 A/B 的差额；热点仍是候选相交/验证，不能宣称 named guard 本身消耗了原差额。仅删除一次 private visitor 重复检查的独立 5 轮候选没有稳定净收益（4096 layout +1.34%、override +7.33%），allocation-only collector 也不稳定，两者均弃用；该轮测量对应上述 `7035...`。原失败/候选、CPU profile、原始样本和比较结果全部保留，不以诊断替代验收。完整前端 40 样本现已 40/40 正确性 pass，性能 flags 仍未决；这也不是挂载修复后最终源码的全量复验结果。
- 用户已明确批准 Windows 平台例外：只在本机运行现有 Windows 打包和内置 EXE smoke，重测试继续远程。既有打包命令为 `npm run release:windows -- -SkipTests -PackageSuffix free-canvas-20261211`；首次预检包对应 runtime `95c5a716`，SHA-256 `e9c435368379c217b581caf15d1683c75ef7b8bf03ae0316286e8f2db03abe07`，记录保留在 `dc_runs/s6_windows_release_validation.json`。该 7035 检查点包 SHA-256 为 `c319c961725dd4235fcc925000f01fa81f87eb3126c1ddcb543e9cbf04e0d184`，属于 `7035...` 检查点；522 个 src 文件、HTML/CSS/ELK 及许可证的既有核对记录已保留为 `dc_runs/s6_windows_release_validation_7035.json`。该包不代表后续挂载修复源码，最新交付记录另见下文。

#### 收缩范围后的最终挂载修复

- 正式源码指纹为 `90e8f27a7ef33f9bbfa8e687ca5a00598c3c30422597dc779fa4a00dd2f60b4c`。`workspace_presentation.js` 只在 camera/Host 成功提交后保存挂载参考，事务失败恢复原参考；childList 捕获仅在 DOM、Host identity 与 canonical frame 数值匹配时复用 viewportSize，避免提交后重复读取容器矩形。真实 ResizeObserver、显式 refresh、首幅渐进、legacy/pending Fit、零尺寸及失配路径保留实际测量，不依赖 SVG Float32 viewBox 比较，不新增存档字段。
- 最终只读检视修复一项日志隔离问题：去重现在只保留每个 mount 的最后失败，区分文档、版本、view/side/session，成功读取后清除；相同 Error 在其它范围仍记录原 stack/cause，日志 sink 故障不遮蔽原异常。新增真实 Single/Compare 桥接测试同时覆盖取消、双侧回滚、旧状态保留、JSONL 与不产生正常 fallback 噪声。Process Log 的完整 UI 装配移入现有 bootstrap，main 的行预算从 401 降至 396。
- 远程目录仍为 `signed-world-20261211-s6`，最终针对性记录位于 `dc_runs/s6/focused_close/`。13 个边界测试文件共 102/102 通过，含新增 15 项挂载/resize/rollback/诊断回归；断言匹配挂载的额外容器矩形读取数为 0，真实 resize 仍读取并保持 CSS 倍率/中心映射。未以耗时阈值作为本轮通过依据。
- 最终 `final_signed_browser/report.json` 的 gate/session/compare 三部分通过：普通/Debug 门禁、两后端同/异尺寸 Session、legacy extent、坏 frame 原 warning 详情和 JSONL，以及四种 SVG/Canvas Compare 配对；额外 Compare 搜索 9 场景通过。该集合是本次挂载/装配变更的复验，7035 的全量 unit、47 mapped 与 20 项门禁继续只作为此前检查点，不冒充最终源码的全量重跑。
- 没有追加压测或采用 validator grid/redundant guard/collector 等算法候选；此前未提交的 WireRenderItem 记录类优化也已撤回，最终导线编译与 S5 相同，保留其原语义回归测试。原性能差异及其服务器负载、GC/VM、采样工作量等归因限制保持未决。功能收尾通过不表示原性能验收全过。
- 最终静态门禁：architecture 为 513 modules / 1383 edges，unresolved、boundary violations、cycles 全为 0；docs 为 1400 个相对链接、缺失 0。
- 最终离线包仍为独立后缀 `free-canvas-20261211`，Windows 打包及内置 EXE smoke 退出 0，跳过已远程执行的测试。包内 522 个 src 文件逐一与最终源码 SHA 对齐，HTML/CSS/ELK bundle 和许可证一致；zip SHA-256 为 `4caf91f90cde2d5c076cdb8caa6e8b2040701d8a3fa89408ea9e1d822f35eaa2`，本地核对记录 `dc_runs/s6_windows_release_validation_final.json`。该包对应上述最终源码，不沿用 7035 检查点包的验收身份。
- 最终源码额外完成仓库要求的远程 `npm run test:brief`：3118 项、3117 pass、1 平台 skip、fail 0，退出 0；记录 `dc_runs/s6/focused_close/final_unit.log`。独立只读检视发现项已修复，新增挂载测试与现有浏览器复验通过，按用户收缩后的功能出口验收；原性能项目继续未决。
