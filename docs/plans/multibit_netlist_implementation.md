# 多 bit 网表三项需求与 Simple 移除实施计划

日期 2026-12-04。P0–P7 已有交付记录。[P8 GTECH 符号与 MUX 接线](#p8-gtech-符号与-mux-接线)已确定方案，待开发。每个阶段完成后先检视差异和验证结果，修复发现的问题，再在 Git 中单独提交。

设计依据：[完整设计](../design/multibit_netlist_design.md)、[Netlistsvg 调研](../research/netlistsvg_bus_operator_reference.md)。本计划中的 R1/R2/R3 为专题内需求 ID，不替换总路线图原有编号。

## 1. 交付边界与依赖

| 工作线 | 独立完成定义 | 对应设计验收 |
| --- | --- | --- |
| R1 样例正确性 | 原输入的 u5/w12、u3/w10 整根驱动与位负载恢复，向量 MUX 分类正确，q 的两位可分别追到唯一寄存器 Q；矩形与逐位连线即可验收 | R1-A1～A7 |
| R2 通用多 bit | 紧凑有序连接、参数范围、位/切片/拼接/复制和总线投影覆盖全部工作区；模式不改变连接与分析 | R2-A1～A8 |
| R3 运算抽象 | 实例/表达式语义与图元、算子来源、按模式选择的门形、真实端点和对象交互 | R3-A1～A7 属于原交付，P8 新增 R3-A8 |
| D1 Simple 移除 | 产品无 Simple 引擎，旧配置可迁移，共享布局/路由与存档兼容保留 | D1-A1～A5 |

R1 不等待 R3 的 AST 和符号工程。D1 在共享运行时连接变更前完成；新增工作不为 Simple 编写适配或优化。各阶段可独立提交评审，专题整体完成仍要求四条工作线全部验收。

```mermaid
flowchart LR
  P0[P0 基线与契约] --> P1[P1 移除 Simple: D1]
  P1 --> P2[P2 样例贯通: R1]
  P2 --> P3[P3 通用连接与分析: R2]
  P3 --> P4[P4 总线与工作区: R2]
  P3 --> P5[P5 表达式及算子语义: R3]
  P4 --> P6[P6 算子图元与交互: R3]
  P5 --> P6
  P6 --> P7[P7 全范围验收与发布验证]
  P7 --> P8[P8 GTECH 符号与 MUX 接线]
```

P4 与 P5 可在固定的语义/连接契约上并行；同一公共文件指定一个实现责任者。日志、失败路径和文档更新随所属阶段交付，不集中拖到 P7。

## 2. P0：实施前基线与契约固定

**现有证据**：已只读核对 Parser/IR/推断/图/展示；已用样例 01 内存探针分离裸总线断连和向量 MUX 校验问题；Netlistsvg 来源已固定版本。这些证据不是实施后的测试通过记录。

实施时先执行：

1. 检查 Git 状态，隔离用户改动；记录 source commit、Node/浏览器版本、远端目录、所选 provider、fixture 指纹。
2. 在修改前快照运行常规、架构、全节点 mapped 和必要浏览器/性能基线；原失败保留独立日志，不伪装成新功能验收通过。
3. 固定 SignalSequence、区间驱动/alias、算子 profile、ObjectRef/source mapping、模式/投影版本和预算。新增字段归属见设计，不把完整全局 state 传进新控制器。
4. 把原稿测试映射到第 5 节矩阵，记录语义修订；为特殊 PMUX、FA/HA、ADDC/TADD、时序变种建立“证据存在/缺失、验证/未验证”清单。
5. 确定新增 operation/code 的日志边界；复用 sanitizer，不另建日志系统。

**P0 结果**：从 `6be0219ea019c2716893e887fffbdb464be17db0` 独立提取 Linux 基线，使用 Node 24.16.0、npm 12.0.2、Chrome 146.0.7680.164 和默认 `native-layered`。mapped 输入整体指纹为 `f0ccf09cdc2e47941f967db8b0b0713a2d74f8cc07f51b312c67bc44372fc2e7`（按路径运行 `sha256sum tests/fixtures/mapped/*/*_mapped.v | sha256sum`）。

| 验证 | 基线结果 |
| --- | --- |
| `npm test` | 2276 通过，1 跳过 |
| `npm run test:architecture` | 446 模块，1118 依赖，0 解析错误、越界或环 |
| `MAPPED_CASE_NO_COLLAPSE=1 npm run test:mapped-cases` | 47 通过，0 违规，最长布局 21588 ms |
| `node tests/e2e/browser_elk_runtime_e2e.mjs` | 12 个浏览器场景通过，保留原 Simple 降级行为作为对照 |
| `/usr/bin/time -v npm run benchmark` | 1024、4096、8192 级标量链全部完成布线且 0 违规，进程峰值 RSS 592580 KiB |

原始日志保存在 `mfs-remote:/home/wzh/my_code/netlistGraphBuilder/multibit-20261204/evidence` 下的 `p0-*.log`。严格 mapped 与双 provider 比较单独记录。P2 前的样例 01 存在四条假隐式驱动、两处假的多驱动，以及两个 assign 自环。性能数值为实施前标量基线。

## 3. 分阶段任务包

### P1：D1 移除 Simple

**主要边界**：`src/layout/layoutProvider.js`、`providerDefaults.js`、`src/app/workspace_render_controller.js`、`sessionState.js`、`preferences_controller.js`、`remote_layout_commands.js`、相关测试/工具及离线资源收集。

- 先列出静态依赖可达性清单，再删除六个 `simple*.js` 和确认专属的 placement/carrier 模块。共享文件不按名字批量删除。
- provider 注册表只保留 AnchorLayered/ELK。配置归一化与操作失败链分开：旧 Simple 首选项迁移到默认，运行时降级只允许 AL→ELK，一次有效请求中每个 provider 最多尝试一次。
- 旧 Session 保留其已写入的源输入、有效 roots、布线排除项和视口；带 preference version 的显式旧 Simple 和非法旧首选项同样由配置迁移边界归一化。新 UI/远程/工具显式请求 Simple 或未知 ID 返回错误，不能静默换成 AL；实际执行与报告的 provider ID 一致。
- 迁移专属测试中的通用断言，保留 Worker、Adjust、确定性、fixture、路由预算和真实 Focused 集成覆盖；退役仅适用于真正专属算法测试。
- 同步更新现行规则/架构/教程和 fallback 文案；保留历史报告。当前文档里的“待移除”只有在实际通过验收后才能改成“已移除”。

**不得删除的已核对链路**：

```text
domains/netlist/measure_graph.js
  → layout/legacy_measurement.js
  → layout/layered/focusedTreeBlocks.js（拓扑成员分组 → Focused orderGroups）

application/adjusted_view.js
  → positionedRouting.js
  → localOrthogonalRouter.js / localRouteCandidates.js
  → shared routing / validation / spatial index
```

上述链路已将拓扑成员分组与坐标放置拆开：无运行时消费者的 `balancedPlacement.js`、membership-block placement、recursive tree placement 及其专属 `nodePlacementShared.js` 辅助模块已删除；分支间距、碎片和层次统计迁至 `tools/layout_diagnostics/`，由比较工具消费，不再进入浏览器依赖。共享测量、节点几何和路由仍按其实际消费者保留。

AL 的 `native_layout_worker.js`/execution 也必须保留；不存在可以因 Simple 移除而直接删除的“Simple 专属 Worker”。legacy crossing fallback 仍服务旧图和不完整物理树。Golden/Session 兼容、旧覆盖恢复及 `topPadding` 保持原有边界。

**验证**：D1-A1～A5；provider/fallback、Session、Golden、远程列表与错误、AL Worker 成功/失败/取消、Adjust 和 AL Focused。执行架构静态引用门禁和正常产品测试；重建离线包检查专属文件确实不在资源树中。

浏览器回归验证直接选择 ELK 失败、AL 降级至 ELK 成功或最终失败、取消后显式重试和迟到结果隔离。对应测试打开 Process Log 详情，并核对 JSONL 中的原异常。

**P1 结果**：移除 20 个专属运行时模块。AnchorLayered/ELK 注册和旧会话迁移已覆盖。远端单测 2164 通过、1 跳过，16 条 Chrome 场景和 60 条 Linux 远程协议测试通过。AnchorLayered 全节点严格 mapped 47/47、硬违规 0。CLI 显式 ELK 现加载内置运行时，严格 mapped 46/47 完成，已完成用例硬违规 0。 `dp_020` 的 ELK 45 秒超时在基线提交接入同一离线 ELK 后复现，保留为 P7 的已知比较结果。

Windows 离线验证包通过本地启动，压缩包和 Linux 资源清单均保留 AnchorLayered Worker、Adjust 和 ELK 许可，且无 Simple 专属文件。日志位于 P0 的 evidence 目录，文件名以 `p1-` 开头。

### P2：R1 样例贯通

**主要边界**：`src/parser/verilogParser.js` 的 assign 引用、`src/netlist/model.js`、`pin_connections.js`、`graph.js`、alias 规范化、`src/infer/cell_semantics.js`/`defaultCellRules.js` 及共用的详情/层次/路径查询。

- 引入声明完成后的模块连接解析上下文和紧凑 reference 区间，统一裸总线、显式切片和位选。共享索引先解决真实驱动，不在 renderer 补假边；过渡查询亦受累计物化预算保护，尚无 bus 外观时超限可返回有诊断的边界，不能无界展开。
- Parser 在 assign 两侧保留根名、转义写法和 selector，原 pin 名和旧显示字段继续可查。按结构引用分别解析 escaped 标量与向量位，再由 assign 建立逐位置映射。图构建和 alias 开关只读取源 IR。声明、实例和 assign 乱序应得相同连接。完整的运算表达式 AST 在 P5 验收。
- 给两路向量 MUX 增加明确接口 profile：A/B/Y=W、S=1，按源端口计数；拼接成员只决定该口宽度与位序。
- 同时验证黑盒/配置覆盖时的连接正确性，防止分类成功掩盖物理断连。w10 与 w12 同时回归。
- 失败诊断定位到 signal、pin 和区间；真正无驱动仍是 partial，不能全部消除 implicit 来“修复”样例。

**验证**：R1-A1～A7；第一条端到端用例直接使用附录 A 样例 01 原文，保留裸总线输出和转义标量 assign。覆盖图、Inspector、Focused、Show Path、Compare 和层次模板。

**P2 结果**：原样例的 `w12[0]/[1]` 分别由 `u5` 驱动 `q2_reg.next_state` 和 `u3.B{1}`，`u3` 分别驱动两位 `w10`。两实例验证为 2-bit 2:1 MUX，显式黑盒保持同一连接。两位 `q` 在 alias 显隐时均追到各自的寄存器 Q。组合详细位预算只计隐式展开，重复引用同一显式位保持源规模。保留纯整根总线的单端点，详细选择进入统一解析。

远端全量单测 2187 通过、1 跳过，新增的重复显式位预算用例包含在随后 24 条聚焦测试中。AnchorLayered 全节点严格 mapped 47/47、硬违规 0，最大布局耗时 17790 ms，结束时最大 heap 593 MiB。样例浏览器检查通过画布、Inspector、Show Path 候选和失败日志详情及 JSONL，既有 Show Path 浏览器回归通过。原始用例位于 `tests/fixtures/multibit/01_vector_mux.v`。

### P3：R2 通用序列、参数、alias 和分析

**主要边界**：Parser 声明/连接 AST，Netlist 连接与区间索引，alias、层次连接、路径/Focused 查询和时序真实驱动挂载。

- 扩展 concat/repeat/literal/opaque 序列和范围方向/offset 运算；大宽度与大重复只保存结构。归一化预算由单一边界拥有。
- 移除/隔离 addCell→引用枚举→ensureNet 的源 IR 逐位物化，以及兼容查询/缓存的隐式展开；统计包含源 nets 和临时引用，不能只统计投影后对象。
- 在声明/连接常量子集先建立共用表达式词法与 AST 骨架，P5 扩展完整表达式分析；参数和 assign 不各写一套优先级解析器。
- 保留 signed 声明和范围 AST；按设计范围实现参数/localparam 常量环境及实例覆盖，不做 generate/过程块 elaboration。
- 向量 alias 使用位置映射，覆盖截断、零/符号扩展、拼接和升降序；不再用首条 incoming edge 代表整条向量。
- 多驱动按交叠区间诊断；未知依赖形成 boundary/cut。Show Path 的接线结构既零代价又保持 lane 映射，不产生虚假可达路径。
- 更新 IR 查询消费者与失效策略；同名 escaped 标量和真正向量位始终隔离。

**验证**：R2-A2～A6、R2-A8 的语义部分；参数变体隔离、源 IR 不可变、alias 开关等价、不同区间多驱动、路径不串位、超限/未知/空连接与取消。

**P3 结果**：原稿 04、07、09 已加入回归。范围方向、拼接、复制、截断和符号扩展统一由位置序列处理。参数化子模块按实例参数形成独立连接模板，保留形式宽度和实参宽度。Inspector、时序与 Show Path 使用同一连接区间索引，超出详细展开预算时仍保留紧凑连接证据。

远端全量单测 2242 通过、1 跳过，架构检查通过。AnchorLayered 全节点严格 mapped 47/47，硬违规 0，最大布局耗时 18470 ms，结束时最大 heap 1113 MiB。65,536 位与 65,537 位直连均保留 3 节点、2 边的紧凑图。基线同机的 8192 节点标量链运行中位数为 4921 ms、峰值 RSS 592580 KiB，P3 为 5080.4 ms、621556 KiB。

### P4：R2 总线显示与完整工作区

**主要边界**：`domains/netlist/netlist_graph_projection.js`、`netlist_view_query.js`、`measure_graph.js`、`netlist_scene*`、工作区缓存/状态命令、ObjectRef 查询、Session/Golden 编解码、共享 Scene 绘制属性。

- 默认 bus 模式，内部信号为边，按实际需要增加 Split/Join；bits 模式只展开连接且受总预算约束。
- 每个 carrier、端点和显示片段保存精确有序映射；测量先于 AL/ELK，接线节点不冒充逻辑 cell。
- 将模式、语义/投影版本纳入缓存和持久化；旧档缺模式标 legacy projection，不直接当成新 bits。先读旧整根/位/拼接 slot 身份，再做有界迁移；几何映射不可靠时保留语义状态并重算，override 仅在无歧义时保留。
- 覆盖搜索、层次、Focused、Compare、Show Path/高亮、Timing、Adjust/Reset、History、导出；不能只更新 Single 首帧。
- 模式切换按一次命令提交/计算/历史执行；Worker 与分批 DOM 的取消和过期保护继续有效。

**验证**：R2-A1～A8；真实 query→layout→Scene→ArtifactStore 集成与浏览器操作。新图路由硬约束、完整几何/标签/热区和物理交叉呈现均保留。

**P4 结果**：默认总线视图保留范围方向，聚合同一端口的相邻位，按实际连接插入 Split/Join。Bits 模式也会按预算展开未显式选位的总线。Single 和 Compare 分别保存模式，浏览器覆盖切换、退出 Compare、刷新后重新进入、历史与 Golden v5 恢复。Search 与 Inspector 保留所选位的身份，选择整个声明时显示与高亮实际位集合。

远端全量单测 2269 通过、1 跳过，架构检查及文档链接检查通过。AnchorLayered 全节点严格 mapped 两个模式各 47/47，硬违规 0。新增显示路径由 AL 与 vendored ELK 分别验证，65,537 位直连可继续使用紧凑图。Golden v1～v4 继续按旧投影读取，工作区重算当前拓扑。

### P5：R3 表达式与全族算子语义

**主要边界**：Parser 表达式 AST，`infer/` 中独立的表达式类型/宽度分析、算子族/profile/接口校验，以及派生表达式节点和 source map。

- Parser 统一处理 assign 与端口连接的优先级/结合性和完整 token，保留 unsupported AST 与 span；不在 parser 推断门类型。
- 按已解析方向处理端口实参，分别记录实参/形式宽度、转换方向和证据。验证 input 读取运算表达式、output 写合法拼接、非法 output/inout 实参与方向未知时的边界行为。
- 实现 self/evaluation/connection width 的明确转换规则。实例实际连接宽度与表达式求值规则分开；合法混宽不误报冲突。
- 第 6 节逐族 profile 矩阵全部覆盖；保留模块/用户/库优先级，支持类型与角色别名及未声明 LOGICAL 常量 profile。
- 已知族但缺接口证据显示未验证；真未知显示黑盒。方向、宽度或控制属性未知不能通过猜测补成 verified。
- 表达式节点具有稳定结构身份及 source map；两个输入 pin 上相同的 `a+b` 可分别追到所属实例/pin。单纯接线、cast/resize 不虚增运算级数；新表达式的分析/比较/引用适配不依赖行号。

**验证**：R3-A1～A3、R3-A6 的语义部分；每个 token/profile 的正常、失败和边界情况；参数/宽度溢出、深度/节点预算、非法语法和不支持表达式均可恢复。

**P5 结果**：原稿 02、03、05、06、08、10 已加入回归。Parser 保留完整运算 token，统一语义分析区分自定宽度、求值宽度和连接宽度。真实运算生成稳定派生节点，出现在实例输入上的运算可追溯到所属端口，必要的输入缩位或扩展沿零代价接线传播。样例 07 的三元算子可跨层次实例追到父层数据和控制输入。`operatorProfiles` 可随 Cell Config 导入、导出；原稿 06 验证默认允许混宽和配置明确等宽约束的两种结果。

P5 暂存快照在远端全量单测 2312 通过、1 跳过。AnchorLayered 全节点严格 mapped 47/47，硬违规 0。检视修复深层拼接的语法深度漏判和重复序列化，保留后续语句与诊断位置。

### P6：R3 抽象图元、Inspector 与对象交互

**主要边界**：Netlist 领域测量、`netlist_scene_presentation.js`、Inspector 数据查询、表达式搜索/引用适配、共用渲染属性和 SVG 导出。

- 运算符、MUX/时序/多输出等图形由语义模型驱动；字段明确但尚未验证的候选保留外观警示，未知族保留黑盒。
- P6 当时按固定尺寸、引脚与路由验收两档符号。P8 在需要换边的 MUX 上使用真实的新端点。位宽标签区分数据与控制、原下标区间与拼接位置，用户文本安全转义。
- Inspector 呈现 profile/可信度、原 pin 与序列、self/evaluation/connection width、signed 来源、转换、实例或表达式位置及诊断。
- 表达式可搜索、定位、Focus、Compare、历史恢复和导出；缺时序只显示事实，不生成虚假数值或错误日志噪声。
- 大图分批渲染保持惰性和可取消；拖拽/滚轮不新增语义计算或全图重建。

**验证**：R3-A4～A7；真实浏览器正反路径、Compare 侧别隔离、导出一致、错误详情与 JSONL、渐进完成后的标签和热区。

**P6 结果**。算子矩形与 Conventional 图元共用布局和端点。Inspector 提供求值、连接和接口证据，表达式具有独立的搜索、选区和 Focused 身份。浏览器实测符号切换、两侧搜索、SVG 和结构化日志。样例 02 的总线别名分支使用同一来源区间作为物理线网身份，两个引擎均通过硬路由检查。十个原样例在两模式、两 provider 下共 40 个组合、44 个模块全部通过严格几何检查。

P6 暂存快照在远端全量单测 2339 通过、1 跳过，架构和文档检查通过。

### P7：整体验收、迁移与离线发布验证

- 汇总所有逐项验收 ID 和证据；逐条标通过/失败/未执行，不以“实现完成”代替验证。
- 原十个样例、补充反例、正常单测、架构、确定性、fixture、全节点 mapped、性能和浏览器失败链全部执行。
- 验证旧 Session/Golden、显式 Simple 错误、参数变体、显示模式和规则版本变化后的缓存隔离。
- 按发布输入变化重建 Windows 离线包，并验证 Linux 内嵌资源；断网启动、AL Worker、ELK、SVG、许可和移除清单有实际证据。不自动发布或推送。
- 更新实际架构/设计规范/指南/DEBUGGING 映射和专题状态；设计中的暂定值只有通过测量及边界测试后才记为实施事实。

### P8 GTECH 符号与 MUX 接线

产品规则集中在[设计第 8.1 节](../design/multibit_netlist_design.md#81-gtech-算子与门级符号)。基线 `5327277` 中，算子分支和普通门分支分别选图形。`operator_profiles.js` 和 `operator_symbol_primitives.js` 各自维护部分记号，普通门的 Conventional 清单只含 AND/OR/XOR/BUF 等门及其反相形式。当前 Gate symbols 命令只刷新 Scene。普通 MUX 需要换边时，现有导线仍以旧端点为目标。[算子图元](../../src/domains/netlist/operator_symbol_primitives.js) · [普通门图元](../../src/domains/netlist/netlist_scene_presentation.js) · [模式命令](../../src/app/presentation_controller.js)

| 实施顺序 | 改动与完成条件 | 聚焦验证 |
| --- | --- | --- |
| P8.1 确认算子来源 | 在现有 `operatorProfiles` 和实例/表达式解析边界传递原始类型、来源、已验证的族和端口角色。用精确类型映射表示样例的上游约定。Inspector 能解释“已知预映射 MUX”“普通门级 MUX”和“候选”的依据。保留真实模块、配置和库的优先级 | 对同一 `OP_MUX` 分别提供预映射约定、普通门定义和冲突接口。覆盖声明的模块、明确的 RTL 算术与三元表达式、selector 的向量/分立端口。[实例识别入口](../../src/netlist/graph_operator_profiles.js) · [算子配置](../../src/infer/operator_profiles.js) |
| P8.2 统一符号和端口几何 | 在 Netlist 展示策略中统一从语义及 Gate symbols 选择外形、记号、端口侧向。测量阶段确定每个 pin 的锚点及标签空间，Scene 用这份测量结果绘制现有图元。归并重复的 MUX 和记号判断。复用 AnchorLayered 与 ELK 已有的顶部端口能力，并让 Adjust 使用相同的测量坐标 | 分别向测量、布局和 Scene 传入两档设置，对照 A8-01～04 检查控制线最后一段的方向、与 pin 接点的重合、总线位序和 SVG。两引擎均通过正交、避障和端点验证。[Netlist 测量](../../src/domains/netlist/measure_graph.js) · [AnchorLayered 端口适配](../../src/layout/native_measured_ports.js) · [ELK 适配](../../src/layout/measured_elk_layout.js) |
| P8.3 接入现有设置与工作区 | 根据切换前后的尺寸和端口几何决定工作。几何相同走 Scene 刷新，有换边则使受影响的测量/路由缓存失效，通过已有调度一次提交当前视图的几何和图形。缓存区分输入来源、规则版本和生效的几何。更新现有设置提示、架构及界面文档中“符号共用端点”的说明 | A8-05～06 覆盖 Single、Compare A/B、撤回切换、恢复、取消、迟到结果及失败诊断。完成 §7 中适用的全节点、性能、确定性和浏览器验证，留下可核对的截图与导出 |

每个小阶段先执行受影响的用例，检视语义、测量、路由和 Scene 的差异，修复后复测并单独提交 Git。运行时只使用现有两档 Gate symbols 和独立的 Connections 设置。

## 4. 代码落点建议与约束

已有文件优先扩展其拥有边界；新模块名仅为规划候选，实施时按职责收敛，不承诺为每个名词创建一个文件。

| 所有者 | 建议的独立职责 | 现有消费方 |
| --- | --- | --- |
| Parser | 结构 expression parser；声明 range AST/限定词/span | `verilogParser.js` |
| Netlist | `signal_sequence.js`、`connection_resolver.js` 一类纯结构查询 | model、pin_connections、graph、hierarchy、Inspector |
| Inference | expression type/width、operator family/profile、接口证据 | `cell_semantics.js` 及派生算子构建 |
| Netlist domain | bus projection、wiring dependency/source maps、operator presentation | `netlist_graph_projection.js`、view query、Scene |
| Contracts/analysis | 必需的中性边/端点属性与区间依赖；不读 Verilog | path、cone、alias、layout/Scene 适配 |
| Application/UI | 模式命令、迁移、任务/缓存和详情 controller | 既有 session bridge 与 workbench 装配 |

不新增 main 业务算法或直接调度；涉及 main 先抽出完整责任并降低 line ceiling，不能抬门限。新运行时 imports/Workers 全部位于 `src/`、无环、可静态解析；不引入运行时包安装。Group collapse 不在此计划中，测试使用 full-node/Search-first/Focused。

## 5. 验收用例矩阵

### 5.1 R1 独立验收

| 用例 | 输入/干预 | 必须断言 |
| --- | --- | --- |
| C01 原样例 | 附录 A 的 01 原文 | u5 驱动 w12 两位，u3 驱动 w10 两位，无相应假 implicit，u3/u5 2:1/W=2 |
| C02 分类隔离 | 用显式配置令 MUX 保持黑盒 | 两条物理驱动仍正确；分类不能决定连通性 |
| C03 等价引用 | 裸总线与显式 `[1:0]`、位选、拼接互换 | 物理映射一致，源结构证据仍保留 |
| C04 顺序/名称 | 声明与实例重排、升序范围、escaped 标量 | 连接和可追踪身份稳定，不把名称中的方括号当 selector |
| C05 实际故障 | 删除驱动、重复驱动、未知方向 | 有真实诊断/partial；不以误造 input 通过验收 |
| C06 顶层输出 alias | 原样例 `assign q[0] = \q[0] ;` 和第 1 位对应语句，切换 alias 显隐 | 两端为不同结构引用；每位只追到自己的寄存器 Q。显示时经过对应 assign，隐藏时剩一条有效连接；无假多驱动、自环或重复边 |

### 5.2 R2 独立验收

| 用例 | 输入/场景 | 必须断言 |
| --- | --- | --- |
| V01 范围 | 1/2/8/16/32/64、非 2 幂、升降序、负下标、inout | width/位序/来源正确；bus 与 bits 语义相同；双向边界不制造不同信号身份 |
| V02 接线 | `y={a[7:0],b[3:0],c}`、`{3{a}}`、`a[7:4]` | 13/24/4 位，Join/Split lane 正确，不无条件展开 |
| V03 Alias | slice/concat、升降序转换、不同宽度、signed 扩展 | 全映射保留；alias 开关不改驱动/路径；没有首输入丢失 |
| V04 多驱动 | `[7:4]`+`[3:0]` 与 `[7:2]`+`[3:0]` | 前者无冲突，后者仅 `[3:2]` partial；未冲突位确定 |
| V05 超宽 | 4096/4097/65536/65537 位、巨大重复、多条小总线合计超预算 | 四种已知声明均保留准确宽度；以固定查询验证首尾位。累计物化最多 4096 位，超限可紧凑展示；源 IR/临时引用/缓存/序列对象数全链路有界。另测范围运算实际溢出的 partial |
| V06 参数 | W/localparam、实例不同覆盖、循环/未知/溢出 | occurrence 宽度隔离，失败定位，不改变源模块 |
| V07 路径 | `y={a,b}` 查询 y 低位；w12 单个位 | 不能串到其他 lane；Split/Join/alias 不增级 |
| V08 工作区 | 两模式、两 provider、Single/Compare、层次/Focused/Timing/Adjust/History/Session/Golden/SVG | 对象/位宽/驱动与显示一致；没有旧缓存或迟到提交；旧裸总线/位引用/混合投影、65536 位旧档和错误拓扑 Golden 均有明确迁移结果 |
| V09 Golden 来源与视图 | 来源不符、缺指纹的普通旧档与 Show Path 档、同源旧拓扑 | 来源不符时整次拒绝，既有画布和历史不变；普通旧档走既有身份兼容，缺指纹的 Show Path 档拒绝；同源且可加载时只迁移无歧义几何，重算边和路由 |

### 5.3 R3 独立验收与原十个样例

| 原样例 | 场景 | 修订后固定的验收要点 |
| --- | --- | --- |
| 01_vector_mux | 多 bit MUX/比较/时序 | R1 全部断言；LT/EQ 有明确语义；DFF 的数据/控制角色可追踪，不凭名字编造复位细节 |
| 02_arith_expr | signed add/sub、mul、三元 | 四个运算节点；34-bit 输入加减到 35-bit 目标、乘到 68-bit、MUX 输出 35；self/evaluation/connection width 有解释 |
| 03_shift_compare | 移位/比较/逐位逻辑 | 两个 16-bit 移位、三个 1-bit 比较、嵌套 AND/OR/XOR 各节点及依赖；优先级正确 |
| 04_concat_replicate | 拼接/复制/切片 | 13/24/4 位；可追踪段映射；无逐 bit 图规模膨胀 |
| 05_signed_mixed | cast/常量 | 双 signed 与双 unsigned 分开；LOGICAL profile 下拼接宽 9；另测合法同名信号不被替换 |
| 06_unknown_operator | 未知与接口冲突 | 同一原文件跑两遍：允许混宽的 ADD profile 接受 A=8/B=4；显式等宽的 ADD profile 给出 `vector-interface-mismatch`，保留端点和实际宽度。两遍的 XYZ 均为可解释黑盒 |
| 07_hierarchy | 子模块与总线 alias | module 身份优先、可下钻，子模块三元可显示，父子 occurrence/参数/连接隔离 |
| 08_legacy_gate | 标量门级 | AND/OR/INV 原语义与门符号保留；比较稳定语义字段，不强迫旧缺陷或运行耗时逐字段不变 |
| 09_huge_width | 65536 位 alias | 合法宽度紧凑 bus、最多 8 节点/8 边，detail-budget 提示；不得 65536 位物化 |
| 10_attr_escape | 属性、escaped、升序 | 原属性保存策略不丢；escaped 基信号/selector 分开；8×8 接到 8-bit 目标按上下文显示，不虚标 16-bit 边 |

原 UT-PARSE、UT-WIDTH、UT-INFER、UT-GRAPH、UT-RENDER、UT-LEGACY 分别映射到结构 AST、宽度上下文、profile、连接/投影、Scene、产品回归。保留原用例 ID 的追溯关系，但修订错误断言；不直接把不可执行表格标成已通过。

补充每族与异常覆盖：POW/NEG、算术移位、EQX/NEX、LOGIC/REDUCE/XNOR、PMUX、多输出 FA/HA/ADDC/TADD、TRIBUF/SLICE、向量 DFF/LATCH；前缀/后缀/别名、方向未知、重复端口/实例、悬空、仅常量、空模块、环/自反馈、非法/动态范围、畸形 AST、预算和取消。每族验证/未验证边界都要有用例，未知 profile 不能从矩阵中删除。

补充方向与宽度用例。8 位形参连接 4 位实参时分别测 input 的扩展、output 向 4 位目标的截断。仅有黑盒实参时不能宣称知道形式位宽。input 的 `.A(a+b)` 应产生运算依赖，output 的 `.Y({hi,lo})` 应分别驱动两段，`.Y(a+b)`、`.Y(1'b0)` 应定位非法目标且不为 a、b 或常量登记驱动。未定宽 unsigned `'hx`、`'hz` 和定宽 `32'hxxxxxxxx` 采用同一 64 位目标验证填充差异。

固定常量/身份反例：unsigned 8-bit a 和 8-bit 目标下 `a+1` 为 32-bit unsigned 求值后接 8 位，`a+8'd1` 为 8 位，`$signed(a)+1` 为 32-bit signed；signed 全引用与其 part-select 分开；未定宽超 32 位子集有明确降级，定宽大常量受预算支持；`'1` 与 `1'b1` 在宽上下文有不同填充结果。`foo`/`\foo ` 同身份，escaped 标量 `\a[0] ` 与 a 的 selector 不同。完全重复表达式的 ID 集合对排列稳定，但歧义项 override 恢复被拒绝。

### 5.4 D1 独立验收

| 用例 | 必须断言 |
| --- | --- |
| S01 注册与协议 | 两个 provider；新显式 Simple/未知 ID 请求均失败；不偷换为 AL；执行 ID 与返回/报告 ID 相同 |
| S02 失败链 | AL→ELK 最多各一次；最终失败有原异常；取消/过期不降级；偏好不被临时回退改写 |
| S03 旧配置 | 带/不带偏好版本的旧 Simple Session 都迁移；原档中的有效 roots、布线排除项和视口保留；迁移信息只记一次 |
| S04 共享能力 | AL Focused 分组、Worker、ELK、Adjust/Reset、路由预算/空间索引/几何验证仍通过 |
| S05 分发 | 源码资源中无专属模块，ELK 许可和 AL Worker 存在；旧 Golden/SVG 兼容；历史资料不成为 runtime 依赖 |
| S06 旧布局恢复 | 用真实的旧 Simple Golden 在 AL、ELK 分别加载。只应用可映射的节点位置/尺寸，重新校验布局与路由；不相容的几何跳过后重算并给出原因。Reset 清除覆盖并恢复有效自动布局 |

### 5.5 P8 画布与连线验收

以下用例是 R3-A8 的交付条件，状态均为待实施。图元断言核对外形与文字，连接断言同时核对逻辑 pin/bit 身份、测量锚点、实际路由端点与最后一段走向。

| 用例 | 输入与操作 | 通过条件 |
| --- | --- | --- |
| A8-01 预映射 MUX | 原样例 `01_vector_mux.v` 配套明确的上游预映射 MUX 约定，分别选择 Rectangles 和 Conventional | 两档的 `u3/u5` 均为梯形。两路 2 位数据左入，`u5.S` 的 `w13` 自顶入，`u3.S` 的 `w11` 自顶入。`u5.Y` 的粗线标 `w12[1:0]`，高位到 `u3.B[1]`，低位到 `q2_reg.next_state`，`sig` 单独到 `u3.B[0]` |
| A8-02 随模式换边的 MUX | 对由库或 Cell Config 确认的普通 2:1 MUX 执行「方框 → Conventional → 方框」。另测只有普通 MUX 证据的同名实例、选择端名为 `SEL` 的变体和来源为 RTL 的三元表达式 | 依次为矩形、梯形、矩形。选择线依次从左水平接入、从上垂直接入、从左水平接入。数据输入始终在左、输出在右。pin 热区、SVG 与真实线端重合，各输入保留自己的来源 |
| A8-03 算术与比较 | 32 位 `a+b` 和已知预映射加法器在两档与 Buses 下查看。补测减、乘、除、比较，以及显式 33 位结果 | 圆内只有对应记号。32 位用例的三条粗线旁分别显示 `a[31:0]`、`b[31:0]`、`y[31:0]`。33 位结果标 `y[32:0]`。乘法显示 `×`、除法显示 `/`，Inspector 保留各自来源、源码记号和宽度 |
| A8-04 selector 和分类边界 | 分别使用带 `SEL[3:0]` 的已验证 selector、多个独立选择 pin 的 selector、普通 AND/INV、同名层次模块、缺少选择角色或宽度冲突的候选 | selector 显示真实支路、选择端数量及位序，已声明的 one-hot 或优先编码可查。普通门在两档分别呈现方框和约定门形。模块可下钻，冲突候选显示原名、可靠接线和对应诊断 |
| A8-05 工作区与导出 | AnchorLayered 和显式 ELK 上分别核对 Single、Compare 的两侧，覆盖 Buses/Bits、Focused、Adjust/Reset、History、Session/Golden 恢复和 SVG | 按当前来源与模式恢复正确端点。比较、搜索和跟线仍指向原实例和位。切换普通 MUX 后可见线端与新形状同时出现。仅外观变化的图复用有效路由。语句或边顺序打乱后得到相同连接与几何 |
| A8-06 异常与并发 | 快速往返切换，在换边时取消、切换文档或注入布局/Worker 失败 | 当前模式、符号与导线提交同一版本。过期结果隔离。实际失败由所属操作记录一次，Process Log 详情和 JSONL 可读到 `details.error`、文档、视图侧和任务上下文，取消按既有规则处理 |

实施验收时，A8-01～04 的每个视觉场景保留实际画布截图，注明输入、来源约定、显示模式和 provider。使用同一局部视口对照两档，确保 `u5` 画面包含两个位负载，32 位加法画面包含三条总线标签。A8-05 的 SVG 与画布对照，A8-06 保留真实失败用例的日志证据。复用已有[多比特浏览器用例](../../tests/e2e/multibit_operator_workbench_e2e.mjs)及[路由测试](../../tests/unit/positioned-routing.test.js)。

## 6. 失败路径、日志与用户可见结果

下表为计划中的操作归属；新增 operation/code 在 P0 固定，不宣称它们现在已存在。复用现有 `layout.provider`、`render.mount` 等边界。

| 注入场景 | 拥有边界/结果 | 必须验证 |
| --- | --- | --- |
| 连接解析异常、区间冲突、预算 | 导入/图构建用例汇总 diagnostics；可恢复部分结果 warning，不能完成的当前操作 error | operation/code、module/pin/range/span、document/revision、实际 partial；原异常在 details.error |
| 未知族/宽度/profile、unsupported AST | 语义阶段返回明确状态，工作区汇总 | 端口/可靠连接保留；不记录伪成功；原始输入不写日志 |
| 参数循环、非法范围/常量运算 | 参数解析边界，隔离受影响 occurrence | 定位依赖/实例及失败原因，其他有效模块仍可用 |
| AL/ELK 均失败 | 既有 workspace/provider 边界最终失败，保持既有工作区提交策略 | 各尝试最多一次、原 Error/cause/stack、provider、Single/Compare side、当前 job |
| Worker 异常/畸形响应 | 既有执行边界 | stack/cause/诊断可读，不能 message-only 重建遮蔽原因 |
| 切模式/导入/Compare 后旧任务迟到 | job/document/revision/current-request 边界丢弃旧结果 | 不提交旧几何，不把旧错误挂到新图；取消/过期无 error 噪声 |
| DOM 挂载/导出失败 | render.mount 或相应导出边界 | 原异常和操作上下文一次记录，日志 sink 故障不遮蔽业务错误 |
| 旧 Simple 迁移 | 配置恢复/归一化边界 | 有界单次迁移信息；显式新请求和旧配置恢复区别处理 |

导入取消沿用当前 Netlist 契约：可能保留已解析设计而清除本次取消的画布；不能在本专题悄悄改成另一个领域的保留旧画布策略。失败前后状态在相应测试中明确断言。

浏览器验收需实际打开 Log 详情并复制/导出 JSONL，核对必要字段经过 sanitizer 后仍可读；同一失败去重、正常空结果/取消不报 error、大列表截断和 sink 故障隔离均验证。

## 7. 测试位置、执行环境与门禁

### 7.1 文件组织

- 十个原稿 RTL 样例位于 `tests/fixtures/multibit/`，保留脱敏来源和 case ID。映射样例继续使用 `tests/fixtures/mapped/`。
- 原稿 A6 单独验收。以附录 A 的十段脱敏源文为输入，在干净离线检出中按 01～10 单独运行，用例包包含源文件、profile（含 06 的两种设置）、入口和逐例预期。不得依赖开发者下载目录、私有库或未公开网表。输入字节与归一换行后的附录逐一核对，语义预期以第 5.3 节为准。
- `tests/unit/multibit_*.test.js` 按连接解析、区间、参数、层次、应用状态、算子语义、图元及导航分开验证。浏览器回归从 `test:multibit-browser` 启动，整套原稿的语义和几何验收从 `test:multibit-fixtures` 启动。
- 复用已有 parser/model/default_cell_rules、hierarchy、alias、show_path、module-workspace、svg-scene-renderer、session/golden、layout-provider/fallback、determinism/fixtures 测试；迁移已有通用断言，不用全部 mock 替代真实链路。
- 基准、JSON、中间图、截图/日志和合成产物留在远端或忽略的 `dc_runs/`，只带回必要小摘要；不提交生成 release 包。

### 7.2 执行位置与命令

完整测试、基准和 Linux 构建在 `mfs-remote:/home/wzh/my_code/netlistGraphBuilder/multibit-20261204/`，基线、各阶段候选和验收日志使用各自目录。

以下命令在远端项目根执行；focused 命令在对应测试实际创建后补入执行记录。

```sh
npm test
npm run test:architecture
npm run test:docs
npm run test:multibit-fixtures
npm run test:multibit-browser
MAPPED_CASE_NO_COLLAPSE=1 npm run test:mapped-cases
MAPPED_CASE_NO_COLLAPSE=1 npm run test:mapped-hard
MAPPED_CASE_PROVIDER=elk-layered MAPPED_CASE_NO_COLLAPSE=1 npm run test:mapped-hard
npm run benchmark
node --test tests/unit/layout-determinism.test.js tests/unit/layout-fixtures.test.js
node tests/e2e/browser_elk_runtime_e2e.mjs
```

mapped/benchmark 默认 provider 必须从 `DEFAULT_LAYOUT_PROVIDER_ID` 获取、报告所选 provider，并保留显式 ELK override。不能通过切回 Simple、启用 collapse、删除 fixture 或放宽 validator 来取得通过。

普通 mapped runner 使用违规预算。零违规的路由验收另看 `test:mapped-hard` 的退出码和逐例报告，该模式检查重叠、严格路由状态并使用零违规预算。若基线本身失败，记录受影响 case 及违规项，不能以普通模式通过替代这项证据。

浏览器按触及范围运行已有 workbench、show-path、process-log、remote-protocol 场景并补对应 RTL 场景。Windows `npm run release:windows` 和离线 EXE 冒烟必须在本机执行，因为 Linux 不能替代 Windows 工具链；运行前记录该平台理由。Linux 内嵌资源重建与烟测在远端执行。

执行浏览器回归前记录 Playwright 与各脚本实际使用的 Chrome 路径。远程协议场景使用已构建的 Linux 可执行文件，以 `node tests/e2e/remote_workbench_protocol.mjs <ELF路径>` 运行并记录产物版本。

### 7.3 性能和确定性验收目标

1. 功能正确性先于计时；旧断连图不能作为更快的合法基线。既有失败单独保留。
2. 简单 65536 位 alias 的 bus 投影满足 R2-A5；大重复的对象数按语法/段数增长，显式记录 materializedBits 和 projectedBranches，不以“没有卡死”代替上限证明。
3. 固定相同 host/runtime/provider/options/input，修改前后各 1 次预热、5 次交替正式样本。标量中位耗时 +15%、峰值内存 +20% 是建议复核线，P0 记录同机噪声和最终约定。超出时报告原始样本及原因；未采得峰值时该指标记为未验证。
4. 记录解析/连接/语义/投影/布局/首帧/完整挂载阶段耗时和峰值内存；路由计数与预算保持有界，手势不触发布局/全图渲染。
5. 原样例、升序/拼接/分段驱动、表达式和宽总线做 statement/node/edge 排列测试；稳定拓扑、标识、几何及规范化诊断的 code/对象/区间/原因/严重性相同，诊断排序规范化。span 单独验证正确指向重排后的源码，不要求原始诊断 JSON 相同；耗时字段单列。
6. 拓扑被修正或 bus 模式产生不同对象数的案例单列比较，解释差异；产品全节点 mapped 与路由硬约束仍全部满足，不允许用性能目标豁免正确性。

现有 `benchmark-large.mjs` 默认重复 3 次，输入为标量 BUF 链。P0 记录标量基线与峰值采集方法，P3/P4 随相应边界交付宽总线样例、段数/实际物化计数及分阶段指标，同机独立进程采集同口径峰值。进程结束时的 `heapUsed` 仅作结束值，不能代替峰值证据。

## 8. 证据、风险与完成记录

每阶段记录 source/fixture 指纹、命令、环境、provider、退出码、数量/指标、原始日志路径、已知旧失败、改动原因及验收 ID。研究事实、设计目标、实现状态、测量结果四者分开。

| 重点风险 | 控制措施 |
| --- | --- |
| 只改 MUX 分类，真实连接仍断 | C01/C02 和真实驱动断言独立；原输入不改写 |
| 向量 alias/Join 引入串位 | V03/V07 按区间依赖追踪；显示结构与逻辑查询分离 |
| 命名候选冒充已验证算子 | profile/接口/宽度状态分开；特殊上游无证据时明确未验证 |
| 参数与表达式宽度变成隐式综合工程 | 明确语法/常量求值范围与预算；不执行过程块/generate，不综合门电路 |
| Simple 移除误删共享依赖 | P1 可达性清单和真实 AL Focused/Worker/Adjust 集成先行 |
| 旧缓存/Golden 套到新拓扑 | 模式、语义/投影版本与指纹隔离；有界迁移信息 |
| 只通过单测，浏览器主链崩溃 | 真实 query→layout→Scene→ArtifactStore 链与两侧工作区浏览器验收 |

### P7 验收记录

| 验收范围 | 证据 |
| --- | --- |
| R1-A1～A7 | 样例 01 中 `u5` 驱动 `w12[0]` 到 `q2_reg`、`w12[1]` 到 `u3`。`u3` 驱动两位 `w10`。显式黑盒保留相同连线，两位 `q` alias 各自指向本位寄存器。Windows 离线包也实测 `u5` 的已验证 MUX 符号和 2 位导线。 |
| R2-A1～A8 | 总线和 Bits 使用相同的源区间事实。双 provider 严格验证超宽同源切片和多段驱动组成的 Join，逐段保留来源位置。整根驱动与局部驱动重叠时也校验区间冲突。缺口和歧义形成有界诊断。紧凑 Join 无法证明可见通道的路径返回 `partial`，区间查询继续保留精确驱动。浏览器实测 Single、Compare、刷新、历史、追加和旧 Golden。旧 65,536 位档恢复为 2 节点、1 边，来源不符时保留当前画布。 |
| R3-A1～A7 | 原十样例与附录 A 字节归一后逐一相同。`npm run test:multibit-fixtures` 在原十样例、两种连接模式和两个 provider 上通过 40 个组合、48 次模块/profile 验证。算子语义、表达式结构身份、两种符号、Inspector、Compare/Search/Focused、SVG 和 JSONL 均有独立断言。 |
| D1-A1～A5 | 活动 provider 为 AnchorLayered 和 ELK。浏览器覆盖一次回退、终态失败、取消、过期隔离和日志详情。旧 Simple 会话迁移和显式退役 ID 错误已有回归。Windows 包保留 ELK 许可和 AL Worker，真实 Chrome 冒烟 23 项通过，外网请求 0。 |

最终源码单测 2354 通过、1 跳过。架构依赖 448 个模块、1121 条边，未解析模块、跨层违规和循环均为 0。确定性与布局 fixture 聚焦检查 5 项通过。远端使用 Node 24.16.0、Chrome 146.0.7680.164、CMake 4.2.0。

全节点 mapped 使用严格几何检查。AnchorLayered 在总线与 Bits 模式各通过 47/47。ELK 的两种模式各通过 46/47，同一 `dp_020` 在布局阶段达到 45 秒上限，基线 `6be0219` 接入相同 ELK 后可复现。两种引擎全部完成用例的硬违规均为 0。原始日志为远端 `evidence/p7-reviewed-{al,elk}-{bus,bits}.log` 和 `evidence/p1-mapped-hard-elk.log`。

Linux ELF 的完整工作台通过 Host、Design、Navigation、Analysis 和 Limits 五组，远程协议 21 项通过。实际 ELF 页面通过多比特浏览器套件和 Process Log 导出。单独的 ELK 浏览器验证通过 16 条惰性加载、失败和回退场景，以及 3 条并发与超时场景。Show Path 浏览器验证正向表达式与不支持的函数调用、报告级数、SVG 和 JSONL。Netlist 重收敛浏览器回归验证 Whole/Focused、Compare 隔离、Worker 失败和 JSONL。

最终 Linux CTest 首轮通过 6/7，`ngb-cmake` 在 120 秒上限处超时，隔离重跑仍达到上限。直接执行同一个 CMake 测试脚本在 119.67 秒内通过独立构建、no-op、增删改内嵌资源、安装、EDA `add_subdirectory` 和缺少许可声明时的失败检查。保留 CTest 原超时设置。原始日志为远端 `evidence/p7-reviewed-ctest.log`、`evidence/p7-reviewed-ctest-retry.log` 和 `evidence/p7-reviewed-cmake-standalone.log`。

同一远端主机对基线和最终版各运行 5 次 8,192 单元标量 BUF 链基准，每次先预热并交替运行，均用 AnchorLayered 完成布线且违规为 0。端到端中位数由 6,874.0 ms 增至 6,996.1 ms（+1.78%），最大峰值 RSS 由 462,768 KiB 增至 496,968 KiB（+7.39%），两项均低于第 7.3 节的复核线。解析、建图、布局、SVG 和首批渐进挂载的中位数分别由 102.9、224.2、6,010.2、560.8、1.7 ms 变为 139.2、288.3、6,022.5、567.7、1.6 ms。逐样本见远端 `evidence/p7-reviewed-benchmark-comparison.json`。

离线产物放在本地 `dist/`。Windows 为 `NetlistGraphBuilder-v1.7.5-win-x64-multibit-p7-reviewed.zip`，SHA-256 为 `119476ba46075b55a2bb6a0f58b75541d257c9cb0d35a388e8c1a71dbf47f809`。Linux x86_64 单文件为 `NetlistGraphBuilder-v1.7.5-linux-x86_64-multibit-p7-reviewed`，SHA-256 为 `6c6bacb6452feb8c09f73422edf1c3eb32cadff7f43c0c707d6ef4658144f61c`。

实施进度

- [x] 三个需求和 Simple 移除分别定义、设计与计划落盘。
- [x] Netlistsvg 来源、现状缺口和原需求修订记录。
- [x] P0 运行基线与契约冻结。
- [x] P1 / D1 移除及独立验收。
- [x] P2 / R1 独立验收。
- [x] P3–P4 / R2 分阶段连接、分析和显示回归。
- [x] P5–P6 / R3 分阶段语义、图元与交互回归。
- [x] P7 全范围、迁移与离线发布验证，保留上述 ELK 和 CTest 超时记录。
- [ ] P8 依次交付来源判定、符号与接线几何、工作区集成，逐项核对 A8-01～06。

## 附录 A：十个独立验收输入

以下保留需求附件中的十段 Verilog 原文，包括注释和转义标识符的终止空白。注释记录原稿预期；运行验收依第 5 节的逐例断言及所选 profile。样例 01 同时用于 R1 的 C01 和 C06。

### 01　`01_vector_mux.v`

```verilog
// 脱敏样例 01：多 bit MUX（复现 naming-interface-mismatch）
// 预期：两个 OP_MUX 均识别为 2-bit 2:1 MUX，不再降级黑盒。
module top (
    q2, q, sig, b1, b0, a1, a0, cnt, rst_n, clk
);
    output q2;
    output [1:0] q;
    input sig;
    input b1;
    input b0;
    input a1;
    input a0;
    input [1:0] cnt;
    input rst_n;
    input clk;

    wire w7;
    wire w11;
    wire w13;
    wire \q[1] ;
    wire \q[0] ;
    wire [1:0] w10;
    wire [1:0] w12;

    assign q[0] = \q[0] ;
    assign q[1] = \q[1] ;

    OP_ADFFR_PN_GATE q2_reg (.clocked_on(clk), .next_state(w12[0]), .clear(rst_n), .Q(q2));
    OP_ADFFR_PN_GATE \q_reg[1]  (.clocked_on(clk), .next_state(w10[1]), .clear(rst_n), .Q(\q[1] ));
    OP_ADFFR_PN_GATE \q_reg[0]  (.clocked_on(clk), .next_state(w10[0]), .clear(rst_n), .Q(\q[0] ));

    OP_EQ u2 (.A(rst_n), .B(1'b0), .Y(w7));

    // 2-bit 2:1 MUX：A/B/Y 为 2-bit，S 为 1-bit
    OP_MUX u3 (.A({ a1, a0 }), .B({ w12[1], sig }), .S(w11), .Y(w10));

    OP_LT u4 (.A(cnt), .B({ 1'b1, 1'b1 }), .Y(w11));

    OP_MUX u5 (.A({ a1, a0 }), .B({ b1, b0 }), .S(w13), .Y(w12));

    OP_LT u6 (.A(cnt), .B({ 1'b1, 1'b0 }), .Y(w13));
endmodule
```

### 02　`02_arith_expr.v`

```verilog
// 脱敏样例 02：中缀算术表达式 + 三元
// 预期：add/sub/mul/ternary 均生成算子节点，位宽按规则表推断。
module top (
    I1, I2, s, O1, O2, O3
);
    input  [33:0] I1;
    input  [33:0] I2;
    input         s;
    output [34:0] O1;
    output [34:0] O2;
    output [67:0] O3;

    wire [34:0] w_add;
    wire [34:0] w_sub;
    wire [67:0] w_mul;
    wire [34:0] w_mux;

    assign w_add[34:0] = $signed(I1[33:0]) + $signed(I2[33:0]);
    assign w_sub[34:0] = $signed(I1[33:0]) - $signed(I2[33:0]);
    assign w_mul[67:0] = I1[33:0] * I2[33:0];
    assign w_mux[34:0] = s ? w_add[34:0] : w_sub[34:0];

    assign O1[34:0] = w_add[34:0];
    assign O2[34:0] = w_mux[34:0];
    assign O3[67:0] = w_mul[67:0];
endmodule
```

### 03　`03_shift_compare.v`

```verilog
// 脱敏样例 03：移位 + 比较 + 逻辑
// 预期：shl/shr/lt/ge/eq/and/or/xor 生成算子节点；比较结果 1-bit。
module top (
    a, b, sh, y_shl, y_shr, y_lt, y_ge, y_eq, y_logic
);
    input  [15:0] a;
    input  [15:0] b;
    input  [3:0]  sh;
    output [15:0] y_shl;
    output [15:0] y_shr;
    output        y_lt;
    output        y_ge;
    output        y_eq;
    output [15:0] y_logic;

    assign y_shl[15:0] = a[15:0] << sh[3:0];
    assign y_shr[15:0] = a[15:0] >> sh[3:0];
    assign y_lt        = a[15:0] <  b[15:0];
    assign y_ge        = a[15:0] >= b[15:0];
    assign y_eq        = a[15:0] == b[15:0];
    assign y_logic[15:0] = (a[15:0] & b[15:0]) | (a[15:0] ^ b[15:0]);
endmodule
```

### 04　`04_concat_replicate.v`

```verilog
// 脱敏样例 04：拼接 / 复制 / 切片
// 预期：拼接宽度 = 各项之和；复制宽度 = n * item；切片作为总线 slice。
module top (
    a, b, c, y_concat, y_rep, y_slice
);
    input  [7:0] a;
    input  [3:0] b;
    input        c;
    output [12:0] y_concat;
    output [23:0] y_rep;
    output [3:0]  y_slice;

    assign y_concat[12:0] = { a[7:0], b[3:0], c };
    assign y_rep[23:0]    = { 3{ a[7:0] } };
    assign y_slice[3:0]   = a[7:4];
endmodule
```

### 05　`05_signed_mixed.v`

```verilog
// 脱敏样例 05：有符号/无符号混合 + 常量
// 预期：$signed 传播 signed；LOGICAL_0/1 与 1'b0/1'b1 归一化为常量节点。
module top (
    a, b, y_s, y_u, y_const
);
    input  [7:0] a;
    input  [7:0] b;
    output [8:0] y_s;
    output [8:0] y_u;
    output [8:0] y_const;

    assign y_s[8:0]     = $signed(a[7:0]) + $signed(b[7:0]);
    assign y_u[8:0]     = $unsigned(a[7:0]) + $unsigned(b[7:0]);
    assign y_const[8:0] = { LOGICAL_0, a[7:0] } + { 1'b0, 1'b1, 1'b0, 1'b0, 1'b0, 1'b0, 1'b0, 1'b0, 1'b0 };
endmodule
```

### 06　`06_unknown_operator.v`

```verilog
// 脱敏样例 06：未知算子 + 位宽冲突
// 预期：OP_XYZ 降级为黑盒边界并保留连接；OP_ADD 位宽冲突给 vector-interface-mismatch。
module top (
    a, b, y_unknown, y_mismatch
);
    input  [7:0] a;
    input  [7:0] b;
    output [7:0] y_unknown;
    output [7:0] y_mismatch;

    OP_XYZ u_unknown (.A(a[7:0]), .B(b[7:0]), .Y(y_unknown[7:0]));

    // A=8bit、B=4bit，宽度不一致，触发位宽冲突诊断
    OP_ADD u_mismatch (.A(a[7:0]), .B(b[3:0]), .Y(y_mismatch[7:0]));
endmodule
```

### 07　`07_hierarchy.v`

```verilog
// 脱敏样例 07：层次模块 + 多 bit 端口
// 预期：子模块实例作为 module 节点；子模块内部多 bit 算子可下钻查看。
module top (
    a, b, s, y
);
    input  [7:0] a;
    input  [7:0] b;
    input        s;
    output [7:0] y;

    wire [7:0] mid;

    sub u_sub (.a(a[7:0]), .b(b[7:0]), .s(s), .y(mid[7:0]));
    assign y[7:0] = mid[7:0];
endmodule

module sub (
    a, b, s, y
);
    input  [7:0] a;
    input  [7:0] b;
    input        s;
    output [7:0] y;

    assign y[7:0] = s ? a[7:0] : b[7:0];
endmodule
```

### 08　`08_legacy_gate.v`

```verilog
// 脱敏样例 08：门级回归样例（vectorMode=false 必须与现状一致）
// 预期：逻辑门符号、bit 级连接、无算子节点。
module top (
    a, b, y
);
    input  a;
    input  b;
    output y;

    wire n1;
    wire n2;

    OP_AND u1 (.A(a), .B(b), .Y(n1));
    OP_OR  u2 (.A(n1), .B(b), .Y(n2));
    OP_INV u3 (.A(n2), .Y(y));
endmodule
```

### 09　`09_huge_width.v`

```verilog
// 脱敏样例 09：超大位宽（上限保护）
// 预期：不逐 bit 展开，保留总线节点，产生 vector-width-limit 诊断，不卡死。
module top (
    a, y
);
    input  [65535:0] a;
    output [65535:0] y;

    assign y[65535:0] = a[65535:0];
endmodule
```

### 10　`10_attr_escape.v`

```verilog
// 脱敏样例 10：内联属性 + 转义标识符 + 升序范围
// 预期：属性被跳过；转义名保留；[0:7] 升序范围正确识别。
module top (
    a, b, y
);
    input  [0:7] a;
    input  [7:0] b;
    output [7:0] y;

    wire [7:0] \w[0] ;

    assign \w[0] [7:0] = a[0:7] * (*multiplicand="rhs"*) b[7:0];
    assign y[7:0] = \w[0] [7:0];
endmodule
```
