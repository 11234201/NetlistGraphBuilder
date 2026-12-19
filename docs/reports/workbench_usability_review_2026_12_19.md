# 工作台易用性与代码检视 · 26 个可独立验收的任务

2026-12-19 · Netlist Graph Builder 1.10.3 · 本文保留实施前的复现记录与验收建议。26 项的实施结果和复审证据见[工作台优化实施与回归](workbench_optimization_execution_2026_12_19.md)。

**建议先做 01–05，再处理 06–10。** 第一批去掉搜索误选、无响应和不必要的计算，改动较集中。第二批处理会让工程师误判设计的问题。若只能做一项正确性修复，先做 **06**，目前搜索可能把确实存在的跨层端点报成不存在。若只关心操作流畅度，先做 **17**。

| 执行批次 | 任务 | 做完可观察到的变化 | 适合的停点 |
| --- | --- | --- | --- |
| 第一批 | 01–05 | 滚动后不会误选第一个结果，退出搜索不重算，无连接有反馈，路径报告少建一次索引，大图统计不爆栈 | 01–03 可一起交付，04、05 可各自交付 |
| 第二批 | 06–10 | 跨层查询能分清不存在、未查完和同名，Compare 不报虚假深度差，Focused 保留活动根，旧档不会冒充新设计 | 06 和 07 共用端点代码，先后做。08、09、10 独立 |
| 第三批 | 11–16 | 刷新能继续读图，换 B 侧不会丢 A，同一个文件换入口仍能识别，多文件导入有结果可查 | 11 接 10，13 接 12，15 接 14，16 可另开性能任务 |
| 第四批 | 17–20 | 缩短大图搜索和 JSON 导入的同步工作，限制多驱动建图成本，长表筛选可中止 | 17 优先。19 单独设计和验证 |
| 第五批 | 21–24 | 键盘能直接操作抽屉，看得懂比较颜色、窄屏状态和导出范围 | 每项独立 |
| 第六批 | 25–26 | 一条命令回归高频操作，测试按目录整理时不漏跑 | 可并行准备 25，26 先统一发现机制 |

**工作量**按实施边界估计。S 是局部行为和回归，M 涉及多个协作模块或浏览器状态，L 涉及数据模型、缓存或计算策略。P1 优先修复，P2 改善高频体验，P3 先测量或作为可选增强。批次按可交付性安排，不按预计额度百分比换算。各条中的验收条件是建议目标。

## 第一批　先拿到五个小成果

### 01　滚动后按 Enter 会选中屏幕外的第一行 · P1 / S / Chrome

用[连续搜索样例](../../tests/e2e/continuous_search_e2e.mjs#L5)的 45 个 BUF，输入 `probe_`，让焦点留在搜索框，用滚轮向下滚 960 px。全可见的是 `probe_020` 到 `probe_027`，按 Enter 却选中 `probe_000`。

- [searchControls.js](../../src/ui/searchControls.js#L57) 默认激活第 0 行，[键盘处理](../../src/ui/searchControls.js#L115)直接读旧索引。建议让滚出可视区的活动行失效，后续方向键从可视窗口接续，Enter 只提交明确高亮的可见行。
- 验收覆盖鼠标滚动、上下键、PageDown、虚拟行回收和 A/B 同名结果。高亮、辅助技术读出的活动项和真实选区必须一致，纯键盘连续浏览仍可用。

### 02　Esc 关闭结果时多查一次 · P2 / S / Chrome 计数

焦点在结果按钮时按 Esc，对 `designSearchWindow` 的计数由 3 增至 4。[事件绑定](../../src/app/workbench_event_bindings.js#L46)先聚焦输入框，焦点事件同步搜索，随后才关闭。[清除按钮所在的外层分支](../../src/ui/workbench_shell_controller.js#L207)也需要核对。

- 统一由搜索控制器负责关闭与归还焦点。验收每次 Esc 新增查询为 0，保留查询串，释放观察器和旧请求，下一次主动聚焦或方向键可以按原约定打开。另测 Live 请求次数、输入法和有前景任务时一次只退一层。

### 03　无连接的线网仍可点 Add to Focused，点了没有反馈 · P2 / S / Chrome

在有正常 BUF 的网表内声明未接线的 `wire spare;`，搜索 spare，展开 Add…，选择 Add to Focused。结果框仍开着，状态栏仍显示文件加载成功。

- [搜索行](../../src/ui/searchControls.js#L195)允许所有 net 执行该操作，[导航控制器](../../src/app/search_navigation_controller.js#L174)在没有边时直接返回。复用普通定位的可用性判断，说明“没有可追踪连接”，保留查询供继续搜索。
- 验收空网不新增历史、不重绘、不报系统异常。已隐藏布线、有部分驱动的总线和 Show Path 范围外对象分别按其原有语义处理。Single 与 Compare 都测。

### 04　大图最大扇出统计会抛 RangeError · P1 / S / Node

构造一条每个节点只驱动下一节点的链。50,000 个源节点得到最大扇出 1，150,000 个源节点在 [moduleCompare.js 第 92 行](../../src/analysis/moduleCompare.js#L92)抛 `Maximum call stack size exceeded`。问题来自把整张 Map 的值展开成函数参数。[Compare 装配](../../src/app/compareWorkspace.js#L54)使用完整图统计，Search-first 也要走这个边界。已验证函数级失败，未在浏览器导入 15 万门。

- 遍历边累计时维护最大值，避免展开、复制全表。验收空图为 0，长链为 1，单源高扇出及重复边与现有计数口径一致。用大规模独立压力用例和小规模单测覆盖，不把特定引擎的实参上限定为产品阈值。

### 05　打开五节点的跨层报告却重建整个模块的路径索引 · P2 / S / Node

[报告摘要](../../src/ui/show_path_report.js#L96)在尝试层次标签前调用 `current.index()`。[上下文](../../src/app/show_path_context.js#L59)会触发[本层路径索引](../../src/domains/netlist/show_path.js#L18)。固定一条 5 节点路径，源图 4、2,004、5,004 节点时，冷开单次分别为 3.18、43.47、141.90 ms。最后一组建 20,009 个端点花了 141.67 ms。三组仅用层次标签生成的 HTML 均与原结果完全一致。

- 先取已知层次标签，只有遇到缺失才惰性读一次本层索引。验收所有标签已知时索引调用 0 次，混合来源能回退且标签、排序、边界和导出一致。补 [报告测试](../../tests/unit/show_path_report_view.test.js)，另测浏览器冷开和重开。上述单次 Node 样本不能当成浏览器 P95。

## 第二批　防止分析结论或工作区身份出错

### 06　层次树达到上限，真实端点被当成不存在 · P1 / M / Node

在 top 下按顺序实例化 2,000 个 leaf，每个 leaf 有 `BUF_X1 gate0`。根也占名额，[层次树](../../src/domains/netlist/module_hierarchy.js#L1)只列 1,999 个子实例并设置 `truncated`。[跨层端点枚举器](../../src/app/cross_hierarchy_path_workspace.js#L28)没有把截断传给[查询层](../../src/search/path_endpoint_search.js#L3)。

| 精确输入 | 搜索结果 | STA 端点解析 |
| --- | --- | --- |
| `top/u1998/gate0/Z` | 1 条 | 成功 |
| `top/u1999/gate0/Z` | 0 条，partial=false | ENDPOINT_NOT_FOUND |
| `top/u2000/gate0/Z`，确实不存在 | 0 条，partial=false | ENDPOINT_NOT_FOUND |

用规范对象身份查询 u1999 的 A 到 Z 可证明可达，整体结果为 partial。建议精确查询沿真实实例链有界解析，复用同源模块消歧及转义名规则。模糊枚举触及实例、深度或 40 万对象预算时，报告已查范围、截断原因和缩小范围的办法。

验收要让这三行可以区分，另测深度 64 附近、带斜杠的转义标识符、重复模块、取消和旧请求。保留预算，不通过提高上限绕开。

### 07　一个合法路径有三种含义，界面让人反复重试 · P1 / M / Chrome + Node

用[层次样例](../../tests/unit/cross_hierarchy_path_workspace.test.js#L8)，打开 Show Path 并勾选 Across hierarchy。`top/u1/` 能列出候选，补成 `top/u1/a` 就只显示 `Results unavailable / Retry`，输入 `top/u1/a[1:3]` 又能命中。父实例 pin、子模块 port 和 net 共用同一显示名。[精确解析](../../src/app/cross_hierarchy_path_workspace.js#L100)抛出歧义，[候选搜索](../../src/ui/show_path_search.js#L53)显示成可重试故障。

- 将交互候选与自动解析分开。列表展示种类、所属实例和方向供用户选择。STA 或无人值守输入保留明确歧义，不能暗选首项。
- 验收三种身份可单独加入起点或终点，选择后再打开不会串项。真实查询故障仍显示 Retry，正常歧义不刷错误日志。

### 08　只交换两条实例声明，Compare 报出虚假深度差 · P1 / M / Chrome + Node

将下面两个模块一起打开，进入 Compare，再开 Navigator → Design。实测 Cells 为 4 / 4，最大扇出 2 / 2，**Depth 为 3 / 2，delta 为 −1**。

```verilog
module left(input x, output y);
  wire p,q,s;
  BUF keep(.A(x),.Y(y));
  INV n1(.A(q),.Y(p));
  INV n2(.A(p),.Y(q));
  BUF n3(.A(p),.Y(s));
endmodule
module right(input x, output y);
  wire p,q,s;
  BUF keep(.A(x),.Y(y));
  INV n2(.A(p),.Y(q));
  INV n1(.A(q),.Y(p));
  BUF n3(.A(p),.Y(s));
endmodule
```

[深度遍历](../../src/analysis/moduleCompare.js#L98)跳过访问中的父节点，又把当时的深度写入缓存。[摘要](../../src/app/inspector_summary.js#L55)将它显示为确定数值。建议识别强连通分量，为反馈环定义可解释的统计口径。无法定义有限逻辑深度时标明含环，停止展示误导性差值。

验收交换语句、节点和边顺序后两侧结论一致，含环及其后继、寄存器反馈、自环和无环长链都有用例。保持原有无环图的结果。仅将节点排序会保留深度定义问题。

### 09　高扇出网能把用户显式添加的 Focused 根挤掉 · P1 / M / Node 默认预算复验

建 top，`input clk` 接 N 个 tap，另一个输入 en 接 `tap zz`。根为 `net:clk` 和 `cell:zz`，活动根 zz。用 [selectWorkspaceGraphView](../../src/domains/netlist/netlist_graph_projection.js#L76) 和默认可见节点上限 512，Fanin 0、Fanout 1。

| 负载 N | 真实 clk 驱动可见 | zz 仍是图上活动根 | 可见 clk 边 |
| ---: | --- | --- | ---: |
| 510 | 是 | 是 | 510 |
| 511 | 否 | 是 | 0 |
| 512 | 否 | 否 | 0 |

此时 `view.rootNodeId` 仍是 `cell:zz`。反转节点和边数组结论相同。Fanin 1 能补出边界，真实驱动及活动根仍可能缺失。

- [graphCone.js](../../src/analysis/graphCone.js#L102)将显式根与线网端点合并后截取。优先保留活动根和显式根，再为各网保留有证据的驱动与代表负载，按稳定键分配剩余预算，标明省略量。
- 验收 510–513、多个网根、多驱动、别名、Single/Compare 和旧会话。保持原预算及输入不可变，区分真实驱动与派生边界。与正在推进的 Inspector 索引优化共享文件，实施前复查最新改动。

### 10　会话保存失败后刷新，自动打开上一个设计 · P1 / M / Chrome

同一标签先打开 small.v，保存成功。再打开含 6 MiB 注释和一个 BUF 的 large.v。新图正常，状态栏提示保存失败，Log 有配额异常；刷新后自动加载 small.v，像是正常成功恢复。旧会话仍占 1,366 个字符。这里的 6 MiB 是复现样本，实际配额取决于浏览器。

- [保存控制器](../../src/app/session_persistence_controller.js#L9)已报告失败。[存储层](../../src/persistence/session_storage.js#L6)仍读上一次 v2 或回退 v1，[启动与卸载](../../src/app/workbench_storage.js#L18)需共同处理。建议保留可手动恢复的上次成功快照，增加能识别过期快照的轻量状态。无法写入任何标记时在当前页持续说明刷新后果，不承诺一定能跨刷新留痕。
- 验收旧档不被无提示地当作刚才的设计，展示设计名及保存状态，恢复写入后提示解除。测 quota、存储全禁用、v1 残留、失败后再次保存、同名不同文档、卸载重试和日志去重。不要清空整个浏览器存储。

## 第三批　让第一次导入和再次打开都可预期

### 11　刷新保住了相机和查询，却丢了选区 · P2 / M / Chrome

Single 搜索并选中 `u_small`，缩放后刷新。前后相机都是 `scale(2) translate(-142 -42…)`，搜索串仍在，已选节点消失。鼠标点选后刷新也复现。与[用户指南中的核对步骤](../guide/04-layout-routing-and-adjust.md#L147)有出入。

- [快照](../../src/app/sessionState.js#L52)和[导航恢复](../../src/app/session_view_restore.js#L5)补存、恢复稳定对象引用，经现有会话命令验证文档、模块及实例路径。验收 cell、net、pin、总线位段及失效引用。恢复不得二次居中、追加历史，也不得把 Debug 能力写入存档。

### 12　示例的 B files 会直接退出 Compare · P1 / M / Chrome

干净标签打开内置示例，进入 Compare，选择 B files → Paste Verilog for B…，粘贴 `module trial(input a,output y); BUF u(.A(a),.Y(y)); endmodule` 再 Draw。结果退出 Compare，A 和 B 选择器都变成 trial。对照试验中真实双模块设计追加 B 文件可保留 A，同名模块也能按文件区分。

- [来源策略](../../src/app/design_source_identity.js#L53)把示例排除在追加之外，[导入控制器](../../src/app/input_controller.js#L204)走整份替换。建议把明确指向一侧的操作与通用 Add/Open 分开。若保留样例侧，明确显示来源并隔离样例 Timing。若禁止混用，应在提交前说明并保留现有画布。
- 验收 A/B × 文件/粘贴、取消、失败、同名模块、样例时序不会附到用户设计上。普通 Open 替换样例保持原行为。

### 13　只打开一个模块时，Compare 缺少下一步 · P2 / S / Chrome，体验建议

只导入一个模块，点击 Compare，状态栏只有 `Compare requires at least two modules`。实际已有 File → Add design file(s)…，初次使用者容易重复 Open 并覆盖第一份输入。

- 在[进入 Compare 的前置检查](../../src/app/compare_view_candidate.js#L87)旁给出具体菜单路径或可聚焦的“添加对比文件”入口。验收取消后原设计和相机不变，添加同名版本后能区分来源，多个候选需用户选择。保持现有远程命令错误语义。

### 14　同一份 design.txt 单选成功，拖入或多选却失败 · P2 / M / Chrome

沿用[已有长前言测试](../../tests/unit/quick-input-controller.test.js#L394)，文件以 timescale 指令开始，再接 4,000 行 `// generated metadata`，最后写正常 module。单选可打开，拖放报无法识别，与 peer.v 一起打开只剩 peer.v。

- [文件分类](../../src/ui/quick_input_controller.js#L118)只为单选提供了长前言回退。共享可取消的分块探测或单文件回退，不同时保留整批正文。测 64 KiB 两侧、多字节边界、非法文件及取消。Timing、AIG、Level、Liberty 的识别及配对不变。

### 15　批量导入部分失败，最后一个成功覆盖了结果 · P1 / M / Chrome

一起打开无法解析的 err.v 和正常 valid.v，最终只显示 `Loaded valid.v: 1 module(s)`，Log 内有 err.v 的 `netlist.parse-failed`。14 中的分类失败也有同样现象。

- 在[本地批处理](../../src/ui/quick_input_controller.js#L165)汇总已提交、失败、跳过和取消，复用[远程批处理](../../src/app/remote_file_import.js#L51)已有的结果语义。显示“成功 1，失败 1，查看错误”，能定位对应日志。后续再做仅重试失败文件。
- 验收坏→好、好→坏、全部失败、附件缺主文件、中途取消、被新导入取代。已提交项继续有效，失败附件不能附到上次设计。汇总不得重复写入同一异常。

### 16　导入十个小文件，累计给解析器传了 55 份源文件 · P2 / L / Chrome 计数

选择 10 份各有一个 BUF 的独立 Verilog。对 [parseNetlistRequest](../../src/domains/netlist/parse_request.js#L20)计数，十次请求携带的源文件数依次为 1 到 10。[合并器](../../src/domains/netlist/design_merge.js#L79)逐份解析，并在合并阶段改写模块名和来源。全成功 N 文件时，累计解析输入份数为 N(N+1)/2。

- 先用 1、10、30 文件拆分解析、重建索引、提交绘制的耗时。再在同批次按可靠的源身份复用原始解析结果，合并时派生名称与定位信息。不可把已改名对象写回缓存。
- 验收十份互异且不变的输入以各解析一次为目标。比对现有重名消歧、层次引用、报错行列、Timing 绑定和中途取消后的已提交设计。同步记录首次可用时间、全部完成时间和内存峰值。

## 第四批　让大设计操作更流畅

### 17　Compare 搜索每次按键都重建两侧候选 · P1 / L / Chrome + Node

两个同规模链式 BUF 模块，用真实文件导入 Search-first。Chrome 中向顶栏分派 input 事件，交替输入 `probe_` 和 `zzz_nomatch`。每组预热 2 轮、采样 9 轮，表内为同步事件处理时间中位数，单位 ms。时间包括同步 DOM 工作，不含真实键盘排队和最终绘制。

| 两模块合计实例数 | Single 全命中 | Compare 全命中 | Single 零命中 | Compare 零命中 |
| ---: | ---: | ---: | ---: | ---: |
| 10,000 | 24.2 | 32.7 | 3.3 | 16.8 |
| 30,000 | 42.7 | **76.5** | 7.1 | **37.9** |

独立 Node 探针只用已建索引，两个模块共 10 万个实例，无网表连线和 DOM。Compare 零命中中位 89.00 ms，其中作用域构造中位 73.02 ms。两段中位数独立统计。全命中总计 197.79 ms。不要把这一组与 Chrome 数字直接相减。

1. [作用域](../../src/app/workbench_search_scope.js#L87)先按文档身份、修订、已应用的模块和 occurrence 复用索引分区，延迟创建结果的 ObjectRef。先优化零命中，验证切侧与换文档后无旧结果。
2. [排名](../../src/search/designSearch.js#L68)对全表做映射、过滤和排序。先用现有结果序列做逐项对照，再评估前缀复用或可取消的 Worker 排名。窗口只限制 DOM，所有本地命中仍须可达。
3. 建议目标为 30,000 实例同机全命中同步中位低于 50 ms，零命中低于 20 ms。另测连续快速输入到首条可操作结果的 P95、过期提交数和峰值内存，防止只把等待推迟。测 A/B 同名、草稿未 Apply、总线区间、表达式、IME、Esc 和换文档。不要改动 Live 游标协议。

### 18　Timing JSON 在主线程和 Worker 各完整解析一次 · P2 / M / Chrome 计数

通过 Open design 打开含 1 MiB 元数据、末尾才有 points 的有效 JSON。记录到两次完整 `File.text()`，一次[主线程分类解析](../../src/app/quickInput.js#L169)，一次[Timing 解析](../../src/timing/timingParser.js#L139)，成功加载 1 项。未测峰值内存。自动识别的 Golden 也有[二次解析入口](../../src/domains/netlist/layout_golden.js#L67)，需另测。

- 先测单文件分类和解析合并到 Worker 的收益，保留真正的 JSON 结构判断。多文件仍逐项管理内存，允许取消。验收单文件主线程完整 JSON.parse 为 0 次，核对晚出现的根字段、非法 JSON 的位置及原异常、Golden 旧版和新导入抢占。

### 19　同一标量网上的 inout 实例数翻倍，边数接近四倍 · P1 / L / Node

定义 `module tap(inout io); endmodule`，顶层把每个 tap 的 io 接到同一根 bus。真实解析和建图得到下表。已有多驱动警告。

| 实例数 | 16 | 32 | 64 | 128 | 256 |
| --- | ---: | ---: | ---: | ---: | ---: |
| bus 边数 | 240 | 992 | 4,032 | 16,256 | 65,280 |

[标量建图](../../src/netlist/graph.js#L421)按驱动和负载组合展开，跳过相同引脚，形成 N(N−1) 条边。[静态 Search-first](../../src/app/moduleWorkspace.js#L131)也先准备完整图。本次只证实展开规模，未断言发生内存溢出。

- 先增加按网的规模观测和对照基准，再评估保留精确端点集合、按消费方有界求邻接。需要改变图契约时单独评审。无法承载时应明确报告规模、原因和可恢复操作，禁止静默删边或随意指定唯一驱动。
- 验收普通单驱动不退化，多驱动的连接、歧义、Focused、Show Path 和检查器相符。记录构图时间、峰值内存及取消响应，按综合网表完整门禁验收。

### 20　长列表滚动已有窗口，筛选仍逐行计算 · P3 / M / 源码，先测再改

[列表筛选](../../src/ui/list_window.js#L57)每次查询读取全部行，[Mapping 组文本](../../src/ui/mapping_compare_panel.js#L16)还涉及拼接成员。先在 [continuous_list_window_e2e](../../tests/e2e/continuous_list_window_e2e.mjs)补 10 万行连续输入、退格、清空、切快照的读取次数和主线程长任务。尚无实测卡顿结论。

- 若明显阻塞，再做可中断的分批过滤和安全的前缀复用。验收最后输入获胜，旧版本不能回写，排序、Go To、连续滚动、IME 和远程逻辑页一致。若达标，保留基准即可。

## 第五批　减少查找入口和辨认状态的成本

### 21　打开抽屉后，Tab 没有进入刚打开的内容 · P2 / S / Chrome，体验建议

1024×640 下，点击 Navigator 再 Tab 到了 Whole，Diagnostics 后到 Log，Log 后焦点落在 body。Inspector 的对照路径能到内部 Hide 按钮。

- [侧栏](../../src/ui/workbench_shell_controller.js#L142)、[Diagnostics](../../src/ui/workbench_context_controller.js#L60)和[Log](../../src/ui/process_log_controller.js#L85)为显式键盘打开提供清晰的焦点入口，可参照 [Mapping](../../src/ui/mapping_compare_panel.js#L88)。验收 Enter/Space 打开后能直接操作所选页签或筛选器，Esc 归还入口。鼠标检查对象和后台更新不能抢输入焦点，非模态抽屉不锁住 Tab。

### 22　Compare 指南的颜色与产品不一致 · P2 / S / 界面 + 源码

[第 5 章](../guide/05-timing-and-compare.md#L165)写绿实线、红虚线、橙色选中。[普通对比样式](../../styles.css#L663)的基础规则为蓝灰实线、棕橙虚线，[选择色](../../styles.css#L23)是紫色，另有 Timing、映射和分析叠加。门类型在两侧出现就可能被标成共同类型，[实际判定](../../src/app/compare_selection_highlights.js#L67)没有证明实例一一对应。

- 先修正指南，再在 Help 或 Compare 的现有设置内放一个短图例，区分类型共有、单侧差异、选中与时序违例。验收以默认示例和同门型不同实例名作对照，核对 SVG、Canvas、导出及选区叠加，保留线型和文字说明，不暗示逻辑等价。

### 23　小窗口里 B 侧模式截断 · P3 / S / Chrome，体验建议

示例 Compare 在 1024×640 显示 `A: Whole · B: W…`，模式字段溢出约 16 px。更窄时[样式直接隐藏模式](../../styles.css#L2428)。[上下文标题](../../src/ui/workbench_context_controller.js#L20)提供完整模块名，模式本身缺少等效入口。已有 Not applied 提示，应保留。

- 同模式可合并显示，异模式优先在两侧画布标题内就近表达或提供可聚焦的完整说明。验收 760、1024、1280、1366、1600 宽，长实例名、A/B 不同模式和未 Apply 草稿。检查键盘、悬停、控件命中和整体宽度，不挤掉 Fit、Apply。

### 24　Compare 下文件菜单的 SVG 导出入口难找 · P3 / S / Chrome，体验建议

Compare 中 [Export SVG 按钮](../../src/app/golden_controller.js#L306)禁用，提示仅说导出 Single。可用的单侧导出在 [Show Path 报告](../../src/ui/show_path_report.js#L149)，Help 已有说明。

- 优先在 File 菜单附近说明适用范围和当前能去的入口。若尚无报告，说明前置条件，避免用户为了导出误切 Single。验收不改变既有导出范围、Golden 限制及快照语义。直接导出任意 Compare 侧属于产品范围变化，另行决定。

## 第六批　让后续修复留得住

### 25　把分散的浏览器回归组织成一个开发命令 · P2 / M / 源码

[package.json](../../package.json)已有许多专项入口。下列四个独立脚本在[排障文档](../DEBUGGING.md)中可找到，缺少一次跑齐这组脚本的命令。建议增加开发用 `test:ux`，沿用[浏览器测试会话](../../tests/e2e/browser_test_session.mjs)的启动和清理模式，按套件保留失败步骤、耗时和日志位置。

- [任务取消与旧画布](../../tests/e2e/workbench_activity_e2e.mjs)
- [连续搜索和路径候选](../../tests/e2e/continuous_search_e2e.mjs)
- [Inspector 列表失败恢复](../../tests/e2e/inspector_list_failure_e2e.mjs)
- [扇出中继检查及定位](../../tests/e2e/fanout_hub_inspection_e2e.mjs)

验收每组独立计数，任意一组失败、缺浏览器或超时均返回非零，仍清理浏览器和服务，产物留在远端。后续将 01–03、07、11、12、14–15 的用例补进对应脚本。保留[原发布门禁](../../tools/release_policy.mjs)。

### 26　单测平铺已达 627 个文件，先统一测试发现规则 · P3 / M / 源码

当前[执行器](../../tools/run-unit-tests.mjs#L3)、[上下文查询](../../tools/context_query.mjs#L258)和[发布统计](../../tools/test-reporters/release.mjs#L13)各有顶层目录假设，发布统计还按 basename 计数。[http_transport.test.js](../../tests/unit/http_transport.test.js)用顶层断言，有单独豁免。现阶段没有证据表明已经漏跑。

1. 先把该豁免用例规范成 node:test，并用小型临时目录证明三处会漏掉嵌套测试或混淆同名结果。
2. 共享受限、稳定排序、基于相对路径的发现规则，对齐发布回执、上下文查询和文档中的顶层假设。检查同名文件、空文件、符号链接越界和缺失结果。
3. 先验证现有 627 个路径及预期测试集合无回退，再小范围试迁一个领域。迁移前同步更新文档入口和命令引用。禁止直接把当前测试批量移入子目录。

## 可复制的执行指令

**先跑一轮。** 适合有限时间，想拿到一组完整修复时使用。

> 读取 docs/reports/workbench_usability_review_2026_12_19.md 和仓库约束。依次实施 01–03、04、05。每组先复现并补失败用例，再在责任边界修复，完成对应的浏览器和失败路径验证。保留工作区中已有改动。用 mfs-remote 跑测试，按变更范围完成仓库门禁。最后按编号报告改前、改后、测试结果和未解决项。

**连续推进。** 适合继续深挖正确性与性能时使用。

> 接着完成同一清单中的 06、07、08、09、10、11、12、14、15、17。每项先检查最新提交是否已修，按验收条件验证后再决定是否改代码。06 和 07 共用端点解析，10 和 11 共用恢复逻辑，14 和 15 共用导入流程，各组顺序完成。遇到单项阻塞时记录证据，继续其他独立项。每完成一组记录能独立回归的结果。搜索性能用 17 的规模和计时口径做前后对照。未明确要求时不提交或推送。

**继续扩展。** 适合还有余量时使用。

> 先做 25，把已经完成的交互修复纳入回归，再处理 13、21–24。性能任务按 16、18、20 顺序先采证再优化。19 单独交付图语义、资源消耗和回归方案，再评估实现。26 单独做测试发现和一致性校验，不与运行时重构或大规模移目录混做。

## 验证与复查方式

- 本次基于 `a971dcd9` 加当时工作区快照开始，包含正在进行的 Canvas 改动。相关运行时和单测增量同步至 `5fa23c79` 后，09 默认预算输出逐项一致。11 个相关单测文件共 143 项通过。远端 `npm run test:brief` 共 4,734 项，4,733 通过，0 失败，1 项跳过，Linux 不具备 [Darwin 专用条件](../../tests/unit/darwin_unix_listener.test.js#L42)。后续并行提交未计入这些数字。
- 临时脚本和日志在 `mfs-remote` 的 `/home/wzh/my_code/netlistGraphBuilder/ux_audit_20261219_q1JrpMuh`。Linux x86_64、Node v24.16.0、Chrome 146.0.7680.164 无头模式。用内置示例和合成数据，未在 Windows GPU、4K 或用户私有网表上复测。探针记录的是复现观察值，退出成功表示采样完成。
- 01、10–12、15 见 `audit.mjs / audit.log`；02、03、07、14、23 见 `audit_flow.mjs / flow.log`；11、13、23 见 `overview.mjs / overview.log`，其中单模块进入 Compare 等待超时后读取到了明确的状态栏提示。12、16、21、24 的对照见 `audit_followup.mjs / followup.log`。界面截图为 `fresh.png`、`pair.png`、`draft.png`、`smallpair.png`。
- 04、08 见 `compare_stats.mjs`、`compare_cycle.mjs`、`cycle_ui.mjs`；05–07 见 `nav_probe.mjs`；09、19 见 `graph_default.mjs` 和 `graph_recheck.log`；17 见 `typing.mjs` 和 `search_bench.mjs`；18 见 `json.mjs`。浏览器脚本使用服务器现有的 NGB_CHROME 与 NGB_PLAYWRIGHT_MODULE 配置，计数探针只在临时浏览器会话插桩。
- **已有专项**包括万门 Whole 手势恢复和选区回传，沿用[专项实测](optimization_validation_2026_12.md#L65)中的混合手势指标。旧记录不能推断并行 Canvas 新提交的性能。本清单聚焦检索、导入、恢复、分析和测试组织，避免重复安排同一项工作。
- 后续实施遵循 [AGENTS.md](../../AGENTS.md)、[排障路由](../DEBUGGING.md)与[错误日志规范](../SKILLS_AND_RULES.md#7-错误日志开发与验收要求)。真实失败由责任边界记录一次，保留原始异常、操作、文档、侧别和任务上下文，核对 Log 详情与 JSONL。空结果、歧义、预算截断、取消和过期任务要能区分。
- 普通改动跑聚焦测试和完整单测，交互改动补真实浏览器。复杂度敏感改动跑 benchmark，布局或布线另跑确定性与夹具验证。涉及综合设计的解析、推断、图、布局或渲染修改按[发布验收](../release_acceptance.md)跑完整 47 + 282，维持全图、45 秒、零硬违规和无回退要求。发行输入变化时执行 Windows 离线打包验收。本次只新增审查文档。
