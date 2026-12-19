# 工作台第二轮易用性与代码检视 · 28 项候选任务

基线为 Netlist Graph Builder 1.10.3，`e81be5b3`，2026-12-19。接续[上一轮已完成的 01–26](workbench_optimization_execution_2026_12_19.md)。本轮编号 **27–54**。下文保留修复前的复现、建议和验收条件。后续进展见[分批实施结果、性能对照与回归记录](workbench_followup_execution_2026_12_19.md)。

**只挑一个，先做 27。** 选中了正确实例，画面却给出了另一个实例的时序值。**想尽快改善操作体验，做 29、31、41。** 想改善大图响应，优先 47 和 49。文末有可直接交给下一轮的执行指令。

| 批次 | 编号 | 用户能看到的结果 | 建议拆分 |
| --- | --- | --- | --- |
| A · 避免误操作和误判 | 27–30 | 时序归属正确，Compare 钻取可见，弹窗及异常批次不改错设计 | 四项可独立推进 |
| B · 从大图入口到存档 | 31–35 | 首条搜索结果可继续，保存的文件有用且能载回 | 31 独立，32+33 共查导出条件，34+35 共查恢复 |
| C · 实例与恢复 | 36–40 | 明确父实例、顶层、时序来源和刷新风险 | 36 接 28，37 接 35，38、39、40 独立 |
| D · 日常操作 | 41–46 | 菜单不会遮住搜索，筛选与键盘浏览不丢上下文，能核对状态和时序解释 | 42+43 连做，其他可分开 |
| E · 流畅度 | 47–50 | 减少大层次展开、过滤、远程搜索和粘贴的等待 | 47 后再测 48，49 接 38，50 接 29 |
| F · 工程质量与扩展 | 51–54 | 静态检查发现遗漏，分析边界更清晰，关键工作流持续回归，可选续接对比 | 51、52 独立，53 随前几批补，54 单独评估 |

P1 表示优先纠正错误结果、错改工作区或无法完成主要操作，P2 表示高频摩擦、性能或可靠性，P3 表示可选改进。S 为局部修改与回归，M 为多个模块或状态协作，L 为跨层实现或产品决策。工作量含验证，不按剩余额度换算。Chrome 指无头浏览器观察，Node 指真实函数或带明确替身的边界实验。建议目标尚未验收。

## A · 避免误操作和误判

### 27　带冒号的实例读到了邻居的 slack · P1 / M / Chrome + Node

导入以下网表和 Timing JSON，分别从 Hierarchy 进入两个 Leaf。在 `Leaf @ u:Leaf` 下，Golden 正确写出路径 `["u:Leaf"]`，但与 `Leaf @ u` 一样显示 **−1.000 ns**。报告给前者的值为 **−9 ns**。直接建图的诊断路径也变成了 `u`。

```verilog
module Top(input a,output y,z);
  Leaf u(.a(a),.y(y));
  Leaf \u:Leaf (.a(a),.y(z));
endmodule
module Leaf(input a,output y);
  BUF g(.A(a),.Z(y));
endmodule
```

```json
{"module":"Top","unit":"ns","points":{"u/g/Z":{"slack":-1},"u:Leaf/g/Z":{"slack":-9}}}
```

[时序作用域](../../src/timing/timing_scopes.js#L32)在验证真实实例前将冒号后的已知模块名当作旧显示后缀。建议先用根、来源和逐段规范名验证真实实例链，精确匹配失败后才考虑旧格式，歧义时不要猜测。

**验收**　正序、逆序与只保留冒号实例均正确。覆盖旧的 `实例:类型` 路径、转义斜杠、层次重名、Compare 和显式 Provider 路径。对照节点、引脚、Inspector、导出与匹配诊断。扩充 [timing-stage6](../../tests/unit/timing-stage6.test.js#L921)。

### 28　Compare 双击实例本体，改变了隐藏的 Single · P1 / M / Chrome

用含 `mid left`、`mid right` 的 `top` 作 A，`reference` 作 B。双击 A 的 `left` 矩形本体。状态栏显示 `Opened submodule mid from top.left`，可见标题仍为 `top / reference`，两侧图都没变。再点击 Single 才看到 `mid @ left`。

[画布双击](../../src/app/canvas_controller.js#L113)连续请求[退出对比](../../src/app/compare_view_candidate.js#L190)与[切换模块](../../src/app/module_navigation_controller.js#L79)，还提前显示成功。建议沿用[引脚钻取的分侧导航](../../src/app/pin_hierarchy_navigation.js)，本体不指定引脚。一次导航只提交一个成功结果。

**验收**　在[现有引脚场景](../../tests/e2e/pin_hierarchy_jump_e2e.mjs#L92)添加本体双击。A/B 各测，另一侧挂载、视口与原 Single 保持不变，标题、下拉项和实际模块一致，返回一次回到原配对。取消、布局失败、快速连点都不能留下假成功。覆盖 SVG 与 Canvas。

### 29　打开帮助后 Ctrl+V 仍会换掉底图 · P1 / S / Chrome

在独立浏览器上下文打开 Help，焦点在关闭按钮。将一份合法 Verilog 放入剪贴板，再按 Ctrl+V。对话框仍然打开，底层模块已切换为粘贴内容。合成粘贴事件与浏览器剪贴板快捷键都能复现。

[全局导入](../../src/ui/quick_input_controller.js#L429)只对文本输入弹窗和编辑目标作粘贴排除。建议在工作台级导入前识别活动模态窗口，统一检查文本、文件粘贴和拖放。保留弹窗自己的输入行为，拖入文件时避免浏览器默认打开文件。

**验收**　Help、恢复选择、Cell Definition、路径报告和粘贴编辑器打开时，底图、历史、导入任务不变。普通编辑框可粘贴，关闭模态框后全局导入正常。对拖放和其他弹窗需补测，本轮只实测了 Help 粘贴。

### 30　远程混合导入在主文件失败后仍接收 Timing · P1 / M / Node 边界

已有 Single，在 `files import` 提交读取失败的 `broken.blif` 和有效的 `a.rpt`。真实[批次控制器](../../src/app/remote_file_import.js#L113)调用了 Timing 加载回调，回执为 `failed / committed`。把首文件改成 `broken.v` 或不可识别的 `unknown.txt`，回执均为 `failed / skipped`。加载回调使用记录替身，未向真实用户文档写入数据。

[本地保护](../../src/ui/quick_input_controller.js#L200)已覆盖 AIG、分类失败和 Golden。提取共享的附件归属判断，保留服务器重试批次已成功的网表及明确的单独附件操作。单独检查“未知文件失败 + 同源 Golden”，这个组合来自源码推断。

**验收**　扩充[服务器导入测试](../../tests/unit/remote_workbench_browser.test.js#L56)。核对读取与解析失败、顺序互换、单独 Timing、成功后只重试附件、切换操作或侧别。无可用主设计时附件加载次数为零。实际浏览器中检查旧设计、旧时序、失败行和返回结果。

## B · 从大图入口到存档

**31–33 的共用样本**　模块 `large` 含输入 `a`、输出 `probe_out`、一只从 a 驱动 probe_out 的 BUF，另有 510 只 BUF 从 a 分别驱动独立内部线。共 513 个索引节点，初始为 Search-first，未绘制节点。

### 31　首条 PORT 按 Enter 失败，第二条 NET 却能画图 · P1 / M / Chrome

搜 `probe_out`，首项 PORT 点击和 Enter 均提示 `unavailable in the current graph`，画布保持空白。展开 Add 只有路径起终点。选第二项同名 NET 能打开含 4 个节点的邻域。这与[大图五步法](../guide/03-netlist-navigation-and-views.md#L253)存在落差。

[排序](../../src/search/designSearch.js#L92)优先端口，[定位策略](../../src/app/searchLocatePolicy.js#L119)只自动展开 cell、expression 和 net。建议给未绘制端口提供明确的邻域操作，按真实端口连接取邻域并保留端口选区。若暂不扩大自动聚焦范围，至少直接给出能打开的同名网入口和原因。

**验收**　Single、Compare、鼠标与键盘，核验输入、输出、无连接、总线切片及同名转义标量。已绘制端口只定位，已有根不丢，Show Path 外目标保持显式操作。避免仅按显示名把端口换成网。

### 32　Search-first 保存成功的 Golden 不能回读 · P1 / M / Chrome

直接 Save Golden，得到 v5 文件，`nodes: []`。把下载原件交给 Load Golden，得到 `Golden does not contain layout nodes`。[占位图](../../src/domains/netlist/netlist_graph_projection.js#L78)本来就没有几何，[读取器](../../src/domains/netlist/layout_golden.js#L84)仅对空路径作例外。[现有单测](../../tests/unit/layout-golden-import.test.js#L183)给 Search-first 提供了节点。

**验收**　首选支持明确标识的无几何 Search-first 存档，回读后仍是原模块的可搜索占位视图，不能隐式跑 Whole。若产品只保存可见布局，在保存前解释需要先 Focus。测试真实下载回读、损坏 Whole 空档、空路径、旧版本、Debug 和远程入口，保持身份校验。

### 33　Export SVG 下载了只有样式的文件 · P2 / S / Chrome

同样的占位视图点击 Export SVG，提示成功，下载文件为 5,694 字节，`edges`、`nodes` 两组均空。文件大小无法证明导出了图。

**验收**　在[导出可用性判断](../../src/app/golden_controller.js#L301)区分可绘制场景与索引占位，菜单旁提示如何获得可导出的视图，命令入口返回能指导下一步的结果。不要自动触发全图布局。再检验 Focused、Whole、合法空路径报告与正常 SVG，解析下载内容核对实际对象。

### 34　真实子实例能进入、能保存，却被 Golden 判为不存在 · P1 / M / Chrome + Node

`top` 有 `u0…u1999` 共 2,000 个 leaf。全局搜索 `u1999` 并双击它的输出引脚，进入 `leaf @ u1999`。保存的路径为 `top / u1999`，原样加载报告 `Golden occurrence is unavailable in this design`。函数对照中 u1998 通过，u1999 与确实不存在的 u2000 都抛 `OCCURRENCE_NOT_FOUND`。

[恢复校验](../../src/app/layoutGoldenImport.js#L15)依赖[含根共 2,000 节点的显示树](../../src/domains/netlist/module_hierarchy.js#L1)。按明确根和规范实例路径逐级核验，可复用[连接模板中的逐段查询](../../src/domains/netlist/pin_hierarchy_jump.js#L4)，无需扩大显示预算。

**验收**　上述三项分别成功、成功、拒绝。加深度边界、缺中间段、同源优先、斜杠实例、末端定义不符、指纹不符及失败保留原图。复用 42 的筛选夹具。

### 35　恢复模块定义时仍带着上一次的实例路径 · P1 / M / Chrome

把 `child` 定义排在文件首位，`top` 内两次实例化为 u0、u1。定义视图保存 Golden，确认 `layoutOptions.display` 无实例上下文。进入 `top/u1` 后载入原件，标题仍为 `child @ u1`，再次保存的文件多出了 `top / u1`。

[Golden 提交](../../src/app/golden_controller.js#L117)在模块相同且文件无查询、无实例时跳过导航。建议确保候选绘制与最终提交使用同一份实例上下文，定义视图显式清空路径。旧档的缺字段语义另作兼容测试。

**验收**　定义→实例→定义与反向往返。标题、父层连接、时序、选区引用和再次导出一致。撤销恢复正确实例，加载失败和取消保持原实例。

## C · 实例与恢复

### 36　显示树里只有一个父实例，实际有两个 · P1 / M / Chrome

以 `mid` 定义打开，内部有 `leaf g`。顶层顺序为 `mid first`、2,000 个空 filler、`mid last`。Hierarchy 截断后只列出一个 mid。未指定父实例，双击 g 本体直接进入 `leaf @ first / g`，保存的 Golden 也写入了 first。

[本体导航](../../src/app/canvas_controller.js#L120)按已列出的数量判断唯一，[端口返回](../../src/domains/netlist/pin_hierarchy_jump.js#L31)已识别截断风险。建议优先保留已知来源，证据不足时提示选择实例或继续浏览定义。

**验收**　调换 first、last 的顺序，不得自动换到另一个父实例。覆盖完整树唯一、多处、截断后零或一处、已选明确路径。选择器要说明覆盖范围。与 28 共用导航边界。

### 37　换顶层但子路径同名，Show Path 沿用上一个查询 · P2 / M / Chrome

`topA/u` 和 `topB/u` 均指向 leaf。在 A/u 选端口 a、y 并 Apply，切到 B/u 后工具栏仍显示路径已启用。普通与 Across hierarchy 都复现，两个位置的层次摘要均为 `leaf @ u`。跨层图显示了 B/u，保存的根也已变为 B。实测证实查询被沿用，尚未证明画出了 A 的连线。

[候选与提交](../../src/app/module_navigation_controller.js#L113)仅比较路径数组，[候选构造](../../src/app/module_navigation_controller.js#L156)也忽略根。建议把根、规范路径和文档归属纳入一致判断，切到不同实例时沿用已有的路径清除行为。摘要或可聚焦详情给出完整根。

**验收**　同根同路径、同根异路径、异根同路径、端点只在旧根存在，核验草稿、已应用报告、相机和返回历史。取消换根时保留旧报告。

### 38　远程 search open 能把旧结果用于新实例 · P1 / M / Node 边界

A 侧为 `top/u1` 的 leaf，查找其中的 foo。将 A 侧改为同定义的 `top/u2`，文档和版本不变。UI 的 [accepts](../../src/app/workbench_search_scope.js#L168) 拒绝旧结果，完整对象解析也返回 `STALE_REFERENCE`，但在[远程命令](../../src/app/remote_navigation_commands.js#L82)传旧结果 ID 仍调用选择及缩放。实验使用真实搜索作用域和命令处理器，选择、缩放以回调计数。

**验收**　复用完整归属校验，再做选择。保留 ID 和对象两种协议，核对侧别、根、路径、搜索版本、换配对、同名对象及未 Apply 草稿。旧命中不得移动相机、改变选区或增加历史，当前命中仍可用。补[远程导航单测](../../tests/unit/remote_navigation_commands.test.js)和真实命令回执。

### 39　示例换成自己的时序后刷新，又出现演示数值 · P2 / S / Chrome

内置示例导入仅含 `compare_demo/u_join/ZN` 的用户报告，徽标从 −0.040 ns 变为 −8.120 ns。刷新后回到 −0.040 ns，状态栏说明加载了示例，但没有提示刚才的用户时序需要重载。

[快照](../../src/app/sessionState.js#L52)保存显示策略，[恢复入口](../../src/app/input_controller.js#L223)读取 `timingDisabled`，[示例处理](../../src/app/timing_input_controller.js#L13)可再次补出演示值。建议只保存来源类别或“已替换演示时序”标记，不把大型报告正文塞进 Session。

**验收**　纯示例仍有示例值。用户替换后刷新，明确提示重载，不把合成值当作报告结果。再测追加、清除、A/B 侧覆盖、旧档和用户文件恰好同名。补充[持久化范围表](../guide/04-layout-routing-and-adjust.md#L131)中的 Timing 行。

### 40　仅存失败标记时，刷新看不到上次失败 · P2 / S / Chrome 状态注入

在隔离标签页模拟只有 `netlistGraphBuilder.session.unsaved = !large.v`、没有 v1/v2 快照。刷新后自动加载示例，恢复对话框未打开，失败标记消失。本次验证了恢复分支，未模拟实际磁盘或浏览器配额耗尽。

[存储读取](../../src/persistence/session_storage.js#L26)只在有旧值时检查标记。建议区分“无历史”“只有失败提示”“存在旧副本”，只有失败提示时说明需重新打开原文件，隐藏不可用的旧副本选项。

**验收**　首次保存失败、旧副本存在、匿名标记、禁写、成功重试、显式启动清单与 Live Provider。用独立测试上下文，避免触及实际用户数据。

## D · 日常操作

### 41　用快捷键从菜单转到搜索，结果被遮住 · P2 / S / Chrome

1024×640 下，键盘打开 File，再按 `/` 搜 `u_join`。首行主按钮左侧 10% 处实际命中 Open design 标签。由 Settings 进入时同一位置命中 Display。Esc 第一次关搜索，第二次才关原菜单。

[快捷键](../../src/ui/workbench_shell_controller.js#L240)转移焦点时没有结束[工具栏浮层](../../src/ui/toolbar_popover_controller.js#L51)。建议进入搜索前收起冲突菜单且避免焦点回跳，复用已有互斥逻辑。

**验收**　File、Settings、Compare 侧菜单与普通输入逐项测。用 `elementFromPoint` 检验首行左中右，鼠标和 Enter 指向同一结果。编辑区输入斜杠、输入法组合与模态窗口保持原行为。

### 42　Hierarchy 零命中时丢掉了范围提示 · P2 / S / Chrome + Node

复用 34 的设计。筛 `u1999` 只看到 `No matching module or instance`，全局搜索实际能找到。[过滤结果](../../src/ui/module_hierarchy_panel.js#L22)仍带 `truncated`，但[空分支](../../src/ui/module_hierarchy_panel.js#L4)先返回了。

**验收**　完整树与截断树分别验证有、无结果。截断时说明只查了已列出的实例，提供沿用当前关键字的全局搜索入口。Live 目录另区分未展开与已读完。保持现有预算。

### 43　在层次树里连续看几个兄弟实例，每次都得重新找 · P2 / M / Chrome

筛 `u19`，键盘激活同名实例后，筛选值变空，Hierarchy 收起，焦点落在 body，下一次 Tab 到分隔条。原因在[点击处理](../../src/ui/module_hierarchy_controller.js#L148)，判断是否跳转前已清空并关闭。

**建议与验收**　停靠态保留关键词、选中行和阅读位置，键盘提交后焦点回到新行或稳定控件。窄屏抽屉可让出画布，重开能继续浏览。测试连续切换兄弟实例、重复点当前行、取消、失败、切设计、Provider 换版本和键盘退出。状态只保存在控制器内。

### 44　从 Show Path 进入，退出却跳到 Navigator · P3 / S / Chrome

1024×640 下键盘打开 Show Path，焦点正确进入 `pathFind`。按 Esc 后焦点在 `toggleNavigatorButton`，再按 Enter 会打开导航而非原来的操作入口。[打开事件](../../src/ui/show_path_controller.js#L44)携带搜索焦点意图，[壳层](../../src/ui/workbench_shell_controller.js#L227)默认记录导航按钮。

**验收**　记录真正的键盘触发控件。工具栏、File 下 Compare 路径入口、从报告返回和普通 Navigator 各测一次。原入口被隐藏时回退到可见控件，鼠标与后台更新不抢焦点。扩充 [drawer_keyboard](../../tests/e2e/drawer_keyboard_e2e.mjs)。

### 45　窄屏难核对当前文件和完整操作结果 · P2 / S / Chrome

800×600 打开长文件名，来源徽标宽度为 0，状态栏内容宽 1,124 px、可用宽 550 px，元素没有 title，也不在 Tab 序列。进入 Compare 后操作结果又被 `Compare ready` 替换。其它面板仍可查找来源。

**建议与验收**　在[工作台摘要](../../src/ui/workbench_context_controller.js#L21)提供可聚焦的完整来源与结果，或增加可展开的[状态文本](../../styles.css#L2376)。长路径保留文件尾部差异，重名来源和 A/B 应可辨认和复制。验证 760、800、1024、1366、1600 宽度，不挤掉 Apply、Fit 或画布。长文件名和特殊字符安全展示。

### 46　时序 kind 与实际挂载种类不同时应可追溯 · P2 / M / Node + 规范

将输入端口 a 声明为 `kind: pin`，把单元引脚 g/Z 声明为 `kind: port`，两项均得到标注。[格式规范](../design/timing_format_spec.md#L257)写明只匹配指定类型，[标注器](../../src/timing/timingAnnotation.js#L95)支持双向回退，[已有测试](../../tests/unit/timing-stage6.test.js#L369)保护旧 EDA 对边界端口的兼容。

**验收**　保留已验证的兼容输入。先明确允许回退的范围，汇总声明类型、实际命中类型与少量样本，更新规范和指南。覆盖同名歧义、转义斜杠、显式 net、无匹配和顺序打乱。避免逐记录刷日志。

## E · 流畅度

### 47　同一定义被反复展开，1,000 次引用仅建树约 412 ms · P1 / M / Node

构造含 10,000 个普通 BUF 的 leaf 定义，在 top 中复用。直接调用 [buildModuleHierarchy](../../src/domains/netlist/module_hierarchy.js#L15)，不含解析、布局与 DOM。计数与计时分开，计时用普通对象，预热 2 次后取 7 次中位数。

| leaf 实例数 | leaf 内单元 type 读取次数 | 建树耗时 |
| ---: | ---: | ---: |
| 1 | 20,000 | 0.7 ms |
| 100 | 1,010,000 | 39.9 ms |
| 1,000 | 10,010,000 | 411.9 ms |

初次找根遍历一次定义，[每次出现时](../../src/domains/netlist/module_hierarchy.js#L86)又遍历全部单元并创建临时对象。建议在单次构造中复用每个定义的已解析子模块引用，按出现位置生成路径。优先避免跨文档缓存。

**验收**　固定 leaf 时，其内部类型读取次数不再随出现次数增加。原树逐项对照，含循环、同源重名、顺序、路径、2,000 节点和 64 层限制。补 [module-hierarchy](../../tests/unit/module-hierarchy.test.js) 计数回归。再用真实浏览器测打开 Navigator 和回退耗时，记录堆峰值和短设计开销。

### 48　筛层次树时整棵替换，放宽条件明显变慢 · P2 / M / Chrome

在 1,650×900 下过滤 2,000 项的本地树。三次切换到 `u`，同步派发用时 21、28、22 ms，从派发到下一次动画帧为 93、92、59 ms。缩小到 `u1998` 时剩两行，约 1 / 17 ms。为单轮序列，下一帧统计还包括按钮计数开销。

[过滤器](../../src/ui/module_hierarchy_controller.js#L61)在每次 input 后重写整个容器。先固定 43 的焦点行为，测连续输入、清空和退格。可尝试合并同帧输入、复用不变分支，再按测量决定是否需要窗口化。

**验收**　记录至少多轮输入至可点击结果的 p95、主线程长任务、替换行数和峰值内存。过期写入为零。验证 IME、分支顺序、父项可达、列表位置、Provider 异步展开和 A/B 选择。与 47 分开计时。

### 49　远程 Compare 搜索先生成了全部对象引用 · P2 / S / Node

[命令入口](../../src/app/main.js#L58)走[立即映射](../../src/app/workbench_search_scope.js#L109)，[顶栏](../../src/app/main.js#L93)已能延迟构造。[有界搜索](../../src/search/designSearch.js#L56)支持先排名再投影返回项。两侧各 15,000 个 BUF，真实解析后共 30,010 行，交替测试两种现有调用方法。预热 2 轮后取 9 轮中位数，每轮返回结果深比较一致。

| 查询 | 返回 | 当前作用域与查询 | 使用已有延迟分区 |
| --- | ---: | ---: | ---: |
| zzzzzz | 0 | 22.7 ms | 1.7 ms |
| foo | 24 | 37.2 ms | 11.0 ms |
| a | 24 | 25.0 ms | 5.8 ms |

这里未计算网络、命令调度与渲染，也没有改动生产入口。另用 getter 计数，两侧共 30,000 条实例记录，零命中读取从 60,000 次降为 0，返回 24 条时降为 48 次。每个投影触发两次读取。

**验收**　通过已有搜索服务提供有界读取，保持 main 的装配职责。仅在返回时创建身份，零命中投影为零。补[分区测试](../../tests/unit/search/search_partitions.test.js)与真实 `search find` 回执，核对侧别、排序、版本、表达式、总线、查询上限和 38。不要改变 Live/AIG 的协议。

### 50　Ctrl+V 大 JSON 仍在页面完整解析 · P2 / M / Chrome

向非编辑区派发纯文本粘贴，Timing JSON 的 points 在大字段后面。1 MiB 与 10 MiB 样本各观测到一次主线程完整 JSON.parse，同步事件分别为 6.7、31.0 ms。各一次，适合作为后续对照的起点。

[粘贴处理](../../src/ui/quick_input_controller.js#L453)在建立可取消请求前[同步识别](../../src/app/quickInput.js#L33)。建议沿用[已有附件 Worker](../../src/domains/netlist/parse_runtime.js#L127)的解析结果，避免再次解析。远程自动识别另测，普通剪贴板内容不触发错误或中断在途操作。

**验收**　分开测 Timing、Golden、无关 JSON、损坏的业务文件和输入框粘贴。主线程完整解析次数目标为零，记录首帧、完成时间、峰值堆和取消延迟，过期任务提交次数必须为零。复测 29 的模态隔离。

## F · 工程质量与扩展

### 51　条件表达式里的 Worker 别名绕过静态检查 · P2 / M / Node

给 [buildModuleGraph](../../tools/module_graph.mjs#L273) 传入仅含 entry.js 的内存模块表。直接 `new Worker('/src/missing.js')` 和 `const W = Worker` 后实例化均报告缺文件。下面的等价依赖得到零条边、零条诊断。

```js
const W = useShared ? SharedWorker : Worker;
new W('/src/missing.js');
```

**验收**　在[模块图测试](../../tests/unit/module-graph.test.js#L50)补三元、嵌套、普通类混合分支和遮蔽变量。静态可确定的依赖必须入图，能识别为 Worker 但路径不透明时按既有规则诊断。测试缺失、越层和循环，不误判图片 URL、局部同名类。未发现生产环境已有缺失 Worker。

### 52　把结构分析的领域文案和统计还给各领域 · P2 / M / 源码检视

[公共任务调度](../../src/application/workspace_analysis.js#L43)按 AIG 标识选择任务标题，读取 `reconvergence` 和 `blocks` 的私有统计。新增分析类型需要同时修改公共层。建议由 [Netlist](../../src/domains/netlist/netlist_feature.js#L33) 和 [AIG](../../src/domains/aig/aig_feature.js#L84) 提供阶段说明及有界诊断摘要。公共层继续拥有任务、取消、代际与日志时机。

**验收**　用第三个内存测试领域验证公共层无专属分支。原有 operation、code、部分结果、过期任务和进度行为保持一致。跑 `npm run test:analysis-display` 和架构检查。这是可维护性任务，无用户故障结论。

### 53　把容易漏过的真实操作加到现有浏览器回归 · P2 / M / 覆盖缺口

[现有十组工作流](../../tools/run_ux_tests.mjs#L8)在本轮通过。建议沿用其执行器，优先固化四个判断。每个场景跟随对应修复落地，避免重复实现。

| 场景 | 需要验证的最终结果 |
| --- | --- |
| 27 选中同定义的两个实例 | 规范路径和实际 slack 逐个核对，不能只统计命中数 |
| 28 双击实例本体 | 两侧可见节点、标题、退出后的 Single 及历史，不能只看状态栏 |
| 32、34、35 真实文件往返 | 下载原件、重新载入、再次导出，比较语义及身份 |
| 29、41 键盘和浮层 | 浏览器快捷键、焦点、点击实际命中、后台文档保持 |

**验收**　先证明旧版能被新增断言拦截，再对修复版运行。能按场景查日志、复跑并清理，保留超时和失败回执。新组纳入执行器时同步更新[排障入口](../DEBUGGING.md)和套件数测试。正式发布门禁保持独立。

### 54　刷新后可选择继续上一次普通 Compare · P3 / L / 产品建议

实测 A 为 top、B 为 reference，选中 B 的 x，刷新回到 Single top。符合[现有指南](../guide/04-layout-routing-and-adjust.md#L141)。[特殊路径对比已有快照入口](../../src/app/sessionState.js#L47)，普通对比可评估增加“继续上次对比”的显式入口。

**先评估**　记录重新建立配对、找回根和视口的操作次数。如果主要成本只是找同一对模块，优先仅恢复最近一次已应用配对。保留当前默认启动，明确哪些时序或库需重新加载。是否扩展到两侧相机、选区和根集合另作决定。

**验收**　只接受来源、版本和路径仍然可证明的配对。不恢复未 Apply 草稿、Debug 权限或过期 Live 引用。旧档、缺文件、存储不足和拒绝恢复均可继续 Single。此项需独立确定产品范围。

## 如何开工

**一次发出，按批次持续推进。**

> 读取 docs/reports/workbench_usability_followup_2026_12_19.md 和仓库约束，连续处理 27–53。先做 27–30、36，再做 31–35、37–40，接着做 41–46、47–50、51–52，随各批完成 53。每项核实当前版本，先复现再补回归，在责任边界修复。可并行处理互不冲突的任务。用 mfs-remote 做测试和性能对照，按仓库要求完成门禁。每批记录编号、变更、改前改后证据、未解决项和下一项，便于随时续跑。单项受阻继续独立项。保留已有工作区和计划，不提交、不推送。54 仅评估。

**短轮，先消除常见误操作。** 29 和 41 都是键盘相关，但分别由输入和菜单控制器负责。31 涉及搜索策略，适合单独收尾。

> 阅读 docs/reports/workbench_usability_followup_2026_12_19.md、AGENTS.md 和相关排障路由。依次实施 29、41、31。每项先用小样本复现，补能在旧版失败的测试，再修复并验证。保留已有改动。用 mfs-remote 跑对应浏览器、失败路径和仓库要求的门禁。逐项报告前后结果，未要求时不提交、不推送。

**连续推进，优先保证工程判断。** 27 和 30 可先独立完成，28 与 36 共用导航。存档组按 32、33、34、35 顺序处理。

> 按同一清单依次处理 27、30、28、36、38，再做 32–35、37、39、40。把 53 的相关断言随修复一起加入。先核对当前版本，已修复的只补必要回归。按批次独立验证和记录结果，单项受阻时保留复现证据并转向不依赖它的任务。不要改动已有两份专项计划，不扩大产品范围。

**性能和维护。** 建议 42、43 先确定交互行为，再做 47、48。避免多人同时修改层次控制器。

> 继续完成 42、43、47、48、49、50。沿报告同规模同口径测改前和改后，记录输出一致性、主线程响应、内存和取消行为。若收益不稳定，保留测量与结论。然后独立处理 44–46、51、52，检查 53 是否已覆盖。54 先做需求和存档兼容性评估。

所有批次执行[仓库约束](../../AGENTS.md)与[错误日志验收](../SKILLS_AND_RULES.md#L77)。真正失败在责任边界记录一次，保留原异常及可用的文档、实例、侧别和任务信息，核对 Log 详情和 JSONL。取消、替代、空结果和预算截断分别处理。普通改动补聚焦单测并跑完整单测。复杂度敏感改动加 benchmark，布局与布线加确定性和夹具。涉及综合设计的解析、推断、图、布局或渲染改动跑完整 47 + 282，全图、45 秒、零硬违规且无回退。发布输入变化按[发布验收](../release_acceptance.md)验证 Windows 离线包。

## 本轮证据

远端独立目录为 `mfs-remote:/home/wzh/my_code/netlistGraphBuilder/ux_followup_C53tMBlC`。Linux、Node v24.16.0、无头 Chrome 146.0.7680.164。浏览器探针采用 SVG、内置示例和合成输入，未在 Windows GPU、实际 EDA 会话或用户私有设计上复测。性能读数用于比较同一环境的样本，不代表终端性能承诺。

| 编号 | 远端同名 .mjs 和 .log 文件 | 复查说明 |
| --- | --- | --- |
| 27、46 | `timing`、`third` | 以 third 中先选冒号实例的结果为准。second 首次切换时菜单已收起，重开后复验 |
| 28、29、36、41 | `first`、`fourth`、`fifth` | fifth 补查可见画布、退出 Compare 后的 Single、真实 Ctrl+V、菜单命中和截断父路径 |
| 30、34、42、47、51 | `boundaries`、`third` | 对照 Node 分支和浏览器原件回读 |
| 31–33、35、37、39、40、43–45、48、50、54 | `first` 至 `fourth` | 35 的字段位于 layoutOptions.display，以 second 为准。37 跨层复测见 fourth |
| 38、47、49 | `search`、`rates`、`boundaries` | search、boundaries 含计数插桩，耗时表用 rates 的非插桩数据 |

- 原基线 `npm run test:brief` 共 4,827 项，4,826 通过、0 失败、1 跳过，详见 `unit.log`。另跑 Golden、层次、模块图、时序、搜索分区、远程导入和导航 7 个专项文件，106 项通过，见 `current-tests.log`。
- `npm run test:architecture` 检查 687 个模块、2,049 条边，未报告缺失依赖、越层或环，见 `architecture.log`。`npm run test:ux` 现有 10/10 通过，见 `dc_runs/ux-P5kH2q/report.json`。临时探针用于观察行为，脚本退出成功只表示完成采样。
- 本轮只新增审查报告。已有万门 Whole 画布、百万门 Shell 专项和上一轮已交付的 26 项不重复排期。后续实施时以最新代码和复现结果为准。
