# Netlist 与 AIG 工作台长列表改造计划

2026-12-15 · 参考版本 `4be62805` · **已实施，验收情况按阶段记录列示**。下文保留立项时的现状、目标和估算。实际边界、验证结果及未达标项见[阶段记录](../reports/workbench_continuous_lists_2026_12.md)。现行行为以代码和[设计规范](../DESIGN_SPEC.md)为准。

范围见第 3–5 节，列表实现、旧存档和远程命令见第 6 节。按第 7 节分批交付，第 8–9 节列出验收用例、验证入口与回退办法。

## 1. 要交付的使用体验

**首批同时交付 Netlist Single、Compare A/B 和 AIG Single 的核心侧栏。** 工程师可以连续读相邻行，按名字找到不在屏幕上的对象，追到对端，再回到刚才那一行。用滚轮看列表时画布不缩放，按方向键浏览时选区不变。

| 典型操作 | 当前的中断 | 改造后的验收动作 |
|---|---|---|
| 对照重收敛结果 | Netlist 第 12、13 条分属两页。AIG 主列表在 100 条处分开 | 相邻两条可以同屏。点结果查看路径，再返回原对象，保留先前的页签和位置 |
| 查宽单元和高扇出引脚 | 主表每 100 行翻页，单元格里的对端每 20 项再翻页 | 从 P99 滚到 P100。点输出引脚的负载数，在同栏找第 21 个接收端，返回到原引脚 |
| 排查 AIG 反相与重复连接 | Fanin 与 Fanout 串在一个分页表，目标名相同难以区分 | 切到 Fanout，筛选接收节点，分别查同一目标的两个输入槽。点 Slot 定位真实边 |
| 从 BLIF 映射名追到门和逻辑块 | Objects 与 Names 共用页码。Source 中来源与映射名共用切片 | 两个页签独立记位置。长映射名列表不会挤掉短来源表。可从关联块进入用途再返回 |
| 找到后面的搜索命中 | 顶栏本地结果有上限，Path 候选换批会替换原列表 | 本地命中能继续浏览。未取完的数据标明已加载量，续取时仍能读上一批 |

保留现有英文标签、页签、工具栏、画布、颜色和停靠策略。原型中简化的面包屑和示意电路不代替产品界面。沿用[上次 Analysis 改造](analysis_display_refactor_2026_12.md)、[连接](inspector_connections_refactor_2026_12.md)和[属性](inspector_attributes_refactor_2026_12.md)已验收的功能，只替换人工翻页及相应读屏、焦点和位置管理。

### AIG 侧栏示意

以下为同一对象的两个操作状态，编号和数量仅作说明。省略未改变的操作。结构结果激活后，右侧切换为该结果的详情。

```text
Navigator / Objects                      Inspector / Connections
[ Name or source ID… ]                   n71 · AND             Copy
All objects   Fanout ≥ 16   Fanout ↓     All   Fanin 2   [Fanout 201]
                                         [ Filter endpoint or slot… ]
  #   Object       Depth   Fanout          #   Target   Slot   Polarity
 99   n54            18      204          99   n288       0    Positive
100   n71            12      201         100   n306       0    Inverted
101   n84             9      197         101   n306       1    Positive
…                                        …
96–105 / 348      Go to [ # ]            96–105 / 201      Go to [ # ]

Navigator / Analysis                     Inspector / Analysis
Reconvergence   [Blocks]                 MUX2 · n306       Locate
Root type [MUX2]    [ Filter root… ]     ← Back to n71
…                                        Function at the positive root
 99   MUX2 · n284                        S / D0 / D1 · Input mapping
100   MUX2 · n306                        [All uses]   Root   Internal
101   MUX2 · n347                         20   n408   input 0   positive
…                                         21   n410   input 1   inverted
```

窄栏优先保留名称、方向或槽位和主要动作。Objects 的层级与扇出、Names 的用途与行号、AIG 边的极性等可放到第二行。相同短名可就地查看和复制完整标识。反相、冲突、不可定位和范围外均有文字标记。

## 2. 共有交互规则

1. **连续读。** 每栏正文只有一个纵向滚动区。顶部保留范围、对象摘要、页签和当前列表的筛选。表头随所属分区吸顶，滚出该区即交给下一组。底部一条状态行跟随当前分区，显示可见范围、命中数和跳转。短列表能一屏读完时省去跳转栏。长摘要沿用现有高度保护，宽表可横向滚动。不给每个单元格加滚动条。
2. **按内容找。** 过滤覆盖当前作用域内已报告的完整集合，与当前挂载行无关。复用已有匹配、大小写、别名和排序规则。新局部名称框采用忽略大小写的多词包含匹配，保留位号、斜线、转义名和原文。结构类型、方向或排序先确定基本序列，文本筛选只隐藏不匹配项。输入法组合完成后再提交。无匹配提供清除入口，清空后回到筛选前的有效位置。
3. **按编号找。** `#` 为本组基本序列的一基行号，文本筛选后不重排。页脚显示匹配序列中的可见范围，如 `6–15 / 37`，标题显示 `37 / 148 results`。排序或方向变更时重新编号，按对象身份保留选中项。`Go to` 输入原行号并回车，行进入可见区并获得焦点。被文本挡住时清除该文本并提示。非法或越界只提示合法范围，位置不变。总量未知时只对可回读范围开放跳转，不虚构总页数。
4. **浏览与打开分开。** 上下方向键逐行，PageUp / PageDown 按实际可见高度移动，Home / End 到本组首尾。点击主目标或 Enter 才执行原有动作。行内有多个链接、复制或展开时保留各自的键盘入口，不能让整行点击覆盖子操作。列表外沿用工作台快捷键，编辑框、输入法及菜单优先。焦点和已选中项用不同轮廓标识，读屏能获得组名、行位置、总量及展开状态。滚动时不逐行播报。
5. **找回当前位置。** 选中行离屏时显示 `Show selection` 或 `Show current result`，仅移列表。若被条件排除，明确告知，用户主动找回时才放宽必要的条件。列表重绘、调整栏宽、层级详情加载和高亮更新不抢焦点。点击分析结果更新详情和高亮，保留画布视口，`Locate`、Zoom 或 F 才定位该结果。
6. **查看对端再返回。** 单目标仍直接打开。多目标能在一行读完时保留独立链接，放不下时显示带数量的入口，如 `64 loads ›`。点入同栏后展示父对象、引脚或位段、搜索和完整列表。点实际端点才导航。Back 逐层回到来源行，Esc 先处理输入、菜单和最内层明细，再按原抽屉规则处理。主动点选无关对象不自动套用旧返回记录。跨层或切图沿用现有导航历史，撤销回到同一有效来源后再恢复列表。
7. **小窗口。** 1600 px 起默认双侧停靠，1920 px 时左右栏默认宽 240/336 px。1280–1599 px 默认停靠右栏 320 px，低于 1280 px 沿用互斥抽屉。显式看结果可打开 Inspector，返回可重新打开来源抽屉并恢复触发行。后台完成、普通滚动和筛选不自动开抽屉。若固定内容挤掉正文，先合并次要状态、收起非必要说明、将跳转移至范围按钮，保留选中摘要和可操作行。

## 3. AIG Single 的实施范围

依据 [AIG 面板](../../src/ui/aig_panels.js)、[结构详情](../../src/ui/aig_structure_panels.js)、[面板状态](../../src/app/aig_panel_state.js)和[结构分析定义](aig_structure_analysis.md)。下表均属于首批。两种视图 Logic View 和 Standard 都要验收。

| 入口与现状 | 要改的交互 | 必须保留的含义 |
|---|---|---|
| Navigator → Objects，100 项 | 复用筛选和排序后的节点索引，连续读、按行跳、找回当前节点。按图和页签独立记位置 | 默认输入输出。保留类型、关键路径、扇出阈值、名称、深度或拓扑层级、扇出排序及稳定的 ID 次序 |
| Navigator → Names，100 项 | 仅有名称映射时出现。按 BLIF ID、映射名、Canvas ID 找，多条映射逐条查和复制 | 不能按节点 ID 合并。保留取反、冲突、用途、行号、未声明和无对应节点的记录，无法定位时说明原因 |
| Navigator → Analysis，100 项 | Reconvergence 与 Blocks 分别筛选、找回、记位置。前者查分叉及汇合，后者查根 ID、名称，叠加现有 Root type | 保留 XOR2 / XNOR2 / MUX2 正相根命名。区分筛选命中、候选总数、全体不同根数及部分结果原因 |
| Inspector → Connections，100 项 | 节点增加 All / Fanin / Fanout 快速切换和端点筛选。All 先入后出。节点名与 Slot 分别定位节点和边 | 按边身份、端点和输入槽区分重复连接。保留极性、关键边和范围外标记。选边时仍直接列两端及其属性 |
| Inspector → Analysis 的普通对象 | 全图拓扑及 Level 摘要保留。CI input data 的 Original fields 从 100 项分页改为按需展开、筛选和连续读 | 只用 newCiLv 设置初始级。保留原字段序号、空白、空值和逐字段复制，区分原文 `005`、解析值 `5`、拓扑层级、AT/RT/Slack |
| Inspector → Source | 现用两个数组最大长度切同一页。改为来源与 Mapped names 两个可直达分区，各自记位置，短组始终可回看 | 保留规范 ID、源 ID、生成原因、行列、原始边极性、复制和无来源空态。相同短名不得替代真实引用 |
| 重收敛结果详情，100 项 | Both paths / Path A / Path B / Union 独立记位置。并集异步返回只更新受影响部分 | 按节点步进。Both 按 A 后 B，公共端点在各分支分别保留。保留步号、反相、AND 深度、节点与边数。并集失败或取消保留见证和重试 |
| 块详情，100 项 | All uses / Root / Internal 分别记位置，可按接收端或槽位找。合并视图按根用途后接内部外接 | 公式和小引脚表直接显示。接收端、端口、输入槽和实际相位逐条可查。反相 MUX 保留 S，翻转两路数据。公式说明滚入中段仍能找到 |
| 对象与结果的 Related，每类 20 项 | Related blocks 和 Related reconvergence 分别保存位置，再按对象或结果分开。点关联项同步左侧类别和选中行 | 标明关联来自见证、并集、同根还是成员。并集补齐按稳定 ID 重找原行。回到普通对象沿用 AIG 清除结构选区规则 |

**范围隔离。** Objects、Names、普通节点连接来自源图，标明 Outside Focused 或 Outside Show Path。结构结果只解释已提交的可见逻辑。Search-first 只有索引时保留“尚无可分析的可见逻辑”，不显示零结果。查看列表不会调用 Graphviz。显式打开范围外节点或边时沿用[聚焦规则](../../src/ui/aig_focused_controller.js)，Show Path 范围外仍通过编辑端点进入。选中结构结果后禁止误用隐藏对象追加根或端点。

**本轮边界。** Design 统计、固定 Level 摘要、AIG 图形、导出语义、结构算法与预算保持。AIG Compare、Netlist 转 AIG、自研布局研究不在本计划内。

## 4. Netlist Single 和 Compare 的实施范围

| 入口 | 改造内容与验收约束 |
|---|---|
| [Navigator → Analysis](../../src/ui/netlist_reconvergence_panel.js) | 替换每 12 条的底部按钮。按分叉及汇合名称、标识筛选，保留 Run again、取消、结果数和 partial 原因。A/B 浏览侧与原对象归属侧分别处理 |
| Inspector → Analysis | Related、Path 1、Path 2、All connections 原来各 12 项。保留两条路径的原序、真实引脚、同名异边、未布线文字和并集摘要。并集仍按需查看。Traversal 的 Immediate 接入多目标明细，Nodes 与 Depth 口径不变 |
| [Connections 与 Pin signals](../../src/ui/objectDetailsPanel.js) | 当前模块、父层、Expression drivers、Signal sources、Bus Split / Join、Pin mapping 都走连续列表。按引脚、网、对端、方向筛选。按组保留作用域和来源，父层保持独立强调及直达操作。多位单元保留 Width 和原表达式，不用示意图中的单比特列取代它们 |
| 多目标、位映射和 FANOUT | 由原每组 20 项改为同栏明细。匹配到子目标时父行显示命中数，打开后带入对应条件，清除可看全部。Bit mapping 保留按需展开，用全宽子行或同栏长明细。按原位序、重复槽位、真实接收端区分 Join。证据不足只给可证明的操作 |
| [Attributes 和 Design → Module attributes](../../src/ui/attributesPanel.js) | 复用引脚列表。注释按来源和原索引建稳定序列，先处理主声明优先，再保留原有分组及续组顺序。不能随可见窗口重新归类。冲突在完整对应声明上判断。长推断和位值仅展开时挂载，隐藏页签不预建第二份表 |

示例以 A 侧分析结果和 B 侧对象同时存在为准。查看 A 的结果时右侧只解释 A，返回时恢复 B 原对象和原页签。显式跨层导航成功只记一条现有历史，失败保留旧图与来源行。Buses、Bits、层次实例、Live 投影和派生 FANOUT 的定位沿用各自真实身份。修改方向筛选不改对象选区，调宽不触发布局。

## 5. 其他入口按数据来源处理

| 入口 | 当前边界 | 实施决定 |
|---|---|---|
| [全局搜索](../../src/ui/searchControls.js) | 本地 [Netlist](../../src/search/designSearch.js) 默认最多 24 条，[AIG](../../src/domains/aig/aig_query.js) 在[工作台](../../src/app/domain_view_commands.js)取 100 条 | 给下拉列表独立的窗口查询。保留首批顺序，后续命中能继续向下读，不能只在前 24 或 100 条中做虚拟滚动。Netlist 先限定 Compare A/B 再排名，保留位段、转义名和同名实例。AIG 保留端口精确匹配优先、源 ID 和映射命中。已有 `search find` 与 `search open` 的结果引用独立保留 |
| [Live Single 搜索](../../src/application/provider_search.js) | 默认请求 30 项，后续依赖原查询的游标 | 接近末尾时只续取一批，同一查询至多一个在途请求。保留已读内容和键盘目标。按原 reader、根、文档及修订校验游标。无游标且 truncated 时提示结果受限，不能显示为已读完。失败可从原位置重试 |
| [Show Path 候选](../../src/ui/show_path_controller.js) | 每批 20 条，额外探测 1 条，通常不知道总数 | Netlist 单侧、Compare 双侧及 AIG 共用。保留 Start + / End +、草稿、显式 Apply。按原作用域和输入代次续取，Netlist 跨层精确解析优先。改造[端点扫描](../../src/search/path_endpoint_search.js)避免每次续取都从头跳过前项，Worker 内按查询持有可释放的迭代位置，随机命令页仍独立可读 |
| Path information | 已经是独立的[宽报告](show_path_wide_report_2026_12.md) | 作为参考和回归对象，保留对话框、36px 行、筛选、排序、定位、复制和每页 20 项的命令。每侧 32 个端点及 4096 报告端点等[计算限制](../../src/contracts/show_path.js)不变 |
| [Mapping Compare](../../src/ui/mapping_compare_panel.js) | 五类变更各 50 组一页 | 保留底部抽屉。按类别和 group ID 记位置，连续显示 N:M 分组，定位回调使用原组和侧别。切一组不重建其他组，不改 Compare 相机 |
| Hierarchy 树、历史快照目录、服务器文件选择 | 存在树展开、目录修订、显式加载、选择集合及服务预算 | 保留按需加载、目录分页、重试和截断提示。禁止为了消除按钮自动遍历全树、全部版本或远程目录。区分这里的树与右侧已取到数据的 Parent occurrence 表 |

续取流统一区分“已加载 N 条，仍可继续”“已全部取完”“仅返回部分结果”“续取失败，重试”。加载过程中不清空旧行，不在滚动事件中循环请求。无进展、重复游标或修订变化时停止续取。查询替换、关闭面板或切域时取消旧请求，晚到响应无权提交。当前查询只缓存必要的标识、页边界和有限个相邻批次。若来源不支持重读，达到保留预算时明确提示缩小查询，不丢弃仍可点击的引用或伪造可回读范围。

## 6. 代码边界与状态

### 6.1 共享列表能力

参考 [Path information 现有窗口](../../src/ui/show_path_report_view.js)。计划在 `src/ui/` 中分离范围计算、挂载与焦点控制、列表兼容定位三个职责。下面的接口为建议，优先复用现有模块，无需给每个入口建一套引擎。

| 职责 | 输入与输出 | 限制 |
|---|---|---|
| 列表数据 | 面板提供有版本的只读序列、总数或续取标记、按区间取行、按稳定键找位置、行内动作 | 领域自己解释位序、极性、Path 和父层。排序筛选仅在相应输入变化时更新索引。滚动不得重新扫描全图、排序或计算用途 |
| 可见区 | 按正文高度、滚动偏移、固定栏高度、分区起点和前后缓冲求半开区间 | 固定行高直接换算。长名、注释和位详情用预估高度与实测增量维护累计高度索引，二分查首行。只测已挂载行。内容宽度变化时按行键恢复位置 |
| 挂载与焦点 | 位置占位、可见行、行内控件、焦点和状态栏一起提交 | 短表直出。长表只挂可见行、有限缓冲和必要的焦点行。按动画帧合并滚动与测量，读写分开。面板隐藏或卸载时释放观察器、回调和请求 |
| 动作与恢复 | 点击、键盘、返回和命令都用稳定行键定位。行索引和可操作 DOM 必须属于同一个版本 | 复用节点前更新所有标识和可访问属性。焦点行离开窗口时先保留或转移焦点，不能让 Enter 打开另一个对象。展示失败时恢复上一次成功提交的行和索引 |

**多分区共用滚动区。** 以分区标题及高度组合出连续正文。长分区仅渲染与正文可见范围相交的局部，未展开项不挂子表。分区导航先定位标题再定位目标行。固定区高度、长行换行或并集插入变化时，以首个可见行键和相对表头下沿的像素差校正一次，避免浏览器原生滚动锚定重复补偿。超出浏览器可表达的滚动高度时分段重定位，仍用原始序号跳转并验证尾行可达。

**数据流。** UI 控制器保管瞬时阅读状态，`src/app/` 的现有 bridge 仅负责归属、窄查询、动作和错误回调。异步用例遵守现有 application 与 Worker 边界。沿用 [Netlist 结构桥接](../../src/app/netlist_structure_bridge.js)、[AIG 结构桥接](../../src/app/aig_structure_bridge.js)与[分析生命周期](../../src/application/workspace_analysis.js)。不增加 main.js 的业务判断，不引入框架或联网依赖。文本按 [html.js](../../src/ui/html.js) 转义或用 textContent。禁止把行 DOM、索引、函数、查询结果或返回栈放入图、Session 或 Golden。

### 6.2 如何记住阅读位置

- **作用域**由领域、文档及修订、会话和侧别、根与实例路径、视图及可见拓扑、展示模式、对象或结果身份、页签和分区确定。仅纳入该列表实际依赖的维度。切换等价样式不清空列表。换图、换版本或更换分析范围时只废弃受影响的数据。每个活动列表保留当前及清除筛选所需的位置，返回链限于当前明细路径，不积累任意访问历史。
- **行身份**使用规范引用加实际出现位置。Netlist 区分驱动、原引脚、有向位段、映射槽和重复次数。AIG 区分 node ID、edge ID、slot、分支及步号、结果 ID、映射或原字段索引。可见行号和显示名称都不能单独作身份。恢复先找同键，其次回到最近有效行。列表缩短后更新位置，重新增长不复活过期锚点。
- **刷新**延续[已有 Inspector](../../src/ui/inspector_tabs_controller.js)的同选区独立页签状态及[子行身份检查](../../src/ui/inspection_lists.js)。同下标改成其他引脚或位时清除旧子项。普通换对象重置对象列表，显式返回才恢复来源。保留 AIG 的输入法保护，组合输入只延后当前 Navigator 的相关刷新，不阻塞 Inspector。
- **存档**不增加格式版本。旧的零基页码在相应序列可用后映射到逻辑首行，再校验和恢复选中 ID。AIG 处理 navigator.page、inspector.page / otherPages / ciExpanded、analysis.page / otherPage、detailPage / detailPages、objectRelatedPages / resultRelatedPages。共用的旧页码只应用到存档所指的活动页签，不猜测另一页签的位置。Level 替换清理旧 CI 位置并重算受影响的排序。保存时仅在已有保存节点投影回原有字段，瞬时文本筛选未存档时用原始行换算。滚动不触发持久化或新增历史。

### 6.3 界面去翻页，脚本仍可按页查询

[远程面板控制器](../../src/app/remote_panel_commands.js)目前通过分页栏及按钮发现列表。先增加登记与卸载接口，由当前面板报告列表引用、作用域、逻辑数量、兼容页大小、当前行与定位回调。迁移期间原按钮和新接口可并存，同一可见列表只能有一个拥有者。完成迁移后移除对应的按钮依赖，禁止埋不可见的假按钮。

| 接口 | 保留的约定 |
|---|---|
| `ui controls`、`ui page` | 返回现有 ref、page、pages 和回执。页从 1 开始，目标索引为 `(page - 1) × size`。按当前 UI 序列定位。末页不足一屏时以请求行确认页码，随后用户滚动才改按可见首行。隐藏、已卸载、不可用或仅一页遵守原 UNAVAILABLE，越界 PAGE_OUT_OF_RANGE。先校验再移动 |
| Netlist | Analysis 的 list、related、path0、path1、detail 仍为 12。主表、注释和位表 100，关联目标 20。保留原始 `peers:i`、`nets:i`、`connection-bits:i`、`bit-peers:i:j`、`bus-peers:pin`、`bus-nets:pin`、`traversal:i` 等引用，不用筛选后下标。父项仍在当前逻辑页时，即使未挂载也可解析其原先可用的目标。按页签、披露状态与父项核对，切换后旧引用不能误指其他行 |
| AIG 面板 | navigator、inspector、analysis-results、analysis-details 100，analysis-related-block 和 analysis-related-reconvergence 各 20。CI 旧命令可展开长原字段表。Source 的旧 inspector 页数仍按两组最大长度计算，优先定位当前组，若该组没有目标页则定位另一有效组 |
| 领域查询 | [AIG 命令](../../src/app/aig_inspection_commands.js)的 `aig objects`、`aig names`、`aig reveal-selection` 和 `analysis results/detail` 保持原数据、排序、选择副作用及回执。AIG 的独立 `analysis related` 每页 **100**，不改关联列表位置。Netlist 的 `analysis related` 仍为 12。新局部筛选不裁剪领域查询，命令需展示被遮住的目标时仅放宽冲突的局部条件并提示 |
| 对象与路径 | [AIG](../../src/app/remote_aig_navigation.js)和[Netlist](../../src/app/remote_netlist_inspection.js)的 `inspect connections` 保留分组和合法正页超尾返回空 items 的语义。AIG `inspect copy` 沿用原数组零基索引，`aig connections` 仍设置高亮深度。Path 的 path-search、path-report 走专门分派，保留 20 项、候选 more 以及报告现有排序、筛选和定位范围 |

对命令发起时和提交时分别核对文档、实例、侧别、可见范围、请求代次。保留 STALE_DOCUMENT、CANCELLED、NO_SELECTION 等现有边界。无效输入不得先切换页签、移动相机或丢掉原结果。

## 7. 实施顺序与交付

初始估算按单人有效工程日计，含开发、专项用例和复核，未计远程排队或长测等待。**首批为 L0–L4，合计约 9–15 人日**，其中 L2、L3、L4 可以按职责并行，合并前复核共享接口。首批必须同时演示两个领域，不能仅凭 Netlist 通过签收。第二批 L5–L7 约 5–9 人日。

| 编号 | 依赖及预计用时 | 交付与结束条件 |
|---|---|---|
| L0 基线 | 0.5–1 日 | 在当前提交登记下节样例、版本、环境、筛选顺序、页码、远程回执与性能。各留一份 Netlist、DOT、带映射与 CI 的 BLIF 屏幕记录。复现旧分页断点，形成有序行键对照 |
| L1 共享列表和命令 | L0，2–3 日 | 固定和变高窗口、焦点、列表登记、旧页换算、异常回滚。接入 Netlist 重收敛列表和 AIG Objects 作为两个真实试点。两个试点必须同时跑通鼠标、键盘与远程页命令 |
| L2 双领域结构分析 | L1，2–3 日 | 完成 Netlist 和 AIG 的 Analysis 主列表、路径、并集、AIG 块和关联分区。跨类别和跨侧恢复、迟到详情隔离、partial 和 Search-first 验收通过 |
| L3 Netlist Inspector | L1，2.5–4 日 | 完成连接、位详情、对端、Traversal、父层、注释和模块属性。通过 Buses / Bits、Single / Compare、SVG / Canvas、重复端点与变高行验收 |
| L4 AIG 对象与首批联验 | L1，AIG 工作可与 L2/L3 并行，联验依赖两者，2–4 日 | 完成 Objects、Names、Connections、Source、CI 和旧档。合并 L2/L3，核验互斥抽屉、两领域切换、远程协议和两套典型追踪流程，给出首批实机样式与验证记录 |
| L5 搜索和 Path | L1 及首批接口稳定，3–5 日 | 全局本地后续命中、Live 续取、端点候选、取消和重试。跨词、跨图、跨侧不得误选。已应用报告、搜索操作范围及命令一致 |
| L6 Mapping Compare | L1，1–2 日 | 按五类结果连续浏览，验证第 50、51 组与 N:M 导航，保留原抽屉和其他组的阅读位置 |
| L7 集成与交付 | L4–L6，1–2 日 | 复查残留按钮、旧测试和命令引用。完成整体验收、发布输入检查、文档及回退演练。按入口列出已完成、未通过与证据位置 |

每批先复核输入、身份、状态与异常边界，再用实际浏览器反例复核位置、性能和命令。发现问题在本批修复并复测。每个改造入口与对应断言、失败注入及说明一起交付。按实际落地批次更新[设计规范](../DESIGN_SPEC.md)、[架构](../ARCHITECTURE.md)、[排障索引](../DEBUGGING.md)、[用户指南](../USER_GUIDE.md)和远程命令示例，保留旧验收记录的历史语境。

## 8. 验收矩阵

### 8.1 功能与交互

用例先在原版取得**逻辑行的有序身份、显示文本和动作目标**，再与新版正向、反向遍历对照。虚拟窗口之间有重叠，按逻辑索引对齐后逐项比较，不能简单对名称去重。原来验证 Previous / Next、固定挂载行数的 UI 断言应改写成下列行为断言，保留接口分页、范围、复制及异常断言。

| 编号 | 输入和操作 | 通过条件 |
|---|---|---|
| T1 通用边界 | 0、1、恰好一屏、再加 1 行，以及 11/12/13、19/20/21、49/50/51、99/100/101、200/201。滚轮、拖动滚动条、连续按键、跳首尾及非法行号 | 原分页边界相邻两项能同时看见，任一逻辑行可到达，无错序、跳项、重复动作或滚轮穿透。焦点在表头下、页脚上，实际命中目标控件 |
| T2 Netlist 分析 | 生成至少 13 对结果和超过 12 条边的路径。选第 13 条，筛掉该项，找回，再从 A 的结果回到 B 的对象。并集失败后重试 | 原高亮保留，选中与定位分开。路径次序、交集和未布线信息一致。查看结果不移动相机，不修改 B |
| T3 Netlist 连接 | [100/101/103/206 个引脚](../../tests/e2e/inspector_connection_pages_e2e.mjs)，展开 P100 重复位，读至 Y。另测 20/21 个对端、[25 个不同 Join](../../tests/e2e/fanout_hub_inspection_e2e.mjs)、长转义名、重名实例和跨层方向 | 可连续读 P99→P100 和 P199→P200。位槽和原表达式可核对。对端及父层链定位准确，返回保留展开与位置。同对象重选保持，普通换对象、换模式不串状态 |
| T4 注释与变高 | [205 条注释及长引脚表](../../tests/e2e/inspector_attribute_paging_e2e.mjs)，含重复键、主声明、折叠别名、长值。切页签、调宽、刷新、缩短再增长 | 冲突与来源不变，隐藏表不重复挂载。焦点行不被固定区遮挡，稳定后在有空间时原锚点纵向偏差不超过 1 CSS px |
| T5 AIG Objects / Names | DOT 无映射和 BLIF 有映射分别测。构造超过 100 条的对象与映射，含同名不同 ID、同一节点多条映射、冲突和未声明项。改变排序、筛选、阈值和输入法组合 | 各页签位置互不覆盖。匹配和原有排序一致，选中项可找回，复制完整。切换 Logic View / Standard 不串对象。Search-first 浏览不触发布局 |
| T6 AIG 普通详情 | 单节点高扇出、同端点双槽相反极性、独立边、短来源加长映射及反向组合、[207 个 CI 字段](../../tests/e2e/aig_ci_input_e2e.mjs)。滚到尾部复制、替换 Level、恢复旧档 | 节点与 Slot 定位各自目标，Source 两组均能独立到达。CI 原值逐字一致，索引不漂移。替换后旧字段不复现，拓扑和报告含义不变 |
| T7 AIG 结构 | [25 个块与 25 对重收敛](../../tests/e2e/aig_analysis_display_e2e.mjs)、[201 条根用途](../../tests/e2e/aig_structure_e2e.mjs)，另造跨 100 项的见证、内部外接和并集。切分类、快速选结果、返回原对象 | 两类关联共 50 项均可到达。用途全量按边验证。A/B 分支公共端点可重复，反相、正相公式与槽位不丢。迟到结果不能改写当前区 |
| T8 搜索与续取 | 本地 Netlist 第 25 个、AIG 第 101 个、Live 第 31 个、Path 第 21 个命中。连续改词、撤销、切图、慢响应、重复游标、截断、重试和跨层查询 | 能打开后续真实命中，旧词 Enter 不误激活。上一批可回看，已加载量可信。筛选不自动 Apply，不丢草稿，不改变已提交的 Path |
| T9 命令、分组和恢复 | 同一入口交替鼠标与命令，测试仅一页、最后一页只有一项、隐藏页签、未展开子组、原页超界、同名列表和旧存档。Mapping Compare 各类构造 51 组 | 界面和命令定位同一逻辑行。核对回执、错误码、查询集合、合法副作用和未变化侧。N:M 原组可达，抽屉开合不改变画布 |
| T10 真实尺寸 | 760、1024、1366×768、1440、1600、1920×1080，Navigator 220/240/360，Inspector 320/336/432/560。测试 125% 缩放、长摘要及两个分屏方向 | 单栏只有一个正文滚动区。搜索、清除、选中行和返回可用，无意外横向溢出。用元素边界与实际命中检查。关闭抽屉恢复焦点，不改变画布中心与倍率 |

### 8.2 性能和资源

以 L0 的同机、同浏览器、同输入、同视口记录为基准。真实工作区测 206 引脚、205 注释、201 用途和高扇出图，另用 1,000 / 10,000 / 100,000 条生成数据独立压测列表。生成数据只验证窗口机制，不能替代真实图。远端保留环境、输入版本、原始采样和失败日志。以下为拟定的专项验收标准，实施前记录原值，既有更严门槛照常执行。

- **工作量。** 每个活跃列表的已挂载数据行数不超过可见行数、两侧配置的缓冲行数及一条受保护的焦点行之和。父子表合计计数，另统计表头和固定操作。相同视口及同样行高放大数据量，挂载上界不变。隐藏长表数据行数为零。滚动每帧最多一次窗口提交，纯浏览时布局、整图重绘、分析重跑、历史追加和 Session 写入次数全部为零。
- **响应。** 预热后各做五轮相同轨迹。分别记录首次打开、重选、筛选提交、跳转、返回、滚动帧间隔以及脚本任务耗时，报告中位数、P95 和最长任务。建议以本地数据滚动帧间隔 P95 ≤ 33 ms、按键或跳转至可见反馈 P95 ≤ 100 ms 为首轮目标。异步等待与本地提交分列。原有可比操作的中位数退化超过 10% 时复查并修复或给出实测原因，不能以隐藏信息、缩减结果或改大超时换通过。
- **稳定性。** 往返首尾、切页签、打开和返回明细、切域合计至少 50 轮。检查旧控制器、行节点、Observer、任务、监听与缓存释放。记录峰值内存、稳定后的保留量和请求数。不得出现随滚动距离或重复操作无界增长、空白窗口、错点、停不下来的续取。

### 8.3 失败、取消与恢复

按[错误日志验收规则](../SKILLS_AND_RULES.md#7-错误日志开发与验收要求)执行。复用 Process Log 和有界脱敏，记录一次原始 `details.error`，核对 operation、code、实际可用的文档及修订、会话、侧、范围、对象或结果、列表、行区间、请求或任务、恢复动作。Worker 保留 stack、cause 和诊断。禁止记录整表、原始查询、CI 内容、游标和图快照。

| 场景 | 负责边界及检查 |
|---|---|
| 可见区构造、测量或提交失败 | 保留最后一次成功的行和动作索引，无法继续时停止重复刷新，提供重试。Netlist Inspector 沿用 `netlist.inspector.list` / `netlist.inspector-list-unavailable`。AIG 面板和分析列表用各自宿主回调，给新增失败定义稳定操作和代码，避免误报为分析计算失败 |
| 定位、复制或异步详情失败 | 由原导航、复制或分析操作记录，保留原对象、草稿、见证及阅读位置。CI 复制核对 `aig.ci.copy`、字段原索引及手动复制退路。只重试失败动作，不重跑已完成分析 |
| 查询和续取失败 | 沿用 Provider、Show Path 或本地查询拥有者，命令失败由命令入口负责。保留同查询可用行并单独提示。换词或换源后旧行不能再激活。旧请求失败不污染当前文档 |
| 空结果、部分结果、取消 | 无匹配或没有关联均为正常空态。预算截断和 Provider 部分结果显示原因与已知数量，沿用 warning。取消、被替换和过期响应不记 error，未分析不显示为零 |

每处新增错误路径做真实边界注入。连续两次同作用域失败只记一次，恢复后再失败应再记一次。切侧或换文档不得误去重。验证日志接收器失败不遮蔽原错误。实际打开 Log 详情，导出 JSONL，按 sequence 比对归属、原异常及脱敏。参考[列表异常用例](../../tests/e2e/inspector_list_failure_e2e.mjs)。

## 9. 验证入口和回退

实施时优先在 `mfs-remote` 的项目隔离目录运行，按批次选取对应入口，最终合并执行所有涉及项。新增单测放在 `tests/unit/` 顶层。下表为计划的验证入口，实际运行结果见[阶段记录](../reports/workbench_continuous_lists_2026_12.md)。

| 验收范围 | 已有入口及需扩展的检查 |
|---|---|
| 公共行为和发布前回归 | `npm test`、`npm run test:architecture`、`npm run test:docs`、`npm run test:ui-workbench`、`npm run test:frontend-display`、`npm run test:process-log`。增加窗口计算、变高锚定、焦点与事件释放纯单测 |
| Netlist | 扩展 [列表](../../tests/unit/inspection_lists.test.js)、[分页兼容](../../tests/unit/inspection_paging.test.js)、[身份](../../tests/unit/inspector_selection_identity.test.js)、[页签](../../tests/unit/inspector-tabs-controller.test.js)。以 `node` 运行 T3、T4、8.3 链接的浏览器用例及 `tests/e2e/inspector_parent_connections_e2e.mjs`。运行 `npm run test:bus-identity-browser` 和 `npm run test:multibit-browser` |
| AIG 与双域分析 | `npm run test:aig`、`npm run test:aig-browser`、`npm run test:aig-views`、`npm run test:aig-structure`、`npm run test:analysis-display`、`npm run test:scoped-logic-browser`、`node tests/e2e/aig-interactions-e2e.mjs`。覆盖 DOT、BLIF、Level、旧档、按键和真实输入法组合 |
| 查询、续取和比较 | 扩展 [搜索控件](../../tests/unit/search-controls.test.js)、[Path Worker](../../tests/unit/show_path_worker.test.js)和[报告列表](../../tests/unit/show_path_report_view.test.js)。运行 `node tests/e2e/compare_search_e2e.mjs`、`npm run test:show-path-browser`、`npm run test:live-provider`、`npm run test:large-shell`、`npm run test:large-shell-real`、`npm run test:mapping-compare`。替换仅查 Next 按钮的断言，保留真实游标、资源预算和跨修订隔离检查 |
| 远程 | 扩展 [ui page](../../tests/unit/remote_panel_commands.test.js) 与[分析命令](../../tests/unit/remote_analysis_commands.test.js)。Linux 聚焦入口为 `NGB_TEST_GROUPS=navigation,analysis npm run test:remote-full`，集成时跑 `npm run test:remote-full` 和 `npm run test:remote-protocol` |
| 性能和条件门禁 | 跑 `npm run benchmark:frontend`、`npm run benchmark:aig-browser` 与专项列表轨迹。复杂度敏感的图、布局、路由或渲染变更加 `npm run benchmark`。若触及能影响综合设计的解析、推断、图、布局或渲染，按 [AGENTS.md](../../AGENTS.md) 跑 `npm run test:mapped-cases`，严格 47 项和 282 项矩阵全部通过，保留原时限、全图、零硬违规和无回退。布局和路由另跑确定性与夹具不变量 |
| 打包 | 产品发布输入变化时执行 `npm run release:windows`，验证离线启动、原生模块与 vendored ELK 许可证。正式发布仍按[发布验收](../release_acceptance.md)运行完整 `npm run test:release`，不以专项结果替代 |

**回退单位。** 每批按面板适配器隔离改动，旧协议与新列表在迁移期共存。发现行与操作目标不一致、选错侧、结果遗漏、旧档无法恢复或资源失控时停止放大范围，撤回问题入口及其配套接线，保留其他已验证入口。若问题出在共享窗口或列表登记，按依赖逆序恢复消费者，再恢复原实现。用同一组输入复验旧分页、远程脚本和存档。无需修改用户网表或清空 Session。

**完成定义。** L0–L7 分别记录提交、环境、操作、预期与实测、命令退出码、截图、性能、Log 与 JSONL 样本位置、问题及复测结论。缺数据、无法执行、失败和待复核分别列出。最终验收需要现场复现三段操作。

1. 在 Netlist 里跨过 P99 和 P100，展开位映射，再从输出 Y 查看第 21 个负载，返回原引脚。
2. 在 AIG 里从 BLIF 映射名找到节点，分别定位同一接收节点的两个输入槽，查看关联块及其第 101 条用途，再回到原对象。
3. 在两个领域分别打开超出旧首批上限的搜索命中，检查目标身份、定位与历史。换词或取消后，上一批结果不能覆盖当前查询。
