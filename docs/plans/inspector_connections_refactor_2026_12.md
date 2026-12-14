# Netlist Inspector 连接显示专项检查与重构计划

2026-12-14，四个阶段均已完成。下文问题表与基线测量以 `a63acbc8` 为准，实施分支从 `185dd227` 开始。

## 实施与复核记录

1. **导航和位序已完成。** 首轮修正控制器过早访问服务与 Compare 父层 Focused 深度丢失。第二轮补齐过期来源和 Provider 同名目标保护，记录异步任务身份。168 项聚焦测试通过，父层、穿墙、Compare 故障恢复三组浏览器回归通过。故障用例核对原选区、对侧画布、单步撤销、Log 和 JSONL。
2. **端点与范围已完成。** 首轮补齐折叠别名、实际交集、原始槽位及引脚标记。第二轮修复共用引脚的布局数据缺少逻辑位号、多个别名无法翻页、过期端点误选单元的问题。201 项聚焦测试通过，浏览器验证两种模式的断续切片、选中引脚的实际颜色和可见别名切换。全量单测 4219 项通过，1 项仅适用 macOS 的测试跳过。
3. **显示段与来源已分开。** 首轮检查隐式端点、同名 Join、声明与位端点、补零和冲突。第二轮修正仅有显示证据时的计数、主干重复展开映射与异常去重。241 项聚焦测试通过，浏览器验证显示段两端、两个逻辑表达式、分支、同名 Join 和 FANOUT 在 Single / Compare、SVG / Canvas 的定位。严格综合网表 47/47 及三阶段双模式 282/282 通过。
4. **引脚表与分页已完成。** 首轮按原始引脚和位序合并相邻端点，保留断续、重复和多别名的精确目标。修复无会话适配器时的检查入口，切换页签只挂载一份引脚表。第二轮补齐 Provider 的模式和范围身份、同对象刷新后的页码校正、旧槽位失效和翻页恢复。282 项聚焦测试通过。故障注入连续失败两次保留第一页，恢复后清除提示，再次失败单独记录。Log 与 JSONL 中的作用域、堆栈及 cause 一致。

**交互复测。** 同一 1366×768 视口和 320px 右栏，详情可视区底部为 701px。EQ 首个目标顶部从 706px 移至 510px，103 引脚用例从 3831px 移至 525.5px。两者均可直接点击。在 206 引脚用例按 Next 再按 Enter，三页分别挂载 100、100、6 行，始终只有一张引脚表。另测 432px 右栏、760px 窄屏抽屉、父层入口、长转义名、100/101 行和 20/21 个目标。浏览器内直接调用 `ui page` 命令处理器验证可见列表归属，未接入网络传输。

**回归记录。** 在 mfs-remote 执行四次阶段验收，`npm test` 分别通过 4207、4219、4234、4256 项，均仅跳过真实 macOS 监听器检查。末轮运行 11 个专项浏览器脚本及工作台 10 项用例。一次 Playwright 观测中，选择 103、选择 206、Next、Enter、重新选择 206 分别用时 98、171、157、61、157ms，包含浏览器等待和往返，不作为硬阈值。默认 AnchorLayered 的 1024、4096、8192 单元基准均无布线违规。Windows 验证包以 `connections-20261214` 为后缀，复用服务器单测结果，启动检查通过，已核验 ZIP 摘要及 ELK 许可。

**先修正跨层误选、遗漏端点和驱动计数，再合并表格。** 本次记录 2 项 P0、6 项 P1、2 项 P2。用户看一行连接应能判断它属于哪个实例、实际连了哪几位、点击后会到哪里。现有实现把这些信息分散在引脚原文、图的端点、显示接点和 DOM 按钮中。直接按文字去重会丢失重复接线和同名实例。

本次聚焦右侧 Netlist 的 `Inspector → Connections`。覆盖 Single、Compare、Buses/Bits 及与该页签共用数据的远程查询。保留 [对象选择规范](../DESIGN_SPEC.md#3-对象选择与多级高亮)、[多位连接设计](../design/multibit_netlist_design.md)和[阶段 8 的层次边界](../STAGE_8_PLAN.md)。不改变画布的 Buses/Bits 设置、解析与推断、布局布线、AIG 高亮或其他页签的职责。

## 1. 复现与优先级

下表中“浏览器”指通过工作台导入 Verilog 后检查 DOM、可见文字或点击结果。“模型”指调用真实解析、建图和检查函数，“命令”指用现有测试夹具调用导航端口。P0 可能带用户沿错误信号继续追踪，P1 影响信息准确性或主要操作，P2 影响辨认和连续浏览。

| 编号 | 复现与结果 | 定位及原因 |
| --- | --- | --- |
| P0-1 父层同名误选 | 浏览器，样例 A。在 Compare B 侧双击 `inst.a` 进入子层，选 `g`，点 `child.a → top.b`。状态栏报告成功，模块仍为 `child`，选中本层 `b`，负载是 `g.A2`。 | [导航控制器](../../src/app/selection_navigation_controller.js) 57–75、265–287 读到了目标模块和路径，Compare 分支却只按本侧当前图的名称查找。Single 有独立的层次检查。 |
| P0-2 父层位序错误 | 浏览器，样例 B。Single 进入 `c` 选 `u`。Buses 的 Parent 只有 `child.y → top.b`。切换 Bits 后，`q[3]` 到 `q[0]` 的四个按钮都指向 `top.a[3]`。 | [图检查](../../src/analysis/graphInspector.js) 125–205 重新解析父子模块，端口名回退命中时用 `boundary?.sequenceIndex ?? 0` 选取第一个引用。区间检查 321–348 又固定返回空父层列表。 |
| P1-1 同一接线两端说法不同 | 浏览器，`wire n; BUF u(.A(a),.Y(n)); assign y=n;`。默认隐藏别名，选 `u` 的 Y 行显示 `n → -`，点线 `y` 却看到驱动 `u.Y`。对 `assign same=lhs==rhs;`，Pin signals 显示 Y 接 `same`，下表显示 `n0 → -`。 | [别名折叠](../../src/analysis/aliasNormalizer.js) 34–46 保留下游边名。[引脚查询](../../src/analysis/graphInspector.js) 451–480 以原始网名严格过滤。[信号摘要](../../src/analysis/signal_inspection.js) 67–78 另行采用直接赋值目标。 |
| P1-2 错把整段当明细 | 模型和 HTML，`BUF u(.A({a[7:6],a[2:1]}),.Y(y))`，查询 `a[7:0]`。两模式下两个 load 的 `requestedRange` 分别为 7–6 和 2–1，显示和链接均为 `a[7:0]`。把第二段改为重复的 `a[7:6]` 后两行仍显示相同内容。 | [区间查询](../../src/analysis/graphInspector.js) 326–337 共用选区目标。[连续汇总](../../src/analysis/signal_connection_summaries.js) 25–42 又将首条的范围、证明复制到汇总行。位明细 `u.A{3}`、`u.A{2}` 等只有文字不同，Connected 按钮都只携带 `cell:u`。 |
| P1-3 驱动数混算 | 浏览器，样例 C，选 Join 输出主干 `y[7:0]`。顶部 Driver 为 3，Attributes 的 Expression drivers 为 2。表里有 `Join.out` 和两个运算结果，映射表再次列出两段。 | [主干检查](../../src/app/netlist_object_inspection.js) 146–165 把逻辑驱动追加到显示段端点。[面板](../../src/ui/objectDetailsPanel.js) 24–31 按展示行数覆盖摘要，普通 net 的 Fanout 又取边数。三个数的单位不同。 |
| P1-4 可点击连接离首屏太远 | 浏览器，1366×768，Inspector 宽 320。复用[大引脚用例](../../tests/e2e/multibit_signal_inspector_e2e.mjs)的 102 个输入和 1 个输出。Pin signals 先排 100 行，首个本层连接按钮顶部在视口 y=3831。普通 3 引脚 EQ 也到 y=706，详情区底部在 y=701。 | [面板](../../src/ui/objectDetailsPanel.js) 32–68、92–118 在两页挂载同一份 Pin signals，Connections 再接独立分页的槽位表。大例子仅两份 Pin signals 就有 200 个表体行。主要障碍是纵向顺序。 |
| P1-5 相同链接指向不同目标 | 浏览器，复用[重叠切片用例](../../tests/unit/multibit_bus_adapter_inspection.test.js) 93–110。Split 的 `a[2]` 显示 `Join.2, Join.2`，提示文字也相同，实际分别通往 `l.A` 和 `l2.A` 的 Join。 | [适配器检查](../../src/domains/netlist/netlist_bus_adapter_inspection.js) 88–107 只描述相邻接点。[hub 检查](../../src/analysis/graphInspector.js) 518–525 已有真实接收端限定名，面板支持 `terminalLabel`。 |
| P1-6 来源查询与跟随不一致 | 命令，复用 [Provider 夹具](../../tests/unit/remote_provider_source_selection.test.js) 68–89，Single 对 `cell:roi-1` 做 `inspect connections`，将返回的 `child / u1` 下 `cell:tail` 目标原样交给 `inspect follow`，同一版本即报 `STALE_REFERENCE`。 | [读取](../../src/app/remote_netlist_inspection.js) 27–59 允许已验证投影，[跟随](../../src/app/remote_navigation_commands.js) 126–139 用当前模块的普通对象查询校验 origin，先于目标可见性检查失败。此例只证实来源校验分歧。 |
| P2-1 方向和名称难辨 | 浏览器，选总线输入端口 `a`，摘要写 Direction input，本层各行 Dir 写 output。相邻端点常出现 `a.a` 或 `a[7].a[7]`。 | [端口与端点](../../src/analysis/graphInspector.js) 102–122、495–502、552–565 分别表达模块声明、本层驱动角色和 `label.pin`。两个方向都合理，表头缺少参照。 |
| P2-2 翻页中断 | 浏览器，206 行连接，按 Next 到 101–200 后焦点落在 Previous，再按 Enter 回到第一页。另一个 103 引脚用例，Connections 翻至第 2 页时 Attributes 仍是第 1 页。 | [分页绑定](../../src/ui/objectDetailsPanel.js) 235–291 共用页码对象但只刷新当前面板，焦点取第一个可用按钮。两页独立阅读可以保留，需要让状态归属与 DOM 一致。 |

### 三个最小回归样例

分别导入三个模块组。A 在 Compare 选择 A 侧 `reference`、B 侧 `top` 并 Apply。B 通过双击实例进入明确父层上下文。C 选 Join 输出线，单独选择任一输入分支作对照。

```verilog
// A
module top(input a,b,output y); child inst(.a(b),.b(a),.y(y)); endmodule
module child(input a,b,output y); AND2_X1 g(.A1(a),.A2(b),.ZN(y)); endmodule
module reference(input a,output y); BUF dummy(.A(a),.Y(y)); endmodule

// B
module top(input [3:0] a,output [3:0] b);
  child c(.q({a[3:2],a[1:0]}),.y(b));
endmodule
module child(input [3:0] q,output [3:0] y); BUF u(.A(q),.Y(y)); endmodule

// C
module top(input [3:0] a,b,output [7:0] y);
  assign y[7:4]=a+b;
  assign y[3:0]=a*b;
endmodule
```

## 2. 建议的显示方式

固定头部保留来源、对象全名、复制及少量与选择相关的事实。长名称可查看原文，canonical 名独立保留。首屏优先提供一次可执行的追踪操作。以下为拟议内容顺序，示例取自实际用例。

```text
选择比较器 same                     选择 Join 输出 y[7:0]
Current module · Pin signals       Display segment · 8 bits
A   input   8 bits  lhs[7:0]       Join.out → y[7:0]
    From  input port lhs           Expression drivers · 2
B   input   8 bits  rhs[7:0]       [7:4]  (+).Y   ▸ Bit mapping
    From  input port rhs           [3:0]  (*).Y   ▸ Bit mapping
Y   output  1 bit   same           ▸ Join pins
    To    output port same
```

| 选中对象 | 首层内容 | 按需查看 |
| --- | --- | --- |
| Cell、hinst、表达式 | 一个原始 pin 一组，方向、实际位宽、原接线和可点击的线网、相邻端点一起出现。单连接直达，多段列出区间或可展开入口。仅标量时保持紧凑。 | 槽位、位序、多目标和别名。Attributes 仍有同源的只读 Pin signals 及推断、转换、源码属性。不能从形式宽度猜实际宽度。 |
| Port | 头部写声明方向，行内用“驱动谁 / 由谁驱动”说明本层角色。端口只显示一次名称，加类型区分同名 net。 | 精确位和相邻引脚。明确父实例时单列 Parent occurrence，顶层、仅选模块定义或进入子实例的内部方向均不冒充父层。 |
| 真实 net、选区和分支 | 按 Driver / Load 分组，列出相交区间和端点。覆盖不完整时明确标注。仅可布线的真实 net 保留 Route net。 | 只合并可证明连续且无歧义的映射。冲突、不连续、重复及部分结果直接保留明细。连续行可展开 Bit mapping。 |
| Split / Join 本体、合成主干、FANOUT | 本体以位映射为主。主干先给显示段两端，再单列可证明的逻辑来源。同一映射只展示一次。FANOUT 按显示邻接列目标，多个 Join 用接收实例和引脚限定。 | 区分 Unused、Outside view、Not routed 和证据不足。Join 链接仍落到 Join。没有独立路由权限的段不新增开关。 |
| Overview、跨层 Show Path、Provider | 保留专用来源与当前可执行的动作，如 Focus glue logic、Open in module。 | 区分“当前模式仅提供摘要”“来源不可用”“没有连接”。不能给没有源证据的投影生成本层目标。 |

**计数规则。** 逻辑端点按实例路径、方向角色、对象和原始引脚计数，端口按声明身份计，表达式个数按表达式身份计。同一端点的多个位段保留各自映射。显示段的相邻端点、逻辑驱动、覆盖位数与边数分开标注。只有明确展示边数时才沿用按边统计的 Fanout。多来源覆盖不同位时不能提示多驱动冲突，冲突依据逐段的 driverCount。部分结果只列已知数量和覆盖状态。分页、展开、切换 Buses/Bits 都不应改变已证实的逻辑事实。

**去重边界。** 只在展示投影内合并角色、对象、槽位、重复位置、位序、作用域和目标均相同的记录。重复操作数的两次使用、同名转义标识符、同一模块的不同实例、一个单元的不同 pin、同网的不同 Join 必须可区分。让端口标签简洁可以在 UI 投影实现，保留原始查询字段及 [现有查询断言](../../tests/unit/graph-inspector.test.js)。

## 3. 代码边界与迁移顺序

现有主链为 [Inspector 控制器](../../src/app/inspector_controller.js) → [对象检查适配](../../src/app/netlist_object_inspection.js) → 图、区间或显示接点查询 → [面板渲染及绑定](../../src/ui/objectDetailsPanel.js)。单独核对 [Provider 来源](../../src/app/provider_source_inspector.js)、远程查询、[页签控制器](../../src/ui/inspector_tabs_controller.js)和[远程翻页](../../src/app/remote_panel_commands.js)。下面各步可独立回归。先用最小失败用例固定预期，再修改拥有它的边界。

### 第一步　保护导航和位序（P0-1、P0-2、P1-6）

1. 在 `selection_navigation_controller.js` 的名称查询之前校验来源侧、文档版本、目标模块、根和分段的 occurrence 路径。先禁止跨层目标命中当前层同名对象。合法跨层导航复用 [Compare 单侧候选提交](../../src/app/compare_pin_hierarchy.js)和[历史事务](../../src/app/pin_hierarchy_workbench.js)，补齐 net 目标的准备、确认和定位。切换失败或当前模式不支持时保留原选区并解释原因。原有穿墙仅定位节点，不能直接把 net 当节点提交。
2. 由 Netlist 领域侧复用 [实例化层次模板](../../src/domains/netlist/hierarchy_connectivity.js)和[端口穿墙](../../src/domains/netlist/pin_hierarchy_jump.js)已有的端口绑定。一次读取对应实例的参数、声明方向和位置，再提供给节点、端口组、net 和区间查询。消除默认取首位、从显示名猜 bit 和分支各自决定是否传入父层上下文的逻辑。不能证实时给出不可跳转原因。避免每次点击重建全设计模板，禁止 analysis 反向依赖 domains。
3. 把 Provider 和远程的目标作用域补全逻辑收为共享纯函数，逐层覆盖精确行、汇总、展开位、父层与相邻目标。跟随操作先验证来源投影和版本，再检查目标及命令能力。区分已过期、不可见和不支持的动作。保持 Focus、编辑与跨侧访问限制。

**退出条件**　样例 A 点击父层目标后，B 侧到达 `top.b`，一次撤销返回 `child / inst`，A 侧画布和选区不变。样例 B 在两模式得到一致的逐位关系，`q[0]` 指向 `a[0]`。补反向声明、拼接顺序交换、参数宽度、转义斜杠、同模块多实例、无父层和无法证明的映射。Provider 目标原样回传验证成功与拒绝两条路径，旧版本不得改变当前选择。

### 第二步　统一端点与范围证据（P1-1、P1-2）

- `analysis` 保留精确 `connections` 和原始 pin 接线。给记录补齐原始 pin 身份、槽位、作用域、选区、实际交集、来源区间、证明及目标，字段按证据提供。利用 [已有区间索引](../../src/netlist/signal_connection_query.js) 与已折叠别名映射，保留无区间索引的标量路径。按方向、槽位和已证实的别名匹配邻接，保留同 pin 多网、自环、可见 assign 与真实 BUF。禁止直接删掉网名过滤。
- 区间标题用选择范围，明细行按交集生成标签与目标，汇总行由所有成员重算覆盖并引用原行。保留现有连续性、方向和冲突检查。用结构化目标传递可证实的 `terminalId` 与信号范围，复用 [引脚命中映射](../../src/domains/netlist/graph_object_refs.js)。不得反解析 `A{3}` 字符串。一个可见 pin 承载多位时明确选择的逻辑位与共用实体。
- [远程检查](../../src/app/remote_netlist_inspection.js)继续返回精确记录，保持 `connections`、`pins`、`driver`、`load`、`peers:N` 及分页顺序。可读汇总和实际交集用于 UI 投影，兼容字段的语义不随 DOM 改版漂移。

**退出条件**　隐藏别名时按 `u.Y` 和 `y` 两端都能找到对方，显式别名时能追到 assign。分别核验间断、重复、连续、反序和预算截断的显示、点击与原始记录。点击相同单元的不同位能区分逻辑端点，缺证据时明确只定位单元。

### 第三步　分开显示段和逻辑来源（P1-3、P1-5、P2-1）

- 在 `domains/netlist` 以纯函数组合当前选区已取得的证据，产出有明确含义的分组、计数、目标和可用操作。普通对象取完整逻辑图，显示接点取本侧显示图，合成主干只通过可证明的 `logicalSignalRange` 补充来源。既有图与检查结果保持不可变。共享端点描述规则，hub 与 Split 使用相同的 Join 接收端限定名。
- `netlist_object_inspection.js` 删除主干驱动行拼接。`objectDetailsPanel.js` 删除以 `pin === "driver"` 扫展示行、识别英文键名再改写统计的逻辑。UI 只消费分组、数值与文本，保留 [HTML 转义](../../src/ui/html.js)。兼容旧入口的适配集中在一处，避免一边切换到新统计、一边继续旧计数。
- 共用一次选区解析结果。引脚、区间、声明和合成段的身份也提供给 Attributes。属性过滤、源码归属、类型定义由 Attributes 专项处理。Analysis 保留 Traversal 和可达性，不把传递可达节点当直接负载。Timing 与 Debug Adjust 维持独立权限和绑定。

**退出条件**　C 的显示段只有一个 Join 输出和一个负载，逻辑区有两个可点击表达式，分支各自只有一个。补零段不能指向算子。增测 `child inst(.p({m,y[3:0]}))`，其中 `m` 另由 BUF 驱动，`y` 为模块输出。子端口 p 为输入时低半段无驱动，为输出时只有 m 出现双驱动。两模式下不把隐式占位、另一负载或 Join 计作真实驱动。Split 同名按钮具有可辨认的文本和可访问名称，目标 ID 保持不同。

### 第四步　合并首屏内容和分页控制（P1-4、P2-2）

- 先在 `objectDetailsPanel.js` 的原有入口替换单元表，按原始 pin 关联端点。适合一行的直接展示，复杂拼接允许换行，槽位细节按需展开。Pin signals 失败时仍能访问精确连接。父层、主干、显示接点沿用独立分区，长表前提供跳到父层的入口。固定摘要不铺开全量名称列表。
- 表格、展开和分页共用列表控制。按文档版本、侧别、模块与实例路径、选区和展示模式隔离状态，页签和列表分开记页码。展开项使用稳定行身份，彻底替换选区时清理。同对象刷新后校验页码和目标仍有效，再恢复滚动。与 Attributes 共用一套引脚数据和分页机制，仅活动页签挂载大表。保留 `ui page` 的可见列表引用和既有页码约定。
- 连接、引脚、映射与层次表每页最多 100 行，每组目标最多 20 项。翻页让新页首行和同方向操作可达，避免固定摘要遮挡。详情展开只生成当前页，关闭即释放。保持 Route net、Timing 和编辑控件的事件绑定。翻页及切换页签不重新查询全图、调度布局或写入历史。

**退出条件**　在 1366×768、320px 宽的同一环境下，EQ 和 103 引脚用例首个追踪目标的可点击区域位于固定页签下方、详情可视区内。再验宽面板与窄屏抽屉、长转义名、100/101/206 行和 20/21 个目标。连续 Next、Enter 能到第三页。两页均能查到 P101 和 Y。检查真实位置、焦点和点击结果，不只查 HTML 字符串。

## 4. 验证与失败处理

基线使用 mfs-remote 的 Node 24.16.0 与 Chrome 146。下列 15 个单测文件共 124 项通过，4 个已有浏览器脚本通过。第 1 节的补充探针独立执行，揭示了当时断言的缺口。重构后结果见文首的实施与复核记录。

本次临时目录为 `/home/wzh/my_code/netlistGraphBuilder/connections_review_20261214_QKNeNrIY`。回归结果在 `review_unit.log`、`browser_repeat.log` 和 `pin_hierarchy_browser.log`。区间查询和命令栈见 `inspector_range.log`、`remote_probe.log`。

检查期间工作区另有建图和遍历改动。取当时工作区的源码及更新后的图检查测试，在独立子目录 `review_check_U0RTM0aw` 复查。同组 15 个文件现有 126 项通过，浏览器仍复现 A、B、C、别名、Split 标签、长表位置及键盘翻页问题。见 `current_unit.log`、`final_review.log`。临时脚本未加入产品测试。

| 阶段 | 优先扩充的现有测试 |
| --- | --- |
| 第一步 | [跳转](../../tests/unit/selection-navigation.test.js)、[引脚](../../tests/unit/pin_hierarchy_jump.test.js)、[多位消费者](../../tests/unit/multibit_consumers.test.js)、[Provider](../../tests/unit/provider_source_selection.test.js)、[远程来源](../../tests/unit/remote_provider_source_selection.test.js)。浏览器扩充[父层导航](../../tests/e2e/inspector_hierarchy_navigation_e2e.mjs)和[穿墙](../../tests/e2e/pin_hierarchy_jump_e2e.mjs) |
| 第二步 | [图检查](../../tests/unit/graph-inspector.test.js)、[区间明细](../../tests/unit/signal_connection_summaries.test.js)、[引脚索引](../../tests/unit/inspection_commit_work.test.js)、[算子](../../tests/unit/multibit_operator_inspector.test.js)。对比精确记录、展开记录和实际导航结果 |
| 第三步 | [主干](../../tests/unit/multibit_expression_trunk_inspection.test.js)、[Split / Join](../../tests/unit/multibit_bus_adapter_inspection.test.js)、[hub](../../tests/unit/fanout_hub_inspection.test.js)。浏览器扩充 [FANOUT 导航](../../tests/e2e/fanout_hub_inspection_e2e.mjs)，覆盖 Single、Compare、SVG、Canvas |
| 第四步 | [信号](../../tests/unit/multibit_signal_inspector.test.js)、[面板](../../tests/unit/inspector-panel.test.js)、[页签](../../tests/unit/inspector-tabs-controller.test.js)。[信号浏览器测试](../../tests/e2e/multibit_signal_inspector_e2e.mjs)保留双入口和位宽断言，将同时存在两个完整 DOM 副本的断言改为逐页核验 |

**每步随改动验证失败路径**，遵循[日志要求](../SKILLS_AND_RULES.md#7-错误日志开发与验收要求)。

- 导航失败由导航操作记录一次，原视图、对侧与历史不变。主动取消、被取代及没有父层均不报错。Provider 的版本失效测试保留跨文档、跨侧拒绝，远程命令仍由命令边界记录。
- 引脚摘要、连续汇总、主干映射及 hub 分别注入异常，验证回退到精确行、显示段端点或逻辑网。复用现有 `netlist.inspector.*` 操作和对应 code。主干内部的逻辑汇总失败要能与适配器缺失区分。按侧、图、操作与对象合并连续失败，成功后可重新报告。当前汇总用图级 WeakSet，须测同图两条不同 net 和恢复后再次失败。
- 核对 Log 详情和 JSONL 中的 `details.error`、stack、cause、文档版本、侧别、实例路径、对象和恢复结果，异步操作附任务身份。记录经过现有有界脱敏，日志接收失败不得影响回退。若对象检查失败，不能让上一对象的链接继续在新选区下可操作。

**集成验收**　运行聚焦测试、`npm test`、`npm run test:architecture` 与 `npm run test:docs`。覆盖 Whole、Focused、Show Path、显示与隐藏别名、关布线、历史恢复和 A/B 同名不同来源。检查输入不可变，改变排序时补排列测试。涉及复杂度敏感查询时跑 `npm run benchmark`，记录首屏、翻页与重复选择的挂载量和延迟。影响综合网表路径时跑 `npm run test:mapped-cases`，全图严格 47/47 加三阶段双模式 282/282，每配置 45000ms，零硬违规、无回退。发布输入变更时执行 `npm run release:windows` 并检查离线资源及 ELK 许可。实际交互变更随实施同步设计规范、使用指南和排障路由。
