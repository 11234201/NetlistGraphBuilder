# 前端问题修复与视觉改进计划

2026-12-12 · 01–23 与 A–F 已处理 · [实施记录与验证范围](#实施记录与验证范围)

下方保留原始计划。勾选表示已有实现或回归保护。第 08 项在开发版已恢复，本轮仅补测试。实际复测范围、实测数据及待核对项见文末。

**先保证分析结论可信，再保证每个入口能完成操作，最后统一阅读体验。** 首批以跨层路径和时序为起点，同时处理快照比较、AIG 导入和长名称造成的操作阻断。每个改动都用原问题场景验收，视觉调整也要覆盖鼠标、键盘和窗口变化。

调研对照了 v1.8.3、v1.9.1 和开发版，开发版最后抽查到 `0d3c0c3e` 附近的工作区。以下编号沿用报告，P1、P2、P3 表示影响程度。**08 在开发版只补回归，04、05、22 是开发版单列项。** 其余问题以实施时的复现结果为准。计划以当前开发分支为目标，暂不安排旧 tag 回补。

## 交付顺序

| 阶段 | 交付物 | 报告编号 | 完成标志 |
| --- | --- | --- | --- |
| 一 | 可信的分析、导入和快照比较 | 01–07，附带 08、09 | 7 项 P1 验收通过，画布、报告与导出一致 |
| 二 | 一致的选区、定位、键盘与日志行为 | 10–12、14–18、21、22 | 相同对象从不同入口操作结果一致，弹窗与后台任务隔离 |
| 三 | 工具栏、侧栏与弹窗改版 | 13、19、23，视觉 A、D、E、F | 普通、长名称、窄窗口均可操作，原有画布空间与键盘路径保留 |
| 四 | Compare 阅读体验与时序文字避让 | 20，视觉 B、C | 两种分屏、两种渲染器及导出经过同场景对照 |

第一批先在[跨层浏览器用例](../../tests/e2e/cross_hierarchy_path_e2e.mjs)补上报告、复制和导出断言，再修复 01。后续每项先补能暴露问题的断言，再修复并复测。实施前在干净偏好和已保存偏好下各留一组基线。已恢复的行为保留通过的测试。**14、15 先复核同期 Split/Join 投影、Inspector 和测试变化**，按最终工作区补缺，不覆盖已有改动。

阶段一可按下列四组并行，每组独立评审和回退。阶段二的键盘与日志可同步推进。视觉样稿从第一阶段开始，第三阶段在侧别、定位及抽屉行为确定后合并。第四阶段的文字避让依赖时序策略，Compare 可读性验收依赖最终可用画布尺寸。

## 一　修复错误结论与操作阻断

### 1A　跨层路径与实例身份

- [x] **01 · P1 · 路径连通性。** 在[跨层查询](../../src/domains/netlist/cross_hierarchy_path.js)及[投影](../../src/domains/netlist/cross_hierarchy_path_projection.js)中按端点和有序检查点的实际搜索证据判断连通性。分开记录连接是否已证实、级数是否可算、对象是否画出。搜索不完整且无结论时标未知，仅完整排除路径时标不可达。未提供级数时显示破折号并说明原因，禁用依赖级数的排序和 `From this start`，保留名称排序。统一[报告模型](../../src/ui/show_path_report_model.js)、Worker 返回值和[导出描述](../../src/contracts/show_path.js)，远程查询也明确提示能力限制。
  - 验收用 `top/a → top/yl` 的 9 节点、8 连线样例。Starts、Ends、详情、复制列表和 SVG 都不能误报不可达。另测确实无路径、多起点、仅中途经过端点、搜索预算耗尽与仅显示裁剪。普通单层和 AIG 仍支持逐起点级数。
- [x] **03 · P1 · 转义实例名。** [层次树](../../src/ui/module_hierarchy_panel.js)和[点击控制器](../../src/ui/module_hierarchy_controller.js)传递规范路径段或稳定引用，显示字符串只用于阅读。用转义实例 `\u/0 ` 和真正的两层 `u → 0` 做对照。树点击、画布双击、后退再进入、Compare 单侧导航均保持相同身份和高亮。

### 1B　时序单位、过滤与可点击性

- [x] **02 · P1 · 跨报告单位。** 建议全局输入明确写作 `Threshold (ns)`，默认 0。保留[原始数据集的单位规则](../design/timing_format_spec.md)，在[时序标注](../../src/timing/timingAnnotation.js)时将阈值换算到当前数据集单位一次，再由节点和引脚共用严格小于判断。已归一的 Provider 数据避免二次换算。表头、悬停、画布或图例、导出均能查到单位，远程命令与设置保持同义。快照的 STA corner、mode 和 unit 可比条件保持不变。
  - [旧 Session](../../src/app/sessionState.js) 的时序策略只保存指标和阈值。[恢复入口](../../src/app/preferences_controller.js)应识别带单位的新值，旧值为零可直接沿用。非零旧值能确认唯一旧单位时一次换算，无法判断时保留原值并标明旧单位待确认，避免直接套用 ns 得出错误结论。新保存值应明确单位，重复恢复不能再次换算。
  - 验收先设 0.05 ns，再分别加载 0.020 ns 和 20 ps，两侧都应标为关键。交换 A/B、改为等于阈值的 50 ps、负值和缺值，再测合并报告、旧档、Provider、SVG。等于阈值不标红。
- [x] **07 · P1 · 长 Pin 表格。** 在 [Timing 面板](../../src/ui/timingPanel.js)限制固定首列宽度，剩余宽度不足时取消固定，保留全名查看与复制。用 320px Inspector、60 个 W 的端口名，表内滚到相应列后逐个点击并用空格切换 AT、RT、Slack。验证命中对应输入框且实际勾选改变。
- [x] **08 · P2 · 双侧独立报告刷新。** 在没有全局 Timing 的 Compare 中先给 A/B 各加载一份报告，再改阈值和 Metric。开发版已能即时刷新，锁定该顺序，避免重写[设置提交流程](../../src/app/presentation_controller.js)。
- [x] **09 · P2 · 手动徽标。** 在[共享策略](../../src/timing/timing_badges.js)统一处理默认和手选徽标。按照[时序指南](../guide/05-timing-and-compare.md)，None 隐藏画布与导出中的所有徽标，保留勾选、位置、Inspector 和悬停数据。切回后按当前指标过滤，保留 Worst Slack 的既有组合规则。用 `u_join / A1 / RT` 验证 None、RT、All 往返，无自动布局重算。
  - 加一项恢复检查。None 保存为显式空数组，当前偏好恢复逻辑会把空数组回退到 Slack。区分空数组和缺少字段，复测保存、刷新与恢复，避免隐藏状态丢失。

### 1C　Mapping Compare

- [x] **05 · P1 · 比较方向。** [快照选择器](../../src/ui/provider_snapshot_panel.js)按设计身份分别保留两侧版本。首次加载才给出默认配对。版本过期时标出失效侧并要求重新选择。验证 A=2、B=1 刷新后仍为 2→1，核对实际请求、版本标题及新增/删除图例。覆盖空目录、切设计、版本淘汰与迟到响应。
- [x] **04 · P1 · 比较结果。** [快照工作区](../../src/app/provider_snapshot_commands.js)在现有 44px 配置行只保留方向、来源摘要和详情入口。建议复用底部抽屉容纳结果，与 Log、Diagnostics 互斥。用实色背景，固定标题和筛选，列表独立滚动。收起后仍可找到 `Mapping Compare`。打开、收起和翻页不改变比较对象或重置相机。
  - 用 Mock Provider 的 `mapping_top` 在 1366×768、1700×1100、1920×1080 核对版本、来源、导入、筛选、分组和分页。控件滚入可视区后中心必须命中自身或后代。检查 N:M 组定位、双侧回滚、关闭后恢复焦点。遵循[快照扩展契约](../design/provider_snapshot_extension_v1.md)。

### 1D　AIG 导入

- [x] **06 · P1 · 追加粘贴。** [粘贴入口](../../src/ui/quick_input_controller.js)把本次选择传入[来源动作](../../src/app/aig_source_actions.js)及[集合导入](../../src/app/aig_collection.js)。显式选择优先于全局默认值，只作用于新图。以 `examples/aig_mapped_names.blif` 交叉覆盖 Paste、Append 与 Logic View、Search-first、Standard。全局开关两种取值都测。Search-first 应索引 8 个节点、挂载 0 个节点、整图布局调用 0 次。失败或取消保留原活动图、集合与草稿。

## 二　统一工作台操作

| 任务 | 修改位置与方案 | 验收动作 |
| --- | --- | --- |
| 10 · P2 | [AIG Focused](../../src/ui/aig_focused_controller.js)在切域、切视图、恢复时同时刷新深度值和可编辑状态 | 从 Netlist Whole 和 Focused 分别进入 AIG，键盘把 Fanin、Fanout 从 3 改到 0，核对图、撤销及重新加载 |
| 11 · P2 | [定位事件](../../src/app/workbench_event_bindings.js)显式传选区身份，AIG Inspector 只保留一个 Zoom 入口 | 每次从相同 Fit 起点点击或按 F，`input_a / n0` 均居中，视口结果一致 |
| 12 · P2 | [视图控制器](../../src/app/view_controls_controller.js)按活动侧统一推导 Focused 目标、可用性和按钮提示，Inspector 继续标明选区来源 | 选 A 的 `u_join` 再按 B 空白。B 无根且无有效选区时禁用，B 有根时操作 B。再测反向、同步根开关和两种分屏 |
| 14 · P2 | [连接目标](../../src/analysis/graphInspector.js)提供接收实例、引脚或位段，[详情链接](../../src/ui/objectDetailsPanel.js)显示可区分名称，定位沿用对象 ID | 用 25 负载的 FANOUT，首批 20 个不同目标可按名称区分，翻页后逐个定位到对应端点 |
| 15 · P2 | [定位能力](../../src/app/focused_root_context.js)与加入 Focused 根的能力分开判断 | 按[导航指南](../guide/03-netlist-navigation-and-views.md)点击 Split、Join 本体，分别按 F 和点 Zoom。可居中，不能加入 roots。另测抽头、主干、视图外位段和 Bits 切换 |
| 16 · P2 | AIG 与 [Netlist 历史](../../src/app/history_controller.js)共享快捷键生效条件 | AIG Focused 打开 Help 后 Ctrl+Z 不改变底图。关闭后可撤销。输入框、输入法组合和已消费事件均隔离 |
| 17 · P2 | [工作台外壳](../../src/ui/workbench_shell_controller.js)和[活动条](../../src/ui/activity_indicator_controller.js)协调 Esc，按最上层模态或菜单、搜索结果、当前临时抽屉、前景任务、导出依次处理 | 暂停导入后打开 Log 或 Diagnostics，第一次 Esc 只关抽屉并还焦点，第二次才取消导入。长按不连关，模态提交保留原有取消语义 |
| 18 · P2 | [日志控制器](../../src/ui/process_log_controller.js)按 sequence 保留详情、焦点和滚动锚点，过滤、淘汰、清空时释放失效状态 | 关闭 Auto-scroll、展开一条详情、切 Compare 产生新记录。原记录仍展开且可继续复制，导出与当前筛选相符 |
| 21 · P3 | [AIG 摘要](../../src/ui/aig_workbench_shell.js)和[搜索空态](../../src/ui/searchControls.js)从当前领域读取名称与提示 | `u_join → n0` 后可见文本、title、无障碍名称一致，空结果提示包含节点 ID 与映射名 |
| 22 · P3 | [服务端选文件](../../src/ui/server_file_picker.js)和粘贴弹窗沿用同一焦点返回规则，原菜单项隐藏时回到可见的 File 或 A/B files | Esc、关闭、取消及成功提交均验证实际焦点。失败时保留弹窗与输入，焦点不落到 BODY |

## 三　工作台视觉与布局

先用同一份内置样例制作 1366×768 的 Single 选中态、Compare 双侧态、AIG 和快照结果四组前后对照，再将共有样式收敛到 [styles.css](../../styles.css) 和[工作台结构](../../index.html)。保持离线原生控件、现有停靠偏好和[设计规范](../DESIGN_SPEC.md)。下列视觉参数为建议试值，先用截图和实测尺寸判断。

| 视觉主题 | 具体改动 | 验收 |
| --- | --- | --- |
| A · 顶栏与作用范围，含 13 · P2 | 全局行保留 File、Settings、搜索与工作区切换。上下文行显示当前位置和动作。Compare 配置行标清 Overview 的 A/B/Both 范围，侧标题只保留必要状态。图名和远程页名允许收缩，完整名称可查看 | 115 个 W 的 AIG 文件名或远程页名不再撑宽页面。Help、Inspector、底栏及两侧操作可达。原四层共 159px 的 Compare 顶部区域不再增高 |
| D · Inspector 与 Navigator，含 19 · P2 | 首行放来源、对象名称、复制和定位，第二行只放可用操作，空态给出点击对象或按 / 搜索的提示。AIG 页签允许换行，Connections 的方向与极性改用主副行或表内滚动 | 240px 默认 Navigator 可直接发现 Names，220px 下仍能切换。Direction、Polarity、Path 无单词内部断行，长详情滚动时摘要与页签仍可见 |
| E · 控件与间距，含 23 · P3 | 复用 32px 常规、28px 紧凑控件，间距先取 4/8/12px。统一焦点框、禁用态、选择器和按钮。Across hierarchy 使用横向勾选行，与下一字段分组。搜索只保留一个有名称的清除按钮 | 鼠标滑过、聚焦、状态切换时同排控件位移建议 ≤1 CSS px。复选行点文字、按空格均切换。搜索清空后焦点可继续输入 |
| F · 对话框 | 参照服务器文件选择器统一标题、正文和操作栏。快照先选 A/B、模块，以路径段编辑器降低 JSON 输入负担，原始 JSON 放入高级选项。小报告让详情跟随结果，大报告保留宽表和虚拟列表 | Esc 和 Tab 路径完整，主动作明确。1366×768 下结果足够时至少显示 10 个完整的 36px 行，正文只有一个纵向滚动区，横向无溢出。单条结果时不留大片无信息空白 |

## 四　画布可读性与状态表达

- [x] **20 · P2 · 时序文字。** 在[网表场景](../../src/domains/netlist/netlist_scene_presentation.js)按实际文字宽度、门形、端口、引线和选中描边计算可用区，与[绘制边界](../../src/domains/netlist/netlist_paint_bounds.js)共用结果。按固定数量的候选位置尝试分行或外置。在空间不足时优先保留关键值，次要项可在 Inspector 查看，完整导出须包含所选数据。保持节点位置、引脚和走线不变。
  - 以宽约 114px 的输出口和宽约 183px 的原徽标行为例，逐一检查输出 y、NAND、XOR 的普通态和选中态。文字不能穿过轮廓、导线或选中框，导出无裁切。SVG、Canvas 2D 和导出用相同策略。
- [x] **B · Compare 首屏。** 1366×768 内置样例左右分屏时端口字高估算约 6.7 / 5.4px。显示每侧实际倍率，将已有 Split 与 Fit 操作放在易发现的位置。按可用宽高计算两种分屏下的预期倍率，仅在有改善时建议切换。记录手动切换并 Fit 前后较小一侧的字号并附截图。保留现有低倍率文字策略和用户相机，面板开合不触发自动 Fit。
- [x] **C · 色彩与线型。** 背景和普通数据用低饱和中性色，Netlist 与 AIG 统一选中描边。时序违例同时给出符号、数值和单位，差异图例配合线型或标记，保留 AIG 反相语义。选中、时序违例、Mapping 差异叠加时，用灰度截图仍可辨认三个状态，尤其检查 Added 与 Replaced。

## 复测与交付

### 窗口与操作

| 场景 | 保留的基线和新增检查 |
| --- | --- |
| 1366×768、1440×900、1280×800 | 干净偏好默认停靠 320px Inspector，Navigator 用抽屉。1366 的普通 Single 未开底部抽屉时画布至少 1000×640，全局栏单行且高 ≤56px |
| 1600×900、1920×1080 | 默认双侧停靠，1920 下宽度 240/336px。另测面板调至最小、最大与刷新恢复，手动偏好优先 |
| 1024×768、760×768、低于 760px | 前两者左右抽屉互斥，页面与侧栏不得整体横滚，宽表可在表内滚动。低于 760px 保留加宽提示和基础入口。另查 1279/1280、1599/1600 切换 |
| Compare、长内容和缩放 | 左右及上下分屏分别 Fit，内容完整且两侧独立适配。沿用[工作台用例](../../tests/e2e/ui-workbench-e2e.mjs)的样例检查，左右分屏每侧画布高 >400px，上下分屏每侧 >200px。抽屉和面板调宽后中心世界点与倍率保持。补 125% 系统缩放的 Windows 实机抽查，分别记录系统缩放与 CSS 视口 |

浏览器使用真实点击、Tab、方向键和键盘输入。对可见性同时检查矩形边界、遮挡命中和操作结果。保留同数据、相同视口与相同缩放下的前后截图。调研用 Linux Chrome，Windows 实机项须在实际执行后再记为通过。

### 失败与恢复

| 责任边界 | 要注入和核对的情况 |
| --- | --- |
| 路径查询、层次导航与时序应用 | 注入 Worker 失败和无效定位，核对文档、实例、侧别、任务及原始异常。无路径为正常结果，预算截断为部分结果。取消后原报告、时序和历史仍有效 |
| 快照与 AIG 导入 | 注入目录失败、版本过期、单侧加载失败及无效 BLIF。按设计、版本对、请求和图身份归属。保留已提交视图。取消、被替换及迟到响应不能污染新工作区 |
| 控件、日志、绘制及导出 | 注入定位失败、复制或导出异常、渲染安装失败。保留可恢复的焦点、选区和原画布。CSS 回归用几何和点击断言发现，避免在渲染循环中加日志 |

按[日志规范第 7 节](../SKILLS_AND_RULES.md#7-错误日志开发与验收要求)，每个改动在拥有操作的边界记录一次失败，核对 operation、code、上下文、恢复结果及 `details.error` 的堆栈和 cause。实际展开 Log，再按 sequence 对照 JSONL。正常空态和主动取消不记 error，验证去重、脱敏以及日志写入失败时保留原异常。

### 测试入口

| 范围 | 优先扩展的现有回归 |
| --- | --- |
| 1A | `cross_hierarchy_path.test.js`、`show_path_report_model.test.js`、`show_path_worker.test.js`、`module-hierarchy-controller.test.js`，运行 `node tests/e2e/cross_hierarchy_path_e2e.mjs` 和 `npm run test:show-path-browser` |
| 1B | `timing-stage6.test.js`、`timing-import.test.js`、`provider_timing_adapter.test.js`，在 `ui-workbench-e2e.mjs` 增加双单位、长名和手选徽标 |
| 1C、1D | `provider_snapshot_compare.test.js`、`provider_snapshot_view.test.js`、`aig_collection_file_input.test.js`，运行 `npm run test:mapping-compare`、`npm run test:aig-browser`、`npm run test:scoped-logic-browser` |
| 二 | `node tests/e2e/fanout_hub_inspection_e2e.mjs`、`node tests/e2e/multibit_bus_modes_e2e.mjs`、`node tests/e2e/workbench_activity_e2e.mjs`、`node tests/e2e/server_file_picker_e2e.mjs`、`npm run test:process-log` |
| 三、四 | `npm run test:ui-workbench`、`npm run test:show-path-browser`、`npm run test:mapping-compare`、`npm run test:debug-editing-browser`，复用前两阶段的键盘、AIG 与时序场景 |

每批代码按[仓库规则](../../AGENTS.md)补责任边界单测并跑 `npm test`、`npm run test:architecture` 和对应浏览器用例。文档变更跑 `npm run test:docs`。涉及标签或布局补确定性与 fixtures，影响综合图或渲染时跑 `MAPPED_CASE_NO_COLLAPSE=1 npm run test:mapped-cases`，复杂度敏感改动跑 `npm run benchmark` 和前端交互对照。发布输入变更按要求跑 `npm run release:windows` 并核对离线资源与 ELK 许可证。

每阶段记录问题编号、复测版本、命令结果、前后截图及仍未验证的平台。实现沿用 Single 与 Compare 共享边界，保留渐进渲染、任务取消、Debug 编辑门禁和旧档兼容。变更交互契约时同批更新设计规范与相关指南。

## 实施记录与验证范围

2026-12-12 在开发分支完成本轮改动。基线为 `82f89938` 的前端文件，复测对象为叠加本轮改动的工作区。保留同期的 Split 未使用位区分及完整阶段矩阵要求。未回补旧 tag。

| 范围 | 已交付的变化 | 可复现的检查 |
| --- | --- | --- |
| 01、03 | 按有序检查点的实际搜索结果区分可达、不可达和证据不足。级数缺失显示破折号。层次路径使用独立段，单段内的斜杠保留原义 | [跨层查询](../../tests/e2e/cross_hierarchy_path_e2e.mjs)检查 9 节点、8 连线、两端列表、详情、复制、SVG 与失败恢复。[层次导航](../../tests/e2e/inspector_hierarchy_navigation_e2e.mjs)检查同名与转义实例 |
| 02、07–09、20、C | 阈值以 ns 输入，每份报告按自身单位比较。手选徽标也遵循 None，刷新后保留空选择。时序文字与绘制边界共用位置描述，紧凑时优先保留关键值、符号与单位，完整信息可从详情和导出读取 | [时序显示](../../tests/e2e/timing_display_e2e.mjs)检查 ns/ps 混合、长引脚表格、手动选择与 None、布局复用及 SVG。[场景边界](../../tests/unit/signed_scene_bounds.test.js)核对负坐标与超长标签 |
| 04、05、F | 比较方向和版本按设计保留。版本失效后要求重选，路径可逐段填写。映射结果放入底部抽屉，与日志、诊断互斥。五类差异有文字、标记和线型 | [Mapping Compare](../../tests/e2e/mapping_compare_e2e.mjs)跑通 10 个阶段，覆盖 760、1024、1366、1700、1920px，检查请求方向、历史恢复、取消、文件导入、筛选与定位。Windows 测试使用仓库的工作台通信客户端 |
| 06、10、11、16、19、21、D | 追加粘贴时保存新图的初始视图。AIG 深度控件、定位、历史、搜索和摘要遵循当前图。页签可换行，长连接信息分行显示 | [AIG Search-first](../../tests/e2e/aig_search_first_e2e.mjs)检查 8 节点、首次不挂载整图且不调用整图布局。[Focused](../../tests/e2e/aig_focused_e2e.mjs)检查输入、对话框和撤销。[追加失败](../../tests/unit/aig_collection_file_input.test.js)检查归属及过期请求 |
| 12–15、A、B | Compare 显示活动侧、各自实际倍率与分屏建议。保持选中对象来源和相机独立。约束长图名、远程页名。扇出目标可区分，Split/Join 可定位且不能作为根 | [工作台尺寸](../../tests/e2e/workbench_readability_e2e.mjs)、[扇出定位](../../tests/e2e/fanout_hub_inspection_e2e.mjs)、[总线与位模式](../../tests/e2e/multibit_bus_modes_e2e.mjs) |
| 17、18、22、23、E、F | Esc 逐层关闭，弹窗返回可见入口。记录到达时保留仍有效的日志详情、焦点和滚动位置。复选行与清空搜索可用键盘操作。路径报告按内容定高 | [活动条](../../tests/e2e/workbench_activity_e2e.mjs)、[文件选择器](../../tests/e2e/server_file_picker_e2e.mjs)、[日志](../../tests/e2e/process-log-e2e.mjs)、[长报告](../../tests/e2e/show_path_report_list_e2e.mjs)检查 64 个起点、至少 10 个完整行和单滚动区 |

### 可读性实测

用 Windows Chrome 在 1366×768 CSS px 下加载同一份内置样例，保持 320px Inspector。端口字号用字体大小乘以当时的画布变换倍率估算。数据仅代表该样例。

| 指标 | 修改前 | 修改后 |
| --- | --- | --- |
| Single 画布 | 1040×656 | 1040×656 |
| 左右分屏 Fit 的 A / B 端口字号 | 6.74 / 5.44 px | 7.79 / 6.07 px |
| 上下分屏 Fit 的 A / B 端口字号 | 7.18 / 7.20 px | 7.18 / 7.20 px |
| 含 115 个 W 的 AIG 图名对应页面宽度 | 2153px | 1366px |

当前样例由左右改为上下后，较小侧再提高约 18%。更密的图仍需放大或使用 Focused。提示不会自动切换分屏。选中态采用统一紫色描边，时序告警同时显示感叹号，差异比较保留独立线型。快照的灰度对照使用 Mock Provider 数据。

### 回归结果

- `npm run test:brief` 与 `npm test` 使用同一单测入口。Windows 共 3749 项，3732 通过、17 跳过、0 失败。架构检查 599 个模块，未解析依赖、分层违规、循环均为 0。文档检查覆盖 1730 个相对链接，无缺失，跳过 8 个绝对产物路径。
- `npm run test:frontend-display` 是本次新增回归入口，包含工作台可读性和时序显示。可用 `NGB_RELEASE_EXE` 指向验证包，配合现有浏览器环境运行。另跑了 UI 工作台、Show Path、AIG、Scoped Logic、Debug 编辑、日志、Live Provider、快照比较和 Yosys 适配器及工作流。
- 在 Linux 隔离环境执行 `MAPPED_CASE_NO_COLLAPSE=1 npm run test:mapped-cases`。修复时序文字后的第二次完整运行结果已在 SSH 恢复后核实。默认 AnchorLayered 的 47 个严格用例全部通过，硬违规为 0。47 个设计 × 3 阶段 × 2 种连接显示共 282 个组合全部通过，proc、coarse、mapped 各 94 项。布局基准 `npm run benchmark` 与交互基准 `npm run benchmark:frontend` 均已完成。
- Windows x64 单独构建后缀 `frontend-20261212-02` 的工作区验证包，包内 599 个 JS、CSS 和 HTML 文件与工作区逐字节一致。修正指南中相对链接的打包顺序和 Tcl 入口。23 项 Windows 包浏览器检查通过，抽查的 188 个包内链接无缺失。离线 Worker 检查覆盖 10 个入口、585 次本机请求、0 个外部请求，ELK 资源和许可证已核对。没有创建正式发布或更新 tag。

### 使用与复核注意事项

- 旧档有明确时间单位时按单位恢复。无法确认单位的非零阈值保留待确认原值，暂用 0 ns。在 Settings → Timing 输入以 ns 为单位的值即可确认。
- 本机系统 DPI 为 168（175%）。浏览器额外以 1.25 设备像素比复测 1366×768 CSS px。仍待实际使用 125% 系统缩放的 Windows 设备复核。
- 窗口检查覆盖 760、1024、1279、1280、1366、1440、1599、1600、1700 和 1920px 的不同场景。灰度对照检查了五类变化。另用 JSON 把 A 侧带时序记录的 BUF 映射至 B 侧 INV，核对 A 侧同一对象上同时显示选中实线、Replaced 虚线和 `! −0.120 ns`。

### 提交前复查

- 第一轮修复了关闭搜索时焦点回跳重开、跨页快照历史无法恢复、跨层报告丢失引脚或位范围、默认徽标未取最差输出 Slack、远程正号阈值被浏览器清空的问题。
- Linux 的 `npm run test:brief` 共 3759 项，3758 通过、1 跳过、0 失败。架构检查覆盖 600 个模块。工作台、路径报告、快照比较、时序显示及 Windows 离线验证包检查通过。满载时单独运行时序用例曾超过 500 毫秒，原始基线也超时，保留原门槛，Windows 独立时序测试 51 项全部通过。
- 第二轮修复了跨层单端查询误报 0 个自动端点，以及手动翻页时混用不同版本快照目录的问题。跨层查询只列出已确认的端点，绘图截断与报告条数上限分别处理。目录换版后保留 A、B 选择，要求重新加载，取消翻页可从原页重试。
- 第二轮 Linux 全量单测 3766 项，3765 通过、1 跳过、0 失败。路径和快照专项单测 152 项通过。浏览器实测覆盖双向自动端点、复制、SVG 导出、快照换版后的恢复、日志详情与 JSONL 去重。Windows 验证包 `frontend-20261212-review2` 通过 23 项检查，600 个前端文件与工作区逐字节一致。10 个 Worker 入口、ELK 资源和许可证均已核对，586 次本机请求，0 次外部请求。
