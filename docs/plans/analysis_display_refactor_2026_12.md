# Analysis 显示专项检查与重构计划

2026-12-14 · 审查基线 `a63acbc8` · 阶段 0 至 4 的实施与验证见第 5 节

**建议先让标题、内容和操作指向同一对象或同一结果，再减少默认展开的内容。** 当前最容易误导使用者的是 Compare 两侧内容混排、AIG 对隐藏对象执行操作，以及没有可见逻辑时报告零结果。单纯压缩行高会保留这三类问题。

检查覆盖 Netlist Single、Compare A/B、AIG Single 的 Navigator、Inspector、选区摘要及其画布高亮。Show Path、远程命令、Session 和导出只检查与 Analysis 相交的边界。保留现有结构算法、预算、候选顺序和图几何。前四节保留最初的观察、代码行号和建议，当前行为以实施记录和使用教程为准。

Netlist 的页签分工沿用[对象检查约定](../guide/03-netlist-navigation-and-views.md)。Connections 提供引脚、连接端点与层次跳转，Attributes 解释对象属性和来源，Analysis 解释从对象能到达哪里、当前范围有哪些结构证据。复用同一对象身份、来源和摘要，Analysis 不重新统计驱动或复制引脚表。

## 1. 已复现的问题

### 优先处理会读错结果或操作错对象的情况

| 编号 | 操作与实测现象 | 代码依据，行号对应审查基线 |
| --- | --- | --- |
| A1 | Compare 依次选 A 的 `top/b1`、B 的 `peer/out1`，再从 Navigator 切 A 并点 `s → m`。右栏从上到下出现 **B 的 out1 摘要 → A 的两条路径和 b1 关联 → B 的 Fanout z**。工具栏摘要仍为 `out1`。 | [分析侧切换与选结果](../../src/app/netlist_structure_bridge.js#L113)只改本地侧别和结果。[对象详情](../../src/app/inspector_controller.js#L143)按对象选中侧生成。[页签控制器](../../src/ui/inspector_tabs_controller.js#L100)又把独立详情节点插到新对象面板最前面。 |
| A2 | Compare 只选 A 的 `b1`，在搜索中选 A 的模块行 `top`。摘要已是 `No selection`，Analysis 仍显示 `Related reconvergence · b1 (1)`。另一次从有分析详情的 Netlist 输入 `s` 导入 AIG，新 Inspector 提示选择对象，工具栏仍显示旧的 `s`。 | [清空选区](../../src/app/inspector_controller.js#L122)经 `renderSelection(null)` 传空侧，[inspect](../../src/app/netlist_structure_bridge.js#L265)查找的是 `single`。切域时[旧详情清空](../../src/app/netlist_structure_bridge.js#L109)仍可触发[摘要观察器](../../src/ui/inspector_tabs_controller.js#L107)，与 [AIG 摘要写入](../../src/ui/aig_workbench_shell.js#L46)竞争。 |
| A3 | AIG 先选输入 `c`，再选 `XOR2 · x`。右栏公式为 `x = a ⊕ b`，摘要为 `XOR block`，点击仍启用的 `Replace roots`，实际根为 **c**。 | [选结果](../../src/app/aig_structure_bridge.js#L29)保留对象选区。[Inspector](../../src/ui/aig_panels.js#L23)优先返回结构结果，[Zoom](../../src/app/domain_workbench.js#L102)也优先定位结果，但 [Focused](../../src/ui/aig_focused_controller.js#L114)读取旧的 `selectedObjectRef`。[Show Path 选中端点](../../src/app/show_path_context.js#L96)也需检查同类风险。 |
| A4 | 同一 BLIF 在 Whole 有 6 对重收敛、3 个块。Search-first 尚未显示逻辑时，Analysis 显示 `Analysis complete`、两类都是 0、`No results`，还可重跑。此时不能据此判断设计没有重收敛。 | [Search-first 查询](../../src/domains/aig/aig_view_query.js#L23)返回空图，[工作区](../../src/domains/aig/aig_feature.js#L72)仍提供分析服务，[结果列表](../../src/ui/aig_structure_panels.js#L50)缺少范围判断。 |
| A5 | Netlist 将 `b1` 设为 Focused 根，再点输入 `s`。左栏为 4 个可见逻辑节点、0 个结果，右侧 Fanout 仍列出已在范围外的 `b2`。另一个带直达边的样例中，见证最长 2 级，Traversal 的 Depth 却为 1。两组数据均有依据，界面缺少范围和单位。 | [普通节点检查](../../src/app/inspector_controller.js#L66)取完整图，[Traversal](../../src/analysis/graphInspector.js#L234)汇总[广度优先遍历](../../src/analysis/graphCone.js)的最短跳数。[结构分析](../ARCHITECTURE.md#当前展示逻辑的结构分析)只用当前可见的真实逻辑，见证按路径单独计数。 |

**A5 最小样例**　选输入 `s`，再点结果 `s → merge`。从 `s` 到 `inv` 和 `merge` 的最短距离各为 1 跳。经 `inv` 到 `merge` 的那条见证经过 2 个门。保留两个数值，给出各自的含义。

```verilog
module depth(input s);
  wire q, y;
  INV inv(.A(s), .Y(q));
  NAND2 merge(.A(s), .B(q), .Y(y));
endmodule
```

### 阅读、定位和显示冲突

| 编号 | 实测现象 | 代码依据 |
| --- | --- | --- |
| B1 | Single 选 `b1` 再选 `s → m`。两条见证各列 2 条边，随后并集再列同样 4 条，Related 又列当前结果，最后才是 Traversal。 | [并集算法](../../src/analysis/reconvergence.js#L74)以两条见证初始化集合。[详情模板](../../src/ui/netlist_reconvergence_panel.js#L41)依次渲染全部区段，[对象模板](../../src/ui/objectDetailsPanel.js#L7)另加 Traversal。非空详情时提示已由 [CSS](../../styles.css#L2397)隐藏。 |
| B2 | 13 个结果的网表，从输入 `s` 的 Related 第 2 页选最后一项，左栏仍在第 1 页，选中行数为 0。AIG 选 XOR2 后把 Root type 改成 MUX2，右栏和高亮仍为 XOR2，列表中没有选中项或找回入口。 | [Netlist 选择](../../src/app/netlist_structure_bridge.js#L120)只重置详情页。[AIG 筛选](../../src/ui/aig_workbench_shell.js#L29)只改类型与页码。AIG 已有[定位结果所在页](../../src/ui/aig_structure_panels.js#L23)的实现。 |
| B3 | Netlist 用 Enter 翻页后焦点落到 `BODY`。1600×680 下将详情滚到底再选另一结果，滚动值仍为 633，新标题顶部在视口坐标 −231.5 px。AIG 点一次 XOR2，左右宿主各收到 2 次直接子节点替换。 | [Netlist 双区重写](../../src/ui/netlist_reconvergence_panel.js#L35)和[只按对象重置滚动](../../src/ui/inspector_tabs_controller.js#L96)。AIG 的 [choose 和 onChange](../../src/app/aig_structure_bridge.js#L13)都触发渲染，[`detail(null)` 同步发布](../../src/application/workspace_analysis.js#L111)，[交互层](../../src/ui/aig_panel_interactions.js#L47)替换两栏。 |
| B4 | AIG 构造 25 个共用输入的 XOR。输入 `a` 的两类关联各 25 条，右侧各显示 20 条，提示去 Navigator 查看全部。左侧是全范围的 50 对重收敛，无法直接续看该输入的后 5 条。 | [前 20 项是既有展示约定](../guide/07-aig-workspace.md#从节点查找相关结构点相关查询)。[模板](../../src/ui/aig_structure_panels.js#L121)截取结果，[查询层](../../src/domains/aig/structure_query.js#L42)已有完整的已索引关联集合。 |
| B5 | 1024×768 点结构结果，Netlist 会切到 Inspector，AIG 留在 Navigator，详情已生成但抽屉关闭。1600×720 下滚到 AIG 第 50 项，外层 Navigator 滚了 2574 px，内层滚动为 0，两组页签均离开视口。 | [抽屉策略](../../src/ui/workbench_shell_policy.js#L3)、[Netlist 唤起详情](../../src/app/workbench_ui_bootstrap.js#L40)、[AIG 点击](../../src/app/domain_workbench.js#L298)。[内层 overflow](../../styles.css#L2313)与[两组 sticky 页签](../../styles.css#L2333)的滚动容器不匹配。实测是滚出视口，未观察到页签互相遮挡。 |
| B6 | AIG 的 CI 字段原文 `" A  B "` 在 DOM 中保留，显示时中间连续空格合成一个，计算样式为 `white-space: normal`。 | [原值规则](../../styles.css#L1270)被[高优先级 code 规则](../../styles.css#L2316)覆盖。[字段复制按钮](../../src/ui/aig_panels.js#L234)也沿用了名称复制文案。 |
| B7 | Netlist SVG 上选中见证路径内的线网 `p`，已有选中类，但仍为路径蓝色 `#1776c8`。清除分析后才出现选中紫色 `#7c3aed`。AIG 的 `a → x` 中，`Merge` 文字碰到相邻输入 `s` 的三角形斜边。 | [选中线样式](../../styles.css#L1754)与[后写入的路径样式](../../styles.css#L2425)竞争同一笔画。AIG 的[块标签](../../src/domains/aig/structure_presentation.js#L9)有候选位置和碰撞检查，[端点文字](../../src/domains/aig/structure_presentation.js#L71)固定放在节点右侧。 |

### 静态风险，实施前补验证

- [Compare 传入的 unitKey](../../src/app/workbench_controllers.js#L470)中实例路径恒为空。用同一模块的两个 occurrence 和不同快照来源验证切换，核对结果选区、标题及迟到请求。等价拓扑可复用计算，显示身份仍需更新。可复用[实际来源查询](../../src/app/compare_source_scope.js#L58)。
- [AIG 面板状态](../../src/app/aig_panel_state.js#L1)只有一个普通对象的 `inspector.page`。用多页 Connections、CI 和 Source 交替切换，再换对象。检查前一列表的页码是否被带入。
- [Netlist 远程 related](../../src/app/netlist_structure_bridge.js#L235)会改 `record.nodeId`。[AIG 远程 detail](../../src/app/aig_inspection_commands.js#L106)把分支、并集、用途等独立集合的页码写到同一个 `detailPage`。用第二页及以上数据对照命令回复和可见列表，区分查询目标与对象选区。

## 2. 建议的显示方式

**左侧负责找结果，右侧一次解释一个目标。** 保留 Analysis 入口和两领域现有类别。右侧沿用对象页签，查看结果时切换到独立的结果详情，提供返回对象入口。保留原对象的规范引用和原页签，禁止把异侧结果插进对象摘要下方。

以 A1 的操作为例，点选结果后的首屏建议如下。示例中的计数只适用于该样例。

```text
Navigator / Analysis                    Inspector / Analysis
A · top · Whole · 5 visible nodes       A · top · Whole · Reconvergence
[Side A]  [Side B]                      s → m                 [Locate] [Clear]
Complete · 1 result  [Run again]        Path 1    2 gates · 2 edges
› s → m                                  Path 2    2 gates · 2 edges
                                        Union     4 edges · 0 additional
                                        [Show all connections]
                                        [Back to B · peer · out1]
```

### 内容取舍

| 目标 | 默认显示 | 按需查看与必须保留的区别 |
| --- | --- | --- |
| Navigator | 一行范围，状态及操作，类别和数量，筛选后的结果页 | 标明实际侧、模块或图、Whole / Focused、已应用 Path。类别已有总数时不重复同一数字。筛选后分别标注命中数、候选总数和唯一根数。 |
| Netlist 对象 | 摘要、Traversal、当前可见范围内的关联数量和入口 | 普通对象标明完整模块，范围外的直接邻居加文字标记。[Hub 等派生对象](../../src/app/netlist_object_inspection.js#L42)按实际展示图来源标记。Nodes 表示排除起点后的可达节点数。Depth 表示从起点沿所选方向到各节点的最短跳数中的最大值。 |
| 重收敛结果 | 端点、两条带文字标识的见证、并集状态和摘要 | Netlist 见证明细保留顺序和分页，完整并集按需展开。以相同可展示边集合中的分析边 ID 求差，保留引脚、同名异边和 `not routed`。部分结果写“已发现”，不推断其余边数为零。AIG 保留节点数、边数、AND 深度和反相信息。 |
| AIG 对象 | 全图拓扑指标和报告指标，当前范围关联入口 | CI 来源、解析值与原始列分组显示。原文 `005`、解析值 `5`、拓扑层级、报告 AT/RT/Slack 分别保留。长原值表按需查看，保留列序、空白、特殊字符及逐字段复制。 |
| AIG 块 | 正相根公式、输入映射、极性、成员与用途计数 | 出边实际函数、内部外接和关联结果分区分页。相同相位的多条用途可以共用公式说明，每条接收端与槽位仍可查。反相 MUX 保留 S 并翻转两路数据。 |

关联列表沿用见证索引的含义，注明范围。AIG 每类先展示一页 20 项，后续页从同一关联集合读取。Netlist 对象页保留完整关联，结果页不重复列出这个对象的当前结果。保留 Netlist 每页 12 项、AIG 主列表与详情每页 100 项的现行上限。分页、展开与筛选不重新计算结构。

### 状态与操作

| 事件 | 预期行为 |
| --- | --- |
| 首次打开、运行中、取消或失败 | 区分未启动、等待、运行、取消及失败。未得到结果时不显示 0 项。Netlist 保持按需启动。AIG Search-first 明示“尚无可分析的可见逻辑”，引导打开 Whole、Focused 或路径。 |
| 完成、部分完成、筛选无匹配 | 只有已完成的有效范围可报告确定的零项。部分结果保留原因和已证明数量。筛选为空显示筛选条件和清除入口。详情失败时保留列表与见证，重试只请求当前详情。 |
| 切分析侧、点结果、点 Related | 切侧只浏览该侧，不改另一侧对象。显式选结果后同步类别、页码和选中行，显示同侧详情，标题可见，不移动画布。已选结果被后续筛选或翻页隐藏时，保留高亮并提供“显示当前结果”。 |
| 操作结果或返回对象 | 结果模式下 Locate、Zoom 和 F 指向结果。隐藏或禁用依赖隐含对象的替换根、追加根、选中对象作端点等操作，命令入口同样核对目标。保留带显式目标的独立操作。Clear 仅清该侧分析选区，返回有效对象或空态。 |
| 点对象、清对象、切域 | 点对象返回对象信息。Netlist 可保留该侧路径高亮，须显示来源和清除入口。AIG 维持点普通对象清除结构选择。清对象同步清除对应关联。只允许当前领域写工具栏摘要。 |
| 翻页、重绘、抽屉 | 显式换目标时展示新标题。同目标详情返回时保留滚动、焦点和展开状态。翻页后焦点回到同组可用按钮。双抽屉模式显式选结果打开详情，返回可找回原列表位置。普通选点不强制开抽屉。 |

## 3. 拆分与交付顺序

| 批次 | 改动位置与做法 | 验收出口 |
| --- | --- | --- |
| 0 复现基线 | 先在下列现有浏览器入口补 A1–A5、B1–B7 的操作。记录摘要、完整可见右栏、左侧当前行、焦点、操作后的实际根与画布样式。 | 在原版本逐项复现。将构造样例放入测试内，保留已有成功、取消、重试、导出断言。 |
| 1 目标与范围 | 两个结构 bridge 各自提供只读的范围、对象和结果引用。由当前工作台适配器协调摘要、详情与可用动作。将 Netlist 的对象区、结果区改成稳定的独立挂载点，解除对跨对象 `prepend` 的依赖。AIG 复用已有结果优先展示入口。 | A1–A5 通过。切侧、清空、切域、同模块不同实例、返回对象和过期异步响应均有验证。 |
| 2 内容与导航 | 在 `src/ui/` 共享状态文案、分页边界、定位选中项与焦点恢复。Netlist 负责边差集、Traversal 和路由语义，AIG 负责块函数、极性和 CI。桥接层统一点击与远程命令的选结果和翻页处理。 | B1、B2、B4、B6 通过。完整并集仍能按原次序分页，后 5 个关联可达，原值显示和复制一致。 |
| 3 刷新与响应式布局 | 分开刷新范围状态、结果列表、对象区、结果区。AIG 选块只保留一次相同状态的渲染，详情完成只更新受影响部分。沿用输入法保护及键盘恢复。每栏明确实际纵向滚动容器，主页签固定，分类标签随内容或按实测偏移排列。 | B3、B5 通过。一次同步选块每个受影响宿主至多提交一次。展开、翻页与筛选不替换画布、不增加布局调用。 |
| 4 画布叠加 | 单独处理 B7。SVG 使用可区分的选中轮廓和分析路径笔画，核对 Canvas 分组与导出。AIG 让端点文字与节点、块标签共享有限候选和空间索引，无安全位置时保留端点描边和详情文字。 | 选中与路径角色可同时辨认，反相虚线和 Compare 差异保留。点击命中、几何和视口保持原值。补测缩放、密集图、导出与清除后的样式恢复。 |

### 实现约束

- 复用 [WorkspaceAnalysis](../../src/application/workspace_analysis.js) 的运行与详情生命周期、旧任务隔离和 8 项详情缓存。展示身份包括文档及修订、会话和侧别、模块与实例路径、可见范围、对象或结果 ID。页码和滚动按目标与列表分别保存，只保留当前需要的记录。避免把展示身份直接当成计算缓存键。
- 保持 `src/app/main.js` 的装配边界。共享 UI 仅接收窄查询、动作和已整理的字段。领域通过已有贡献点提供语义，避免在公共调度层解释块、引脚或 CI。Session 保留既有可序列化字段，恢复时先验证范围与结果 ID。保留远程 `analysis`、`ui page` 的参数、响应、列表引用和错误语义。
- 读索引和有界结果，避免为每次 DOM 刷新扫描全图。沿用 [HTML 转义](../../src/ui/html.js)、现有日志和 [失败验收规则](../SKILLS_AND_RULES.md#7-错误日志开发与验收要求)。范围、运行、详情和高亮失败由各自拥有者记录一次，保留 `details.error`、原始堆栈与 cause、操作、文档、侧别、范围、任务和结果身份。取消、被取代及正常空态分开处理。核对 Log 详情和 JSONL，日志写入失败不得遮蔽原错误。

## 4. 验证与复查入口

本轮在 `mfs-remote` 的 `/home/wzh/my_code/netlistGraphBuilder/analysis_review_20261214_w7QeMFZY` 使用 Node 24.16.0 和 Chrome 146。7 个单测文件共 57 项通过，现有 [Netlist 重收敛](../../tests/e2e/netlist_reconvergence_e2e.mjs)和 [AIG 结构分析](../../tests/e2e/aig_structure_e2e.mjs)浏览器用例通过。它们没有覆盖上表所有组合。例如 Netlist 现有 Compare 断言检查详情容器，未同时检查外层摘要与 Traversal。

| 远端复查材料 | 输入与记录 |
| --- | --- |
| `probe_net2.mjs`、`probe_net2.log` | 复用 Netlist 浏览器用例的 top/peer 与 13 组分支，核对 A1、A2 跨域摘要、B1–B3。 |
| `probe_scope.mjs`、`probe_scope.log` | 1366×768 的 Focused 范围和上面的直达边样例，核对 A5。 |
| `probe_aig.mjs`、`probe_aig.log` | [结构样例](../../tests/fixtures/aig/structure_analysis.blif)、共用 a/b 的 25 个 XOR、带空格的 CSV，核对 A3、A4 和 B2–B6。 |
| `probe_extra.mjs`、`probe_roles.mjs` 及同名日志、`merge.png` | 补查 A2 清空、A3 直接替换根、B5 双抽屉、B7 SVG 计算样式与局部图像。 |

临时脚本记录现状，尚未加入仓库自动回归。实施时补测 1024、1366、1600 三档宽度，长名、双侧同名、超过一页、键盘与输入法、Whole / Focused / Path、部分结果、Worker 失败和迟到回复。补跑 [AIG Search-first](../../tests/e2e/aig_search_first_e2e.mjs)、[CI 原值](../../tests/e2e/aig_ci_input_e2e.mjs)和[远程分析](../../tests/e2e/remote_analysis_acceptance.mjs)。

运行时代码落地后按 [仓库验证要求](../../AGENTS.md#verification-and-fixture-policy)运行聚焦用例、`npm test` 与架构检查。涉及复杂度时跑 benchmark。影响综合设计渲染时运行 `npm run test:mapped-cases`，保留 47 项严格回归和 282 项完整矩阵。变更发布输入时验证 Windows 离线包。契约落地后再同步设计规范、架构和操作教程。

## 5. 实施记录

阶段 0 将复现流程固化为 [Netlist](../../tests/e2e/netlist_analysis_display_e2e.mjs) 和 [AIG](../../tests/e2e/aig_analysis_display_e2e.mjs) 两组独立用例，运行 `npm run test:analysis-display`。第一轮核对目标身份和搜索行选择，第二轮检查可见标题、固定页签遮挡与记录大小。已有功能和样例必须通过，已知偏差只记录观测值，随后各阶段逐项启用修复断言。

阶段 1 分离 Netlist 对象与结果挂载点，按侧别、实例路径和当前可见目标更新摘要、定位与操作。AIG 保留返回对象，Search-first 明示当前没有可分析的逻辑。第一轮修复切侧、隐式操作和旧选区恢复问题，第二轮修复慢布局覆盖新选区、异步标签错误漏记、定位失败误报成功和页签状态残留。补测同模块切实例、详情迟到、故障恢复及日志导出。

阶段 2 改为按需展开 Netlist 并集，区分已发现与完整结果。两领域共用分页边界和状态文案。AIG 每类关联每页 20 项，块用途、见证、CI 原值与普通对象列表分别记页。第一轮修复筛选隐藏选中项、长表及字段复制提示，第二轮修复定向命令打断另一侧详情、越界见证页误换选区和等待并集时无法翻见证页。已核对第 13 项、第 21 至 25 项、复制失败日志和远程命令。

阶段 3 按面板和内容区拆分刷新，保留输入法组合、键盘焦点与同目标滚动。第一轮修复重复提交、页签滚动和抽屉返回位置，第二轮让并集更新跳过对象页签重建，并在 DOM 提交成功后再记住 AIG 当前页面。用延迟详情响应验证两条见证、选中行和定位焦点保持不变，在 1024 宽的双抽屉检查回到原行。

阶段 4 分开分析路径色和选中轮廓。AIG 端点文字与逻辑块标签一起避让，最多检查 16 对候选位置，无空位时保留角色、描边和详情。第一轮修复 SVG 选中线覆盖路径、导出样式不一致和 Canvas 概览与粗总线遮挡。第二轮补齐 XOR 与 XNOR 辅助弧、清除前后的 Compare 虚线、屏外节点裁剪和绘制失败回退。浏览器按实际像素核对同一物理段的两种颜色，单测核对缩放、密集图、导出、命中路径和几何不变。

最终验证在 Linux 隔离副本运行。`npm run test:brief` 共 4316 项，4315 通过，0 失败，跳过 1 项仅适用于 macOS 的监听器检查。架构、文档链接、Analysis 浏览器回归、Canvas 一致性与故障恢复、AIG 结构与 CI、远程 analysis 组和两项基准均通过。默认 AnchorLayered 在完整图和每项 45000 ms 限制下通过 47/47 严格用例和 282/282 组合，覆盖 47 个设计的 proc、coarse、mapped 及 Bus、Bits，未回退，硬违规为零。Windows 隔离验证包 `analysis-display-20261214` 通过启动检查，已核对私有运行时、ELK 许可证和 ZIP 校验和。

收取 `test:mapped-cases` 输出的外层会话返回码为 1，原因未定位。远端日志和完整报告均已写出。另一次校验读取仓库的 47 个样例名，逐条比对严格日志，复算固定清单的 SHA-256，用 `stageMatrixEvidence` 核对全部 282 行和报告指纹，结果一致，失败记录为空，最慢组合耗时 17288 ms。
