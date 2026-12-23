# 长期演进计划与路线图

## 1. 产品定位

- **当前维护基线**：默认启用 `AnchorLayered` 布局引擎，失败时自动尝试一次 `ELK`。Linux 单文件启动器、CMake 构建及 EDA/Tcl 辅助脚本的维护见[维护计划](plans/linux_launcher_maintenance.md)。
- **核心价值**：**Netlist Graph Builder** 是一个离线可用的门级结构化 Verilog 原理图浏览器（Gate-level Netlist Schematic Browser）。它的核心价值并非仅仅将网表转为一张静态图片，而是帮助芯片设计与验证工程师在**缺乏 Liberty（`.lib`）时序库、未安装大型商业 EDA 工具且无法访问公网**的环境中，快速读懂门级拓扑结构。
- **目标用户与第一优先级**：面向需要排查逻辑综合（Synthesis）、重综合（Resyn）、工艺重映射（Remap）、ECO 修改或局部逻辑锥（Logic Cone）的工程师。产品第一优先级是**“结构看得清、交互顺手、离线可靠”**，而非全面替代重量级商业原理图工具。

## 2. 长期技术路线

```text
Structural Verilog
  -> parser
  -> Netlist IR
  -> cell/pin inference
  -> graph extraction
  -> layered layout (AnchorLayered / ELK)
  -> SVG interactive schematic
```

**长期技术选型**：

- **开发语言**：原生 JavaScript（ES Modules）与 JSDoc 契约约束；桌面/服务端启动器采用 C#（Windows）与 C++11（Linux）。
- **运行形态**：纯静态前端资源优先，无打包工具（bundler）或包安装依赖；支持本地 Node.js / Python 预览及 Windows / Linux 单文件离线启动器。
- **布局引擎**：默认采用项目自研的 `AnchorLayered` 物理锚点分层布局与正交布线引擎（原称 H08），内置本地化（vendored）的 `ELK` 作为备选。
- **图形渲染**：以交互式 SVG 与渐进式分批挂载为核心。
- **离线依赖策略**：所有必需运行时依赖均内嵌或 vendored 至 `vendor/` 目录，确保在隔离内网环境下 100% 离线可用。

## 3. 明确不做的事项（Non-Goals）

- 不实现完整的行为级 Verilog / SystemVerilog 编译与综合前端。
- 不将 Liberty `.lib` 作为必需前置依赖（无 `.lib` 是默认工作模式）。
- 不提供形式化逻辑等价性证明（Formal Equivalence Checking）。
- 不将 Mermaid 或大语言模型（LLM）生成作为原理图绘图路径。
- 不为了强行一次性渲染超大模块的完整图而牺牲局部逻辑锥（Focused Cone）的响应体验。

## 4. 核心阶段路线图

每个演进阶段均维护在独立的细化方案文档中。本总计划负责定义全局路线与阶段边界，各阶段内部的任务拆解、验收标准与验证矩阵详见对应文档：

- **阶段 0（项目准备）**：`docs/STAGE_0_PLAN.md`
- **阶段 1（最小可用原型）**：`docs/STAGE_1_PLAN.md`
- **阶段 2（实用分析能力）**：`docs/STAGE_2_PLAN.md`
- **阶段 3（双模块对比视图）**：`docs/STAGE_3_PLAN.md`
- **阶段 4（大图与工程化）**：`docs/STAGE_4_PLAN.md`
- **阶段 5（可选 Liberty 增强）**：`docs/STAGE_5_PLAN.md`
- **阶段 6（时序、聚焦浏览与 EDA 集成）**：`docs/STAGE_6_PLAN.md`
- **阶段 7（多领域图形工作台架构演进）**：已完成架构基线落地与全量审计，详见 [阶段 7 计划](STAGE_7_PLAN.md) 与 [目标架构](architecture_evolution.md)。
- **阶段 8（层次追踪、对象聚焦与大图交互收敛）**：核心功能已落地并持续收敛中，详见 [阶段 8 计划](STAGE_8_PLAN.md)。
- **服务器文件原地解析（2026-12-23）**　P0 至 P5 已完成，33 项实测通过，尚未对外发布。服务器文件在读取端解析，仅向目标页提供领域 IR。本地选择的文件留在浏览器。同机和 SSH 均已验证多页面隔离，另通过 VS Code Remote-SSH 实测启动与大库导入，并验证正式离线包故障恢复。见[实施计划](plans/server_file_ir_import_2026_12.md)、[执行手册](plans/server_file_ir_execution_2026_12.md)、[验收标准](plans/server_file_ir_acceptance_2026_12.md)与[P5 复验](reports/server_file_ir_p5_2026_12.md)。
- **Netlist 与 AIG 长列表连续浏览（2026-12-15，已实施）**。两领域的 Analysis 和 Connections、AIG Objects、Names、Source、CI 原字段及网表注释可连续浏览。搜索和 Path 支持续取，Mapping Compare 各类独立定位。见[改造范围](plans/workbench_continuous_lists_2026_12.md)与[实测及未达标项](reports/workbench_continuous_lists_2026_12.md)。
- **总线信号身份与属性继承（2026-12-15，已完成）**。异宽赋值按源位置对齐。算子输出、Split、Join 的身份、范围注释、复制和搜索使用同一份接线证据。详见[调研与复现](research/bus_signal_identity_and_attributes_2026_12.md)和[重构计划](plans/bus_signal_identity_and_attributes_refactor_2026_12.md)。
- **部分连接的输出总线与 Join 绕线（2026-12-15，已实施）**。自动靠近端口的 Join 保留合法折点，Whole 省略已证实孤立的缺驱动位。Inspector、搜索和路径分析保留原始连接证据。详见[方案与验收记录](plans/partial_output_and_join_routing_2026_12.md)。
- **Netlist Inspector 的 Attributes（2026-12-14，完成）**。已按[属性显示专项检查与重构计划](plans/inspector_attributes_refactor_2026_12.md)修复选区归属，分开源码、推断和显示覆盖，支持长内容换行、独立分页与同选区刷新。
- **Netlist 与 AIG 的 Analysis（2026-12-14，完成）**。已按[分析显示专项检查与重构计划](plans/analysis_display_refactor_2026_12.md)分离对象和结果，支持按需查看并集、独立分页、找回当前结果及抽屉焦点恢复，处理选中线和端点文字遮挡。
- **Netlist Inspector 的 Connections（2026-12-14，已完成）**。已修复父层定位和位序，区分逻辑驱动与显示接点，合并引脚和连接列表。四阶段检视与验收见[专项检查与重构计划](plans/inspector_connections_refactor_2026_12.md)。
- **AnchorLayered 布局布线性能（2026-12-13，完成）**。见[性能总结与修复边界](plans/anchor_layered_performance_2026_12.md)和[逐节点执行与验收记录](plans/anchor_layered_execution_2026_12.md)，涵盖标签查询、展开图校验、层间依赖、分量摘要、分层及扫层，列出整批收益与单例回退。
- **AnchorLayered 百万门布局布线（2026-12-14，第二轮已执行）**。[上一轮实施](plans/anchor_layered_1m_execution_2026_12.md)已修复[起点调查](reports/anchor_layered_1m_stages_2026_12.md)中的 9 次归属错误及 3 次字符串超限。[第一轮验收](reports/anchor_layered_1m_execution_2026_12.md)后按[第二轮路线](plans/anchor_layered_1m_p2_execution_2026_12.md)完成 16 个节点。[最终验收](reports/anchor_layered_1m_p2_execution_2026_12.md#f1-最终集成验收)中，带探针的三个目标图最大分量均通过 P2。无探针固定 483 定义三阶段合计耗时相对起点下降 16.17%（五对中位）。含加时仍为 1,484/1,485，BHT proc 超时，四张全图完成 0/4。
- **AnchorLayered 百万门布局布线（第三轮，2026-12-15 复测结束，覆盖未达标）**。按[第三轮执行路线](plans/anchor_layered_1m_round3_execution_2026_12.md)完成[集成验收](reports/anchor_layered_1m_round3_execution_2026_12.md)。固定 483 定义三阶段总耗时相对 F1 下降 10.37%（五对中位）。同识别版本的 1,484 项旧成功指纹全部一致。含加时 1,484/1,485，BHT proc 仍超时，全图 0/4。带探针的 netcard 已进入 P4。
- **多 bit 网表与抽象算子（2026-12-04，已交付）**。向量 MUX 修复、通用多 bit 连接、总线视图及运算抽象符号已实现，Simple 已退役。详见 [Netlistsvg 调研](research/netlistsvg_bus_operator_reference.md)、[完整设计](design/multibit_netlist_design.md)与[验收记录](plans/multibit_netlist_implementation.md#p7-验收记录)。
- **门与预映射算子统一识别（2026-12-14，已实施）**。按功能核心和实际接口统一识别各门族，移除默认前缀限制，让普通图、层次图与分析共享识别结果。详见[重构计划与回归矩阵](plans/cell_recognition_refactor_2026_12.md)。
- **GTECH 算子与门级 MUX 接线（待实施）**。本轮在既有 `Gate symbols` 两档中区分预映射算子与普通门级单元。详见 [P8 实施计划和专项验收](plans/multibit_netlist_implementation.md#p8-gtech-符号与-mux-接线)。
- **受限 RTL always 支持（源码开发版已完成）**。扩展变量/supply 声明与纯语法 AST，逐阶段完成时序寄存器、完整组合块、安全拒绝及符号展示；不扩展为完整综合前端。每阶段须审查、修复、验证和独立 Git 提交，范围与证据见 [实施计划](plans/rtl_always_support_plan.md)。
- **当前架构收敛**：职责混杂、重复实现与依赖治理的优先级、实施批次和验证证据见 [2026-11 架构重构计划](plans/architecture_refactoring_2026_11.md)。该批次已完成 A1–A7 验收：ViewSession 单一写入、显式历史/保存、统一导航 effects 与活跃 provider 测量契约；旧存档解码、raw API 及 Simple 冻结路径作为明确兼容边界保留。随后测量开销优化及小规模延迟、峰值 RSS 对照见该计划第 12 节，性能数据与布局等价证据分别记录；只读集合新 API 与端口 ID 碰撞的审查修复及验证见第 13 节。本批次经用户验收归入 v1.4.1 修补版，发布验收、双平台产物与校验值见第 14 节。

- **缺陷修复上下文成本**：[P0–P3 工程交付与验证](plans/context_efficiency_plan.md)已完成，包括阅读路由、排障地图和只读查询工具；试点返回文本减少，但检索次数增加，整体 token 收益待验证。P4 未实施。普通修复从[排障入口](DEBUGGING.md)按责任边界读取。
- **有符号世界坐标与自由画布（待实施）**：已完成跨层边界检视，按显式几何边界、共享视口重投影、SVG/Canvas、局部路由与旧档兼容逐阶段实施；新工作区退出顶部补偿，旧档保留绝对坐标与 legacy 偏移。范围、风险和验收门禁见[执行计划](plans/signed_world_coordinates_and_canvas_plan.md)。
- **Netlist Renderer Auto（已实施）**。Whole、Focused 和 Show Path 按最终显示图选择后端。节点数超过 1,000 或物理线段数超过 8,000 时使用 Canvas。详见[阈值评估和 `dp_020` 实测](plans/renderer_auto_thresholds_2026_12.md)。

## 5. 需求拆解与完成状态

2026-11-18 新需求与行动顺序见 [BLIF 适配与网表局部路径分析实施计划](plans/blif_focused_show_path_2026_11.md)：先补齐错误日志链路，再依次实现两输入 BLIF、名称映射、UNIT 标题、AIG Focused、两领域当前展示子图重收敛，并独立验收；多端点 Show Path 连同双 level、界面与存档整体放到最后 P7。每项功能须随开发完成详细错误日志和失败路径验证，要求见 [开发规范第 7 节](SKILLS_AND_RULES.md#7-错误日志开发与验收要求)。R1–R6 已实现，P6 和 P7 的验证记录见该计划第 16 节。AIG Compare 和 Netlist→AIG 转换仍属于独立后续范围。

AIG 主界面接入的 [实施计划](plans/aig_graphviz_integration.md) P0–P5 已完成：支持 ABC AIG DOT / AND-NOT BLIF、保留输入输出名称、统一 Graphviz 曲线与分析高亮，以及现有两侧栏、搜索、导出和恢复。网表回归、离线发布验证与大型压力图的明确超时边界见 [验收记录](reports/aig_integration_acceptance.md)。不包含生产 AIGER 导入，不改变 Simple 冻结范围；既有发布附件不会自动更新。

AIG 的四项 [后续需求](plans/aig_followup_roadmap.md) 独立于基础主界面接入轮次：F-AIG-01（before/after Compare 与默认左右分屏）、F-AIG-02（Netlist → AIG，贯通 cone / Whole / Compare）尚未实施。F-AIG-03（结构重收敛）、F-AIG-04（XOR2/XNOR2/MUX2 识别）已由用户验收，随 `v1.5.2` 提交并推送。当前点相关查询具有见证路径索引限制，N 跳附近查询尚未交付；操作见 [AIG 教程](USER_GUIDE.md#aig-图浏览)，预算与历史验证证据见 [实施计划](plans/aig_structure_analysis.md)。

2026-11-29 AIG专用曲线布局研究已建立 [Graphviz视觉与性能基线](experiments/baseline.md)：包含两种生产视图、9个固定开源EPFL BLIF（含128位adder）及现有语料，共42项尝试，39项完成、3项超时保留。按用户纠正以Graphviz dot源码为主要实现对照；[E1](experiments/aig_fast_layout_e1.md)保留失败，[E2](experiments/aig_fast_layout_e2.md)实现NS坐标、源码排序和样条。[E3自由端点](experiments/aig_fast_layout_e3.md)的dot-box配置42项全部完整hard0，用户已初步验收视觉并授权性能优化，历史交叉/曲率差异不覆盖。[P1性能报告](experiments/aig_fast_layout_p1.md)固定已验收几何，优化排序缓存和NS树存储，逐例验证与旧版一致并进行串行交替计时。生产provider与Simple保持原状；最新范围见[研究路线](plans/roadmap.md)。

[P2全部EPFL统一API比较](experiments/aig_fast_layout_p2.md)已完成18项/108正式样本，几何与候选全部统计保持冻结值。完整model→geometry口径下仅2项中位较快、16项较慢；Standard adder35.509秒对dot64.935秒，priority Standard微弱领先且样本范围重叠。发现旧相对测量保留位置序列化偏移，无边重测17/18漂移；本轮将保真所需的完整Graphviz实时采集计入候选，核心另列，未宣称完全独立或全面提速。后续需解除测量依赖并优化中小图核心，生产与Simple仍未改变。

**当前里程碑进展**：

2026-11-29 用户要求将 AIG 自研布局研究提交冻结，后续有需求再恢复。源码、测试、视觉及性能证据保留，当前停止优化；[冻结记录与恢复入口](plans/aig_fast_layout_freeze.md)优先于上述研究后续安排。生产 AIG 继续使用 Graphviz。

- **阶段 7（已完成）**：模块化单体多领域工作台架构已全面落地，涵盖领域契约与静态注册、`DocumentStore` / `ViewSessionStore` / 命令总线、共享视图流水线与 `Scene` 渲染器、职责解耦的 UI 控制器、版本化存档编解码器（codec）以及内存 AIG 扩展性验证门禁。
- **阶段 8（进行中）**：跨层 Fanin/Fanout 追踪、Cell/Net 统一聚焦根、可切换的标准逻辑门符号、通用事务化视图历史（View History）、搜索与聚焦解耦以及 Compare 大图按需加载均已完成范围内交付；当前重点围绕交互性能基线、最小化缓存失效与代码审查问题闭环。生产级 AIGER 导入与分析另行独立规划。

**状态定义**：
- `已完成`：仓库中已具备完整可运行实现、自动化测试及文档交付物。
- `进行中`：当前阶段重点推进或持续收敛的任务。
- `计划中`：已纳入长期路线图但尚未启动开发。
- `暂缓`：明确不在当前主线中推进。

| ID | 阶段 | 需求名称 | 主要交付物 | 状态 | 细化文档 |
| --- | --- | --- | --- | --- | --- |
| R0-1 | 阶段 0 | 项目基础准备 | 仓库骨架、目录结构、README、路线图、架构、设计规范、示例 fixture | 已完成 | `docs/STAGE_0_PLAN.md` |
| R1-1 | 阶段 1 | Structural Verilog parser 与 Netlist IR | `module` / `port` / `wire` / `assign` / `cell` / 转义标识符解析 | 已完成 | `docs/STAGE_1_PLAN.md` |
| R1-2 | 阶段 1 | 无 `.lib` 单元与引脚推断 | `gate kind`、`pin direction` 与推断来源（inference source）标记 | 已完成 | `docs/STAGE_1_PLAN.md` |
| R1-3 | 阶段 1 | 图提取与基础分层布局 | PI/PO/cell/assign 图提取、从左到右分层布局、正交连线 | 已完成 | `docs/STAGE_1_PLAN.md` |
| R1-4 | 阶段 1 | SVG 原理图渲染与基础交互 | SVG 渲染器、模块选择器、文件导入、缩放、平移与一键适配（Fit） | 已完成 | `docs/STAGE_1_PLAN.md` |
| R2-1 | 阶段 2 | 全局搜索与对象索引 | `net` / `port` / `instance` / `cell type` 搜索、居中定位与高亮 | 已完成 | `docs/STAGE_2_PLAN.md` |
| R2-2 | 阶段 2 | 对象选择与属性详情面板 | 单元/线网连接详情、引脚映射、驱动（driver）与负载（load）追踪 | 已完成 | `docs/STAGE_2_PLAN.md` |
| R2-3 | 阶段 2 | Fanin/Fanout 分析与逻辑锥视图 | 直接/传递/有限深度锥体遍历与视图模式切换 | 已完成 | `docs/STAGE_2_PLAN.md` |
| R2-4 | 阶段 2 | Assign/Alias 规范化 | `assign` 别名链默认折叠、`Show aliases` 显隐切换、物理 BUF 保留 | 已完成 | `docs/STAGE_2_PLAN.md` |
| R2-5 | 阶段 2 | 图中关键元信息展示 | 单元类型、实例名、输出线网名及扇出数量（fanout count）展示 | 已完成 | `docs/STAGE_2_PLAN.md` |
| R2-6 | 阶段 2 | 离线 SVG 导出 | 当前完整模块或局部视图的自包含 SVG 文件导出 | 已完成 | `docs/STAGE_2_PLAN.md` |
| R2-7 | 阶段 2 | 手工布局校准与 Golden 快照 | 节点拖拽调整、Layout Golden 保存/加载及几何差异比对 | 已完成 | `docs/STAGE_2_PLAN.md` |
| R2-8 | 阶段 2 | 导线可读性与吸附优化 | 局部直连/短折线优先、引脚就近标签排布、网格与引脚水平对齐吸附 | 已完成 | `docs/STAGE_2_PLAN.md` |
| R3-1 | 阶段 3 | 双模块对比视图（Compare View） | 左右/上下双模块选择、分屏并排原理图、同步缩放与平移 | 已完成 | `docs/STAGE_3_PLAN.md` |
| R3-2 | 阶段 3 | 结构差异高亮与统计对比 | 同名端口/线网/同类逻辑门对齐高亮、未匹配差异标记及统计差值面板 | 已完成 | `docs/STAGE_3_PLAN.md` |
| R4-1 | 阶段 4 | 大图布局引擎与渐进渲染 | `LayoutProvider` 抽象、vendored ELK.js 集成、可取消的分批渐进式 SVG 渲染 | 已完成 | `docs/STAGE_4_PLAN.md` |
| R4-2 | 阶段 4 | 大图可读性简化与会话保存 | 高扇出中继（Fanout Hub）、低缩放隐藏细节（LOD）、`sessionStorage` 状态恢复 | 已完成 | `docs/STAGE_4_PLAN.md` |
| R4-3 | 阶段 4 | Balanced/Folded 折叠排布 | 超深串行 DAG 分带折叠与跨带独立通道（当前保持默认从左到右排布） | 暂缓 | `docs/STAGE_4_PLAN.md` |
| R5-1 | 阶段 5 | 可选 Liberty（`.lib`）增强 | `.lib` 必要子集解析、引脚方向精确覆盖、逻辑功能表达式辅助与回退诊断 | 已完成 | [实施计划](plans/liberty_reader_implementation.md) · [验证记录](research/liberty_synthesis_validation.md) |
| R6-1 | 阶段 6 | 新版模块/实例边界时序格式 | Global/Local 快照、INPUT/OUTPUT、AT/RT/Slack、Apply 策略及旧格式兼容 | 已完成 | `docs/STAGE_6_PLAN.md` |
| R6-2 | 阶段 6 | 全图统一时序显示策略 | `Auto` / `Global` / `Local` 快照与 `Slack` / `AT` / `RT` / `All` 全图徽标策略 | 已完成 | `docs/STAGE_6_PLAN.md` |
| R6-3 | 阶段 6 | 单元间距调节与拥塞可读性 | 可调 `Cell spacing`、拥塞感知通道扩展与布局质量回归门禁 | 已完成 | `docs/STAGE_6_PLAN.md` |
| R6-4 | 阶段 6 | 顶部工具栏精简收敛 | `Import` / `More` 下拉菜单分组、左侧栏整合 Layout/Timing 设置及窄屏适配 | 已完成 | `docs/STAGE_6_PLAN.md` |
| R6-5 | 阶段 6 | 时序文本直接粘贴 | 显式 `Paste timing` 入口、超大文本预览保护与多格式自动识别 | 已完成 | `docs/STAGE_6_PLAN.md` |
| R6-6 | 阶段 6 | 跨平台 EDA 启动接口 | Node/Python/Windows/Linux 统一 CLI、状态管理、单行 `ready` JSON 协议 | 已完成 | `docs/STAGE_6_PLAN.md` |
| R6-7 | 阶段 6 | Search-first 与双向聚焦视图 | 大图默认搜索优先、独立 `Fanin` / `Fanout` 深度与多根节点 `Focused` 视图 | 已完成 | `docs/STAGE_6_PLAN.md` |
| R6-8 | 阶段 6 | 模块浏览历史前进/后退 | 模块切换、局部视图、选中项与视口状态的历史栈恢复及快捷键 | 已完成 | `docs/STAGE_6_PLAN.md` |
| R6-9 | 阶段 6 | 可折叠过程日志（Process Log） | 按阶段/级别过滤、高频进度合并、一键复制与日志文件导出 | 已完成 | `docs/STAGE_6_PLAN.md` |
| R6-10 | 阶段 6 | 所选单元一键居中放大 | `Focus selected cell`（快捷键 `F`）、稳定阅读比例缩放与双视图一致行为 | 已完成 | `docs/STAGE_6_PLAN.md` |
| R6-11 | 阶段 6 | 可复用单元语义配置（Cell Config） | 按 `cell type` 编辑门类型与引脚方向、`localStorage` 持久化及 JSON 导入导出 | 已完成 | `docs/STAGE_6_PLAN.md` |
| R7-1 | 阶段 7 | 多领域工作台核心架构 | `DomainFeature` 注册表、`DocumentStore`、`ViewSession` 命令、任务与对比协调 | 已完成 | `docs/STAGE_7_PLAN.md` |
| R7-2 | 阶段 7 | 共享图形流水线与存档边界 | `query-to-Scene` 流水线、渐进式 SVG 渲染器、独立 UI 控制器与版本化 codec | 已完成 | `docs/STAGE_7_PLAN.md` |
| R7-3 | 阶段 7 | AIG 多领域扩展性门禁 | 内存 AIG 完整跑通搜索、聚焦、布局、选中与导出链路，公共层零领域硬编码分支 | 已完成 | `docs/STAGE_7_PLAN.md` |
| R8-1 | 阶段 8 | 跨层次 Fanin/Fanout 追踪 | `occurrencePath` 实例身份、本层/父层连接分离展示与双击 `hinst` 钻取 | 已完成（范围内） | `docs/STAGE_8_PLAN.md` |
| R8-2 | 阶段 8 | Net Focused（线网聚焦根） | Cell 与 Net 统一作为聚焦根、驱动/负载种子展开与高扇出有界节点预算 | 已完成 | `docs/STAGE_8_PLAN.md` |
| R8-3 | 阶段 8 | 交互性能与最小化失效 | 有界产物缓存（LRU）、异步布局 Worker 隔离、增量重布线与性能基准验证 | 进行中 | `docs/STAGE_8_PLAN.md` |
| R8-4 | 阶段 8 | 可切换的标准逻辑门符号 | `Rectangles` 与 `Conventional`（AND/OR/XOR/BUF 族及反相气泡）无损切换 | 已完成 | `docs/STAGE_8_PLAN.md` |
| R8-5 | 阶段 8 | 通用事务化视图历史（View History） | 覆盖选择、层次导航、聚焦、视口与手工覆盖的统一 `Back` / `Forward` | 已完成（范围内） | `docs/STAGE_8_PLAN.md` |
| R8-6 | 阶段 8 | 搜索定位与聚焦修改解耦 | 已绘制对象默认仅定位（Locate-only）、显式 `+ Focus` 追加与 `Search-first` 自动聚焦 | 已完成 | `docs/STAGE_8_PLAN.md` |
| R8-7 | 阶段 8 | Compare 大图按需加载 | 双侧独立 `Search-first`、无布局拓扑统计、单侧独立任务取消与显式 `Whole` | 已完成（范围内） | `docs/STAGE_8_PLAN.md` |

---

## 6. 各阶段核心目标与验收标准摘要

### 阶段 0：项目准备
- **目标**：建立代码仓库、工程规范、目录骨架与示例测试网表。
- **完成标准**：新成员仅阅读 `README.md`、本文件与 `docs/ARCHITECTURE.md` 即可理清项目方向与分层边界。

### 阶段 1：最小可用原型
- **目标**：解析结构化 Verilog 模块，并在无 `.lib` 环境下生成可缩放平移的交互式 SVG 原理图。
- **完成标准**：成功加载并绘制 `tests/fixtures/two_equivalent_style_modules.v` 中的模块；支持转义标识符；遇到未知单元安全渲染为黑盒而不崩溃。

### 阶段 2：实用分析能力
- **目标**：让工具从“能画图”升级为“能高效读结构、追路径”。
- **完成标准**：支持全局搜索定位、点击查看驱动/负载详情、有限深度扇入/扇出逻辑锥、`assign` 别名折叠、离线 SVG 导出以及 `Adjust` 手工节点拖拽与 Golden 保存。

### 阶段 3：双模块对比视图
- **目标**：支持重综合（Resyn / Remap）前后两个模块的结构与统计对比。
- **完成标准**：支持并排展示两个模块（如原模块与 `_Flex` 模块）、同步缩放平移、共有输出端口扇入锥联动对比，以及同名端口/线网/同类逻辑门与未匹配差异高亮。

### 阶段 4：大图与工程化
- **目标**：支撑千级单元规模的真实工程网表浏览与状态持久化。
- **完成标准**：引入 `LayoutProvider` 架构与离线 `ELK.js`、400+ 对象渐进式渲染、高扇出 `Fanout Hub`、低缩放细节隐藏（LOD）及 `sessionStorage` 标签页会话恢复（注：早期尝试的分组折叠 `group collapse` 已于后续版本正式退役，由 `AnchorLayered` 引擎、`Search-first` 与 `Focused` 取代）。

### 阶段 5：可选 `.lib` 增强（已完成）
- **目标**：在用户提供 Liberty 文件时进一步提升引脚方向与门功能识别准确度，同时丝毫不影响默认无 `.lib` 工作流。

### 阶段 6：时序、聚焦浏览与 EDA 集成
- **目标**：全面适配 Global/Local 边界时序分析与大型层次化网表调试工作流，并提供跨平台 EDA 命令行启动接口。
- **完成标准**：支持新旧时序格式导入与全图徽标策略、可持久化 `Cell Config`、大图 `Search-first` 与双向 `Focused` 视图、`Focus selected cell` 一键居中、过程日志面板以及统一的 CLI `ready` JSON 协议。详见 `docs/STAGE_6_PLAN.md`。

### 阶段 7：多领域图形工作台架构演进
- **目标**：将单领域 Netlist 应用重构为“模块化单体 + 独立领域模型 + 共享图形工作台”架构。
- **完成标准**：落地 `contracts/`、`application/`、`domains/netlist/`、`diagram/`、`bootstrap/` 分层边界，通过静态 AST 架构门禁与内存 AIG 全链路扩展性测试。详见 `docs/STAGE_7_PLAN.md`。

### 阶段 8：层次追踪、对象聚焦与大图交互收敛
- **目标**：将局部结构浏览扩展至精确的层次实例上下文（occurrence context），并确保搜索、聚焦、双模块对比、视图历史与画布手势在大型网表上均以最小必要计算开销运行。
- **完成标准**：跨层连接与 Net Focused 准确有界且不污染源 IR；大图默认路径不触发冗余全图布局；轻量手势不重跑布局引擎；标准逻辑门符号切换不改变引脚与布线几何；统一视图历史事务与异步取消隔离全部通过回归验证。详见 `docs/STAGE_8_PLAN.md`。

---

## 7. 开发前必读约定

正式编写或修改代码前，先读 `AGENTS.md`，再按 [排障与阅读路由](DEBUGGING.md) 和 [编码前必读清单](SKILLS_AND_RULES.md#6-编码前必读清单) 阅读对应架构、技能、设计及日志要求。跨层变更合并相关章节，责任不明先确认分层与数据流。

本文件与阶段/专题计划用于产品范围、计划实施及历史决策追溯；这些任务需阅读相关计划章节。普通局部修复不默认通读全部阶段记录，冻结决定和其他全局硬约束仍始终有效。
