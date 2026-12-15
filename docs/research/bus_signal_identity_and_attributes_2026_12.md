# 总线信号身份与属性继承调研

2026-12-15 · 基线 `82bd98a490bd5db51920e8a1a76ee23de0379324` · [重构计划](../plans/bus_signal_identity_and_attributes_refactor_2026_12.md) · [多位连接契约](../design/multibit_netlist_design.md)

## 1. 结论与优先级

在 Buses 隐藏别名时，选中加法器查看 Pin signals 的 Y 行，再点击输出主干、Split、通向 Join 的分支，可能依次读到 `sum[7:0]`、`8 bit`、`n0` 和 `y[7:4]`。只有最后一个变化能由接线直接解释。要回答“这根线在哪里声明、哪些位由谁驱动”，需要同时知道**选中了哪段线、它对应哪些有序位、每个字段属于哪个对象**。

| 顺序 | 基线发现 | 影响 |
|---|---|---|
| P0 位序 | 隐式 8→4 截断时，逻辑区间取低半，Split 把高半接给目标。扩展时有单根宽线隐去补位的情况 | 据图追踪可能选错位，先修端点与区间的分歧 |
| P0 属性隔离 | 一条 8→4 的折叠别名能使同模块另一条 8→8 连接的注释也不可用 | 排查与错误接线毫无关系的网也会受影响 |
| P1 身份 | 算子、子模块、共享干线、Split 和 Join 使用不同的命名与反查路径 | 具名信号退成宽度或内部 ID，复制值不能用于常规查找 |
| P1 来源 | 一条线只有一个表达式驱动也可能只有部分位来自它。接点的一个显示源可以代表多个真实驱动 | 连接、注释和运算说明必须标明适用位段，单列冲突、补位和缺驱动 |
| P2 一致性 | 选择、搜索、远程 inspect 和视图恢复各有准入条件 | 给 Inspector 补一个名字仍不能保证能定位、复制或还原该信号 |

本文的“继承”指**在选中位置展示已证实的声明和驱动来源**。线网拥有自己的声明与注释。位宽、表达式、实例、形式引脚和连接转换各有归属。显示线不取得驱动单元的实例属性、库属性或计时值。下面分别标明浏览器实测、模型实测、源码核对和待验证项。

## 2. 从加法器到输出端口

### A　具名结果经过 Split 和 Join

```verilog
module t(input [7:0] a,b,input [3:0] c,output [7:0] y);
// net: sum, type = attr, bus_tag = real_sum
// net: sum[7:4], type = attr, hi_tag = high_only
// net: y, type = attr, out_tag = real_y
wire [7:0] sum;
assign sum=a+b;
assign y={sum[3:0],c};
endmodule
```

用本地 Verilog 导入，Whole、Buses、隐藏 assign 别名、无覆盖。逻辑图有三条位置映射。8 位表达式结果完整写入 `sum`，`sum[3:0]` 接到 `y[7:4]`，`c[3:0]` 接到 `y[3:0]`。例如 `y[7]` 取 `sum[3]`，不应显示 `sum[7:4]` 的注释。

```text
                                    ┌─ sum[7:4]   未使用
ADD.Y ── sum[7:0] ──► Split ────────┤
                                    └─ sum[3:0] ──► [7:4] ┐
                                                          Join ── y[7:0] ──► y
                                       c[3:0] ────► [3:0] ┘
```

串联时最容易误读的是两端主干。沿 Split 往下看，只能从分支看到 `y[7:4]`，无法还原完整的 `sum`。从 Join 往上看，能发现一个加法器，却不能据此断定整个 `y` 都来自加法器。中间这条 4 位线把两者联系起来，须同时保留它在源端和目标端的位号。

| 点击位置 | 基线观察 | 可直接核查的正确行为 |
|---|---|---|
| 加法器 | 模型的 Pin signals 已给出 `Y = sum[7:0]` | 表达式 `a + b`、求值 8 位、赋值目标和位置可查 |
| 加法器 → Split | 浏览器标题 `8 bit`，Kind 为 `Display segment`，Signal 为 `n0`，提示未查询源码属性 | 能显示 `sum[7:0]`、声明根和高半段两条注释、驱动表达式及使用范围 |
| Split 本体 | `Bus Split`，公共端信号 `n0`，低四位抽头去往 `y[7:4]`，高四位标为未使用 | 保留接点种类，公共端链接到 `sum[7:0]`。未使用只说明没有负载 |
| Split → Join | `y[7:4]`，4 位，表达式 8 位，含 `real_sum` 和 `real_y`，不含 `high_only` | 保留这个正确的筛选结果，直示 `sum[3:0] → y[7:4]`，明确 8 位是运算宽度 |
| c → Join | `y[3:0]`，有 `real_y`，无加法表达式 | 标明输入 `c[3:0]`，这半段不属于加法器 |
| Join 本体 | `Bus Join`，输入信号按目标位命名，邻端另有 Split、c | 两行分别显示源和目标区间，仍能定位相邻接点和引脚 |
| Join → y | 标题和 Signal 已是 `y[7:0]`，Kind 仍为 `Display segment`，1 个显示源、1 个显示接收端、1 个表达式。Connections 中表达式行限定了 `y[7:4]`，Attributes 概览给出 `a + b` | 把适用范围带到摘要及属性中。保留 `y` 本体，按范围列出高半来源与低半输入 |

实测点击 Copy 捕获传给 `navigator.clipboard.writeText` 的字符串。两条主干分别是 `bus-split:…:trunk` 和 `bus-join:…:trunk`，接点复制的是显示节点 ID，专属分支复制 `y[7:4]`。这是浏览器写入参数检查，没有读写用户的系统剪贴板。

直接查询 `sum[7:0]` 能取回 `a + b`、目标和源码行列、`real_sum`、`high_only`。已折叠别名还带来来自 `y` 的 `real_y`，应注明与 `sum[3:0]` 相交。这个对照证明本例有足够的源数据。仅将标题改成 `sum` 无法恢复它们。

### B　同一赋值的两种写法

```verilog
module t(input [7:0] a,b,output [3:0] y);
  assign y=a+b;
endmodule
```

在两个独立文档中，第二份仅把左侧改成 `y[3:0]`。浏览器中检查 Split 的 Pin mapping 和输出分支。两份的表达式均报告 8 位求值、4 位连接、截断。

| 写法 | 逻辑区间 | Buses 源位置，从左起 | Split 显示 | 分支 Coverage |
|---|---|---:|---|---|
| `assign y=a+b` | 结果 `[3:0]` | 0 | `[7:4] → y[3:0]` | partial |
| `assign y[3:0]=a+b` | 结果 `[3:0]` | 4 | `[3:0] → y[3:0]` | complete |

额外的独立对照用 Yosys 0.53 执行。下面的两个端口同为 `0101`，高四位 `1010` 已丢弃。这个对照只校验语言语义，不测图布局。[IEEE 1364-2005 §5.4–5.6](https://www.academia.edu/34038599/IEEE_Std_1364_2005_IEEE_Standard_for_Verilog_Hardware_Description_Language_IEEE_Computer_Society) 说明了求值宽度、扩展和赋值截断。

```sh
printf '%s\n' 'module t(input [7:0] a,b,output [3:0] y,output [3:0] other,output [7:0] n); assign y=a+b; assign other[3:0]=a+b; assign n=a+1; endmodule' > width_check.v
yosys -Q -p 'read_verilog width_check.v; hierarchy -top t; proc; eval -set a 160 -set b 5 -show y -show other -show n'
```

模型层还有三个对照。

- `a` 和 `y` 均为 8 位，`assign y=a+1`。未定宽常量使该例求值宽度为 32。Split 标成 `[31:24]`，逻辑区间为 `[7:0]`。32 位主干不能叫 `y[7:0]`。
- 4 位 `a` 接 8 位 `y`，`assign y=a`。逻辑事实有低四位映射和高四位补零，Buses 只有一条 8 位边。若 `a` 为 signed，高四位来自符号位重复。不要把 signed 裸引用替换为 part-select 来做等价对照。
- `assign y=(a==b)` 接 8 位目标。比较结果仅 1 位，高 7 位为零。应能检查补位段且不向其附加比较驱动。已有[连接浏览器测试](../../tests/e2e/inspector_segment_connections_e2e.mjs)含额外抽头，需另测无抽头的紧凑路径。

### C　无关信号的属性失败

```verilog
module t(input [7:0] a,b,output [3:0] y,output [7:0] z);
// net: y, type = attr, tag = Y
// net: b, type = attr, tag = B
// net: z, type = attr, tag = Z
assign y=a;
assign z=b;
endmodule
```

浏览器中 `z` 仍为 8 位、Coverage complete，但 `z` 和 `y[3:0]` 都显示 `Attributes unavailable.`。模型调用 `inspectNetAttributes` 得到 `ATTRIBUTE_ALIAS_INCOMPLETE`，内含 `interval.record-invalid`。切 Bits 后 `z` 得到 B、Z，`y[3:0]` 得到 Y。只改第一条为 `assign y=a[3:0]` 也能恢复 `z`。这与 A 中“未查询”有不同成因，必须分别验收。

### D　全宽扇出

```verilog
module t(input [7:0] a,b,output [7:0] y,z);
  wire [7:0] sum;
  assign sum=a+b;
  assign y=sum;
  assign z=sum;
endmodule
```

浏览器中共享段的标题和 Copy 暴露 `@expression/net/…/root[7:0]`，两条专属分支分别为 `y` 和 `z`。共享段已是 Kind net，能取到表达式。单改 `Display segment` 无法覆盖此例。仓库的 [02_arith_expr.v](../../tests/fixtures/multibit/02_arith_expr.v) 还含具名结果同时驱动输出和 MUX 的场景。

## 3. 相邻情形和反例

下表前八行在模型或 Inspector 查询中核过。后两行用于划定还需验证的边界。

| 情形 | 观察或限制 | 应保留的区别 |
|---|---|---|
| 全宽直连与部分消费 | `sum=a+b; y=sum` 能查到表达式及注释。改成只取低半或高低半去往不同别名，Split 主干都可退成 `8 bit`。减、乘、移位、异或、三元选择同样复现 | 单一目标由源端证据决定，不受可见负载数量控制 |
| 升序与重排 | `wire [0:7] sum` 只用 `sum[4:7]` 时，临时结果下标为 `[3:0]`，源序位 4 正确。交换高低半仍会产生宽度标题 | 序位、算子引脚下标、声明下标、目的下标分列。改名时一并转换位号 |
| 嵌套与拼接左值 | `sum=(a+b)^b` 的内层可有独立短名。`assign {y,z}=a+b` 的 `directAssignment` 也为真，target 是拼接文本 | 等宽根表达式不保证存在一个目标声明。前者仅最外层可命名为 sum，后者分别映射高低半 |
| 多源与补位 | `assign y={a+b,4'b0}` 只含一个算子。两半独立赋值可以有两个算子，未必冲突 | 分段展示表达式、常量和直接输入。表达式数、真实驱动数、显示端点数各自统计 |
| 重叠与空洞 | 4 位 a、b 分别执行 `y[7:4]=a+b`、`y[5:2]=a-b`。逻辑区间查询有两驱动、`[5:4]` 冲突、`[1:0]` 未驱动，合成主干摘要未给出这些信息 | 目标声明确定与覆盖完整是两个问题，按实际可见区间标注，保留端口声明覆盖 |
| 位置重叠的别名 | `y=sum[3:0]`、`z=sum[5:2]`。隐藏别名时 y 可查到来自 z 的注释，交点为 `y[3:2] ↔ z[1:0]`。显式显示别名时 y 仅有自身 | 保留真实折叠等价位置及注释原目标，不把别名的值改写到本体 |
| 层次输出 | [单根 w](../../tests/fixtures/multibit/partial_output_via_wire.v) 的上游是 16 位，主干仍显示 `16 bit`，Signal 只剩 w。换成[拼接实参](../../tests/fixtures/multibit/partial_output_concat.v) 则确实没有单根父层网 | 父网、父实例、被引用模块、子网、子端口五种注释独立。子模块内部表达式通过进入实例查看 |
| 匿名拼接接收端 | `child u(.A({sum[3:0],c}),.Y(y))` 使两个主干都显示 `8 bit`。Join 的 Signal 仍能读到连接文本 | 上游可恢复 sum，下游保留 `u.A ← {sum[3:0],c}`。不可把 A 或 sum 当成整条父网 |
| 重复、重叠抽头和标量汇入 | [04_concat_replicate.v](../../tests/fixtures/multibit/04_concat_replicate.v) 含三次重复。不同物理树汇入同一标量端点也会产生 Join | 位置映射不得按来源名字去重。多驱动同一位不能按拼接累加宽度。需验证共享 pin 下每个目标 |
| 大图、层次与边界 | Focused 以 y 为根时也可复现缺名。超预算、路径视图、Provider 局部图和旧存档的完整组合未跑 | 区分未使用、视图外、未驱动、未解析。保留不确定性和现有动作限制，不跨作用域借数据 |

## 4. 真实语料的覆盖与盲区

在 [三阶段资产池](../release_acceptance.md) 的 47 个设计上，每设计 proc / coarse / mapped 各一份，顶层 `tc`。每份验证输入 Verilog 哈希，mapped 另核对 Liberty。沿用阶段识别配置、Whole、Buses、隐藏别名、关闭 fanout hub，执行到最终接点投影，未调用布局、渲染或逐根点选。分母为 **busWidth > 1 且带 busAdapterNodeId 的主干边**。只把 `syntheticNet && !logicalSignalRange` 计作“缺范围”，普通已有信号的 Split 不计入缺失。

| 阶段 | 输入 | Split 总数 | 其中缺范围 | Join 总数 | 其中缺范围 | 至少一处缺范围的输入 |
|---|---:|---:|---:|---:|---:|---:|
| proc | 47 | 18 | 3 | 65 | 42 | 17 |
| coarse | 47 | 20 | 5 | 41 | 18 | 14 |
| mapped | 47 | 245 | 0 | 60 | 0 | 0 |
| 合计 | 141 | 283 | 8 | 166 | 60 | 31 |

- 8 条 Split 均连接无显式选位的引用。逐条复核，声明宽度、主干宽度与单条驱动记录的覆盖宽度相符，驱动对象与接点所属单元一致。proc 是 `dp_017` 和 `dp_020` 的 3 条加法器 Y。coarse 是 `dp_007、dp_008、dp_017、dp_018、dp_019` 的 5 条 CO。可用于检验完整源端恢复。
- 60 条 Join 的实际引脚连接均是 concat。它们是核对拼接映射的样本，缺少单一范围本身不足以判错。剩余 106 条有范围的 Join 仍走显示段摘要，应检查标题、复制与位段说明。不要把“缺范围计数归零”设为目标。
- 本次 141 个显示图中 `operatorInfo.origin === "expression"` 的节点合计为 0。显式综合单元与用户举例的算术 assign 走不同路径。即使正式回归全绿，也需专门保留 A–D。此处 31 是阶段输入数，非去重设计数，更非缺陷率。
- 调查只覆盖所列投影条件，不代替 47 个 mapped 严格用例、282 个 Bus/Bits 组合或任何性能数据。复跑代码与环境见第 7 节。

## 5. 信息在哪里发生分歧

### 5.1 声明和表达式

[注释语法](../../src/parser/netlistAttributes.js) 和 [Verilog 解析](../../src/parser/verilogParser.js) 支持项目定义的 module、instance、port、net 及其别名形式的行注释。已解析的目标范围、原值、类别和行号可用。`// assign:` 和通用 `(* keep=… *)` 没有作为本套注释进入查询。扩展注释语法应另评估，无法通过显示重构找回从未记录的内容。

[graph.js](../../src/netlist/graph.js) 的 `collectDeclarationAttributes` 仅为带注释的 net 建 `attributeDeclarations`，保留名称与范围。`signalRanges` 也只给多位范围信息。两者都不是完整的 signed、位置和声明目录。[表达式构造](../../src/netlist/expression_graph.js) 在根运算、结果未改变且求值宽度等于连接宽度时记录 `directAssignment`。[引脚检查](../../src/analysis/signal_inspection.js) 据此呈现目标名，[接点检查](../../src/domains/netlist/netlist_bus_adapter_inspection.js) 则可能从终端引脚读到生成名。不能用 `source.target` 字符串反推声明，也不能拿表达式的 signed 代替目标声明的 signed。

### 5.2 同一赋值有两条不同的端点路径

1. [连接序列](../../src/netlist/connection_sequences.js) 的 `mapSignalAssignment` 先按左值宽度转换，再按位置切段。[逻辑连接记录](../../src/netlist/graph_signal_connections.js) 经 `getAssignSequence` 将等宽对应写入 `aliases`，常量、重复等写入 `wiring`。普通区间别名只有 id/lhs/rhs，不能假设总有可直接展示的赋值 span。
2. [建图入口](../../src/netlist/graph.js) 的 `assignLanes` 走 [getAssignEndpoints](../../src/netlist/connection_resolver.js)。B 中两边都是整向量，均不要求细化时，初始化循环跳过 `presentationSequence` 转换。物理投影两侧各只有一个端点，数量相等仍可能分别宽 4 和宽 8。显式写 `y[3:0]` 则触发细节路径。
3. [别名归一化](../../src/analysis/aliasNormalizer.js) 改写可见驱动端点。随后 [总线投影](../../src/domains/netlist/netlist_bus_projection.js) 从源端槽位获得 `sourceSequencePosition`，B 的整段从 0 开始，`splitRangeLabeler` 因而显示高半。修正最终字符串会留下未使用抽头、选中范围、属性查询之间的矛盾。
4. [属性查询](../../src/analysis/inspection_attributes.js) 的 `foldedCoverage` 用 `graph.aliases` 的两侧名称重新解析区间，为整组折叠对建立正反索引。C 中出现 4 ↔ 8 的无效端点。[区间索引](../../src/netlist/signal_interval_index.js) 拒绝异宽记录，并将建表诊断带入每次查询。任何 partial 都可能使属性路径抛出 `ATTRIBUTE_ALIAS_INCOMPLETE`。需修正上游证据并限定受影响集合，保留共享索引拒绝非法记录的规则。

### 5.3 从显示主干到 Inspector

- [工作区](../../src/app/moduleWorkspace.js) 执行 [queryNetlistView](../../src/domains/netlist/netlist_view_query.js)，Buses 再走 `projectNetlistBuses`，两种模式都可能经过 `projectForeignTerminalJoins`。后者隔开汇入同一终端的不同物理树。仅调用 [DomainFeature](../../src/domains/netlist/netlist_feature.js) 的投影不足以覆盖这一步。
- `addTerminalAdapters` 中，Split 优先使用已提供的 carrier，再由 `splitTrunkSpan` 尝试从分支推回同一来源、连续且完整的整段。并非所有 Split 都是合成网。只取一部分、重排或通向不同目标名时容易失证。已有 `createOutputSpanReader` 能读部分源端事实，单独使用它仍可能只得到表达式临时网。
- 普通 Join 主干总是合成网。`joinTrunkSpan` 能从分支拼出同一信号上的连续区间并覆盖主干宽度时会附上 `logicalSignalRange`，仅凭这一步还不能确认接收端声明。混合引脚实参往往没有此字段。外来物理树的 Join 还可能是位模式下的标量接点。
- [选线入口](../../src/app/netlist_object_inspection.js) 的 `inspectNetlistAdapterTrunk` 先按显示图取得两端，只有具备该范围才回到全图读取注释、连接和推断。[摘要投影](../../src/domains/netlist/connection_inspection.js) 仍统一给出 `Display segment`。[graphInspector.js](../../src/analysis/graphInspector.js) 按不同表达式节点数选单个公式或多来源摘要。该数不能证明公式覆盖整段。单击接点本体则由 [inspector_controller.js](../../src/app/inspector_controller.js) 优先走接点映射，需与点击主干分别测试。
- [属性面板](../../src/ui/attributesPanel.js) 区分未查、已查为空、不可用和不适用。它在 A 和 C 中的不同提示有依据。保留这些状态，增加按来源显示的部分结果，避免把失败当成空值。

### 5.4 选中之后的行为

| 边界 | 证据及限制 |
|---|---|
| 命中、高亮与复制 | [Scene](../../src/domains/netlist/netlist_scene.js) 区分共享段 `sourceBusNet` 和单分支 `member.net`。[Single](../../src/app/canvas_controller.js) 与 [Compare](../../src/app/compare_canvas_controller.js) 的线网点击主要传 netName。相同名字多次出现时要复核是否仍能还原命中成员。[详情头部](../../src/ui/objectDetailsPanel.js) 和 [复制处理](../../src/ui/inspector_tabs_controller.js) 目前复用选区 canonicalName，导致 A、D 的写入值 |
| 查找 | A 的模型探针用 [findGraphNetEdges](../../src/domains/netlist/graph_object_refs.js) 查 `sum`、`sum[3:0]`，在折叠后的 fullGraph 和显示图均为 0。两种模式下 [resolveSearchTargetAction](../../src/app/searchLocatePolicy.js) 对上述 net 目标均为 `unavailable`，`y[7:4]` 为 `locate`。这是定位策略实测，未遍历所有搜索界面入口 |
| 远程 | A 中以当前主干或接点 ID 调 [readRemoteInspection](../../src/app/remote_netlist_inspection.js) 的 `inspect copy`，4 个目标都返回 `OBJECT_NOT_FOUND`，分支 `net:y[7:4]` 返回 `y[7:4]`。普通对象由 [resolveNetlistObject](../../src/app/remote_object_queries.js) 在 fullGraph 解析。本次只调用读取函数，未跑完整远程协议 |
| 导航和分析 | 源码核对。合成主干本身不直接成为 Focused 根，不开放 Route net，Timing 仍按逻辑驱动挂载。Show Path 先查全图再映射显示边。[已有导航回归](../../tests/unit/multibit_bus_navigation.test.js)和[部分输出修复](../plans/partial_output_and_join_routing_2026_12.md)应保留。跨层、Compare、缓存及 Session/Golden 的全组合列入后续验收，不将风险写成已复现缺陷 |

## 6. DC / Design Vision 可借鉴什么

| 资料 | 手册或示例可以支持的结论 | 本项目的取舍 |
|---|---|---|
| [Design Vision V-2023.12，p.58、90](https://www.scribd.com/document/990541226/Design-Vision-User-Guide#page=90) 与 [Q-2019.12，Examining Synthetic Operators](https://studylib.net/doc/25426715/design-vision-user-guide) | 原理图分别处理 cell、port、pin、net、bus、bus ripper。GTECH 中的推断算子按功能及引脚绘制。映射后和显式 DesignWare 实例的规则不同 | 区分算子、具名信号与接线图元。Split、Join 是本项目的表示，不假定与 DC 图元一一对应 |
| [Synthesis Tool Commands P-2019.03-SP2，create_bus，pp.358–359](https://studylib.net/doc/28528757/0001-synthesis-tool-commands-2019) | 端口或网可以组成有成员、位序和边界的总线。该版本手册描述 Design Vision 根据总线端口或引脚推断总线连接 | 终端证据与成员位映射都要保留。仅凭分支标签或宽度推不出源声明 |
| [Design Vision V-2023.12，pp.100–104](https://www.scribd.com/document/990541226/Design-Vision-User-Guide#page=100) | 可从选中总线选择其各位 net，也可从选中位反选总线。选择列表展示对象类型和名称，Properties 跟随选中对象 | 将主干、成员位、端点的双向定位作为验收条件。属性标原对象，界面可提供关联查询 |
| [TU Delft，Digital Design Flow，§3.3，PDF 第 36 页](https://profile.iiita.ac.in/bibhas.ghoshal/COA_2021/tutorials/VLSI_design_flow_with_example.pdf#page=36) | 举例展示 elaborate 后、技术映射前的通用电路图 | 原理图里的算子可用于解释运算，无需将它视为某个已映射库单元 |
| [Yosys 0.53 write_json](https://yosyshq.readthedocs.io/projects/yosys/en/v0.53/cmd/write_json.html) 和[已有 Netlistsvg 调研](netlistsvg_bus_operator_reference.md) | 位连接、声明范围方向、netnames 和 cell 属性各有字段 | 可用外部位连接交叉检查，需先统一序位。不得用显示标签作位连接真值 |

本轮未运行商业版 DC GUI。Synopsys 材料为公开托管的指定版本手册。没有证据表明 DC 会把单元全部属性复制给输出网、保留所有综合前名称，或采用本文建议的 Kind 和区间标题。若有实机，应在同一设计 elaborate 后与 map 后分别记录选中对象类别、对象名、总线成员、引脚、属性归属与 RTL 交叉定位，注明版本及优化掉的对象。

## 7. 复核方法、证据与局限

基线运行在 `mfs-remote`，Linux x86_64，Node 24.16.0，Chrome 146.0.7680.164，Yosys 0.53（53c22ab7c）。隔离目录为 `/home/wzh/my_code/netlistGraphBuilder/bus_inspection_20261215_xjbE7a8h/study_82bd98a4`。其中 `baseline.log` 记录 `npm run test:brief` 的 4,441 通过、0 失败、1 跳过。旧测试通过不能反证上述复现。

1. **浏览器**。分别打开 A、B 两种写法、C、D 五个独立页面。复用 [runInspectorCases](../../tests/e2e/inspector_test_helpers.mjs) 的 SVG、1440 × 900 环境。导入后等待该例特有的 Split 主干或 z 端口出现，再按不同 `data-net` 和接点 `data-node-id` 去重，对导线或节点外形派发 `pointerdown`，点击 Copy。读标题、摘要、Attributes、Pin mapping、写入参数。远端 `dc_runs/browser_final.mjs` 与 `selection.jsonl` 共 27 条选中记录。初探只等任意边，误命中初始示例并超时，已排除该轮。未实测 Canvas 后端、Compare 点击或系统剪贴板权限。
2. **模型**。按下方代码构造 fullGraph 与显示图。A 对比 `inspectGraphNet(full,"sum[7:0]",{signalRange:{signalId:"sum",left:7,right:0}})`、`inspectNetlistBusAdapter(display,split)` 和界面。B 对比 `full.signalConnections.aliases`、显示边源位置、`split.busAdapter.taps`。C 对比 `inspectNetAttributes(full,"z")`。远端 `dc_runs/cross.mjs`、`cross.log`、`width_check.v`、`width_check.log` 保留关键对照。
3. **语料**。按[资产配置](../release_acceptance.md)使用已登记 manifest，SHA-256 为 `0b80059254ccd2db2aa21e49e57eb3c4d16cbebe952bcbf345e4f79ed3ba2e86`。远端 `dc_runs/survey.jsonl`、`survey.txt` 及 `verify_refs.mjs`、`refs.log` 保留统计和 8 条引用复核。以下脚本可独立复跑主表，无需远端临时文件。只使用现有阶段输入，未重新综合。

<details>
<summary>复跑三阶段 Buses 清点（Node.js）</summary>

在仓库根执行 `mkdir -p dc_runs`，保存下段为 `dc_runs/bus_survey.mjs`。按环境替换参数，执行 `node dc_runs/bus_survey.mjs "$HOME/my_code/netlistGraphBuilder/dc_runs/netlist_stages/manifest.json" > dc_runs/survey.jsonl`。每行一份输入。按 stage 累加 S、U、J 和 `J-R` 分别得到 Split 总数、缺范围 Split、Join 总数、缺范围 Join。计 `U+J-R>0` 的行数得到最后一列。ref、concat 是缺范围对象的连接语法分类，expr 是表达式节点数。

```js
import { readFileSync as read } from "node:fs";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { parseVerilog } from "../src/parser/verilogParser.js";
import { parseLiberty } from "../src/parser/liberty_parser.js";
import { buildLibertyModel } from "../src/infer/liberty_model.js";
import { createYosysStageCellConfig } from "../tools/netlist_stage_semantics.mjs";
import { getPinConnectionStructure } from "../src/netlist/connection_resolver.js";
import { buildWorkspaceGraph } from "../src/domains/netlist/netlist_graph_projection.js";
import { queryNetlistView } from "../src/domains/netlist/netlist_view_query.js";
import { projectNetlistBuses, projectForeignTerminalJoins } from "../src/domains/netlist/netlist_bus_projection.js";
function checked(path,sha) {
  const b=read(path);
  assert.equal(createHash("sha256").update(b).digest("hex"),sha);
  return b.toString("utf8");
}
const m=JSON.parse(read(process.argv[2],"utf8")), lib=m.libraries[0];
assert.equal(m.cases.length,141);
assert.equal(new Set(m.cases.map(c=>c.name+"/"+c.stage)).size,141);
const cellLibrary=buildLibertyModel(parseLiberty(checked(lib.path,lib.sha256)));
const cellConfig=createYosysStageCellConfig();
for(const c of m.cases){
  const moduleLibrary=parseVerilog(checked(c.netlist,c.netlistSha256)).modules;
  const top=moduleLibrary.find(n=>n.name===m.top);
  assert.ok(top);
  const g=buildWorkspaceGraph(top,{connectionMode:"bus",showAliases:false,moduleLibrary,
    ...(c.stage==="mapped"?{cellLibrary}:{cellConfig})});
  const v=queryNetlistView(g,{mode:"whole"},{useFanoutHubs:false}).visibleGraph;
  const d=projectForeignTerminalJoins(projectNetlistBuses(v,g),g);
  const nodes=new Map(d.nodes.map(n=>[n.id,n]));
  const row={stage:c.stage,name:c.name,S:0,U:0,J:0,R:0,concat:0,ref:0,
    expr:d.nodes.filter(n=>n.operatorInfo?.origin==="expression").length};
  for(const e of d.edges){
    if(!e.busAdapterNodeId||!(e.busWidth>1))continue;
    const a=nodes.get(e.busAdapterNodeId), t=nodes.get(a.busAdapter.nodeId);
    if(a.gateKind==="split")row.S++;
    if(a.gateKind==="join"){row.J++;if(e.logicalSignalRange)row.R++;}
    if(!e.syntheticNet||e.logicalSignalRange)continue;
    const pin=t.ref?.pins?.find(p=>p.pin===a.busAdapter.pin);
    const con=pin&&getPinConnectionStructure(pin);
    if(a.gateKind==="split"){
      row.U++;
      if(con?.kind==="reference"&&!con.selector&&!con.literal)row.ref++;
    }else if(con?.kind==="concat")row.concat++;
  }
  console.log(JSON.stringify(row));
}
```

</details>

本轮只交付调研与后续任务定义。新增显示文字、兼容策略和门禁目标见[重构计划](../plans/bus_signal_identity_and_attributes_refactor_2026_12.md)，未改动现有产品契约。
