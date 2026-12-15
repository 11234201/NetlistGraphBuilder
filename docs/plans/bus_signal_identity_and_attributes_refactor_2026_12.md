# 总线信号身份与属性继承重构计划

2026-12-15 · **S0–S5 实施与复验记录** · [调研、实测样例 A–D 和语料基线](../research/bus_signal_identity_and_attributes_2026_12.md) · [总计划](../PLAN.md)

## 1. 交付目标

用户从算子输出沿 Split 和 Join 追到目的端，应能回答四个问题。当前选中的是哪条线或哪个接点？它对应源文件的哪个声明和哪些位？每一段由谁驱动，是否经过截断、扩展或重排？复制的名字能否在正确的模块与实例中找回？

第一批先解决位号错误和无关注释查询失败。第二批让主干、分支、接点使用同一份身份及来源。第三批完成选中、复制、定位和恢复的联动验收。各阶段的修复和验收数据见第 3、7 节。现行契约以[多位设计](../design/multibit_netlist_design.md)、[对象选择规则](../DESIGN_SPEC.md)、[连接专项](inspector_connections_refactor_2026_12.md)、[属性专项](inspector_attributes_refactor_2026_12.md)及[部分输出专项](partial_output_and_join_routing_2026_12.md)为准。

**范围**　结构化 Verilog 的受支持表达式、已有受限 RTL 派生单元、显式实例和端口。覆盖 Buses / Bits、Single / Compare、Whole / Focused、搜索和路径中可证实的局部连接。只读展示和定位共用证据。保持离线与现有模块层级。无须更换布局提供者、增加连接显示模式、改变分析级数、扩展 HDL 语法、恢复分组折叠或新增编辑权限。不会根据映射后的门级拓扑猜回已消失的 RTL 名字。

### 1.1 先固定用户看到的结果

以样例 A 为准，以下是建议的首屏内容。使用短标签，完整映射留在 Connections。Width 给出当前选中的位数。运算本身的求值宽度写在驱动详情中。

```text
加法器 → Split                 Split → Join                 Join → 输出
sum[7:0]                       sum[3:0] → y[7:4]           y[7:0]
Kind    Net                    Kind    Net slice           Kind    Net
Width   8 bits                 Width   4 bits              Width   8 bits
Driver  a + b                  Driver  (a + b)[低 4 位]    [7:4]   sum[3:0]
Role    Split 输入             Target  y[7:4]              [3:0]   c[3:0]
```

例如点中间分支，Attributes 先列出 `y` 的 `out_tag = real_y`，再列出经 `sum[3:0]` 关联的 `bus_tag = real_sum`。驱动详情中给出 `a + b`、8 位求值和实际使用的低 4 位。`hi_tag = high_only` 在这里不出现。改点左侧整根 `sum` 时，显示这条注释及其作用区间 `[7:4]`。

- 点击接点本体，Kind 仍为 Bus Split、Bus Join 或 Signal Join。公共端给出可定位的名称或接线表达式，列表按公共端的有效位序显示源、目标、对端与状态。无法证明逻辑下标时明确标注槽位。多个目的 Join 保留实例和引脚限定名。
- 点击线段，Kind 由逻辑对象决定。整根声明用 Net，真子区间用 Net slice，位和标量标实际 1 bit。与端口同名的网和端口本体仍分别检查。显示段角色、相邻端点和 Pin mapping 保持独立，不能把 Join.out 计作真实驱动。
- 没有单一声明的连接可呈现为 Expression result 或 Concatenation，标题使用已有稳定短名及可展开表达式，或 `u.A ← {sum[3:0], c}`。驱动冲突按实际相交位标记，不能把冲突 Join 当成普通拼接。完全无法判断时才保留 Display segment，显示已知宽度、端点和原因。
- 已证明唯一具名范围时，画布主干、引脚提示、接点映射、Inspector 与 SVG 使用同一显示名和范围。线旁拥挤时按现行避碰策略省略标签，详细名称和可访问文字仍可查。运算符号内不重复打印网名。
- 保留 Connections 的 Display source / sink 和 Expression drivers 分区。逻辑事实放独立的位段来源列表，分开显示负载、表达式、常量和缺驱动。已有显示端点计数不替换成逻辑计数。未核实的数据不显示成 0。

### 1.2 名称和复制的决策表

| 选择 | 首选名称及证据 | Copy 默认内容 |
|---|---|---|
| 等宽根表达式写入唯一具名目标 | 以原始赋值位置与结构化左值共同证明。例如 `sum[7:0]`。目标为单一切片时只取该切片 | 当前声明名及已选范围，保留声明方向与转义分隔 |
| 普通实例输出或输入端口进入 Split | 输出 pin 的完整实际连接或输入声明。即使负载不全也保留原宽 | 已证明的源信号引用 |
| 共享扇出与专属分支 | 共享部分选源声明。专属部分显示实际源 → 目标，保留原分支的逻辑选区 | 共享段复制源引用。专属分支复制当前选中的逻辑网，例如 A 的 `y[7:4]`，另有来源链接 |
| Join 输出接单一目的网 | 按接收端声明和实际覆盖定位。目标已知不要求各位驱动相同 | 目标网或实际选择的切片 |
| 公共端无单一网、拼接左值、重复或匿名中间结果 | 显示原接线或稳定短名。`{y,z}` 只能作为表达式。`(a+b)^c` 的内层不得借用外层目标 | 有可核实的原文时明确为“复制表达式”。无原文则提供逐段复制或禁用并说明 |
| 接点本体、冲突或证据不足 | 保留接点类别与端点。明确可链接的公共端或各段，冲突位列全来源 | 能唯一确定时明确“复制公共端信号”。其他情况用逐行操作 |

以上是 UI 文本动作。源码引用、可读标签、内部 canonical ID 和协议 ID 分开。保留现有普通对象复制语义及需要精确 ID 的接口。对含 `/`、空格终止符、方括号、同名转义标量的对象，仅由结构化标识符与 selector 输出文本，禁止靠正则拆显示名。选中范围的复制文本必须能在同一作用域解析回原逻辑对象。表达式复制不承诺网名查找。失败保持手动复制提示和 `CLIPBOARD_WRITE_FAILED` 记录。

## 2. 证据模型与责任边界

### 2.1 五个不能互换的量

| 量 | 例子 | 维护者 |
|---|---|---|
| 声明 | 文档和版本、模块及参数、occurrence、signalId、displayName、范围方向、signed、声明位置 | 不可变 IR 与 netlist 连接解析器 |
| 有序连接 | 源区间、目标区间、有效位位置、重复、填充、转换、原语句身份 | 连接序列与建图，按位置映射 |
| 驱动证据 | 具体实例/表达式、raw pin、端点、适用区间、方向与验证状态 | 完整图的 signalConnections 和分析查询 |
| 显示命中 | 本侧当前显示图、接点 ID、线段或成员边、端点槽、共享与专属关系 | netlist 领域投影、Scene 和选中适配器 |
| 电气与布线身份 | `edge.net`、`routingNet`、物理树分组、路由覆盖键 | 现有布局和物理路由边界。与显示文字分别维护 |

**三个独立判断**　能否确定某个声明范围、能否逐段还原接线、能否证明每位恰有一个驱动。即使后两项只取得部分证据，仍显示已经证明的声明和本体注释。一个拼接没有单一网名也可以有完整的位映射。驱动冲突不会抹去已知的输出声明。

### 2.2 从赋值到选区的数据流

1. **先统一尺寸和序位**。在 [connection_sequences.js](../../src/netlist/connection_sequences.js) 和 [connection_resolver.js](../../src/netlist/connection_resolver.js) 复用 `mapSignalAssignment` 的结果。每条赋值只计算一次紧凑段计划，给 `getAssignSequence` 与 `getAssignEndpoints` 共享。保留原 RHS 的起始位置，不能拿转换后从零开始的 position 当作原始引脚偏移。显式记录截断前缀、零填充、符号位重复和表达式求值宽度。先处理上下文求值，再处理实际连接。等宽整引用保留快速路径。
2. **按位置建立证明**。对已知有序范围 `[L:R]`，起始序位 `p` 对应 `L + sign(R-L) × p`。原 RHS 宽 W 截为 w 时，保留块从 `W-w` 开始。扩展则在目标高端增加显式接线段。两侧各自转换，支持负下标、升序和非零基数。例 `Y[7:0]` 的位置 4–7 是 `Y[3:0]`，在升序 `sum[0:7]` 中是 `sum[4:7]`。区间查询中的 `sourceRange` 有时是引脚槽位，需结合端点描述转换。没有证据时只显示位置。
3. **保留折叠链**。在 [graph.js](../../src/netlist/graph.js) 和 [graph_signal_connections.js](../../src/netlist/graph_signal_connections.js) 给赋值和其各段建立可与端点关联的稳定引用，区分同文重复、重复位置及被截去的部分。由 [aliasNormalizer.js](../../src/analysis/aliasNormalizer.js) 标出实际折叠的段，兼容已有名称对和链压缩字段。属性等价只接受已折叠、逐位置对应、等宽的引用段。填充、重复和转换可提供有向来源，不能反推整根等价。显示 assign 时保留显式边界，保留 BUF、寄存器、环和未验证接口。
4. **在全图解析公共端**。优先看实际选择和公共端对应的声明或 pin 接线。Split 查驱动端口的完整区间，表达式结果再沿已证明的根赋值位置关联声明。Join 查接收端实际连接，验证每个位置属于哪个目标。分支只能补充已证明的交集，不能用首条边猜其余位。窄目标、LHS 拼接和临时结果只提供分段来源。多个等价候选优先实际命中，保留其他来源，若仍歧义就不指定唯一主名。
5. **领域层组合**。建议在 `src/analysis/` 新增纯区间查询模块，在 `src/domains/netlist/` 增加共享选区解析器。投影阶段只挂接稳定索引、短标签与必要区间。点击时由本侧 fullGraph 和 displayGraph 获取同一次查询结果，供标题、Connections、Attributes、复制和定位使用。app 负责作用域校验、日志与挂载，UI 只消费已构造的行。禁止在 parser、通用 render、main 或鼠标移动路径中加入查询。

建议的返回值示意如下。可复用现有字段，避免把整份数据写入每条边。这里的 `primary` 表示逻辑查询目标，`hit` 才是本次高亮的显示对象。

```text
hit          当前图内的接点或段标识、必要的成员引用
primary?     已验证的声明引用和范围
segments[]   目标区间、来源区间或字面量、序位、转换、重复、证据引用
coverage     已证明、未驱动、冲突及未知区间
usage        已使用、未使用、视图外及未核实区间
presentation 标题、Kind、显示角色、复制动作、各区段可执行的定位动作
diagnostics  受影响的来源或位置、部分结果原因、预算摘要
```

**A 的分支样本**　hit 仍为 Split 到 Join 的专属分支，primary 是 `y[7:4]`。一段映射连接 `sum[3:0]` 与 `y[7:4]`。表达式驱动引用指向加法器 Y，附 8 位求值信息。复制得到 `y[7:4]`。整条 Join 仍使用自己的选区 ID，主逻辑对象为 `y[7:0]`，另有低半段的 c。点击任意一根线不会改写路由组。

### 2.3 属性归属与异常

| 来源 | 允许显示 | 不允许推断 |
|---|---|---|
| 当前网或端口声明 | 原名、声明范围、signed 及其依据、声明行与相交注释 | 用运算类型代替声明，合并同名端口与网，沿层次传播注释 |
| 已折叠别名 | 来源声明、原目标位段、与本次选区的实际交集、原值及行号 | 从所有 assign 取并集，跨可见 assign 或真实门复制数据 |
| 表达式驱动 | 子表达式、完整赋值、运算类型、求值和连接宽度、转换、位置与覆盖段 | 将一个表达式推广到常量或其他驱动覆盖的位 |
| 实例、库、引用模块 | 以驱动链接或独立来源分组，给出实际输出 pin | 把实例面积、类型、库属性、Debug 覆盖、时序或控件权限写入网声明 |
| 拼接、常量与多驱动 | 连接次序、重复次数、四态常量、补位来源、冲突或未知区间 | 将重复位置删除，把不同位的独立驱动报成冲突，给填充位造表达式 |

本体注释先独立取得，再按相关区间查 alias。完全相同的证据沿多条路径抵达时去重，源文件中独立重复条目保留。仅同一原目标、同类同键异值显示 Multiple values。标注区间时保留原方向。识别未查询、已查为空、不适用、已取得部分来源、查询失败五种情况。缺一份来源时不清空本体与其余有效结果。旧图缺字段时兼容读取已有事实，不把未查询渲染成“没有属性”。

## 3. 分阶段实施

每阶段先复现问题并选定行为应保持不变的对照样例，实施后复核代码、失败路径和相邻用例。记录版本、命令、选择范围、运行环境、结果与未通过项。阶段内的聚焦测试不能替代第 6 节的适用门禁。勾选项和各阶段复验记录标明进度，成本为相对工作量。

| 实施时验证的判断 | 如何排除误判 |
|---|---|
| S1 的共享尺寸转换能消除隐式和显式左值的位序差异 | 若原始端点已一致而显示仍错，继续隔离别名改写与槽位换算。若 C 恢复但注入一条坏记录仍影响无关网，隔离任务仍未完成 |
| S2 的声明与端点证据足以恢复具名主干 | 对同一源轮换整接、切片、重排和分叉。任一情况因负载改名而改变源干名，或给未命名拼接强加了网名，都要修订证据规则 |
| S3–S4 可保留现有路由与选区身份 | 对比点击前后及切视图前后的成员、逻辑范围和路由分组。若相同 netName 的不同接线仍无法区分，补充精确命中信息，再开放相应定位操作 |

### S0　冻结对照与观测方法（小，先行）

**实施与复验**　[六份样例的单测](../../tests/unit/bus_signal_identity.test.js)检查两种模式下的原始位表、别名开关、声明注释、扇出分流和真实 Worker 恢复。[浏览器回归](../../tests/e2e/bus_signal_identity_e2e.mjs)点击实际导线与节点，读取复制参数、属性和映射。在隔离目录 `refactor/dc_runs/identity_s0.jsonl` 中按设计、阶段、端点和宽度保留 449 个唯一主干记录。首轮检视去掉了对别名顺序的依赖，第二轮补上 Worker、会话和 SVG 命中验证，并区分共享线段与其成员。

- [x] 将报告 A–D、B 的显式左值、C 的显式右值与正反例固化到 `tests/fixtures/multibit/` 或顶层单测。识别真实声明、每个端口和算子，按作用域与结构断言。不要把当前错误的 `8 bit`、内部 ID 或临时名序号写成正确预期。
- [x] 同一输入采集五层结果。依次看 `getAssignSequence / getAssignEndpoints`，折叠前后全图，接点与投影后的段，工作区 Scene 命中，浏览器标题、复制、属性与导航。保留 Yosys 数值或独立位表作方向对照，防止两个消费者共享同一错误仍被判相等。
- [x] 以[现有 141 输入调查](../research/bus_signal_identity_and_attributes_2026_12.md)为基准，固定 8 个源引用、60 个拼接、106 个有范围 Join 的所属设计、端点和实际接线。需有一条真实工作区执行链通过 Worker、快照和渲染。纯模型、DOM 及远程读取分别记证据。

**通过条件**　A、B、C、D 四种失效均可独立触发。现有全宽直连、带范围 Join 和显式别名对照可用。失败预期与修复同批合入，禁止以跳过测试或放宽断言建立基线。

### S1　统一尺寸转换并隔离属性查询（大，依赖 S0）

**实施与复验**　真实赋值与模块输入转接共享尺寸转换和源序位。逻辑段与折叠端点携带原赋值标识，补位和重复仅提供单向来源。属性索引隔离局部损坏，同时保留有效属性。第一轮修复内部输入转接误拆、重名赋值碰撞、等宽越界和旧图标量兼容。第二轮修复中等预算下的伪连接、跨拼接目标的符号扩展、截断重复误等价及重复诊断。[位序](../../tests/unit/bus_assignment_positions.test.js)和[属性隔离](../../tests/unit/bus_attribute_isolation.test.js)均有正反例。六输入浏览器的 24 个命中、Compare 的恢复与 JSONL 验证通过。

- [x] 实施 §2.2 第 1–3 步。为紧凑端点保留源起始偏移、有效宽度、原始宽度及补位段。`getAssignEndpoints` 不再以端点数量相同判定等宽。前缀虽被截掉，涉及原信号的读证据必须保留，防止 Whole 误删连接。无细节预算时禁止通过强制逐位展开修复。
- [x] 检查 [signal_connection_query.js](../../src/netlist/signal_connection_query.js) 的匹配和端点 proof，核实压缩接线、投影槽位与实际目标交集。旧 `compactAssignReference` 只可接收它能够证明的整根引用。切片或扩展使用有界段记录，不能伪装成完整引用。
- [x] [inspection_attributes.js](../../src/analysis/inspection_attributes.js) 按已折叠的精确位置建索引。构造前验证每个记录，把已知局部坏段限定在相关对象。与该段不相交的查询不受影响。全局预算耗尽、无法界定污染面时仍标部分结果。保留 [signal_interval_index.js](../../src/netlist/signal_interval_index.js) 的异宽校验，不得删除诊断以求通过。
- [x] 分别提交尺寸转换与属性隔离的可复核差异。若一项延后，另一项必须在上游不完整时能保守返回，界面必须如实呈现查询失败。

**通过条件**　B 两种写法都保留低 4 位，分支覆盖状态一致。4→8 unsigned、signed、1→8 比较的高位可追到实际填充。C 的 z 在两种模式都得到 B、Z，合法转换不再产生 `interval.record-invalid`。注入真实坏段仍有可定位诊断。相关测试从 [resolver](../../tests/unit/multibit_connection_resolver.test.js)、[序列集成](../../tests/unit/multibit_sequences_integration.test.js)、[属性求交](../../tests/unit/inspection_attributes.test.js)和[失败恢复](../../tests/unit/attribute_inspection_failure.test.js)扩展。

### S2　给主干、分支和接点补齐身份（大，依赖 S1）

**实施与复验**　[端点范围](../../src/domains/netlist/bus_terminal_ranges.js)依据结构化左值、折叠证据和实际引脚接线恢复声明。第一轮统一主干及端口写法，补充非零下标、升序、转义名与父层匿名拼接。第二轮发现仅按赋值 ID 判定折叠不足以排除缺段，改为检查有序位置和两端完整范围，并给匿名运算结果独立标记。表达式图版本升至 5，投影升至 15。498 项聚焦和布局测试通过，SVG / Canvas 的 Single / Compare 共享段命中通过。三阶段 449 个端点均可对应，8 条引用补齐，60 条拼接均未冒用单一名称，106 条原有 Join 范围和全部抽头顺序保持。

- [x] 统一 [expression_graph.js](../../src/netlist/expression_graph.js)、[signal_inspection.js](../../src/analysis/signal_inspection.js) 与总线投影的输出命名依据。根赋值目标必须能从结构映射验证。为无注释向量提供按需查询声明的接口，优先使用当前模块与参数环境已有数据。不得复制整份 AST、完整属性数组或长表达式到每条边。
- [x] [netlist_bus_projection.js](../../src/domains/netlist/netlist_bus_projection.js) 复用源端与接收端索引。覆盖普通 Split、全宽旁路、共享分支、Join、外来物理树 Join 和重复源位置。补齐可证范围及分段引用，保留 `syntheticNet`、原 `net`、`routingNet`、逻辑边对应表和接点选择 ID 的独立职责。只为命名增加的证据不改变路由组，不给合成边强填 `signalSpan`。
- [x] 按原端口和声明方向修改抽头、空位及别名标签的生成。复用 [Split 槽位逻辑](../../src/domains/netlist/netlist_split_slots.js)，让全图决定未使用与视图外的区别。Whole 已隐藏的缺驱动位仍留在完整逻辑图。同步核对 [moduleWorkspace](../../src/app/moduleWorkspace.js) 与 [netlist_feature](../../src/domains/netlist/netlist_feature.js) 的产品和直接调用路径。
- [x] 用结果来源和端点身份校验 [Scene](../../src/domains/netlist/netlist_scene.js) 共享线段、单成员段、回退几何的标签与可访问名称。完整物理树与旧几何的交叉画法保持原策略。确认在测量前确定影响几何的标签。

**通过条件**　A、D 的源干都显示 `sum[7:0]`。无关扇出、不同下游名字、语句和数组重排不会改变它。8 个真实引用端点逐个给出原名及正确范围。60 个拼接端点逐个保留实参次序和来源，不以统一命名率判定通过。仅在来源充分时给现有 106 个有范围 Join 升级主身份，反例不得误命名。重点覆盖 [投影](../../tests/unit/multibit_bus_projection.test.js)、[共享干线](../../tests/unit/multibit_shared_alias_carrier.test.js)、[Focused 投影](../../tests/unit/multibit_bus_focused_projection.test.js)与[表达式标签](../../tests/unit/multibit_expression_labels.test.js)。

### S3　统一 Inspector、属性与复制（中，依赖 S2）

**实施与复验**　首轮修复了查询失败后残留的公式、接点复制内部键和匿名拼接误认主名的问题。第二轮按图缓存邻接与名字索引，修复复选主干时额外扫描边数组，以及转义切片复制缺少分隔符的问题。新增[覆盖状态测试](../../tests/unit/bus_inspector_identity.test.js)、[索引复选测试](../../tests/unit/inspector_graph_index.test.js)和[属性展示测试](../../tests/unit/bus_attribute_presentation.test.js)。674 项聚焦测试、架构检查、24 个真实点击、主干连接、属性与表达式浏览器回归通过。64 组 A 预热后复选分支、Split 与 Join 均未遍历全图节点、边和别名。

- [x] 由 [graphInspector](../../src/analysis/graphInspector.js) 保留精确行、作用区间和端点证据。在 [接点映射](../../src/domains/netlist/netlist_bus_adapter_inspection.js) 与 [连接展示](../../src/domains/netlist/connection_inspection.js) 共享一次选区解析结果。逻辑来源与邻接端点分组，不把结果直接追加进原始 connections。
- [x] [netlist_object_inspection.js](../../src/app/netlist_object_inspection.js) 与 [inspector_controller.js](../../src/app/inspector_controller.js) 对齐线段、接点、单元入口。混合来源分别展示。仅在覆盖整段、无其他来源且方向已证实时允许一个表达式概括整段。即使只有一个表达式，若只覆盖 `y[7:4]` 也必须显示范围。
- [x] [objectDetailsPanel.js](../../src/ui/objectDetailsPanel.js) 消费独立的显示标题、复制值和对象身份。使用 [attributesPanel.js](../../src/ui/attributesPanel.js) 的分组、冲突、空状态及转义规则。保持每页最多 100 行、每组最多 20 链接。换文档、实例、侧别、选区或模式时清理旧状态，翻页和切换页签不重新调度计算。

**通过条件**　逐格核对报告 A 的七个位置和 D 的三个位置，主干与接点默认 Copy 不泄露内部生成键。单个表达式混常量、两个表达式分段、同位冲突、未驱动并存时均能定位各自范围。原 [主干测试](../../tests/unit/multibit_expression_trunk_inspection.test.js) 和 [接点浏览器测试](../../tests/e2e/inspector_segment_connections_e2e.mjs) 的显示端点数、表达式跳转、补位无算子和无 Route net 断言仍成立。

### S4　定位与跨视图兼容（中到大，依赖 S2、S3）

**实施与复验**　首轮修复从主干扩散到无关分支、旧选区复用和跨侧误选。第二轮收紧重叠驱动、路径成员和远程写入校验，补齐切换 Bits 时仅主干可见范围的失效处理。v14 Session 的端口尺寸和 Golden 接点坐标沿用，身份重新计算。旧 MUX 浏览器断言期待 `2 bit` 作标题，改为核对 `u3.B ← {w12[1], sig}`、位宽、表达式复制、精确物理选区及无路由权限，Single 和 Compare 均通过。1,062 项聚焦测试、架构检查、[切片导航浏览器测试](../../tests/e2e/bus_signal_navigation_e2e.mjs)、Show Path、旧档、SVG/Canvas 共享分支回归通过。[远程只读测试](../../tests/unit/bus_identity_remote.test.js)和两轮 Chromium/CLI 联测覆盖 13 个选区和 3 个过期拒绝场景，核对日志与 JSONL。

| 入口 | 工作项与通过条件 |
|---|---|
| 选择及反向定位 | [graph_object_refs](../../src/domains/netlist/graph_object_refs.js) 增加按已验证区间定位的独立查询。优先保留精确合成主干命中。仅当既有 netName 不能区分重复接线时，传递可验证的可选命中成员或槽位，限当前图、当前侧，切图即失效。Single/Compare、SVG/Canvas 共用解析 |
| 搜索与 Focused | 从源声明及所选区间解析，区分定位、可切 Focused、不可用。A 查 sum 应找到其已显示源干，查 `sum[3:0]` 能追到 `y[7:4]`，不得高亮 c 专属分支。高半未使用时不得误命中低半。保留已隐藏输出位的 Focused 行为。只把有证据的逻辑目标交给导航，禁止用接点或合成键直接建根 |
| 比较、层次与路径 | 核验模块变体、实例路径、文档版本、A/B 侧与实际范围。对侧不存在或范围不交时无虚假对应。父子层 pin 跳转用形式与实参位置。Show Path、重收敛、时序挂载继续依据全图逻辑事实。检查 [Show Path 别名回归](../../tests/unit/show_path_alias_coverage.test.js) 与[时序身份](../../tests/unit/multibit_timing_identity.test.js) |
| Route net、Debug、覆盖 | 已解析名称不会授予布线或编辑能力。保持[路由覆盖](../../tests/unit/net-routing.test.js)的精确网名要求、Debug 开关、手工标签及位置独立。Timing 只在确有匹配时呈现，不凭范围给主干造 SLACK |
| 远程只读查询 | 在 [remote_netlist_inspection.js](../../src/app/remote_netlist_inspection.js) 添加仅支持当前投影选区的只读解析入口。复用来源和有效期检查，拒绝旧引用、跨侧、错误作用域。已有 `name/id/label`、精确连接行及分页顺序不改，按需增加可选显示/来源字段。唯一逻辑目标可供只读 inspect 追踪。混合目标返回明确分段或歧义。不要放宽通用对象解析、写命令或 Provider 校验 |
| 缓存和存档 | 源图语义变化时同步更新实际依赖的版本键。Buses 投影版本基线为 14，拓扑、位序或几何身份变化须升级并检查 [Golden 导入](../../src/app/golden_controller.js)、[Session](../../src/app/sessionState.js)和自动图缓存。保留兼容的显式覆盖，失配项按现有规则跳过并报告。旧显示选区仅在新图身份仍成立时恢复，不把图索引、闭包、成员数组或推断结果写入 Session |

**通过条件**　从 A 复制后能在正确作用域找到同一信号与范围。回退、前进、换侧、切模式和旧档恢复均不会残留无效选区。比较 [导航回归](../../tests/unit/multibit_bus_navigation.test.js)、[远程投影选区](../../tests/unit/remote_projected_selection.test.js)、[旧档迁移](../../tests/e2e/multibit_golden_migration_e2e.mjs)。Provider 只有部分数据、层次总览和跨层路径无完整声明证据时保留各自的明确边界。

### S5　规模与交付复核（中，依赖 S1–S4）

**实施与复验**　首轮逐项检查主名、声明和旧版兼容条件，修正旧指南仍把所有主干称作 Display segment、将 v14 与更早端口尺寸一起重测的描述。第二轮将统计细化到每个分支位置与步长，补充反序性能对照、无头 Canvas 剪贴板、换侧键盘验证和排障索引。两轮据此核对源码、例外与回滚范围。候选运行时无新增修复。实测与交接方式见第 7 节。

- [x] 同一环境、同一 manifest 和 provider 对比基线及候选。先核对逻辑，再看显示映射，最后看几何和开销。对 8 个引用、60 个拼接、106 个既有范围 Join 单独列出匹配、变化与未解析原因。新版本边数可能变化，以稳定源端点和位置比对，禁止只比合计。
- [x] 完成第 4–6 节。保存失败命令、日志、版本、时间、输入哈希、指标及复验，分别注明模型、浏览器、正式门禁和未覆盖项。达到阶段条件后更新[架构](../ARCHITECTURE.md)、多位设计、界面规范、[排障入口](../DEBUGGING.md)及[用户指南](../guide/03-netlist-navigation-and-views.md)中实际发生变化的部分。
- [x] 若发生范围误选、跨侧污染、旧档错误套用或性能失控，按引入变化的阶段撤回相关消费者和缓存版本配套改动。保留已独立通过的位序与隔离修复。证据不足时回到可证明的端点、映射与明确的部分结果，仅名称相同不足以恢复选区。

## 4. 样例与验收矩阵

下面是按场景组织的验收断言。A–D 的输入见[调研第 2 节](../research/bus_signal_identity_and_attributes_2026_12.md)。每个样例先写独立的预期位置表，再比较全图与两种显示模式。Bits 逐位核对，Buses 按相同对应关系核对区间，不要求图元数相同。

| 组 | 最少覆盖 | 验收判据 |
|---|---|---|
| A　算子 → Split → Join | 低半、高半、交换两半、仅一个抽头、两个不同别名、再串一次拆合 | 源干仍对应完整 sum。原例 `y[7] ← sum[3]`，`y[4] ← sum[0]`，`y[3] ← c[3]`。`high_only` 仅在相交选区出现。低半 c 无加法驱动 |
| B　尺寸变化 | 两种左值、未定宽常量、比较、零扩展、符号扩展、支持的显式转换、x/z | 8→4 丢弃高半，32→8 取低八位。较宽的运算结果主干不能使用截断后目标名。补位与原始数据分列，符号重复保留次数和来源 |
| C　隔离 | 原例、显式切片、仅改一处宽度、注入一个坏段、反向重叠别名、属性同键异值 | 互不相关的 z 始终可查。按交集取注释，隐藏与显示 assign 分别核对，不越过真实单元。多个源对象的同名键保留各自归属 |
| D　共享与嵌套 | 全宽扇出、直连、嵌套算子、拼接左值、重复源、匿名中间结果 | 共享段与两专属段可区分。禁止借末级结果名给内层，禁止为 `{y,z}` 构造单一声明。重复源按目的位置分别可选 |
| 位序、语法和层次 | `[0:7]`、`[11:4]`、负下标、转义名、参数化父子端口、同名异实例、普通门与宏的输入输出 | 位号按各自声明换算。复制后解析回原作用域。显示和 SVG 安全转义，层次与实例属性不串用 |
| 覆盖状态 | 两独立半段、两个驱动相交、单个表达式混常量、标量汇入、悬空输出、旧图与未知端点 | `[7:4]` 与 `[5:2]` 重叠时只有 `[5:4]` 冲突，`[1:0]` 未驱动。未使用、视图外、缺驱动与未知各自可辨 |
| 操作链 | A、D 在 Single 和 Compare 双侧，Whole → Focused → 返回，切 Buses / Bits、切文档、切后端、导出、旧档重开，远程重试 | 标题、选区、复制、链接和落点对应同一范围。无歧义时可往返，失效引用不能指向新图。检查真正的鼠标命中和键盘操作 |

**负例也须通过**　可证样例错位、错名、无关属性泄漏、误授动作、源数据改写均为 0。无法证明的拼接允许没有主名，但必须能说明已有映射与未知范围。全图声明未知时不得按兄弟实例或另一侧补齐。

## 5. 故障、规模与确定性

- **日志归属**。遵守[工程规则第 7 节](../SKILLS_AND_RULES.md)。领域层保留有界诊断，应用操作边界按已有 operation/code 记录一次。沿用 `netlist.inspector.attributes / netlist.attributes-unavailable`、`netlist.inspector.bus-trunk / netlist.bus-trunk-mapping-unavailable`、`netlist.inspector.connection-summary / netlist.connection-summary-unavailable`、`inspector.copy / CLIPBOARD_WRITE_FAILED`。新增部分映射告警时另定义原因及影响范围，不以预期匿名、正常空集、取消或过期任务触发错误。
- **注入与恢复**。分别模拟坏区间、查询抛错、Worker 失败或迟到、复制拒绝和日志写入失败。校验 `details.error` 原异常、栈和 cause 跨 Worker 保留，附可用的文档、版本、作业、侧别、模块、实例、位段、Provider 和源码位置。确认部分结果保留、正常查询可恢复、旧侧消息不进入新侧。检查 Process Log 详情和 JSONL 的脱敏、截断、去重及级别，不写整图和源码。日志失败不遮蔽原异常。
- **成本约束**。按已有区间与接线段建索引，按命中区间查询，限制折叠链深度、访问量和返回行数。禁止逐点击全图扫描、两两比对、强制按总位宽展开或鼠标移动时查属性。用 65,536 / 65,537 位、`maximumMaterializedBits: 0`、大量重复及截断测试紧凑路径。可紧凑表示的整根引用保持 0 位展开。超预算保留已知段并明确未解析范围。
- **状态约束**。索引绑定不可变图与版本，切换图、配置或相关数组时失效。Worker 数据可结构化克隆。冻结输入并检查 IR、原图、Provider 结果不变。打乱语句、节点、边和端点记录顺序，保留拼接内部语义次序。比较规范化后的位表、主名、来源、复制值、连接和几何，不比较因源码移动而变化的行号。
- **性能对照**。建议同机同输入预热后各跑至少 5 轮，记录建图、投影、首次和重复选中、峰值 RSS、索引条目与展开位数。汇报各轮中位数及多次选中的 P95。保留样本量和离群原因。任何超预算或随位宽线性展开的紧凑路径先排查再放行。

## 6. 复验入口与交付

下列是实施与复验入口。新增单元回归已纳入常规套件。按[发布验收说明](../release_acceptance.md)配置三阶段 manifest 和浏览器环境，优先使用 Linux 隔离目录。文档调研的实际执行记录见[工作日志](../progress/work-log.md)。

```sh
# S0–S1
node --test tests/unit/multibit_connection_resolver.test.js tests/unit/multibit_sequences_integration.test.js tests/unit/inspection_attributes.test.js tests/unit/attribute_inspection_failure.test.js
# S2–S4
node --test tests/unit/multibit_bus_projection.test.js tests/unit/multibit_bus_adapter_inspection.test.js tests/unit/multibit_expression_trunk_inspection.test.js tests/unit/multibit_bus_navigation.test.js tests/unit/multibit_shared_alias_carrier.test.js tests/unit/multibit_bus_focused_projection.test.js
node tests/e2e/inspector_segment_connections_e2e.mjs
node tests/e2e/inspector_attributes_e2e.mjs
node tests/e2e/multibit_carrier_identity_e2e.mjs
npm run test:expression-labels-browser
npm run test:bus-identity-browser
npm run test:multibit-browser
npm run test:show-path-browser
# 相关改动合入前及 S5
node --test tests/unit/layout-determinism.test.js tests/unit/layout-fixtures.test.js
npm run test:architecture
npm run test:docs
npm run test:brief
npm run benchmark
npm run test:mapped-cases
```

`npm run test:brief` 与 `npm test` 使用同一单测套件。涉及网表、推断、图、布局或渲染的适用变更必须跑完整 mapped 门禁。使用默认 `DEFAULT_LAYOUT_PROVIDER_ID` 并报告实际 provider，保留显式覆盖。要求 full graph、47/47 严格 mapped 和 47 个设计 × proc/coarse/mapped × Buses/Bits 的 282/282，每配置原限 45,000 ms、零硬违规、零回退。缺数据视为失败。另跑调研脚本与新增算术 assign 样例，分别报告。

交付时执行 `npm run test:release` 并检查便携验收报告的同一完整矩阵。发布输入变化时在 Windows 执行 `npm run release:windows`，核对自包含离线包和 ELK 许可证。将实测、未覆盖项、回滚方式和批准后的契约变化补入交付记录。

## 7. 集成复核记录

2026-12-15 在 `mfs-remote` 以 `82bd98a4` 为基线，候选运行时代码为 `973b0cb7` 的 `src` 树 `b0b2a403f8efe312f7ec7454035ff966ca3e3573`。使用 Node 24.16.0、Chrome 146.0.7680.164、Yosys 0.53。服务器项目内的 `bus_inspection_20261215_xjbE7a8h` 保留独立副本与证据。后文路径相对该目录。测试数据为已登记的三阶段 manifest，SHA-256 为 `0b80059254ccd2db2aa21e49e57eb3c4d16cbebe952bcbf345e4f79ed3ba2e86`。

### 7.1 逻辑、端点和显示

按[调研复跑脚本](../research/bus_signal_identity_and_attributes_2026_12.md)核对 141 份输入和 Liberty 哈希。该语料没有表达式节点，算术、截断和声明注释由[独立六输入浏览器测试](../../tests/e2e/bus_signal_identity_e2e.mjs)覆盖。Whole、Buses、隐藏赋值别名、关闭 fanout hub，以设计、阶段、接点种类、宿主、实际引脚和宽度配对，不依赖数组序号。

| 基线端点 | 对应数 | 结果 |
|---|---:|---|
| 缺主名的整根引用 Split | 8/8 | 全部恢复实际声明及范围，缺范围 Split 降至 0 |
| 其余 Split | 275/275 | 已有主名及抽头顺序均保留 |
| 有范围 Join | 106/106 | 端点和原声明区间一致 |
| 匿名拼接 Join | 60/60 | 30 份输入保留多来源表达式，未冒用任一分量名 |

双向核对 449 个唯一端点。分支另按接线位置、步长、宽度、网名和接点引脚排序。基线和候选的规范记录逐字节相同，SHA-256 为 `8dd9b7443fb33356feec3de7cdc8e785f74ff8e9705e8579a6888dbe6a0599f5`。见 `refactor/dc_runs/identity_audit.mjs`、`audit_check.mjs`、`s0_positions.mjs`、`s5_positions.mjs` 与对应 JSONL。几何另用布局确定性、夹具不变量和完整门禁检查。

SVG 下六个输入实际点击 24 个位置，另验复制后搜索、Focused 历史、Compare 双侧、模式切换和转义名。Canvas 下用导出 SVG 标定点击坐标，读浏览器剪贴板。A 的低四位只带出两根主干与 `y[7:4]`，D 的共享段复制 `sum[7:0]`，两条专属段各保留一个负载。Compare 交换两侧后，鼠标选择和方向键、Enter 搜索及复制均保持各自作用域。使用 Chrome 无头模式全细节 Canvas，核对 8 份 SVG 导出的选区与结构，90 条 Process Log 无告警或错误，未作逐像素比对。在 `s4_navigation/focused2/dc_runs/s5_staged` 依次运行 `node dc_runs/canvas_s5.mjs`、`node dc_runs/canvas_s5_keys.mjs`。远程命令按[用户指南](../guide/08-remote-workbench-and-eda.md)示例重复两轮，每轮 20 条命令。日志与导出记录见 `s4_remote/dc_runs/`。

### 7.2 选中开销

在 `s5_perf` 运行 `node bench.mjs run base final`，另交换版本次序复测。每个版本、场景用独立进程各 5 轮，每轮预热一次及 6 次选择，计时阶段复选 36 次。下表从基线指向候选，建图、投影、首次、复选中位数和进程峰值 RSS 取各轮中位数。P95 汇总每版每场景 180 次复选。时间单位为 ms，RSS 为 MiB，含预热。使用默认 `native-layered` 配置，计时不含布局、DOM 和浏览器绘制。

| 输入 | 建图 | 投影 | 首次 | 复选中位 | 复选 P95 | 峰值 RSS |
|---|---:|---:|---:|---:|---:|---:|
| 8 组 A | 5.98 → 6.44 | 2.12 → 2.83 | 2.57 → 2.67 | 1.07 → 0.81 | 2.55 → 2.43 | 84.9 → 85.0 |
| 64 组 A | 44.73 → 50.94 | 19.93 → 20.10 | 17.56 → 12.04 | 3.49 → 0.82 | 6.68 → 1.82 | 165.7 → 130.0 |
| 256 组 A，超预算 | 134.18 → 139.55 | 72.04 → 72.30 | 12.82 → 16.97 | 0.60 → 0.25 | 0.82 → 0.51 | 201.6 → 201.4 |
| 64 组 A，零预算 | 27.59 → 27.54 | 4.13 → 5.13 | 4.28 → 7.71 | 0.46 → 0.30 | 0.68 → 0.50 | 100.5 → 98.4 |
| 65,536 位整根 | 0.55 → 0.62 | 0.17 → 0.18 | 0.60 → 0.59 | 0.15 → 0.13 | 0.30 → 0.28 | 70.9 → 71.2 |
| 65,537 位整根 | 0.58 → 0.63 | 0.18 → 0.18 | 0.61 → 0.60 | 0.15 → 0.13 | 0.30 → 0.28 | 71.3 → 70.8 |
| 65,537 位截至 4 位 | 0.56 → 1.09 | 0.26 → 0.23 | 0.54 → 0.55 | 0.12 → 0.14 | 0.28 → 0.28 | 70.5 → 71.4 |
| 65,537 次重复 | 0.95 → 1.03 | 0.10 → 0.11 | 0.72 → 0.84 | 0.17 → 0.20 | 0.36 → 0.39 | 71.4 → 71.5 |

64 组 A 有 448 条驱动、640 条负载与 192 条区间别名，材料化 3,328 位。256 组两版均为 4,056 位，未超过 4,096 位预算。反序复测 256 组首次选中仍从 13.52 升至 17.01 ms，主要成本为首次创建区间索引。64 组首次结果受垃圾回收影响。全部 8 个场景在候选上复选时均未再遍历节点、边和折叠别名数组。超宽整根、截断与重复在零预算下均未按位展开。复杂重复与零预算多组算例仍有明确的部分结果，不能据此推断每个物理抽头都已画出。

主测与反序原始记录分别保存在 `s5_perf/run_2026-12-15T10-12-56.475Z_base_final` 与 `s5_perf/run_2026-12-15T10-14-01.470Z_final_base` 的 `summary.json`、配置和分轮记录中。共享主机负载及垃圾回收会影响绝对时间。

### 7.3 门禁与交付

第二轮检查发现排障表仍引用已改名的 `workerReplyChunks`，导致新旧检出都在读取整张表时返回 `context.stale-map`。改为实际导出的 `workerMessageChunks`，以 `node tools/context_query.mjs --symbol resolveBusSignalIdentity` 复查专题映射，相关 28 项测试通过。文档检查覆盖 2,638 条相对链接，无缺失。

- `npm run test:brief` 共 4,514 项，4,513 通过，Linux 跳过 1 项 Darwin 专用的 Apple lsof 实测。架构检查 651 模块、1,919 条依赖，解析失败、越界与环均为 0。布局确定性和夹具不变量 5/5。所列浏览器套件均通过。日志见 `refactor/dc_runs/s5_unit.log`、`s5_determinism.log`、`s4_browser.log`、`s4_full_browser.log`。
- `npm run test:mapped-cases` 使用默认 AnchorLayered（`native-layered`）、全图、每项 45,000 ms。严格 mapped 47/47，硬违规 0，最大布局用时 9,041 ms。完整三阶段 282/282，每阶段 94，每个模式 141，无回退或硬违规。`npm run benchmark` 的 1,024、4,096、8,192 个单元均布通，违规 0，流水线分别为 341.8、1,585.5、4,906.3 ms。见 `refactor/dc_runs/s5_mapped/dc_runs/` 的 `mapped.log` 和 `benchmark.log`。
- 失败与复验保留原始记录。复选测试发现显示图额外读取 11 次，改用精确边索引后通过。v14 兼容测试初稿假定无跳过时字段为 0，按既有可选字段约定校正，仍逐个核对真实坐标。旧 MUX 浏览器测试的标题超时与修复后复跑分别见 `s4_multibit.log` 和 `s4_full_browser.log`。以每次实际读取的断言验证修复，未延长超时。
- 正式验收在 S5 提交后用 `acceptance` 的干净 Git 检出执行 `npm run test:release`。结论以该提交生成的 `dc_runs/release_acceptance/release-*/report.json` 为准。Windows 使用这个报告和独立包后缀构建同一提交，保留原发行包。若出现范围串用、错误继承或复选全图扫描，优先回退对应消费者及缓存版本，保留独立通过的赋值位序和故障隔离。商业 DC 未参与自动验收。
