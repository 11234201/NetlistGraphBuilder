# 多 bit 网表连接、总线与抽象算子设计

设计日期 2026-12-04。P0–P7 的交付情况见[验收记录](../plans/multibit_netlist_implementation.md#8-证据风险与完成记录)。P8 的 [GTECH 算子与门级符号](#81-gtech-算子与门级符号)沿用工作台的 `Gate symbols` 设置。

关联文档：[Netlistsvg 调研](../research/netlistsvg_bus_operator_reference.md)、[实施计划与验收矩阵](../plans/multibit_netlist_implementation.md)、[阅读路由](../DEBUGGING.md)、[日志验收规则](../SKILLS_AND_RULES.md#7-错误日志开发与验收要求)。

## 1. 需求归属与范围

用户澄清：原始文件合并了三个需求。本设计分别建模、分别验收；合并稿中的示意 API、数据字段和测试断言不是当前实现事实，有矛盾的部分按第 12 节修订。

| ID | 需求 | 交付结果 | 不作为该项前置条件的能力 |
| --- | --- | --- | --- |
| R1 | 修复样例 01 中整根向量驱动和位负载断连，同时正确识别向量 MUX | `u5 → w12[0]/[1] → 真实负载`；两路 2-bit MUX 不降级 | 算术表达式 AST、总线粗线、运算符号 |
| R2 | 完整支持多 bit 连接和总线视图 | 向量、位选、切片、拼接、复制、常量和层次边界共用准确的连接模型，可切换总线/位连接显示 | 将算术算子综合为门电路 |
| R3 | 多 bit 运算抽象符号 | 算子实例与 `assign` 表达式经过同一语义模型显示符号、端口位宽、可信度及来源 | 逻辑综合、仿真、等价性证明、新增时序计算 |
| D1 | 移除 Simple | 删除其产品入口、回退路径和专属运行时代码，迁移旧配置 | 为 Simple 适配 R1/R2/R3 或继续优化它 |

输入仍为离线结构 Verilog：上游已完成过程块转换和 generate 展开；允许平坦实例或显式层次模块。支持固定范围及第 5 节限定的参数常量范围。不实现完整 Verilog/SystemVerilog elaboration。

完整范围包含原稿的算子族、异常和十个样例；资料不足的自定义接口交付“已知族、未验证接口”的明确状态，不能用猜测语义伪装成完整验证。

## 2. 当前事实与已复现缺口

核对基线为 `6be0219ea019c2716893e887fffbdb464be17db0`；以下为只读源码与小型内存探针结论，不代表全量回归已通过。

| 责任边界 | 当前事实 | 设计影响 |
| --- | --- | --- |
| [Parser](../../src/parser/verilogParser.js) | 保留整数 packed range、转义名、部分 span；复杂 assign 被跳过；signed 声明未完整保留 | 扩展结构 AST 和声明字段，不能在 UI 再解析原文 |
| [IR 引用](../../src/netlist/model.js) | `expandReference` 只展开名称中显式的范围，不用声明范围解析裸向量 | 裸总线与位选必须有统一查询边界 |
| [图构建](../../src/netlist/graph.js) | 驱动/负载按完整字符串配对 | `w12` 与 `w12[0]` 目前不相连 |
| [命名推断](../../src/infer/defaultCellRules.js) | 接口标量门禁拒绝向量/拼接；前后缀已较灵活；部分长族名可能被短族吸收 | 修接口规则并增加完整族 token 匹配，不能只新增前缀列表 |
| [alias](../../src/analysis/aliasNormalizer.js) | 当前 assign 处理依赖首条输入连接 | 向量 alias 需序列映射，不能沿用整根字符串等价集 |
| [展示](../../src/domains/netlist/netlist_scene_presentation.js) | 已有基础门符号，无统一 RTL 算子图元与位宽展示 | 在 Netlist 展示层生成通用 Primitive |

样例 01 有三个可分别观察的结果。

1. `u5.Y` 的方向已判为 output，输出名为 `w12`，实际 fanout 为 0。两个下游负载分别从虚假的 implicit source 取得 `w12[0]` 和 `w12[1]`。`w10` 也存在整根输出与位负载断连。
2. 强制把 u5 分类为 MUX 后，原输入依然断连。只在内存把输出写为等价的 `.Y(w12[1:0])` 就恢复这两条边，MUX 接口仍需单独验证。
3. `assign q[0] = \q[0] ;` 左侧是向量 q 的一位，右侧是名称含方括号的标量。[parseAssign](../../src/parser/verilogParser.js) 和 [addAssign](../../src/netlist/model.js) 当前只用名称字符串建立这两端的连接身份。原输入的 q 两位各出现两个驱动，assign 形成自环，隐藏 alias 后出现重复边。R1 的通过条件包括从寄存器 Q 到顶层 q 对应位的唯一驱动。

## 3. 总体架构与所有权

```mermaid
flowchart LR
  S[结构 Verilog] --> P[Parser: 声明与结构 AST]
  P --> IR[不可变源 Netlist IR]
  IR --> C[声明/参数/连接解析索引]
  IR --> O[实例与表达式语义分析]
  C --> O
  C --> G[逻辑连接图与分析查询]
  O --> G
  G --> V[总线/位显示投影]
  V --> M[领域测量与 Diagram]
  M --> L[AnchorLayered / ELK / Adjust]
  L --> N[Netlist Scene Primitive]
  N --> R[通用 Render 与 UI]
```

- Parser 仅保留语法、名称、range AST、连接 AST、属性和 span；不识别算子族、不计算逻辑依赖。
- `netlist/` 拥有结构引用、信号序列与模块声明上下文查询；`infer/` 拥有算子接口、表达式类型/宽度和语义可信度。
- `domains/netlist/` 拥有总线投影、源对象映射、查询适配和领域图元；共享 analysis 只消费明确的连接与依赖契约。
- `application/` 协调状态、任务与提交；`app/main.js` 只装配，新增控制器使用命令和窄查询，不扩展完整全局状态端口。
- Layout 消费测量后的节点、端点和连线身份；公共 Render 消费 Scene。二者均不检查 Verilog token 或 Netlist 私有算子字段。
- 所有索引、类型推断、alias、Split/Join 和显示模式产物均派生于源 IR；不得回写源模型。

Netlistsvg 的有序连接序列、Split/Join 和类型到图元的映射作为思路参考；不引入 Yosys/Netlistsvg 运行时，不引入 bundler、安装步骤或在线依赖。

## 4. 统一信号连接模型

### 4.1 三种身份分开保存

1. **信号身份**：document、module 定义/参数变体、occurrence 与 canonical 标识符内容。转义词法和 selector AST 分开保留，显示名单独保存；`foo` 与 `\foo ` 在同一作用域指向同一标识符，不因转义写法制造新身份。
2. **有序连接**：以 Verilog 从左到右的有效位顺序定义 `SignalSequence`；位置偏移和声明数值下标分开。
3. **显示端点**：源物理端口、区间/序列位置和派生图端点之间的映射。显示槽名不冒充物理 pin 下标。

建议结构是契约示意，不要求照搬字段布局：

```text
SignalDeclaration: identity, displayName, direction?, packedRange, signed, span
SignalSequence:
  reference { signalId, left, right, step, width }
  concat    { items: SignalSequence[], width }
  repeat    { item: SignalSequence, count, width }
  literal   { radix, digits, declaredWidth?, signed, fourState, width }
  opaque    { syntaxRef, span, widthStatus, reliableReferences[] }
ConnectionFacts:
  sourcePin, sequence, connectionWidth, widthStatus, directionEvidence,
  sourceSpan, diagnostics, unresolvedReason?
```

位选是长度 1 的 reference；切片是引用区间。重复、常量和长范围不能在模型中默认物化成 bit 数组。只在显式位显示且预算允许时枚举。必须移除或隔离当前 `Parser → addCell → getPinNetReferences → ensureNet` 的隐式逐位物化路径；源 `module.nets`、临时引用、兼容查询和缓存都受此规则约束，不能先展开再用紧凑投影掩盖成本。P2 的过渡查询同样受预算限制。

### 4.2 模块上下文解析

模块声明完成后再建立声明/参数索引，解析裸向量、位选、切片、拼接与常量；实例在声明前后出现不影响结果。保留现有结构字段供旧解码器使用；新增查询边界统一供图、Inspector、层次、Focused、Show Path 和时序挂载消费。

`w12` 查询到声明 `[1:0]` 后，与 `w12[0]`、`w12[1]` 使用同一 signalId 和区间。escaped 标量 `\w12[0] ` 则是独立信号，禁止从名称字符串重新推断 selector。

范围必须保持顺序。例如 `[0:7] a` 赋给 `[7:0] y` 时，`y[7] ← a[0]`，`y[0] ← a[7]`。支持负整数下标、单 bit 和非零起点；非法方向、越界和未知范围形成可定位的 partial，不静默改写范围。

### 4.3 驱动、alias 与区间索引

- 驱动和负载按信号身份及相交区间匹配；索引规模取决于引用段数及实际交叠，不取决于声明总位数。
- `[7:4]` 和 `[3:0]` 的独立驱动不构成冲突；`[7:2]` 与 `[3:0]` 仅在 `[3:2]` 冲突。诊断和路径不确定性限定到冲突段。
- alias 为有方向的位置映射。仅对证明等宽且逐位置对应的部分建立等价；截断、扩展、常量和拼接不能整根 union。
- 符号扩展显式映射到符号位，零扩展映射到常量，截断记录丢弃范围。它们是接线事实，不是隐含门电路。
- 索引按 document/source revision、参数变体和语义配置版本失效；公开数组替换或长度变化时沿用既有索引重建约束。

### 4.4 有界处理策略

新增预算在一个拥有语义解析的策略边界统一归一化，不散落私有阈值。设计初值如下；实施 P0 记录固定版本，后续调整需更新本表和边界用例。

| 策略 | 初值及含义 |
| --- | --- |
| 紧凑数值范围 | 两端、计算所得宽度、序列偏移及运算结果均须可安全精确表示。现有 `isExpandableRange` 的 65536 是旧逐位展开上限。新模型单独记录宽度和物化预算 |
| 单视图主动物化的 bit 总量 | 4096；按所有信号累计而非逐条各给 4096；这是显示/详细查询预算，不限制总线紧凑表示 |
| 表达式深度 | 128；超限保留 unsupported/opaque 结构和定位，不继续递归 |
| 单模块表达式 AST/派生序列段预算 | 各 100000；分开计数，重复结构不因 count 自动复制对象 |
| 单参数环境常量求值 | 最多 10000 步、依赖深度 64；循环、除零、溢出和未知引用单独诊断 |

当声明宽度或累计请求超过详细显示预算时，以紧凑段保留完整总线，给出有界 `vector-width-limit` 提示并注明 `reason=bit-detail-budget`。65536 和 65537 位的简单声明都能精确报告宽度，已知的单个位或小切片仍可按需查询。只有需要的范围运算溢出、参数未知或段数等预算用尽，才对受影响操作返回 partial，并保留原范围和具体原因。诊断按信号及原因去重。

不增加随图规模增长的重试、全端口两两比较或自动全宽展开。路径和显示分支继续受各自现有预算约束；超限有明确边界，不冒充完整成功。

### 4.5 区间证据与显示明细的完整性

收集和查询各自计算记录需求。收集超过 100000 条时，整批区间、冲突及信号映射失效。查询阶段还会为重复赋值等 wiring 建立派生记录，可能在收集未超额的情况下触顶。新图上的 `signalConnections.recordBudget` 和查询结果中的 `recordBudget` 仅在触顶后仍有未接收记录时出现。

| 字段 | 解释 |
|---|---|
| `stage` | `collection` 表示收集时整批失效，`query` 表示构造查询索引时未能完成 |
| `maximumRecords` | 该阶段本次采用的条数上限 |
| `acceptedRecords` | 超额前获准加入的记录条数。整批失效时可能一条也无法查询 |
| `demandAtLeast` | 已知至少需要的记录数。收集停止后没有扫描出的部分不作估计 |

旧图只有 `interval.record-limit` 时保留已知阶段，不推测当时的计数。只含名称映射的旧图缺少区间证据时，范围查询报告 `signal.records-unavailable`。Inspector、远端检查页和 Timing 传递不完整状态。已知物理接线和已证实的局部冲突可以保留，缺失记录不能证明无驱动或驱动唯一。Whole 仅依据充分证据隐藏未驱动端点。

展开、紧凑段显示与 Bus 投影的可用明细分别见 `connectionDetailBudget`、`compactDisplayBudget` 和 `busProjection.detailBudget`。字段按需携带。已知完整的紧凑表达可单独报告，投影未画出的分支不改变逻辑驱动事实。原图区间清空时，紧凑显示仍可用同一解析器的规范身份核对直接物理驱动，沿用独立的记录、片段、边及步数上限。此结果不能补写原图的区间索引。

## 5. Parser、参数与表达式结构

Parser 保留完整的结构表达式 AST：reference/selector、literal、unary、binary、ternary、concat、repeat、cast、unsupported；每个节点保存 span。端口连接和 assign 使用同一语法解析器；赋值目标另验证为可写引用/拼接。连接表达式合法但尚不能语义分析时保留 AST，而非跳过整个单元或赋值。

解析实例方向后再解释实参。input 可以读取受支持的表达式，例如 `.A(a+b)`。output/inout 的连接须为本子集可写的线网、位选、切片或其合法拼接，例如 `.Y({hi,lo})`。空连接保留为空端口。对 `.Y(a+b)`、`.Y(1'b0)` 等非法写入目标，记录端口、方向证据和 span，可展示原表达式，不给其操作数登记驱动。方向未知时保留结构引用和边界，待方向证据就绪再定向。

| 类别 | 支持范围 |
| --- | --- |
| 一元 | `+ - ~ !`，以及 reduction `& ~& \| ~\| ^ ~^ ^~` |
| 二元 | `+ - * / % ** << >> <<< >>> < <= > >= == != === !== & \| ^ ~^ ^~ && \|\|` |
| 其他 | 括号、右结合三元、位选、常量 part-select、concat、常量 replicate、`$signed/$unsigned` |
| 声明 | input/output/inout/wire/reg/logic/supply0/supply1 的 range、signed/unsigned、canonical/display 名、声明 span、属性；数组及多维 packed 声明显式标为不支持 |
| 常量 | 定宽数值、十进制和 x/z 信息；未定宽常量的支持子集和固定规则见第 6.3 节 |
| 属性 | 跳过表达式中的词法属性；已有结构化对象属性继续保存，不因新增解析器丢弃 |

参数范围支持整型 parameter/localparam、具名/按序实例参数覆盖、参数引用和受预算约束的整型常量运算（上述算术、位运算、比较、逻辑和三元），以及整型范围所需的 `$clog2`。不执行用户函数、宏值展开或 generate elaboration。未解析的预处理/动态范围必须明确诊断，不能拿首个数字当范围。

分词前按文件内的 `define`、`undef` 和 `undefineall` 记录宏名，按 `ifdef`、`ifndef`、`elsif`、`else` 和 `endif` 选择分支。未在当前文件定义的宏按未定义处理。只有生效分支参与模块、端口和连接解析。条件指令不配对或生效分支使用 `include` 时保留带源码位置的解析警告。嵌套超过 256 层时告警并跳过超限部分，在配对的 `endif` 后恢复解析。依赖外部宏、头文件或宏值展开的网表请先预处理再导入。

过程支持限于[RTL always 计划](../plans/rtl_always_support_plan.md)的明确子集：Parser 保存语法；派生层将边沿时序过程转换为向量寄存器，将完整组合过程转换为接线/MUX/表达式。`always @*`、`always @(*)`、`always_comb` 必须逐目标全路径赋值；默认赋值后条件覆盖可用。无法证明完整覆盖的过程报告 `always-inferred-latch`，同块读取已赋值区间的阻塞依赖链报告 `always-sequential-overwrite-unsupported`，均不伪造纯组合硬件。循环、延时、memory、generate 与完整综合前端仍不在支持范围。

参数求值属于派生语义阶段。相同模块不同覆盖生成独立参数环境/派生变体，源模块不改写；循环引用或未知值只影响相应 occurrence/连接。实例参数和声明的源码表达式同时保留，Inspector 可解释宽度来源。

`LOGICAL_0/1` 属上游常量 profile：仅在开启该 profile 且名字未被当前作用域声明/参数解析时解释为 1-bit 常量。合法同名信号与 escaped 名不被覆盖；来源标注为 profile。此约定不进入普通 Parser 的关键字规则。

## 6. 算子语义契约

### 6.1 识别、接口验证与宽度状态分开

每个算子保存 `family`、`interfaceStatus=verified|mismatch|unknown`、`widthStatus=known|conflict|unknown`、`semanticProfileId`、端口角色/方向/宽度/符号性及证据、来源 span 和诊断。族已知不等于语义已验证。

沿用现有模块定义、用户配置、Liberty、已验证内置接口、命名规则的优先关系；独立 pin override 保留其来源。真实模块不能被算子 token 抢走。用户配置的精确接口优先于命名候选。

完整算子 token 优先、长族名优先；配置支持类型别名、族和 pin-role 映射，不硬编码 `OP_`。候选匹配不应将 `PMUX` 变成 `MUX`，或将 `LOGIC_AND/REDUCE_AND` 变成 `AND`。任意宽泛 token 命中只能作为候选，仍需接口证据。

无配置时，各族共用完整功能核心和接口检查。`CORE_AND2`、`WORD_AOI21`、`VENDOR_DFF`、`xxx_MUX2` 与 `LIB_PMUX2X1` 的前缀片段不参与冲突判定。`AND_MUX`、`DFF_PMUX` 与 `SUB_MUX` 保留独立核心之间的冲突。无完整核心时保留有界的连续门名匹配。显式 `namespaces` 按最长字面量匹配，未启用命名空间时，`OP_XYZ` 与普通未知类型相同。精确别名先决定族，再据此推断引脚角色。

普通向量 MUX 按数据端口数、方向与实际位宽验证，支持向量选择或连续编号的独立选择端。包装前缀不证明预映射来源。打包 PMUX 检查 A 与输出等宽、B 宽度为 A 与选择端宽度之积。缺选择编码或支路顺序时显示 `PMUX · unverified`，选择端只有一位也保留 PMUX 身份。独热选择和优先选择分别要求相应证据。

### 6.2 全族接口与展示策略

下表的常见端口只是 profile 的起点，不代表任意上游都遵循它。每个 profile 必须声明匹配范围、端口角色、选择/控制编码、宽度关系和证据来源。

| 族 | 接口/宽度规则 | 展示 |
| --- | --- | --- |
| ADD/SUB/MUL/DIV/MOD/POW | 常见 A/B/Y，通用接口允许混宽，也可显式选用要求等宽的上游接口。逐口区分声明/参数给出的形式宽度与实参宽度，Y 无数学全精度假设 | 加减乘除按第 8.1 节显示 `+ − × /`。MOD、POW 沿用 `%`、`**` |
| NEG/POS | 一元；不能因为 NEG 可用 SUB 表达就强制要求两个输入 | `− +`，区分一元 |
| SHL/SHR/SSHL/SSHR | 数据和移位量分角色；移位量不要求与数据等宽；保留算术/逻辑类别 | `<< >> <<< >>>` |
| LT/LE/GT/GE/EQ/NE/EQX/NEX | 表达式结果 1 bit；实例输出物理宽度按 profile，允许明确规定的扩展 | `< ≤ > ≥ == != === !==` |
| AND/OR/XOR/XNOR/NOT | 位运算；二元或一元角色明确；输入不同宽的转换有来源 | `& \| ^ ~^ ~` |
| LOGIC_AND/LOGIC_OR/LOGIC_NOT | 数据可为向量，逻辑结果 1 bit；不得套 bitwise 语义 | `&& \|\| !` |
| REDUCE_AND/OR/XOR/XNOR/NAND/NOR/BOOL | 一路数据归约；列举具体 token，未知 REDUCE 后缀不猜测 | `reduce &/\|/^/...`，可读区分于逐位运算 |
| MUX | 示例 A/B/Y 宽 W、S 宽 1；N 路分立数据口的二进制选择要求 S 宽 `ceil(log2 N)`；按源数据端口计数 | 第 8.1 节按来源和模式确定外形及选择端位置。RTL 三元表达式保留源码记号 `?:` |
| GTECH selector | 按已知接口记录数据支路、选择端、输出和选择编码。选择端可能是一条向量，也可能是多个独立 pin | 按实际端口生成选择器符号，保留原名、位宽和位序 |
| PMUX | 独立 profile，明确默认支路、打包顺序、one-hot/priority 编码及优先方向；不能套普通 MUX 公式 | `PMUX`；未验证时不标成已验证 `?:` |
| BUF/TRIBUF | 数据/输出及 enable 分角色；使能极性和共享/逐位基数由 profile 决定 | BUF、三态符号或明确文本 |
| SLICE | 必须有可解析的区间/offset/长度；未知 offset 不猜低位截取 | slice 区间 |
| FA/HA | sum/carry 多输出；标量可验证；向量逐位 carry-save 与串行进位不可混同 | FA/HA 和命名输出 |
| ADDC/TADD | 无上游明确接口时保留已知族、未验证接口，不编造 CI/CO 或第三加数公式 | 族名 + 未验证标记 |
| DFF/LATCH 及变种 | D/Q/QN 与 clock/enable/reset/set 分角色；数据支持向量；边沿、复位极性/值、优先级仅在有证据时显示 | 时序符号、数据位宽及已知控制属性 |

样例 01 的 `clocked_on/next_state/clear/Q` 需要明确的时序端口 profile，以识别 DFF 数据/时钟/清除角色；类型名不足以证明所有复位行为。MUX profile 验证 A/B/Y=2、S=1，并保留 `{w12[1],sig}` 的高低位顺序。

Yosys RTLIL 内部类型按安装版本 0.53 的 `techlibs/common/simlib.v` 精确匹配，区分大小写。[接口表](../../src/infer/yosys_operator_profiles.js)按端口和参数布局分组，覆盖常见算术、比较、逻辑、逐位和归约单元，以及 `$buf`、`$mux`、`$pmux`、`$dff`、`$adff` 和 `$adffe`。例如 `case` 生成的 `$eq`、`$logic_not` 和选择器各自校验，`$eq_extra` 不继承 `$eq` 的接口。

共享常量环境求值后，实际引脚方向、端口集合、连接宽度须与声明的 `A_WIDTH/B_WIDTH/Y_WIDTH` 或 `WIDTH` 一致，signed 标志只接受 0/1。`$adff` 另需时钟与异步复位的极性、复位值证据。缺参数和超预算时保留未验证状态，已确认冲突的接口标记为不匹配。诊断有数量上限。

`$pmux` 的 A、Y 宽度为 `WIDTH`，S 宽度为 `S_WIDTH`，B 宽度为 `WIDTH × S_WIDTH`。全零选择取默认输入 A，独热选择的 S[0] 对应 B 最低的 `WIDTH` 位。接口验证与重收敛分析分开，打包 PMUX 仍保留为重收敛边界。

RTLIL 中仅接口验证通过且已有位依赖模型的 `$and`、`$or`、`$xor`、`$mux`、`$add` 和 `$reduce_xor` 可进入本层结构重收敛分析。每个源实例仍计一级。寄存器、打包选择器和缺少模型的类型保留为分析边界。模块、用户配置、库及独立 pin override 保持既有优先级。算子规则版本递增，工作区缓存随之失效。

对已拆分的 RTLIL 引脚，分析按形式端口的低位到高位对齐已有连接区间。逐位逻辑只连接相应区间，`$mux` 的选择信号作用于所有区间，`$add` 以共享前缀描述低位向高位的进位。无符号扩展和 `$reduce_xor` 产生的恒零高位经显式别名后仍不能成为分叉源。内部区间都映射到原实例，整条总线保持紧凑。缺少可靠的位序证据或含未展开重复项时，该单元成为边界，分析返回 `partial` 和 `compact-display-boundary`。

### 6.3 表达式类型与实例连接分开

实例端口分别记录形式端口位宽、实参表达式位宽和两者之间的转换。形式位宽来自模块声明及参数环境、库或所选 profile，实参位宽来自所在作用域的连接。只有实参证据时只报告实参位宽，形式位宽保持未知。对有固定宽度的 input，信号从实参流向形参；对 output，输出值流向外部可写对象，扩展/截断按这个方向解释。inout 使用其连接规则，未验证的转换保留为边界。表达式按受支持的语言子集推断类型和求值宽度。

- 自底向上计算 `selfWidth`/类型，再向上下文决定的节点传递 `evaluationWidth`；赋值目标有独立 `connectionWidth`。
- 保存 signedness 及其依据、显式 cast、扩展和截断。加法不自动加 1；乘法不自动取输入宽度之和。
- 比较/逻辑/归约产生 1-bit 逻辑结果；移位的数据、移位量以及三元条件/分支分别处理上下文。
- concat 成员、复制次数和 cast 等语法边界按规则处理；拼接通常为 unsigned；`$signed/$unsigned` 不自动扩宽。
- 例：8-bit × 8-bit 赋到 16-bit 目标的样例要求 16-bit 求值/连接；赋到 8-bit 目标的结果不能错误标为 16-bit 物理边。34-bit 输入乘到 68-bit 输出同理。
- `$signed(a)+b` 在 b 为 unsigned 时不能无条件宣称 signed；同时转换两个输入的样例才有其明确预期。
- 四态常量原样保留。只求范围/参数所需的有界常量值；不为展示引入逻辑仿真或完整常量折叠。

常量契约必须在 P0 固定以下子集，不能用输出边的正确宽度掩盖中间求值错误：

| 字面量 | 本子集规则 |
| --- | --- |
| 定宽 `8'd1`、`8'sd1`、`16'h...` | selfWidth 为显式位数；只有显式 s 标记为 signed；保存 x/z，按规定补齐/截取数位并记录证据 |
| 未定宽十进制 `1` | 对可用 32-bit signed 表示的非负字面量，selfWidth=32、signed=true；负号作为一元节点分析 |
| 未定宽进制 `'hff`、`'shff` | 支持有效位数不超过 32 位的形式，selfWidth=32；默认 unsigned，显式 s 为 signed，按 32-bit 位模式解释而不为 s 额外加一位；例如 `'shffffffff` 是 32-bit signed 的 -1；x/z 按该宽度及词法补齐规则保留 |
| 未定宽且超出上述 32 位子集 | 保留原字面量和来源，标 `unsupported-literal-width`/width unknown，提示使用明确位数；不夹逼为 32 位、不猜测工具扩宽行为；定宽的大常量仍按预算支持 |
| 未定宽填充值 `'0/'1/'x/'z` | selfWidth=1、unsigned；在有上下文时按该值填充上下文宽度，无上下文为 1 位；不等同固定的 `1'b1` |

未定宽 unsigned 进制常量的高位为 x/z 时，按表达式上下文继续填充该值。例如直接赋给 64 位线网时，`'hx`、`'hz` 分别填满 64 个 x、z；显式定宽的 unsigned `32'hxxxxxxxx` 赋到同一目标则高 32 位补零。模型需保留两种写法的原始定宽信息。见[常量依据](../research/netlistsvg_bus_operator_reference.md)。

在 unsigned 8-bit a、8-bit 赋值目标下，`a+1` 的 self/evaluation width=32、运算 unsigned，connectionWidth=8；`a+8'd1` 的 self/evaluation width=8；`$signed(a)+1` 的运算为 32-bit signed。若目标改为 16 位，`a+8'd1` 的 selfWidth=8、evaluationWidth=16、connectionWidth=16，验证上下文回传。目标 signedness 不改变 RHS 原有 signedness。signed 向量的完整引用保留声明符号性，其 bit/part-select 按选择表达式规则处理，不能沿用整根 signed；显式 cast 可重新指定。扩展、截断和最终目标属性单独显示。

不同宽度本身不是错误；只有违反明确 profile 或无法完成受支持语言转换才给出相应诊断。已知族接口冲突显示“未验证算子”，真未知类型显示黑盒，均保留全部可靠连接和具体原因。

## 7. 逻辑图、显示图与路径语义

### 7.1 图兼容和稳定身份

真实实例继续使用 `node.kind="cell"`，增加 `cellClass="operator"`/operator 元信息，不机械替换成 `kind="operator"` 破坏 Compare、Timing 和现有引用查询。表达式节点也使用通用 cell 拓扑；其 origin 明确为 expression，并通过窄引用适配器使用 expression ObjectRef，而不伪造源实例。

表达式节点 ID 包含作用域、所属位置、结构指纹和 AST 子路径。assign 表达式的所属位置用归一化赋值目标，实例输入表达式用源实例身份及形式 pin；两个 pin 上相同的文本各自可定位。source line 只作定位。Split/Join ID 来自有序连接片段及源端口映射，不用坐标、数组顺序或临时编号。重复实例/重复赋值保留独立证据并诊断，不通过 ID 碰撞静默合并。

完全相同的重复表达式使用归一化内容分组后的多重集槽位，使 ID 集合及图拓扑对重排稳定；槽位不是输入数组下标。不可区分的重复项不承诺逐项历史身份，恢复到这类对象存在歧义时拒绝该项 override 并说明原因，不能依赖行号偷偷消歧。

`ObjectRef`、source map 和投影映射须能将算子、端口、bus/slice、Split/Join 回溯到源对象、位区间及 occurrence；sourceSpan 不包含会话状态。

### 7.2 两种显示模式

投影版本 15 与表达式图版本 5 分离了接线位置、声明位号和图上命中对象。赋值按右端对齐，截断跳过右值的高位前缀，保留低位的原始位置。无符号扩展记录常量，有符号扩展记录重复的符号位。位置换算按各自声明方向进行。选择范围、隐式别名、紧凑区间与明细边使用同一结果。显式显示的 assign、不同宽度的整根赋值和补位都不能建立整根属性等价关系。

| 问题 | 证据与约束 |
|---|---|
| 点中哪一段 | 保留显示边、接点 ID 与原路由组。专属分支的 `signalSpan` 表示该段，`sourceSignalSpan` 保留来源。公共端的 `logicalSignalRange` 仅在声明、位置和方向可证时用于主名。 |
| 运算结果叫什么 | 基于结构化左值、实际输出位置和完整折叠证据恢复声明。被截断的宽结果保留自己的求值宽度。匿名拼接保留接收端与表达式。共享段只在各成员的源范围一致时给出共同信号。 |
| 注释和表达式适用于哪些位 | 按已折叠的等宽段传播声明注释并保留原始声明及范围。逻辑驱动单独查询，冲突只标相交位。局部异常或预算不足时保留已知段并标明不完整。 |
| 复制后怎样定位 | 搜索使用可解析的声明写法和选择器。只沿已折叠赋值从源到负载按位匹配，再附加相邻主干。不能经主干反查无关兄弟分支。路径仍以完整逻辑图的成员为准。 |

派生索引按图缓存，保留旧档明确的兼容位置与尺寸。v14 已按部分输出测量，重建 v15 身份时沿用该尺寸。更早的部分输出按当前标签重新测量。Session 和 Golden 不序列化索引与选区回执。实例、侧别和工作区刷新遵循各自的有效期。详见[总线身份与属性继承验收](../plans/bus_signal_identity_and_attributes_refactor_2026_12.md)。

投影版本 14 在普通 Whole 中省略部分连接输出上的孤立缺驱动位。建图在折叠别名前记录已展开的输出端子、独占负载和占位源。查询层按规范信号身份检查驱动区间、冲突、其他引用及显示约束，只对同一声明中另有真实驱动的输出向量生效。缺少精确端点、出现非法输出或无法解析的引用时保留相关图元。整根未驱动、双向口、其他负载、显式赋值和受保护的端点仍显示。

`queryNetlistView` 在 Route net、fanout hub 和总线合并之前派生可见成员。原始图和诊断不变。`hiddenOutputBits` 记录省略的真实下标，`outputCoverage` 分列声明位宽、可见位、驱动位和未驱动位。只把可见成员写入投影映射。源端空抽头仍按实际连接序列计算。Focused、Show Path、概览、局部 Provider 和旧版回放沿用各自的视图范围。搜索与 Inspector 按声明位号进入 Focused。投影版本早于 14 的 Golden 中同 ID 的部分输出保留坐标，重新测量尺寸并布线。

Join 自动靠近目标时，独立物理树上的水平端段可在正交校验后成组伸缩。其他失效边沿用局部布线，整批仍受 64 边预算限制。比较新旧受影响物理线的交叉、外围线、扣除端点曼哈顿距离的额外线长和折点。混合方案变差时可单独校验已复用的独立组。未通过则保留原布局。该质量判定只用于自动放置，用户给定位置仍优先。

- 默认 `signalViewMode=bus`：普通 input/output 声明各是一个总线端口节点，内部总线主要是带位宽的边；完整 bus 不为每条 wire 添加矩形节点。inout 可沿用双向边界的分侧投影，但共用同一信号身份；未知驱动方向保留歧义，不能当成两个独立信号。
- `signalViewMode=bits`：只改变连接投影，在预算内展开端点/连线。算子保持算子，不综合成门；超预算保留 bus/局部切片并提示。
- 不连续来源拼成同一端口时投影为 Join，整根被按不同区间消费时投影为 Split。Buses 把 Split 绘制为标注实际位号或位范围的总线抽头，把 Join 绘制为紧凑汇合线。汇合线优先靠近目标端口，在局部布线预算内通过几何校验才应用新位置。拼接分支按目标的有效位序排列，重复片段保留位置和重复来源。纯透传直接显示连接。
- 两种 Connections 模式下，不同物理线网进入同一显示引脚时派生汇合节点，保留独立分支和多驱动诊断；源逻辑图不变。Bits 的每个物理 slot 使用端点位宽，Buses 表达式端口无 `busWidth` 时使用已解析的实际位宽。投影拓扑变更递增版本，让旧 Golden 按当前端点重新布线。
- 同一个 bundling carrier 只包含其明确有序片段；不同序列不能因共享一部分 bit 就被当成同一物理线。分支通过明确的 Split/Join 接入。
- 对能证明整根输入端口位序且布线身份一致的连接，全宽分支共用普通总线扇出。若同时使用端口的部分位，只在该分支上画 Split，并标出源端位号；全宽别名的布线身份不同时，重叠分支按位接入同一 Split。重复使用同一根总线拼接时，目标 Join 仍保留每个输入位置。点击共享线段查看源总线，点击专属分支查看其目标连接。
- Split 中同一源位或相同区间只占一个输出 pin，多个负载从这个 pin 分支。不同区间重叠时，在细节预算内恢复原逐位边，宽负载经 Join 接回目标。互不重叠的区间仍保持紧凑。隐藏别名的纯 `assign` 扇出仍进入总线投影。位号取自源端映射，无法证明时标记端口槽位。
- Whole 与 Focused 保留输入声明位宽。Split 先保留所有可见分支（含边界延续），再按完整图的驱动端口或单元输出引脚核对剩余位。全模块无负载的位保留空抽头，连续至少 8 位且位序可证时合并为一个范围。Focused 中仅在视图外有负载的位不生成画布引脚。整根总线绕过 Split 的直连不算空闲。Inspector 按源端位序区分 `Unused` 与 `Outside view`，共用 pin 下仍列出各个可定位的负载和线网。
- Focused 无法核实完整源端位置时只保留可见抽头，报告 `bus-split-unresolved`。预算不足报告 `vector-width-limit`，重叠区间缺少逐位证据报告 `bus-overlap-unresolved`。仅在当前工作区提交后将有界诊断写入 Process Log。
- Alias 显示/隐藏、bus/bits 切换都不得改变真实驱动、可达关系和逻辑级数。

在 Single 和 Compare 中，点击适配器可检查位映射，点击拼接的输出连线可检查并定位该连接段。Focused roots 使用实际逻辑连接，可从各个总线分支继续追踪。切换显示模式或视图范围后，当前图中已经消失的适配器选区随新图提交清除。

### 7.3 分析与 Show Path

逻辑查询基于统一连接/区间依赖，而非遍历所有显示节点。语法 selector、派生 Split/Join、cast、resize 和接线 alias 的结构代价为 0；源实例（包括 BUF、SLICE）及真正表达式运算节点沿用当前穿过一个节点计一级的结构口径，不表示时延或功能可激活路径。不能因实例外观类似接线结构就改变计级。

零代价不代表 lane 互通：`y={a,b}` 查询 y 的低位不得经 Join 到达 a。显示图与逻辑图之间保存区间映射，路径高亮再投影回 bus 的相应段。普通算子的内部依赖沿用现行结构连接口径，不以本任务顺便新增布尔证明。

未知端口方向、无法解析的依赖和冲突区间保留 boundary/cut，结果标 partial。未知单元但有可靠方向的正常结构连接继续可追踪；不能因为功能未知一概阻断，也不能把未知依赖当已证明路径。

## 8. 布局、展示和工作区适配

| 边界 | 必须完成的适配 |
| --- | --- |
| 测量/布局 | Netlist 测量层给出符号外形、每个物理端口位置、控制端口侧向和标签空间；AL/ELK 只消费中性几何；仍验证正交、避障、端点和物理线身份 |
| Scene/Render | 领域层选择运算图元、bus 粗细、宽度/区间标签、未验证标记；通用 Scene 属性传递到 renderer，不在共享 Render 识别算子 |
| 符号切换 | 沿用 `Gate symbols` 两档。按第 8.1 节决定外形和端口侧向，几何有变化时用新的测量端点布线，逻辑 pin 和位映射继续指向同一对象 |
| Inspector | 类型、实例或表达式、源行列、输入/输出/控制角色、实际位宽、signed 来源、profile/可信度、扩展截断和所有诊断；原始物理 pin 与显示 slot 分开展示。显示层的 Split/Join 按公共端位序列出分支范围和信号，位宽相符且声明区间已解析时采用实际引脚下标。Join 的输出连线使用显示段端点提供驱动与负载，单独选择分支时使用逻辑连接区间。 |
| 搜索/层次 | 源 port/net/cell 索引保留；增加表达式算子条目并映射到赋值目标/来源；bus/slice 可定位和设 Focused root；参数变体和 occurrence 隔离 |
| Focused/Compare | 统一查询/投影边界；按物理依赖追踪，不能因为 Join 成为可见对象扩大锥体；两侧使用相同机制，文档/请求/模式缓存不能串用 |
| Timing | 向量 net/bit 挂载到真实驱动端口及相应区间；表达式没有匹配报告时不捏造时序值；显示模式不改变语义挂载 |
| History/Session | signalViewMode 是可序列化视图状态，写入走 commands/bridges；Compare 设置更新其 A/B session，不隐式改变隐藏 Single；禁止保存索引、Scene 闭包到 Session |
| 缓存/Worker | key 包含 source revision、参数环境、连接/算子规则版本、profile/config/library 版本、显示模式及必要 policy；AST/段结构可传输，Worker 异常保留 stack/cause |
| Golden/SVG | 新存档记录显示模式和投影/语义版本；拓扑不兼容时不套用旧几何。SVG 导出与画布符号、宽度标签和连接标记一致且完全离线 |

Session 保存 provider 偏好、源输入和 Single 视口等状态。工作台保存 Golden v5，读取 v1～v5。v5 记录连接模式和投影版本；普通保存仅写出恢复数据，导线几何、完整差异、质量比较与 SVG 快照由显式 Debug 诊断导出附加。旧完整存档继续兼容，不因省略可选诊断字段升级格式版本。编解码器读出可复用的位置和尺寸，恢复入口按当前拓扑重算连线，并应用可迁移的导航与覆盖。普通 Golden 恢复会重置 Single 视口与选中项。见 [Session 快照](../../src/app/sessionState.js)、[Golden 编解码](../../src/domains/netlist/layout_golden.js)和[导入入口](../../src/app/golden_controller.js)。

| 边界 | 当前可恢复的相关数据 | 本次验收 |
| --- | --- | --- |
| 普通 Session | Single 的源、导航、视口、provider 偏好、`unroutedNets` 等；未保存 Single 的节点位置/尺寸、nodeProperties 或 cellPinDirections。普通 Compare 保存同步选项，有 Show Path 才附带完整的 Compare 路径视图条目 | D1 迁移已有字段。R2 为 Single 和 Compare 两侧明确编码显示模式，用保存、刷新、再进入对应视图验证；沿用现有 Compare 导航恢复范围 |
| Golden | 每个已保存节点的位置/尺寸、可用图覆盖、展示选项；使用加载时的源和 provider | 当前图上验证映射后的坐标/尺寸及新路由。无 provider 证据的旧档同样走映射/重算，并验证 Reset 恢复自动布局 |
| History | Single 及 Compare 两侧的导航、根和视口等历史条目 | 模式切换记录一次操作。前进/后退恢复各侧模式与对应导航，并与刷新恢复分别测试 |

P4 在编码边界新增模式与投影/语义版本。恢复先沿用域、文档、源及 occurrence 校验；双方均有指纹时比较指纹，来源不匹配则在写工作区前拒绝整次导入。普通旧档可沿用其已有的缺指纹兼容规则，Show Path Golden 必须具备源指纹。来源通过后，缺投影版本的旧档按 legacy 处理，使用旧的整根、位和拼接 slot 证据向新 bus/bits 映射。无歧义时保留相应 override；有歧义的几何跳过，保留可迁移的语义状态并说明原因，按当前预算重算。相同源文件的旧 65536 位 Golden 和样例 01 错误拓扑 Golden 都要验证这一路径。[Golden 身份校验](../../src/app/layoutGoldenImport.js)、[源身份比较](../../src/persistence/source_identity.js)

表达式/接线节点可能改变可见节点数，Search-first 阈值需按源逻辑对象及投影规模定义，不按 bit 声明宽度抢先展开。高频指针操作只做预览；模式提交才一次重建/布局。大图仍渐进、可取消。完整的实测物理接线按实际分支绘制连接点，包括由多个独立连通分量组成的线组。连接归属不完整、有歧义的几何和旧图保留跨线桥。

### 8.1 GTECH 算子与门级符号

识别 MUX 时分别记录其功能和来源。采用 GTECH 画法需要已解析的 GTECH 算子类型，或当前输入采用的上游精确类型映射，并通过该接口的方向、角色与宽度校验。普通库 MUX 即使接口相同，也按门级规则画。裸名称中的 `OP_`、`MUX` 或端口名 `S` 只能提供候选。模块定义、显式单元配置与库定义仍按第 6.1 节解析。同名层次模块保留模块身份与下钻入口。

下表对应现有 `Settings → Display → Gate symbols` 两档。算子符号按本单元实际引脚生成。数据线条数和每条线的位宽由端口与连接信息决定。

| 已确认的对象 | Rectangles（默认） | Conventional |
| --- | --- | --- |
| GTECH 加、减、乘、除和比较算子 | 紧凑小圆圈，中央只放一个运算记号，如 `+`、`−`、`×`、`/`、`<`、`==` | 同左 |
| 经验证的 RTL、GTECH 或明确映射的预映射移位、多比特位运算 | 紧凑小圆圈，中央标 `<<`、`>>`、`&`、`^` 等记号。移位量保持单独的引脚角色 | 同左 |
| 输入和结果均为单 bit、接口已验证的 RTL 与、或、异或表达式（含逻辑与/或） | 矩形，保留运算记号 | 对应的 AND、OR、XOR 门形，端点仍位于原测量引脚 |
| GTECH MUX 或由已知上游约定明确映射的预映射 MUX | **MUX 梯形**。数据从左入，选择端从顶入，结果从右出 | 同左 |
| 普通门级 MUX | **矩形**，标 `MUX`。数据和选择端均从左入，结果从右出 | **MUX 梯形**。数据从左入，选择端从顶入，结果从右出 |
| GTECH selector | 按已验证的接口生成选择器符号。单个 `SEL[3:0]` 画为一条 4 位选择总线，分立的 `S0`、`S1` 各画一个端口 | 同左 |
| 有可靠 D、CLK、Q 接口角色的 DFF | 方框内标 `DFF`、实例名和每个引脚的简明角色标签。完整引脚名、验证状态和已有时钟/复位证据可查看 | 同左，标题下有分隔线 |
| 其他已识别的门级单元 | 方框，标类型与实例 | 有约定门形的使用对应符号，如 AND、OR、INV。其余显示带类型的方框 |
| 未识别的单元或接口冲突的候选 | 方框，显示原始类型和实例。候选的验证状态与可靠连接可查 | 同左 |

RTL 表达式的运算种类来自语法。已确定的 `a+b`、`a*b`、`a<<s` 或多比特 `a & b` 可复用对应的圆形图元；单 bit `a & b` 等已验证表达式在 Conventional 模式下使用门形。只有 RTL 语法证据的三元表达式沿用随设置切换矩形/梯形的行为，选择端跟随最终外形。显式 DesignWare 模块和映射后的标准单元按其实际引用解析。DFF 在缺少时钟沿或复位属性时仍可显示已确认的端口角色，验证状态继续标为未验证。

画布、Inspector 和 Compare 读取同一份算子识别结果。两个实例可归入同一运算类别，比较时仍要区分原对象、实际位宽、符号性与连接。已有的手工标题和外形覆盖属于显示属性，保留其作用域与独立的原始类型记录。

Design Vision 将专用运算符号用于 GTECH 中的推断算子，显式例化的 DesignWare 模块另行处理。本项目沿用其按对象和引脚选符号的思路。小圆圈和梯形顶边接选择端是本项目的显示约定。公开的 8 位加减器实机例图使用带凹口的轮廓。[Design Vision 用户指南，第 90 页](https://www.scribd.com/document/990541226/Design-Vision-User-Guide#page=90) · [代尔夫特理工原理图，PDF 第 36 页](https://profile.iiita.ac.in/bibhas.ghoshal/COA_2021/tutorials/VLSI_design_flow_with_example.pdf#page=36)

MUX 的选择端由已验证的 `select` 角色决定，原名可以是 `S`、`SEL` 或库中的别名。图元、可点击的 pin 和导线使用同一个测量锚点。普通 MUX 切换到梯形时，控制线的最后一个非零线段从上方垂直接入，切回方框时从左方水平接入。相关端点移动时重算受影响的几何，几何相同的图可复用布局。Single、Compare 两侧、Adjust 和 SVG 都消费同一结果。

`Connections` 单独控制 Buses/Bits。总线视图用粗线并把信号名和声明范围标在线旁。32 位加法样例声明 `a[31:0]`、`b[31:0]`、`y[31:0]` 时，画一个小圆 `+` 和三条粗线。若实际结果声明为 `y[32:0]`，输出线标自己的 33 位范围。符号内部只表达运算。

RTL 组合表达式的默认框内标题只显示运算符，不重复赋值目标或宽度摘要；显式 Adjust 标题/标签仍按用户覆盖显示，时序存储单元保留实例名和控制信息。输出连接优先使用源 net 名及真实范围；匿名中间结果按 canonical 结构身份排序，生成 `n0`、`n1` 等短显示名（序号采用 36 进制并避开源 net 名），同一设计重排语句或切换视图时保持稳定，canonical ID 不变。算子与输出 net 的 Inspector 显示对应子表达式，展开详情可查看完整赋值表达式及源码位置。此规则在 Buses/Bits、Single/Compare、Focused 和 SVG 导出中共享。

在样例 01 中，按上游预映射约定将 `OP_MUX` 映射为 2:1 选择算子时，`u3`、`u5` 在两档都是梯形。对 `u5`，`A/B/Y` 各 2 位，`w13` 接顶部一位选择端。`Y` 向右送出 `w12[1:0]`，其中 `w12[1] → u3.B[1]`、`w12[0] → q2_reg.next_state`，另有 `sig → u3.B[0]`。只有普通 MUX 功能证据时，同一连接按门级 MUX 行展示。接口不足以确认 MUX 时按候选方框展示，并保留可证明的位连接。

复现预映射画法时，先从 `Settings → Cell Config → Import definitions…` 加载[样例 01 的上游类型定义](../../tests/fixtures/multibit/01_vector_mux_cell_config.json)，再打开[样例网表](../../tests/fixtures/multibit/01_vector_mux.v)。配置记录精确的类型、引脚角色和二进制选择编码。

## 9. 诊断、失败和降级

| 场景 | 处理与证据 |
| --- | --- |
| 算子候选的族未知 | 类型落在启用的算子命名范围（如样例的 `OP_XYZ`），但未命中已知族，报告 `operator-family-unknown` 并保留黑盒和可靠连接。普通未建模的宏或库单元沿用原有黑盒诊断 |
| 已知族接口冲突 | `vector-interface-mismatch`；保留未验证算子、逐条失败约束；不改写实际位宽 |
| 宽度/参数未知 | `width-unknown` 或明确参数诊断；保留 range/AST 和受影响连接边界 |
| 超宽/物化预算 | `vector-width-limit`，区分支持范围与详细显示预算；保留紧凑 bus |
| 语法/连接不支持 | `unsupported-pin-expression` 或表达式诊断；保留实例/赋值、span 及可靠子连接，不截取首标识符伪装成功 |
| 实际无驱动/多驱动 | 沿用拥有连接查询边界的诊断，新增精确区间；不能把本例错误 implicit 当成合法外部输入 |
| 旧 Simple 配置 | 一次迁移信息，不作为布局异常；显式新请求 Simple 则返回不支持错误 |
| 布局/渲染异常 | 既有操作边界记录原异常；当前任务失败和可恢复降级分开；取消/过期不记 error |

Parser/算法返回结构诊断；导入/图构建/工作区等拥有操作生命周期的边界向 Process Log 记录一次。字段包含 operation/code、document/revision、module/occurrence、view/Compare side、job/request、span、provider、预算及有界摘要；异常放 `details.error`，不保存完整源码/图/Session。日志故障不能遮蔽原异常。

新 code 和 operation 在实施 P0 固定注册/映射；原需求的六项 code 不是整个项目的唯一合法列表。采用逐用例允许/禁止诊断，不屏蔽现有有效诊断。浏览器验收实际检查 Log 详情及 JSONL 的字段、脱敏、去重和过期隔离。

## 10. Simple 移除设计

用户决定移除 Simple。P1 已先交付 D1，随后各阶段在 AnchorLayered 和 ELK 上实现并验证新的连接与显示能力。Simple 的退役基线留作历史证据。

1. 删除注册、选择项、`SimpleLayeredLayoutProvider` 和专属 `simple*.js`，同步清除工具/产品静态导入。
2. 失败链成为 AnchorLayered → ELK → 当前操作失败。取消不降级，两个 provider 各最多一次，不回环；临时降级不覆盖用户首选项。
3. 旧 Session 中所有 Simple 或非法首选项由配置迁移边界归一到 `DEFAULT_LAYOUT_PROVIDER_ID`，保留旧档实际写入的源输入、有效 roots、可映射的布线排除项和视口，重新计算布局并记录一次迁移信息。新 UI/远程/工具显式请求 Simple 或未知 provider ID 必须失败，不静默换成其他 provider；执行 ID 与返回/报告 ID 必须一致。只有缺省请求直接使用默认 provider。
4. 保留 AL Worker、ELK、Debug Adjust 及共享 routing/validation/spatial index；不能整删 `layout/layered/`。`focusedTreeBlocks` 中仍被 `legacy_measurement` 消费的拓扑成员分组继续生成 Focused `orderGroups`；已无运行时消费者的 balanced、membership-block 和 recursive tree 坐标放置算法已删除。分支与层次诊断统计迁至 `tools/layout_diagnostics/`，开发比较工具继续使用，运行时不导入诊断模块。
5. Golden/旧几何的读取兼容、legacy crossing fallback 保留；它们不等于保留 Simple 引擎。
6. 专属算法测试可退役，但其中覆盖通用不变量的断言需迁移到活动 provider；历史报告保留历史身份，不继续作为产品 release gate。
7. Windows/Linux 打包按源码树收集资源，必须实际清除专属运行时文件并重建验证；保留 ELK 许可和 AL Worker。
8. 更新现行规则、架构和教程中的布局回退说明。冻结基线与移除验收各有独立记录。

## 11. 分需求验收标准

详细用例和命令见[实施计划](../plans/multibit_netlist_implementation.md)。以下为独立完成条件，不能以截图符号正确代替连接或分析验收。

### R1：现有向量连接及 MUX 识别

| ID | 必须通过的断言 |
| --- | --- |
| R1-A1 | 原样例不改 `.Y(w12)`：`w12[0]` 真实驱动为 u5.Y，负载为 q2_reg.next_state；`w12[1]` 驱动为 u5.Y，进入 u3.B 的对应高位；无这两位的虚假 implicit source |
| R1-A2 | w10 的两位分别到正确寄存器；B 拼接中的 sig 保持低位，不与 w12[1] 互换 |
| R1-A3 | u3/u5 按源端口识别 2:1 MUX，A/B/Y=2、S=1，无 naming-interface-mismatch；不以拼接成员数计路数 |
| R1-A4 | 将 MUX 强制为黑盒/自定义分类时连接仍正确；分类和物理连接独立验证 |
| R1-A5 | 整根/显式切片等价输入、升序范围、escaped 标量、声明/实例乱序产生等价连接；源 IR 不变 |
| R1-A6 | 图、Inspector、Focused、Show Path、层次连接和 Compare 的真实驱动结论一致；实际坏连接仍有原位诊断 |
| R1-A7 | 对样例 01 的两个 q 输出位，转义标量和向量位在 assign 两端有独立身份，沿各自的 assign 可追到唯一寄存器 Q；显示或隐藏 alias 均无假多驱动、自环、重复边或串位 |

### R2：多 bit 支持及总线视图

| ID | 必须通过的断言 |
| --- | --- |
| R2-A1 | bus 模式普通多 bit input/output 每声明一节点，inout 双向边界共享同一信号身份；内部 bus 为连接，完整无分支向量不出现逐 bit 显示节点 |
| R2-A2 | scalar/bus/bit/slice/concat/repeat/literal/空连接、升降序和非零/负下标保持准确位序；同名 escaped 标量不与向量位碰撞 |
| R2-A3 | Split/Join 只改变显示；`y={a,b}` 的低位查询不能到 a；alias 开关和显示模式不改变驱动、可达关系或级数 |
| R2-A4 | 分段驱动不误报整根多驱动；相交部分明确诊断；未冲突部分仍确定 |
| R2-A5 | 65536 位与巨大复制采用紧凑表示；简单宽总线 alias 样例 bus 图不超过 8 节点/8 边；源 nets、AST、序列、临时引用和缓存对象数均不随声明位数隐式增长；多条小总线合计超物化预算也受保护；超限有诊断且无静默丢图 |
| R2-A6 | 参数/localparam 和不同实例覆盖有独立宽度环境；未知/循环参数有边界；不原地改模块 |
| R2-A7 | Single/Compare、层次、搜索、Focused/Show Path、Timing、Adjust、History、Session/Golden 和 SVG 均通过模式切换/恢复/取消验收 |
| R2-A8 | 相同输入/选项在声明、节点、边排列变化后保持稳定拓扑、标识和布局；路由硬约束不放宽 |

### R3：多 bit 运算语义与抽象符号

| ID | 必须通过的断言 |
| --- | --- |
| R3-A1 | 第 6.2 节每族都有正常/边界/失败 profile 用例；MUX/PMUX、bitwise/logic/reduce、一元/二元不混淆；未知接口明确未验证 |
| R3-A2 | 实例与 assign 表达式进入统一 operator 模型；支持优先级、结合性、cast、复制、切片和完整运算 token；未知表达式保留来源与边界 |
| R3-A3 | self/evaluation/connection width 可解释；宽窄目标、signed/unsigned 混合、常量、比较/归约/移位和三元均有固定预期，不使用“8 或 9 都可”断言 |
| R3-A4 | 多输出与控制端口、bus 粗线、位宽和切片标签正确，导出与画布一致。P6/P7 当时按固定几何验收，P8 两档外形和端口换边另按 R3-A8 验收 |
| R3-A5 | Inspector 显示运算、角色、实际宽度、signed 来源、原实例/表达式和行列、可信度/profile及冲突原因；不得因验证失败丢连接 |
| R3-A6 | 表达式稳定 ID 可搜索、选中、聚焦、比较、历史/存档恢复；重排语句后不以行号变化伪造新身份；没有虚构时序 |
| R3-A7 | 原十个脱敏样例可在干净离线检出中凭随附输入、profile、入口和预期分别运行，修订后的断言全覆盖。旧标量门级符号/来源/连接保持既有语义；规范化单测、mapped、浏览器失败链和离线发布均通过 |
| R3-A8 | 第 8.1 节的来源与模式矩阵、真实接线侧向、32 位加法和 `u5` 分流通过[P8 专项用例](../plans/multibit_netlist_implementation.md#55-p8-画布与连线验收)。截图、测量端点、实际路由和导出 SVG 相符 |

### D1：Simple 移除

| ID | 必须通过的断言 |
| --- | --- |
| D1-A1 | UI 和远程 provider 列表只有 AnchorLayered/ELK；产品运行时无 Simple 专属导入或模块 |
| D1-A2 | AL 失败最多降级一次到 ELK，最终失败保留正确状态和原异常；取消/过期不降级、不污染新图 |
| D1-A3 | 有版本和无版本的旧 Simple/非法首选项都迁移成功；显式 Simple/未知 ID 请求失败；旧 Simple Golden 在 AL/ELK 下恢复后验证新路由及 Reset，无法安全迁移的几何有说明 |
| D1-A4 | AL Focused、ELK、Worker、Adjust 共享路由和通用不变量测试保留并通过；专属测试移除不造成覆盖空洞 |
| D1-A5 | Windows/Linux 离线产物不包含专属模块，包含 ELK 许可及 AL Worker；文档标明实际移除状态，历史冻结证据保持历史身份 |

## 12. 对原合并稿的明确修订

| 原条目 | 本设计采用的口径 |
| --- | --- |
| 所有总线均无条件展开；MUX 被数成 4:1 | 当前是部分展开及裸总线/位选断连，另有标量接口拒绝；路数计数和连接问题分开 |
| `kind: operator` 为验收前提 | 验收语义 operator 元信息及显示；源实例保持 cell 拓扑身份，避免无关 API 破坏 |
| 每个内部 bus 都是一个可见节点 | bus 是语义信号，主要投影为连接；I/O 和必要 Split/Join 是节点 |
| 加法 8 或 9；8×8 固定 16 | 按明确的语言上下文/实例 profile；测试写明目标和求值宽度 |
| `$signed(a)+b` 固定 signed | 明确 b 的 signedness 和 cast 边界，按语言规则验收 |
| 样例 06 的 A=8、B=4 触发冲突 | 相同原文使用两套具名 profile 验收：允许混宽时接受；显式要求 A/B 等宽时报告 `vector-interface-mismatch`，保留实际宽度和连接 |
| `{LOGICAL_0,a[7:0]}` 宽 8 | 开启未声明常量 profile 时宽 9；声明同名信号时按声明 |
| 65536 位应超过现有上限 | 它恰好在旧展开上限。紧凑模型可精确表示 65536 和 65537，详细显示另受累计物化预算约束 |
| bit 模式无算子 | 不将算术综合为门；位模式只展开连接，旧标量门仍保持门符号 |
| 只允许六个诊断码 | 逐用例约束相关诊断，保留项目已有必要诊断并补齐新边界 |
| 所有未知都按正常输入/输出继续追踪 | 有证据的结构连接保留；未知方向/表达式以 boundary/cut 表示不完整性 |

## 13. 设计风险和验收证据

- PMUX、ADDC/TADD、向量 FA/HA 和特殊 DFF 的上游接口可能有多种编码。实施必须给每种支持的 profile 提供脱敏声明/实例证据；缺证据时保留未验证表示，不捏造行为，也不因此阻塞通用模型。
- bus 模式会改变可见端点和旧几何 ID；迁移必须以模式/投影版本和 source fingerprint 为边界，不能宣称旧 Golden 坐标原样等价。
- Show Path 的 wiring lane 映射、向量 alias 和区间多驱动是正确性重点，需先于外观验收；连接节点零级数本身不足以证明路径正确。
- 同机性能对照、失败边界、分阶段验证和离线包记录集中在 [实施计划](../plans/multibit_netlist_implementation.md#8-证据风险与完成记录)。
