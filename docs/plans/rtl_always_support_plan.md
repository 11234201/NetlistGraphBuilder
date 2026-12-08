# `reg` 与受限可综合 `always` 原理图支持实施计划（方案 B）

## 1. 背景与目标

当前解析器（[verilogParser.js](../../src/parser/verilogParser.js#L286-L288)）仅在端口头中接受 `reg` 修饰符，模块体内的独立 `reg` / `logic` / `supply0` / `supply1` 声明会被跳过并丢失位宽与 `signed` 属性；`always` 块落入 `skipStatement()`，不仅无法成图，遇到 `begin ... end` 时还可能破坏后续语句解析。

本计划目标是在**不破坏现有单向分层架构与结构化网表边界**的前提下：
1. 完整支持 `reg` / `logic` / `supply0` / `supply1` 信号声明；
2. 支持**受限可综合 `always` 子集**（时序 `always @(posedge/negedge ...)` / `always_ff` 与组合 `always @(*)` / `always_comb`），复用到现有多比特表达式与算子降级链路中；
3. 对齐主流 EDA 工具（DC / Design Vision、Vivado、Yosys、Verdi nSchema）的读图习惯，补齐 DFF 符号的时钟三角、低有效气泡与复位属性展示；
4. 对超出子集的行为级语法给出明确、有界的结构化告警并安全跳过，绝不臆造错误硬件。

---

## 2. 主流 EDA 工具 RTL 原理图画法调研

| 工具 | 时序原语与命名 | 复位 / 使能处理 | 组合分支 (`if`/`case`) | 符号与可读性约定 |
| --- | --- | --- | --- | --- |
| **Synopsys DC / Design Vision (GTECH)** | 通用 `SEQGEN`（`D`, `CLK/CK`, `Q`, `QN`, `CLR`, `PRE`, `EN/LOAD`） | 异步复位接 `CLR`/`PRE`；非全 0 复位值按 bit 拆成 `CLR`/`PRE`；使能可为 `EN` 或前端反馈 MUX | `GTECH_MUX2` / `SELECT_OP` 梯形选择器 + `ADD_UNS_OP` 等算子 | 时钟脚内侧画**触发三角 `▶`**；低有效时钟/复位/置位脚画**反相气泡 `○`** |
| **AMD/Xilinx Vivado (Elaborated)** | `RTL_REG_ASYNC`（异步复位）、`RTL_REG_SYNC`（同步复位） | 异步复位接 `CLR`/`PRE`；同步复位接 `SCLR`/`SSET` 或前端 MUX；条件保持优先提取为 `CE` | 统一展为 `RTL_MUX`（数据左入、选择顶/底入、输出右出） | 保持向量级（多 bit 一颗寄存器），带 `INIT` 等属性摘要 |
| **Yosys (`proc` / `show`)** | 粗粒度向量单元：`$dff`, `$dffe`, `$adff`, `$adffe`, `$sdff`, `$sdffe` | 通过参数 `ARST_POLARITY` / `ARST_VALUE` / `SRST_POLARITY` / `SRST_VALUE` / `EN_POLARITY` 统一表达任意常量复位值 | 2 路 `$mux` 与多路优先级 `$pmux` | **不把多比特寄存器按 bit 拆碎**，图面极紧凑，任意非零复位值（如 `8'hA5`）单节点可见 |
| **Synopsys Verdi (nSchema)** | RTL 寄存器/组合块符号 | 与 DC 一致的三角/气泡习惯 | 层次化/源码关联的 MUX 树 | 强调点击节点直接回溯到 `always` / `if` / `case` 源码行 |

### 本项目采用的融合画法（对齐 [multibit_netlist_design.md](../../docs/design/multibit_netlist_design.md)）

1. **向量级单节点寄存器（Yosys + Vivado 风格）**：
   - 一个 `reg [7:0] q` 默认降级为**单颗 8-bit 向量 DFF**，不因复位值是 `8'hA5` 而拆成 8 颗 1-bit `SEQGEN`；
   - 复位值、复位方式（`async` / `sync`）、极性与触发沿作为**有证据属性**保存在 `operatorInfo.properties` 中。
2. **DC / Verdi 标准视觉记号（增量扩展 [operator_symbol_primitives.js](../../src/domains/netlist/operator_symbol_primitives.js)）**：
   - `CLK` 引脚：有明确 `clockEdge` 证据时，在方框内侧绘制**时钟三角 `▶`**；`falling`（`negedge`）在框内叠加**反相气泡 `○`**（外部路由锚点不变）；
   - `ARST` / `SRST` / `ASET` / `EN` 引脚：有明确 `active-low` 极性证据时，在引脚内侧绘制**反相气泡 `○`**；
   - 引脚角色标签：`D`、`CLK`、`ARST` / `SRST`（或 `RST`）、`EN`、`Q`；符号摘要显示复位值（如 `rst=0`、`rst=8'hA5`）。
3. **条件保持与复位降级规则**：
   - `if (en) q <= d;`（缺省 `else` 或 `else q <= q;`）：优先提取为 DFF 的 **`EN` 引脚**，避免画出冗长的 `Q -> MUX -> D` 反馈环；
   - 顶层 `if (rst) q <= CONST; else ...`：
     - 若 `rst` 在敏感列表中（`posedge/negedge rst`）→ 映射为异步复位引脚 **`ARST`**（`resetKind: "async"`）；
     - 若 `rst` 不在敏感列表中且复位值为常量 → 映射为同步复位引脚 **`SRST`**（`resetKind: "sync"`）；
     - 同步控制的复位值非常量或位于深层分支时可降级为普通前端 **MUX**；敏感列表含异步控制沿但无法证明对应常量复位时，必须诊断并拒绝整块，不能丢弃异步语义。
   - 组合 `if`/`else if`/`else` 与 `case`：复用现有 `MUX`（Rectangles 下矩形、Conventional 下顶选梯形）和 `expression_graph.js` 算子（`+`、`−`、`==`、`<<` 等圆形图元）。

---

## 3. 语言子集边界（明确支持 vs 明确拒绝）

### 3.1 信号声明（全部支持）
- `reg`、`logic`、`supply0`、`supply1`（含 `[MSB:LSB]`、`signed`/`unsigned`、参数化范围、逗号分隔多声明）；
- `supply0` / `supply1` 保留声明并可提供隐式常量驱动（`1'b0` / `1'b1`，按声明宽度填充）；
- 声明内联初始化（如 `reg [3:0] q = 4'd0;`）继续发出 `unsupported-inline-assignment` 警告，不伪装成硬件复位。

### 3.2 `always` 受支持子集
1. **时序块**：
   - 头部：`always @(posedge/negedge clk)`、`always @(posedge/negedge clk or posedge/negedge rst)`（含逗号分隔 `or` / `,`）、`always_ff @(...)`；
   - 语句：`begin ... end`（含命名块 `begin : name`）、`if (...) ... else if (...) ... else ...`、`case (...) ... endcase`（含 `default`）；
   - 赋值：非阻塞赋值 `<=`，LHS 为完整 `reg` 信号（或常量单 bit/切片，按不重叠区间校验）；
   - 异步复位条件：支持 `rst`、`!rst`、`~rst`、`rst == 1'b0`、`rst == 1'b1`、`rst != 1'b0` 等规范形式，并与敏感列表沿极性一致校验（`negedge rst` 须对应低有效条件，`posedge rst` 须对应高有效条件；不一致报 `always-reset-polarity-mismatch`）。
2. **组合块**：
   - 头部：`always @(*)`、`always @*`、`always_comb`；
   - 语句：`begin ... end`、`if`/`else if`/`else`、`case`/`default`；
   - 赋值：阻塞赋值 `=`；
   - 路径完整性检查：所有被赋值信号在所有分支（含缺省赋值或 `else`/`default`）必须全覆盖；存在未覆盖路径时发出 `always-inferred-latch` 警告，不静默生成错误的纯组合电路。

### 3.3 明确不支持（安全跳过 + 结构化诊断）
- 循环与过程控制：`for`、`while`、`repeat`、`forever`、`initial`、`task`、`function`、`generate`；
- 仿真时序：`#delay`、语句内 `@(...)`、`wait(...)`；
- 复杂覆盖语义：同一块内对同一目标混用 `=` 与 `<=`（`always-mixed-assignment-kind`）；同一块内依赖前序阻塞赋值读回的复杂顺序覆盖链（首期报 `always-sequential-overwrite-unsupported`）；
- `casez` / `casex` 含 `?`/`x`/`z` 通配项（首期报 `always-unsupported-statement` 降级跳过）；
- 多 `always` 块驱动同一 `reg`（含交叉切片）：复用现有连接区间多驱动诊断，不静默覆盖。

---

## 4. 架构设计与模块改动清单

严格遵循 `parser -> netlist IR -> inference/analysis -> layout -> render -> UI` 单向数据流：

```mermaid
flowchart LR
  P["src/parser/\nverilogParser.js + always_parser.js\n(纯语法 AST, 无综合语义)"]
  IR["src/netlist/model.js\n(Module.nets + Module.alwaysBlocks\n源 IR 只读)"]
  LG["src/netlist/always_graph.js\n(纯函数降级为派生 DFF/MUX/Expr)"]
  EG["src/netlist/expression_graph.js\n(复用现有表达式求宽与降级)"]
  INF["src/infer/operator_profiles.js\n(RTL DFF/MUX 属性与接口校验)"]
  SYM["src/domains/netlist/\noperator_symbol_primitives.js\nnetlist_scene_presentation.js\n(时钟三角/低有效气泡/复位摘要)"]
  P --> IR --> LG --> EG --> INF --> SYM
```

### 4.1 Parser 层（`src/parser/`）
- **[verilogParser.js](../../src/parser/verilogParser.js)**：
  - `parseModule` 中将 `reg`、`logic`、`supply0`、`supply1` 接入 `parseDeclaration`，不再整句跳过；
  - 识别 `always` / `always_ff` / `always_comb` / `always_latch` 入口，委托给 `always_parser.js`；
  - 保留 `begin ... end` / `case ... endcase` 平衡跳过兜底，防止未知过程语句污染后续模块解析。
- **[NEW] `src/parser/always_parser.js`**：
  - 纯语法解析器，输出结构化 `AlwaysBlock` AST 到 `module.alwaysBlocks[]`：
    - `kind`: `"always" | "always_ff" | "always_comb" | "always_latch"`
    - `sensitivity`: `{ kind: "star" } | { kind: "list", items: [{ edge: "posedge"|"negedge"|"level", signal, span }] }`
    - `body`: 递归语句节点（`block`, `if`, `case`, `assign`, `unsupported`）
    - `span`: 完整源码行列范围
  - **边界约束**：不推断时钟/复位、不推断 DFF/MUX、不求值位宽。

### 4.2 Netlist IR 与降级层（`src/netlist/`）
- **[model.js](../../src/netlist/model.js)**：
  - `createModule` 增加 `alwaysBlocks: []`（兼容旧测试，可选空数组或按需挂载）；
  - `ensureNet` 支持 `declaredKind: "port" | "wire" | "reg" | "logic" | "supply0" | "supply1" | "implicit" | "literal"`，确保 `reg` 声明优先级高于 `implicit`、低于 `port`。
- **[NEW] `src/netlist/always_graph.js`**：
  - 纯函数 `lowerAlwaysBlocks(module, { resolver })`，不原地修改 `module`；
  - 核心步骤：
    1. **块分类与敏感列表分析**：区分时序块（1 个时钟沿 + 0~1 个异步复位沿，或 2 个异步控制时明确告警边界）与组合块（`@*` / `always_comb`）；
    2. **控制流树归约（按目标信号独立归约）**：将 `if`/`else`/`case` 树规范化为每个目标 `reg` 的条件决策树（Conditional Expression Tree）；
    3. **异步/同步复位与使能提取**：识别顶层异步复位、常量同步复位与纯保持分支（`EN`）；
    4. **确定性节点与线网生成**：
       - 生成派生 DFF 单元（`origin: "always"`, `cellClass: "operator"`, `alwaysOperator: { ... }`），端口使用稳定名称（`D`, `CLK`, `ARST`/`SRST`, `EN`, `Q`）；
       - 生成的中间条件/数据表达式直接挂接为 `unsupportedAssigns` 或交由 `expression_graph.js` 统一下降为 MUX + 算子，**零重复实现表达式宽度/符号分析**；
       - **排列无关稳定 ID**：节点 ID 由 `(scope, targetSignalCanonicalName, blockRole, structuralFingerprint)` 生成，不依赖 `always` 语句在文件中的先后顺序或行号；同名重复驱动使用多重集槽位并触发多驱动诊断。
    5. **有界保护**：限制单个 `always` 块嵌套深度、分支数与生成算子总数，防止畸形输入 OOM。
- **[graph.js](../../src/netlist/graph.js)**：
  - 在 `lowerGraphExpressions` 之前调用 `lowerAlwaysBlocks`（处理 `alwaysBlocks` 与 `supply0`/`supply1` 常量绑定），将其产出的派生模块传入 `lowerGraphExpressions` 统一完成表达式与 MUX 降级；
  - `getSemantics` 识别 `cell.alwaysOperator`（或复用 `expressionCellSemantics` 通道），返回精确方向、角色与 `operatorInfo`。

### 4.3 渲染、符号与 UI 层（`src/domains/netlist/`、`src/render/`）
- **[operator_symbol_primitives.js](../../src/domains/netlist/operator_symbol_primitives.js)** & **[netlist_scene_presentation.js](../../src/domains/netlist/netlist_scene_presentation.js)**：
  - 扩展 `dffRoleLabels` 支持 `ARST` / `SRST` 区分显示（无同步/异步证据时保持 `RST`）；
  - 当 `family === "DFF"` 且存在有证据的 `clockEdge` 时，在 `CLK` 引脚内侧绘制标准**时钟三角 `▶`**；
  - 当 `clockEdge === "falling"` 或 `reset`/`set`/`enable` 极性为 `active-low` 时，在对应输入引脚绘制**反相气泡 `○`**（复用 `.pin-bubble` 样式，新增 `.pin-clock-triangle` 样式）；
  - 在符号底部或副标题显示有界复位摘要（如 `ARST=0` / `SRST=8'hA5`），不覆盖显式 Adjust 标题。
- **[svgExport.js](../../src/render/svgExport.js)**：同步 `.pin-clock-triangle` 等内联 SVG CSS，保证离线导出与画布完全一致。
- **Inspector / ObjectRef / 缓存**：
  - 沿用现有 `expression` 窄引用或扩展 `always` 元数据，确保点击 DFF/MUX 可在 Inspector 查看来源类型（`RTL always_ff` / `RTL always_comb`）、触发沿、复位极性/值、源码行列和全部诊断；
  - 推进工作区/表达式语义缓存版本，避免旧缓存复用。

### 4.3.1 现有 Conventional 门符号排查结果与同步修复清单

针对 [netlist_scene_presentation.js](../../src/domains/netlist/netlist_scene_presentation.js#L166-L390) 与 [operator_symbol_primitives.js](../../src/domains/netlist/operator_symbol_primitives.js#L131-L141) 的现行代码逐项核查后，确认以下 **6 项视觉/几何问题**，将纳入本计划 Phase 4 同步修复（注：普通单输出反相门 `INV/NAND/NOR/XNOR` 的输出气泡已在 [nodeGeometry.js](../../src/layout/nodeGeometry.js#L107-L113) 中预留了 `+10px` 连接偏移，不会压线，无需破坏既有偏移契约）：

| 编号 | 现存问题 | 代码定位 | 修复方案 |
| --- | --- | --- | --- |
| **C1** | **XOR / XNOR 第二条弧线越出测量左边界（`-7px`）并与输入引线/引脚点打架**；且选中高亮漏掉外弧 | `netlist_scene_presentation.js` L241 (`left - 7`)、L39 (`withSelectionOutline`) | XOR/XNOR 主体轮廓整体右移 7px（`bodyLeft = left + 7`），外弧从 `left` 起画以完全留在测量框内；输入 `lead` 精确止于外弧；选中轮廓同步包含 `.gate-extra-shape` |
| **C2** | **BUF / INV 三角形标签居中（`x + width/2`）易撞破斜边** | `netlist_scene_presentation.js` L178 | 三角形门文字重心左移至 `x + width * 0.34`，并按该处有效内切宽度计算 `textFit` |
| **C3** | **Conventional 模式下丢失基础门的 Timing Badge（且无实例名提示）** | `netlist_scene_presentation.js` L169 (`useConventionalSymbol ? null : ...`) | 恢复 Conventional 门上的轻量 Timing Badge（放置在轮廓下方/外缘不遮挡门体），保证开启时序标注时不会丢失关键路径信息 |
| **C4** | **非中线输出引脚缺少贴合轮廓的引线（`lead`）** | `netlist_scene_presentation.js` L384 (`isOutput ? null`) | 对 `isOutput && py !== mid` 的端口也生成右侧贴合轮廓的 `lead`，避免多输出或 Adjust 缩放后输出点悬空 |
| **C5** | **反相气泡仅支持节点级 `outputBubble`，无法表达端口级低有效输入（`negedge clk` / `negedge rst_n` / 低有效 `EN`）或单端口 `QN`** | `netlist_scene_presentation.js` L379–L381 | 扩展为端口级极性/气泡标记：输入低有效气泡画在引脚内侧边缘（不改变外部路由锚点，保持 AnchorLayered/ELK 测量契约稳定），多输出单元支持仅对反相输出口（如 `QN`）画气泡 |
| **C6** | **Conventional 门类覆盖偏窄：DFF 仅多一条横线、缺时钟三角 `▶`；TRIBUF 仍画普通矩形** | `operator_symbol_primitives.js` L131–L136、`netlist_symbol_strategy.js` L5 | 有明确边沿证据的 DFF 增加时钟三角 `▶`；DFF/LATCH 的低有效控制使用气泡 `○`，level-sensitive LATCH 不画边沿三角；为已验证的 `TRIBUF` 补齐三态三角形符号（数据左入、使能顶/底入、输出右出） |

### 4.4 诊断与错误日志契约（遵循 [SKILLS_AND_RULES.md](../../docs/SKILLS_AND_RULES.md) 第 7 节）
- 固定新增诊断码（均带 `moduleName`、`span`、`severity: "warning"`、`partial: true`、`operation: "netlist.always.resolve"`）：
  - `always-unsupported-sensitivity`：不支持的敏感列表（如多时钟、复杂表达式敏感列表）
  - `always-unsupported-statement`：块内含循环、`casez`/`casex`、延时等不支持语句
  - `always-reset-polarity-mismatch`：敏感列表复位沿与 `if` 条件极性矛盾
  - `always-mixed-assignment-kind`：同一信号混用 `=` 与 `<=`
  - `always-sequential-overwrite-unsupported`：不支持的阻塞赋值顺序覆写依赖
  - `always-inferred-latch`：组合块未全路径覆盖（潜在锁存器）
  - `always-lowering-budget`：超出分支/节点安全预算
- 仅在 owning 边界向 Process Log 写入一次结构化记录，严禁把告警伪装成无错或把异常吞掉；Worker 内异常保留 `stack`/`cause`。

---

## 5. 分阶段实施路线

| 阶段 | 交付内容 | 核心验收标准 |
| --- | --- | --- |
| **Phase 0：契约与夹具** | 在 `tests/fixtures/rtl_always/` 建立 10+ 典型样例（纯 DFF、异步低复位、同步高复位、带 EN、非零宽复位、`if/else if`、`case` 组合块、Latch 警告、混合结构化网表+`always`、超集降级样例） | 样例覆盖全子集与失败边界 |
| **Phase 1：`reg` 声明 + `always` 解析器** | `verilogParser.js` 支持 `reg`/`logic`/`supply0`/`supply1`；新增 `always_parser.js` 输出纯语法 AST；`model.js` 支持新 `declaredKind` | `reg` 位宽/`signed` 完整保留；`always begin...end` 解析零错位；原有 `npm test` 全绿 |
| **Phase 2：时序 `always` 降级引擎** | 新增 `src/netlist/always_graph.js` 对接 `graph.js` + `expression_graph.js`；支持 DFF、`ARST`/`SRST`、`EN`、次态 `if`/`else`/`case` 树与稳定 ID | 单/多比特 DFF 拓扑、位宽、驱动/负载连接与 `signalConnections` 全部准确；乱序排列测试拓扑等价 |
| **Phase 3：组合 `always @(*)` + Latch 检测** | 支持 `always @(*)` / `always_comb` 的 `if`/`else`/`case` 降级为 MUX/表达式；全路径覆盖检测与 `always-inferred-latch` 告警 | 组合块无假 Latch；缺 `else`/`default` 精确告警并安全降级 |
| **Phase 4：DC/Vivado 风格 DFF 符号 + Conventional 门修复（C1–C6）与 UI/SVG 集成** | `operator_symbol_primitives.js`、`netlist_scene_presentation.js`、`svgExport.js` 绘制时钟三角 `▶`、端口级低有效气泡 `○` 与复位值摘要；同步修复 XOR/XNOR 外弧越界、BUF/INV 文字居中撞边、Conventional 时序徽章丢失、非中线输出引线与 `TRIBUF` 三态符号；Inspector 展示完整证据 | Rectangles & Conventional 两档、Adjust、Compare、Focused、Show Path、Timing Badge、SVG 导出一致；所有 Conventional 门无越界/穿线/撞边 |
| **Phase 5：全链路回归与日志门禁** | 单元测试、排列不变性测试、架构门禁、全节点映射网表回归、基准对比与 Process Log / JSONL 核验 | 全部门禁命令通过，无性能退化与架构越层 |

---

## 6. 验证矩阵

- 聚焦单测：`node --test tests/unit/always_parser.test.js tests/unit/always_graph.test.js tests/unit/always_symbol_rendering.test.js tests/unit/conventional_gate_symbols.test.js`
- 全量单测与架构依赖门禁：`npm test`、`npm run test:architecture`
- 排列不变性与确定性：新增 `always` 声明顺序与语句块顺序排列测试，验证节点 ID、拓扑与 AnchorLayered/ELK 布局完全稳定
- 综合网表回归：`MAPPED_CASE_NO_COLLAPSE=1 npm run test:mapped-cases`（确保不影响现有已映射大网表）
- 性能基准：`npm run benchmark`
- 日志与导出验证：核对 Process Log 详情与 JSONL 导出中的 `operation`、`code`、`span`、脱敏与去重行为

---

## 7. 执行决策与阶段门禁

2026-12-08 用户要求执行本计划，按文中默认方案使用 SRST，完整实施时序与组合子集；评审计划同步保存于本文件。保持结构化网表主线，不扩展为完整综合前端。

用户补充要求：每完成一个阶段，先暂停推进，独立审查代码、修复问题并完成该阶段验证，再单独 Git 提交，之后进入下一阶段。后续阶段的未验收改动不得混入当前阶段提交。

| 阶段 | 状态 | 证据 |
| --- | --- | --- |
| Phase 0 契约与夹具 | 已完成 | 16 份固定输入与 readme；独立审查后修复 Latch/异步复位语义约定及保留字实例名，补齐 default/hold/拒绝语法。远端 npm run test:docs 通过（missing=0）；本阶段不宣称实现已可用 |
| Phase 1 解析器 | 已完成 | 独立审查后修复 partial AST、模块恢复、端口存储类型、重声明继承、数组拒绝与 ANSI 初始化；聚焦 33/33；最终 npm test 2512 通过/1 跳过；架构零违规/零循环，文档链接零缺失，浏览器 Log 详情/JSONL 通过。初轮 full-node mapped 47/47、硬违规 0；最终集成后仍须 Phase 5 回归 |
| Phase 2 时序降级 | 已完成 | 独立审查修复异步同值根、参数切片 Q、signedness/复位转换证据和旧层次模块缺省 nets；35 项聚焦/工作区测试通过。最终 npm test 2547 通过/1 跳过；架构零违规/零循环；文档与浏览器 Log/JSONL 通过；full-node mapped 47/47、硬违规 0；三档 benchmark 均 routed/硬 0 |
| Phase 3 组合降级 | 已完成 | 独立审查后修复常量可达分支假 Latch、深条件树预算和共享算子整组事务；59 项聚焦通过。npm test 2571 通过/1 跳过，架构/文档/浏览器均通过；全节点 mapped 47/47、硬违规 0；新增回滚字段 JSONL 预算专项通过 |
| Phase 4 符号与展示 | 已完成 | C1–C6、DFF 证据装饰、ARST/SRST/QN、Timing 与三态均独立审查修复；52 项聚焦、2583 单测通过/1 跳过、架构/文档/双模式双 provider 画廊和既有 P8 浏览器回归均通过；全节点 mapped 47/47、硬违规 0 |
| Phase 5 全链路回归 | 已完成 | 最终审查修复常量探测的正常信号参数误报警；64 项聚焦通过，最终单测 2588 通过/1 跳过；架构/文档/RTL 与完整多 bit 浏览器通过；最终 full-node mapped 47/47、违规 0；基准与 Windows 离线包/启动冒烟/源码及许可证哈希核验完成 |

计算与完整日志留在 `/home/wzh/my_code/netlistGraphBuilder/rtl_always_20261208`。实现前基准已运行，默认 provider 为 `native-layered`，1024/4096/8192 个 cell 均 routed、硬违规为 0；原始结果为 `benchmark_baseline.log`。耗时结果只用于同机对照，不以单次波动宣称性能收益。

Phase 1 完整日志：`phase1_parser.log`、`phase1_unit_final.log`、`phase1_architecture.log`、`phase1_docs.log`、`phase1_browser_final.log`、`phase1_mapped.log`。源码冻结后的全量单测和浏览器验收完成后再提交本阶段。


## 8. Phase 2 验收与继续入口

- Phase 2 提交时只开放时序过程及 supply 常量，组合过程当时显式诊断并跳过；后续进度以阶段状态表为准。
- 两轮独立审查发现并修复：异步条件的 canonical 匹配、同值分支过早简化、参数化输出切片误包成输入表达式、复位/EN 优先序、变量/存储证据、源模型不可变性、模块累计预算及未声明 `nets` 的旧层次模块兼容。多目标降级为事务，模块级超限清空派生候选，不能按源顺序留下前缀硬件。
- 真实工作区验证涵盖 DFF/表达式目标位宽、参数 occurrence 隔离、默认紧凑根和显式逐位根、Inspector 赋值/过程双位置、搜索/ObjectRef、Show Path/Focused、AnchorLayered/ELK 排列与硬约束。异常注入验证旧画布保留、恢复、原始 stack/cause、文档/请求/作业归属以及 Log 详情和 JSONL 一致。
- 完整日志留在远端任务目录：`phase2_unit_final.log`、`phase2_architecture.log`、`phase2_docs.log`、`phase2_browser_final.log`、`phase2_mapped.log`、`phase2_benchmark.log`。mapped 使用 `MAPPED_CASE_NO_COLLAPSE=1`，provider=`native-layered`，47/47、violations=0、maxLayoutMs=16398、maxHeapMiB=642。
- 同机三次中位 benchmark 的 1024/4096/8192-cell pipeline 为 408.8/1697.8/4621.2 ms；实施前为 396.9/1956.2/5416.9 ms。三个规模均完整 routed、硬违规 0；样本不足以宣称提速或稳定性能收益。
- 下一阶段先实现组合完整性、default 后覆盖和安全拒绝阻塞读回，再独立审查、修复及提交。Phase 4 早期未验收草稿已从运行时移出，保存在本地忽略补丁 `dc_runs/rtl_always_drafts/phase4_symbols.patch`，届时审查后恢复；不属于本阶段源码或提交。
- Windows 离线包、符号可视验收和最终全链路矩阵留在 Phase 4/5；当前没有发布新版本或替换现有发布附件。


## 9. Phase 3 验收

- 组合过程复用 scan/reduce 与共享表达式语义链。默认赋值后覆盖、普通 case/default、多 bit 条件的整向量 truth、参数/有类型常量分支剪枝、非重叠切片的逐目标完整性均有回归；缺路径不生成伪组合电路，重叠阻塞读回保守拒绝。
- 共享 expression graph 按稳定过程 group 预留既有算子限额。失败回滚该组生成单元、线网、接线及身份缓存；普通连续 assign 保留原有行为，意外异常原样传播。深层派生决策和累计文本使用显式预算，不依靠栈溢出停止。
- Process Log 为回滚保存 groupId/ownerSpan/rolledBack，RTL 样本最多 10 项，requestId 在快照预算前部保留；专项验证诊断截断、原作用域和 JSONL 字段。浏览器实际核验正常组合 Single/Compare、Latch 诊断及导出；空逻辑导入保留 Loaded 状态，测试按当前模块诊断等待。
- 远端日志：`phase3_unit_final.log`（2571 通过、1 跳过）、`phase3_architecture.log`（零违规/循环）、`phase3_docs.log`（missing=0）、`phase3_browser_final.log`、`phase3_log_groups.log`、`phase3_mapped.log`（47/47、硬违规 0、provider=native-layered、noCollapse=true、maxLayoutMs=17892）。聚焦日志为 `dc_runs/rtl_always_20261208/phase3_focused.log`（59/59）。
- 代码、诊断和兼容边界已独立审查；本阶段提交后再进入 Phase 4，不提前恢复未验收符号草稿。


## 10. Phase 4 验收

- 有证据的 clock/低有效输入/QN 在框内装饰，保留原外部锚点和传统 INV/NAND 等 +10 反相输出偏移；重复 clock role 不臆测沿。ARST/SRST 与复位值/转换摘要使用明确属性，LATCH 不冒充边沿 DFF。
- C1–C6 的独立审查修复包括 XOR 外弧/选中轮廓、三角文字内切区、基础门 Timing、非中线输出引线、四向控制标签和 verified TRIBUF 的实际测量/模式 key v3。真实截图发现的三态文字穿斜边已改为可读的 W-bit 摘要，尖端不再挤入重复 Y 字；完整引脚和宽度证据保留在 Inspector。
- 聚焦 52/52；独立只读重放 32 组四向 clock/四角 Timing/两模式组合，源节点和全部外部锚点不变。完整 npm test 为 2583 通过、1 跳过；架构零违规/循环；文档 missing=0。
- 真实 `rtl_symbols_e2e.mjs` 覆盖默认 AnchorLayered 与显式 ELK、两档符号、derived/profile DFF、QN、基本门 Timing、TRIBUF、Adjust/Reset、Compare 和离线 SVG。画布及独立导出截图已目视检查；完整产物保留在远端 `dc_runs/rtl_always_20261208/symbols/`。既有 `multibit_symbol_routing_e2e.mjs` 的切换失败/历史/会话/SVG 流程通过。
- 日志：`phase4_unit_final.log`、`phase4_architecture.log`、`phase4_docs.log`、`phase4_browser_final.log`、`phase4_symbol_regression.log`、`phase4_mapped.log`（47/47、violations=0、provider=native-layered、noCollapse=true、maxLayoutMs=16205、maxHeapMiB=767）。
- 本阶段源码已经审查修复并达到提交门禁。Phase 5 继续最终文档、性能对照和 Windows 离线发布输入验证，不发布新版本或自动推送。


## 11. Phase 5 最终验收与交付

- 最终用户示例审查发现正常运行时信号被可选常量探测登记为未知参数。已统一使用无副作用的共享有类型常量求值器，只有声明参数才进入诊断环境，未吞异常；未知参数、范围与循环参数的真实诊断均保留。语义缓存版本为 3。修复后指南原样示例为 ADD+DFF+MUX 且 diagnostics=[]，新增聚焦回归 64/64 通过。
- 最终 `npm test`：2588 通过、1 跳过、0 失败。`npm run test:architecture`：459 modules、1181 edges、零未解析/边界违规/循环。文档检查 missing=0。完整 `npm run test:multibit-browser` 十个脚本和最终 RTL sequential/combinational、Single/Compare、故障保留/恢复与 Log/JSONL 均通过。Focused/Show Path 的新 RTL 证据为真实 shared-query 集成单测，共享 UI 另由完整浏览器矩阵覆盖；没有将这两者混写成专用 RTL 按钮测试。
- 最终 mapped 命令为 `MAPPED_CASE_NO_COLLAPSE=1 npm run test:mapped-cases`，47/47、violations=0、provider=native-layered、noCollapse=true、maxLayoutMs=15821、maxHeapMiB=651。本轮未传 `--hard`，不将标准 runner 的观察值冒称为另跑 hard 模式。
- 最终 benchmark（默认 provider，三次中位）1024/4096/8192-cell pipeline 为 411.6/1751.8/4800.1 ms，实施前为 396.9/1956.2/5416.9 ms；均完整 routed、违规 0。parse 阶段分别 17.5/39.4/87.6 ms，基线 15.9/38.8/68.3 ms；仅三次中位存在波动，不能据此宣称所有阶段提速或普遍性能稳定。本次未增加图规模相关重试或全图两两扫描。
- README、完整教程入口、导入分册及项目介绍已同步支持边界；标注源码开发版，不修改 v1.8.0 发布附件的既有承诺。文档明确无法证明的异步复位整块拒绝，初始化不变成复位，循环/memory/generate 等仍需上游处理。
- Windows 平台打包必须使用本机 x64 CPython 和 C# 编译环境，因此只在本地执行专用构建：`npm run release:windows -- -SkipTests -PackageSuffix rtl-always-20261208`；单测已在远端完成，不重复本地全测。已重新构建包含最终修复的包，官方原生启动/HTTP 冒烟通过，包内 parser/always/expression/symbol/render/CSS 与工作区逐字节哈希一致，ELK 许可证与 vendored 原件相同。
- 验证包为 `dist/NetlistGraphBuilder-v1.8.0-win-x64-rtl-always-20261208.zip`，SHA-256=`534af0e3f0146b70b2a85cf950a70aa785ba881df10188befa17dce0e80c8241`。这是未发布的独立验证包，没有替换现有正式附件、修改版本号、创建 tag 或推送。
- 最终远端日志：`phase5_unit_final.log`、`phase5_architecture.log`、`phase5_docs.log`、`phase5_multibit_browser.log`、`phase5_rtl_browser_final.log`、`phase5_mapped_final.log`、`phase5_benchmark.log`；Windows 小型结果另归档在 `dc_runs/rtl_always_20261208/phase5_windows_release.log` 与 `phase5_windows_assets.json`。完整测试产物留在远端任务目录，本地仅保留 Windows 验证包/必要平台日志和少量视觉审查截图。

各阶段均先独立审查、修复并通过对应验证，再单独提交：Phase 0 `bd5e84ec`、Phase 1 `b84d6cdf`、Phase 2 `0a1e7996`、Phase 3 `9bbaa516`、Phase 4 `db0b519a`；Phase 5 为本记录所在的收尾提交。仓库另有两份其它未跟踪计划，不属于本轮实现，未纳入提交。
