# Netlist Inspector 的 Attributes 专项检查与重构计划

2026-12-14 · 三批已实施，每批完成两轮检视与修复。复现基线为 `a63acbc8`，下文行号均指该版本。

**建议先保证属性属于当前选区，再精简同屏重复，最后减少隐藏内容的渲染量。** 本次复现了选中一根线却看到上一根线的属性、切片带出范围外的注释，以及整组属性值被裁掉。仅按字段名合并会把这些错误隐藏起来，也会丢掉真实的同名记录。

范围覆盖右侧 Netlist 的 Attributes、固定摘要、共享的 Pin signals、左侧 Design 模块属性及相关远程读取。保持[选择与多级高亮规范](../DESIGN_SPEC.md#3-对象选择与多级高亮)、[多位信号身份](../design/multibit_netlist_design.md)、[单元识别原则](cell_recognition_refactor_2026_12.md)和[库信息要求](input_metadata_requirements_2026_12.md)。连接目标、层次跳转和驱动统计由 Connections 专项负责。AIG 使用自己的 Source 面板。

## 1. 优先处理会误导判断的问题

“浏览器”指 Chrome 导入实际 Verilog 后点击工作台。“模型”指调用真实解析、建图、检查函数，必要时调用工作台面板渲染函数。“静态”指代码路径审查，仍需集成验证。

| 优先级 | 复现及影响 | 责任位置 |
| --- | --- | --- |
| P0 选区与旧内容错位 | 浏览器，样例 A。先点 `y` 再点 `constructor`，出现 `TypeError: (entries \|\| []) is not iterable`，面板仍显示 `y / tag=yes`。模型中 `toString` 和 `__proto__` 同样触发，只有 `__proto__` 带注释时又会漏掉该条。 | [建图 collectNetAttributes](../../src/netlist/graph.js) 451–453、506–513 写普通对象。[属性收集](../../src/analysis/graphInspector.js) 397–419 直接读继承键并迭代，异常发生在替换详情前。 |
| P0 选区内外混用 | 浏览器，样例 B。选 `data[15:8]`，Signal 的 8 bits 正确，却同时列出 `inside` 和 `outside`。模型中选单 bit 也可混入其他位。反向问题出现在[紧凑分支样例](../../tests/unit/multibit_signal_inspector.test.js) 133–145，给 `data` 和 `data[65535]` 加注释，选 `data[65535:32768]` 两条都消失。 | [图检查](../../src/analysis/graphInspector.js) 256–265、313、348、397–419。区间路径只传 signalId，丢了上下界。直接边路径按名字查，只识别单 bit 后缀，漏用 signalSpan。 |
| P0 不同声明混用 | 模型，同时声明 `wire [1:0] data;` 和 `wire \data[1] ;`，各自连接 BUF，给 `data[1]` 与 `\data[1] ` 分别标记 bit、escaped。Bits 下真位拿到两条，转义标量为空。另将注释目标写成 `data[6:4]`，检查 `data[1]` 也能看到该条。 | [目标语法](../../src/parser/netlistAttributes.js) 62–140 有转义和范围信息，[注释绑定](../../src/parser/verilogParser.js) 945–975 先按同名命中，仅有部分目标保留 bitTarget。建图未沿用[连接解析](../../src/netlist/connection_resolver.js) 244–267 的消歧身份。 |
| P1 端口组与主干漏项 | 模型，给 `input [7:0] data` 的 7、1 位各加一条 port 属性。整组 Buses 得两条，Bits 只得第 7 位，反转节点数组后为零。给 [Join 用例](../../tests/unit/multibit_expression_trunk_inspection.test.js) 的 `y` 加 net 属性，主干有 `logicalSignalRange=y[7:0]`，页内可见表达式，缺失注释。 | [端口端点](../../src/netlist/connection_resolver.js) 475–482 已按位过滤，[端口组](../../src/analysis/graphInspector.js) 113–121 仅读首成员。[主干](../../src/app/netlist_object_inspection.js) 146–165 以合成名查属性，逻辑查询只补表达式和驱动。 |
| P1 无法辨认归属 | 模型，样例 C。隐藏别名后从两端查询都得到 `keep=true` 和 `keep=false`，顺序随入口反转，页面看不出值来自哪根线。 | [别名收集](../../src/analysis/graphInspector.js) 397–420 合并时未带来源名，[分组](../../src/ui/attributesPanel.js) 3–22 又只留下类别、键、值。 |
| P1 推断与展示覆盖矛盾 | 模型，给 `MUX2 u(.A(a),.B(b),.S(s),.Y(y))` 的 `cell:u` 设 `inferenceSource=custom-source`、`subtitle=displayed`。摘要 Inference 为 rule，展开同名行却是 custom-source，Cell type 为 displayed，Original type 为 MUX2。 | [实例覆盖](../../src/netlist/graph.js) 534–548 保留原推断。[摘要与证据](../../src/analysis/graphInspector.js) 42–79 分别读不同来源，标题未区分显示覆盖。旧档也能携带覆盖。 |
| P1 选中表达式却可编辑类型 | 浏览器，`assign z=a+b;`。摘要 Kind 为 expression，属性页提示没有 Instance attributes，点击 Edit cell type… 打开 ADD、Instances 0。本次只打开查看，未保存。 | [选区装配](../../src/app/inspector_controller.js) 232 对表达式传 null，[类型编辑器](../../src/app/cell_config_controller.js) 17–28、169–171 又回退到 Single 的 cell 节点。按钮和执行入口需共用资格判断。 |

### 可直接核对的输入

每段独立打开。B 选择分支，可再选主干验证范围差异。C 在模型层分别查询两个名字，再切换显示别名作对照。

```verilog
// A
module names(input constructor, output y);
  // net: y, type = attr, tag=yes
  BUF u(.A(constructor),.Y(y));
endmodule

// B
module span(input [63:0] data, input [63:0] mask, output [63:0] y, output [7:0] part);
  // net: data[12], type = attr, tag=inside
  // net: data[2], type = attr, tag=outside
  wire [63:0] a, b, c;
  assign a=data^mask;
  assign b=a+mask;
  assign c=b<<2;
  assign y=c|data;
  assign part=data[15:8]^mask[7:0];
endmodule

// C
module aliases(input a, output y);
  // net: raw, type = attr, keep=true
  // net: alias_w, type = attr, keep=false
  wire raw, alias_w;
  assign alias_w=raw;
  BUF u(.A(a),.Y(raw));
  BUF v(.A(alias_w),.Y(y));
endmodule
```

### 内容堆叠与可见性

Chrome 1366×768，Inspector 宽 320px。沿用[多位引脚浏览器样例](../../tests/e2e/multibit_signal_inspector_e2e.mjs)的 `CUSTOM_MACRO one`，P0 至 P101 接 8 位 a，另有输出 Y。给实例加 91 条同类注释，首键分别用 40 个和 8 个连续 K。

| 优先级 | 实测 | 原因与约束 |
| --- | --- | --- |
| P1 整组值被裁掉 | 40 字符键时面板内容宽 349px，首个值起点超出右边界 22px，值列宽 0。8 字符对照组值列宽 222px。 | [样式](../../styles.css) 1149–1165、2141、2152–2167。自动键列受最长键支配，只有值列可断行，外层又隐藏横向溢出。限定属性与证据区的键列，键值均允许换行，极窄时上下排列。 |
| P1 翻页后找不到内容 | 短键对照组滚至 P96–P99 后按 Next。第二页已有 P100、P101、Y，可见行数为 0。焦点在固定页签下沿上方 2029px 的 Previous。再次点同一对象，页码退回 1。 | [列表绑定](../../src/ui/objectDetailsPanel.js) 235–259、288–296 替换局部 HTML 并阻止焦点滚动。[页签控制器](../../src/ui/inspector_tabs_controller.js) 54–99、143 对子树更新恢复旧滚动位置。仅断言 innerText 含 P101 会放过此问题。 |
| P2 默认顺序与挂载量 | 改为 205 个输入、1 个输出、205 条注释。属性页开头排了 100 行引脚，两个页签共挂载 200 行 Pin signals，205 条注释全在 DOM。折叠推断详情同样预先生成。 | [详情装配](../../src/ui/objectDetailsPanel.js) 32–49 生成一次引脚 HTML、插入两次。[属性区](../../src/ui/attributesPanel.js) 54–88 依次追加信号、对象、模块和推断。计数说明挂载规模，尚未测量选择延迟。 |

### 静态风险与文档偏差

- **空态。** [实时来源](../../src/app/provider_source_inspector.js) 43–65 在快照失效或异常时标明不可用，[跨层路径](../../src/app/inspector_controller.js) 244–255 只有投影摘要，[聚合连线](../../src/app/netlist_object_inspection.js) 114–137 只有样本。三者都可能被 [Attributes](../../src/ui/attributesPanel.js) 62–74 解释成已查无属性。当前还用信号 HTML 是否为空来决定是否显示空态。整组端口的 `kind=port` 没有对应的 Port attributes 标题。
- **Compare 来源。** [Design 摘要](../../src/app/inspector_summary.js) 20–29 按名称在全局 design 查两侧模块，[模块呈现](../../src/ui/attributesPanel.js) 39–46 优先用其属性，空数组也会盖住本侧图。[快照对比](../../src/app/provider_snapshot_view.js) 22–27、55–61 允许两侧独立来源。需用同名不同版本验证，尚未证明真实历史快照串值。
- **输入说明。** [导入指南](../guide/02-import-and-libraries.md#24-支持的-verilog-语法与注释属性) 中的 `// module: t : attr, tag=yes` 形式实测不能解析。[解析器](../../src/parser/netlistAttributes.js) 162–183 和[现有用例](../../tests/unit/netlist-attributes.test.js)使用 `// module: t, type = attr, tag=yes`。实施时修正文档示例，不扩展语法。

## 2. 哪些内容保留，哪些合并

固定摘要回答“选中了谁”，Attributes 回答“有哪些声明、注释和推断依据”，Connections 负责“接到了哪里”。页签名、快捷键和首选页保持不变。以下为拟议展示顺序。

| 位置与对象 | 默认可见 | 展开或翻页可见 |
| --- | --- | --- |
| 固定摘要 | Single 或 A/B、模块及实例路径、名称与复制、对象种类。端口给声明方向，线段给所选位宽，真实单元给原始类型、分类与推断来源，命中 Liberty 时保留库名及文件。 | 完整 canonical 名。去掉端口上的 `Gate INPUT / Cell type - / Inference -`。Provider 路径已有来源行，摘要不再重复同一路径。 |
| Cell 与子模块实例 | 本实例的 Instance attributes。子模块另列 Module attributes 和被引用模块名，各自显示条数。无库普通门沿用摘要，避免再列一次 Inference。 | 每条注释的来源与行号。保留自定义键原文，包括名为 Gate、Inference 的注释。和系统推断分区。 |
| 表达式、已识别算子与库单元 | 优先列 Definition & inference 概览、实际转换、未验证接口或首条诊断。表达式不标成实例。多表达式驱动的 net 显示数量和 Connections 入口。 | Inference details 补充 profile、类型命中、原始函数、角色、符号来源、不同阶段位宽、完整赋值与其余诊断。实例有注释时仍独立展示。 |
| Net、端口、可证明来源的主干 | Signal 给名称及当前位宽。其下是匹配选区的 Net 或 Port attributes，必要时标注别名、原始位段和行号。输出 net 有表达式时保留定义概览。 | 多条来源分别可查。有明确归属才显示逻辑注释，纯接点与混合拼接保留映射入口。 |
| 多位引脚 | 两个页签都保留 Pin signals。Attributes 排在对象特有内容之后，短表直读，长表在标题显示条数并提供就近展开入口。 | 两页都能按原引脚检查方向、实际位宽和连接写法。Connections 提供跳转，Attributes 是只读视图。两页独立翻页。 |
| Navigator → Design | 当前模块或 A/B 各自的模块声明属性。 | 共用注释分组、长键排版和分页规则。保持与子实例引用的模块属性分离。 |

**用两组实测结果界定去重规则。**

1. 浏览器中 `assign less=$signed(a) < $signed(b);`，输入 8 位，输出 9 位。展开后，同一次 1 → 9 位零扩展出现于概览 Result conversion、明细 Result conversion、明细 Y conversion。[算子呈现](../../src/analysis/operator_inspection.js) 23–28 已在概览跳过合成结果，56–73 又把它写入明细。目标是保留一次结果转换，并在 Pin Y 保留结果角色及位宽。A、B 各自的 reinterpret 即使文字相同也要各保留一次。
2. 浏览器中命中 `demo.lib`，摘要有库与 Inference，概览有 Library logic，展开的五行又列四项已有事实，新增信息仅为 `Function RESULT = !(X Y)`。保留摘要、逻辑状态、可单独查看的库名与文件、原始函数。界面将同一状态和推断只列一次。实测 `u_child.keep=true` 与 `child.keep=false` 分属实例和模块，两条都正确。样例 C 的同名记录也都保留，分别标出 `raw` 与 `alias_w`。

**呈现规则。** 同一来源记录经多条映射抵达时才合并。注释保留声明身份、目标区间、类别、源位置和条目序号。不同目标、文件、行或同一行的不同条目均可追溯。对同一目标同键异值显示全部值及来源，标明“多值”，不自行推定优先级。推断按语义字段、对象、引脚或结果、转换阶段和证据身份去重。保留不同诊断、相等的不同阶段位宽、实际与形式位宽、完整赋值与子表达式的区别。不得按显示字符串、字段名或整页值做全局去重。

## 3. 分批实施与退出条件

### 第一批　修复属性查询与选区归属

- [x] 从样例 A 开始，先写失败回归。属性索引用能保留特殊自有键的纯数据结构，读取时检查自有键和数组，验证 structuredClone 与工作区快照。无记录返回已查为空。查询异常时仍显示本次对象身份和可用内容，明确标出属性不可用，禁止沿用前一对象的值。
- [x] Parser 仅保留注释目标的结构信息和原始位置。绑定时区分带终止空格的转义名、真选位和范围。保留[转义位兼容用例](../../tests/unit/netlist-attributes.test.js)中找不到精确声明时的旧写法。解析后的声明身份与连接解析器一致，旧记录只能按已有证据降级。
- [x] 从 graphInspector 提取纯属性查询。以选中声明和区间为输入，复用 [signal_connection_query](../../src/netlist/signal_connection_query.js) 与已折叠别名映射。根属性作用于该声明，位或区间属性只在相交时显示，保留原区间和方向。直接边、区间、整组端口、Join 主干走同一查询。组属性取整组声明，不能依赖首成员。合成主干仅借用已证实的逻辑范围，保持导航、路由和高亮身份。混合来源不猜根。按条目和相关区间处理，不展开整条宽总线。
- [x] 用[本侧来源查询](../../src/app/compare_source_scope.js)统一 Design 与 Inspector 的模块读取。Single、Compare 与 Provider 保持共享查询，来源过期时停止发布。

**通过条件**　A 不抛异常且不显示 y，B 分支只显示 inside、整段显示两条并标出目标，C 两个入口按确定顺序展示两条来源。打开可见 assign 后不跨未折叠连接合并。区间升降序、Bits/Buses、节点和边反序、同名转义标量、紧凑分支、无表达式主干、不同 occurrence 与 A/B 同名模块逐一核对。源 IR、图及覆盖保持不变。

**两轮检视**　第一轮修复非零起点声明和单位置范围的漏选、稀疏端口逐位重复扫描，以及来源失效后的发布。第二轮补齐旧图仅有 `bitTarget` 的降级和精确键优先级，防止非数组记录进入索引。两轮均复测属性归属、错误去重、恢复和过期选区。

### 第二批　划分展示职责并消除同屏重复

- [x] 保留 `inspection.attributes`、`moduleAttributes`、`definitionRows` 及完整的 `definitionPresentation` 证据。在生成推断事实时记录稳定语义标识，同一批事实派生现有完整字段和 UI 所需的增量明细。明确原始类型、语义推断来源和显示覆盖，差异单列为显示覆盖。保持[远程读取](../../src/app/remote_netlist_inspection.js) 65–69 的 `attributes` 与 `properties` 分工、字段和完整度。覆盖值的旧接口兼容单独断言。
- [x] 用一个纯展示函数按对象种类与数据可用性决定区块和顺序。显式区分已查有值、已查为空、当前投影未查询、来源不可用、不适用。仅在确实查过且没有其他信息时给一条简短空态。无关区块省略，避免叠加两条空提示。部分结果保留现有内容和可用的 Open in module。
- [x] [objectDetailsPanel](../../src/ui/objectDetailsPanel.js) 负责外壳与区块装配，[attributesPanel](../../src/ui/attributesPanel.js) 负责属性与证据呈现。取代 `signalDetails` HTML 参数兼作状态和展示的逻辑。复用 [html.js](../../src/ui/html.js) 转义所有名称、类别、键值、来源和诊断。Single/Compare 使用同一装配函数。沿用现有控制器和窄查询，避免在 main.js 增加业务判断。
- [x] 单独修复 Edit cell type… 的可用性和点击校验。显式清空目标时不能回退旧选区。表达式、投影摘要、真实子模块均不能打开类型编辑器。正常 primitive 的 Cell Config 保持可用，Adjust 仍只在 Debug 激活后开放。

**通过条件**　逐项验证第 2 节，普通 BUF 没有重复推断区，标量表达式不再出现空的实例属性，Library 函数原文和所有独立诊断可达。先保留 [MUL 的 4 行概览与 16 行完整证据](../../tests/unit/multibit_operator_inspector.test.js)。当可见明细改为增量时，将[浏览器原有 16 行断言](../../tests/e2e/multibit_operator_workbench_e2e.mjs)改成同时检查完整模型、展开前后可读证据的并集及重复次数。原始和展示契约分别测试。

**两轮检视**　第一轮修复同一来源在概览与详情中的重复、Compare 编辑查询越过受限状态边界的问题。第二轮核对不同阶段的转换、同文诊断与同名注释，按转换阶段和阶段内序号识别结果引脚的镜像记录。清空端口组的旧编辑目标并补测异常草稿清理与旧档覆盖。保留完整远程证据，浏览器同时核对 MUL 的 4 行概览、16 行完整证据和可见内容。

### 第三批　处理长内容、翻页与刷新

- [x] 长键裁切可与第一批并行修复。样式限定在对应区域，验证 320、336、560px Inspector 和 220px Navigator。覆盖超长类别、键、值、转义名、引脚名与函数表达式。值可读、可复制，不影响共享统计表和 Timing。
- [x] 和 Connections 专项共用一个分页与焦点实现。页码和展开状态按当前来源版本、侧别、模块与 occurrence、对象和选区、页签及列表隔离，只保留当前选择所需的临时状态。沿用既有 `data-inspection-list` 和[远程 ui page](../../src/app/remote_panel_commands.js) 可见列表规则。不要用可见名称充当状态键，也不把这些状态写入 Session 或 Golden。
- [x] 主动翻页让新页首行落在固定页签下，键盘焦点移到可见的列表标题或同方向的可见控件。同对象刷新保留有效页码、展开状态和阅读位置，列表缩短时收敛到有效页。换对象或来源后重置。页签控制器区分局部更新和整体替换，防止观察器写回旧滚动位置。保持复制、方向键、Home/End 和已绑定的独立控件。
- [x] 复用每页 100 行、关联目标 20 项的现有上限。建议注释按来源区块分页，先切页再按类别分组，跨页续显类别，避免每个类别各挂 100 行。按激活页签和展开状态挂载长表与推断明细。保留完整只读模型，切页不重算图或布局。先测初次选择、切页和重选的 DOM 行数与耗时，再决定是否延迟构造明细数据。

**通过条件**　重跑 103 引脚与 91 条注释场景，按 Next 后实际测量行框和焦点相对页签底边及面板底边的位置。重选保持第 2 页，另一页签首次仍在第 1 页。205 条注释可逐页读完，隐藏页不预挂第二份长引脚表。现有依赖隐藏区 textContent 的[表达式](../../tests/e2e/multibit_expression_labels_e2e.mjs)和[库读取](../../tests/e2e/liberty_stream_e2e.mjs)用例同步改为打开相应区域验证。

**两轮检视**　第一轮修复嵌套位映射的翻页状态和异步展开断言，检查长键、函数与层次来源。第二轮修复原生标题翻页后退出键盘顺序、同对象刷新时丢失展开状态、列表缩短后恢复过期页码，以及过期 Provider 结果发布。复测时 103 引脚场景的固定页签下沿为 436.5px，翻页后的焦点框在 491.5–517.5px，首行在 544–576px，面板下沿为 701px。重选保留第二页，另一个页签仍从第一页开始。

**性能观测**　205 条注释与 205 个输入、1 个输出，Chrome 1366×768，五次中位数。按下选择后首个稳定帧、打开 Attributes、翻页和重选分别从 54.7、34.9、29.3、38.8ms 变为 58.8、33.8、27.4、37.3ms。初次选择时间略增，不能据此推断整体提速。初选时 Inspector DOM 元素从 3,220 个降到 1,896 个，引脚行从 200 降到 100，隐藏注释行从 205 降到 0。打开 Attributes 后有 100 行引脚、100 条注释和 2,204 个元素。保持同步的完整证据模型，只延迟挂载 DOM。

## 4. 验证与交付

| 阶段 | 最少覆盖 |
| --- | --- |
| 查询与来源 | [属性解析](../../tests/unit/netlist-attributes.test.js)、[对象检查](../../tests/unit/graph-inspector.test.js)、[多位信号](../../tests/unit/multibit_signal_inspector.test.js)、[主干](../../tests/unit/multibit_expression_trunk_inspection.test.js)、[来源隔离](../../tests/unit/compare_source_scope.test.js)、[远程来源](../../tests/unit/remote_provider_source_selection.test.js)。新案例先证明能暴露基线问题，再做修复。 |
| 内容与操作 | [面板](../../tests/unit/inspector-panel.test.js)、[算子](../../tests/unit/multibit_operator_inspector.test.js)、[实时来源](../../tests/unit/provider_source_selection.test.js)、[类型编辑](../../tests/unit/cell-config-lifecycle.test.js)。覆盖别名开关、内置库、Liberty、Cell Config、未知单元、普通与 Debug 模式、旧档显示覆盖及失败空态。 |
| 真实工作台 | [页签](../../tests/unit/inspector-tabs-controller.test.js)、[引脚与总线](../../tests/e2e/multibit_signal_inspector_e2e.mjs)、[层次](../../tests/e2e/inspector_hierarchy_navigation_e2e.mjs)及算子、库浏览器用例。覆盖 Single 与 Compare A/B、Whole/Focused、Buses/Bits、SVG/Canvas、键盘与远程翻页。 |

每批按[日志验收要求](../SKILLS_AND_RULES.md#7-错误日志开发与验收要求)同步验证失败。纯查询保留原异常，拥有选区的工作台边界使用既有 Process Log 记录一次。关联 operation、code、文档与版本、视图及侧别、对象、区间、已有源位置、恢复结果与原始 `details.error`。复用 pin-signals、bus-trunk 和 Provider 的现有记录责任。注入异常后检查部分内容、恢复、去重、日志接收失败、Log 详情及 JSONL。正常空值、多值、取消和过期请求不记 error，旧请求不能覆盖新选区。不得记录完整网表或全量属性。

实施时每批跑 `npm test`，核对 `npm run test:architecture`。改动解析、建图等综合路径时跑 `npm run test:mapped-cases`，要求 47/47 严格回归及 282/282 完整矩阵，全图、每项 45000ms、零硬违规、无回退。复杂度敏感变动跑 `npm run benchmark`。涉及布局或路由再跑确定性与 fixture 不变量。发布输入变更跑 `npm run release:windows`。行为确定后同步设计规范、用户指南和必要的架构契约，跑 `npm run test:docs`。

### 本次检查记录

在 mfs-remote 的隔离快照 `/home/wzh/my_code/netlistGraphBuilder/attributes_review_20261214_Bv2sDxrc` 中完成。临时探针留在远端。查询与转义用例见 `review.log`、`review_ranges.log`，真实点击见 `review_ui.log`、`review_extra2.log`、`review_lib.log`，长键和翻页对照见 `wheel.log`、`normal.log`、`measure.log`。以下结果仅记录重构前的行为。

- 127 项聚焦单测全部通过，命令为 `node --test tests/unit/netlist-attributes.test.js tests/unit/*inspec*.test.js tests/unit/provider_source_selection.test.js tests/unit/remote_provider_source_selection.test.js tests/unit/remote_projected_selection.test.js tests/unit/liberty.test.js`。
- 原版浏览器脚本 `multibit_signal_inspector_e2e.mjs`、`multibit_expression_labels_e2e.mjs`、`multibit_operator_workbench_e2e.mjs`、`inspector_hierarchy_navigation_e2e.mjs` 通过。额外样例与几何检查暴露了第 1 节的问题。
- 原版 [liberty-e2e.mjs](../../tests/e2e/liberty-e2e.mjs) 默认窗口中，Liberty 浮层遮挡单元 u，点击超时。仅改临时副本初始窗口为 1920×1080 后通过。另在 1366×768 关闭浮层后核对了库名和原始函数。默认窗口用例仍需修正交互步骤并复测。
