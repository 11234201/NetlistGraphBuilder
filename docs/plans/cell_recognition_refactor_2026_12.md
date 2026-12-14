# 门与预映射算子统一识别重构计划

2026-12-14 · P0 至 P4 已实施。阶段提交和验证记录见文末。

**目标**　在没有显式定义的情况下，只替换不含独立功能核心的包装前缀，保持接口和参数不变，门族、端口角色、验证状态和诊断原因应一致。例如 `MUX2`、`xxx_MUX2`、`WORD_MUX2` 和 `OP_MUX2` 应通过同一套接口检查。这个约束适用于所有已支持的门和算子。真实模块、精确库定义和用户显式约定仍可改变结果。

沿用[通用门识别契约](shareable_examples_and_naming_rules.md#3-通用门识别契约)、[多 bit 设计第 6 节](../design/multibit_netlist_design.md#6-算子语义契约)和[现行架构](../ARCHITECTURE.md)。本计划负责功能识别、接口验证及其下游使用方式。[P8](multibit_netlist_implementation.md#p8-gtech-符号与-mux-接线) 负责符号和接线几何。保留结构化 Parser、原始 IR、Cell Config 格式和离线运行方式。

## 1. 已定位的问题

| 入口 | 现象与原因 |
| --- | --- |
| [门名匹配](../../src/infer/defaultCellRules.js) | 早期只有精确的 `OP_MUX` 走向量校验。`cce09195` 放开了 `xxx_MUX`、`WORD_MUX` 和打包 PMUX，但 `hasMuxToken` 仍只覆盖部分拼法。4 位 `xxx_MUX2`、`xxx_MUX_X1` 会进入标量校验并被拒绝。 |
| 同一匹配器 | `CORE_AND2`、`WORD_AOI21`、`VENDOR_DFF`、`CORE_MUX2` 中前缀的 `OR` 会引起假歧义。`LIB_PMUX2X1` 可能被截成普通 MUX。`DFF_PMUX` 中的 `_P` 可能被 DFF 提前吃掉，漏报真实冲突。 |
| [算子入口](../../src/netlist/graph_operator_profiles.js) 与 [算子规则](../../src/infer/operator_profiles.js) | 图入口检查 `startsWith("OP_")`，算子规则又默认启用 `["OP_"]`。同接口的 `xxx_AND` 和 `OP_AND` 走不同路径。两套词表对 `SUB_MUX` 的冲突判断也不同。 |
| [实例语义](../../src/infer/cell_semantics.js)、[普通图](../../src/netlist/graph.js)与[层次图](../../src/domains/netlist/hierarchy_connectivity.js) | `gateKind` 和 `operatorInfo` 分别定案。向量 `OP_AND`、`OP_OR` 可同时出现黑盒和已验证算子。`OP_SUB_MUX` 的冲突会被丢弃。精确别名跨族时，原名还可能决定 S 的方向、角色和最终门类。 |

## 2. 统一决策过程

由 `resolveCellSemantics` 组织一次实例判定。按阶段传递事实，允许表达式求值前先查方向，求值后再定案。普通图、层次图、编辑器和分析复用相同入口及其适用阶段，图层只提供实参、参数上下文和投影。

### 2.1 先确定权威来源

1. 类型顺序保持为真实模块 → 非 `AUTO` 的 Cell Config → 所挂 Liberty 的精确单元 → 未挂 Liberty 时可用的 builtin → 精确用户定义或别名 → 精确标准类型 → 通用命名候选。显式 `BLACKBOX` 生效。已挂库但缺单元保留 `library-missing-cell`，不补查 builtin。builtin 冲突或拒绝后停止自动升级。精确规则互斥或无效时保留诊断，禁止用低优先级猜测掩盖冲突。
2. 方向逐 pin 解析，依次使用已知模块声明、实例覆盖、Cell Config pin、Liberty、builtin、有效精确 profile、选定族的引脚约定和已有兜底。保留显式 `unknown`、覆盖来源、冲突告警，排除内部和电源端。`fallback-guarantee` 只用于保留结构连接。`AUTO` 可单独提供方向。别名先确定族，再取角色，例如 `PICK → MUX` 的 S 为选择输入，FA 的 S 为输出。
3. 保留大小写敏感的完整标准类型及接口，如 `$mux`、`$pmux`、`$_MUX_`、`GTECH_MUX2`。未命中标准表的 RTLIL 名称如 `$PMUX`、`$pmux_extra`、`$XOR` 不进入普通名称猜测。`OTHER_GTECH_MUX2` 最多取得普通门证据。只有精确来源和有效接口才能确立特定上游语义。

### 2.2 一次扫描，所有族共用候选

- 在 `defaultCellRules.js` 的现有匹配入口统一门和 `SUPPORTED_OPERATOR_FAMILIES` 的词汇、同义名及边界规则。由 `operator_profiles.js` 单向复用并保持现有导出，负责接口和属性。删除图层的前缀判断、隐式 `OP_` 命名空间、`hasMuxToken` 特判和第二套名称扫描。不得把前缀名单移进默认配置、fixture 或 UI。
- 未配置 `namespaces` 时对所有类型使用通用规则。用户显式配置时保留按字面量匹配最长命名空间的行为，限制该配置的算子匹配范围，保留独立的普通门识别和精确别名。覆盖空列表、重叠范围、含正则特殊字符的字面量和配置导入导出。
- 按原始类型记录命中区间，只折叠 ASCII 大小写。先取边界完整的功能核心，识别合法数字、驱动后缀 `X1` / `_X1` 和跨段复合名。同一位置优先完整长核心，`PMUX`、`XNOR`、`LOGIC_NOT`、`REDUCE_AND`、`ADFFR_PN` 不拆分。极性后缀必须完整结束。
- 有完整核心时忽略普通包装词内部的弱片段。没有完整核心时保留原有无分隔符门名匹配，并限制短算子词的匹配边界，避免 `LE`、`OR` 等片段扩大误识别。独立的互斥候选或同族不同规格都报告歧义。不得按出现顺序、首个接口恰好相容或末尾命中裁决。
- 区分名称提示和完整接口约定。未知尾段仍可留下候选，不能凭它开启向量验证，例如保留 `CORE_MUX_EXTRA` 的现有多位反例。数字按门族约定解释，驱动强度不能计入输入数或位宽。仅有名字无法证明编码、时序极性、符号性或来源。

### 2.3 按接口定案

| 类型 | 必须验证的证据 |
| --- | --- |
| 普通门、复合门、寄存器、FA/HA | 保留标量输入数、分组、命名、输出数和方向检查。DFF、锁存器和多输出单元保留各自的约束。`ADD`、`EQ`、`LOGIC_NOT` 等保留描述性类别。 |
| 逻辑、算术、比较、移位、归约及其他支持的算子 | 根据选定族和实参形状选择现有接口模板。标量门保持门级语义。已支持的向量接口统一验证，避免先以标量规则拒绝再消除告警。保留各族的混宽、截断、扩展和显式等宽限制，不把标量专用族整体放宽。 |
| MUX | 按已验证的数据端口确定 N，数据和结果等宽，二进制选择宽度为 `ceil(log2(N))`。覆盖字母端、从 0 或 1 连续编号的 A/D/I、S/SEL/SELECT、分立选择端和 Y/Z/ZN。按数值排支路，拼接或复制表达式只占一个端口。保留门级明确扇入约束和算子按实参定支路的约定，`MUX32` 的数字不能无条件当作 32 路。 |
| 打包 PMUX | A 为默认数据，A/Y 宽 W，S 宽 K，B 宽 W×K，安全检查乘积。K=1 仍保留 PMUX。缺选择编码或支路顺序时显示 `PMUX · unverified`，优先选择还需优先方向。禁止退化为普通 `?:`。精确 `$pmux` 校验 `WIDTH/S_WIDTH`，选择全零取 A，独热选择的 S[0] 对应 B 最低 W 位。 |

使用实例参数环境，区分形式宽度、实参宽度和表达式求值宽度。覆盖常量、切片、拼接、重复连接、缺脚、开路、未知方向、方向冲突及位宽溢出。保留允许空接输出的标量门类别，证据不足时不得标为已验证。

统一结果记录原始类型、来源与命中位置、族、门类、端口角色与宽度证据、`interfaceStatus`、分析所需证据及有界诊断。`verified`、`unknown`、`mismatch` 分开。无权威定义且存在歧义或确定不匹配时保留黑盒和可靠连接。已验证算子有对应门类时沿用该类，其他族以算子身份展示。`gateKind`、`operatorInfo` 和命名诊断均从这份结果派生，禁止下游丢弃冲突或同时宣称已验证和未知黑盒。

## 3. 分步实施与完成条件

| 顺序 | 改动和完成条件 |
| --- | --- |
| P0 固定反例 | 先补第 4 节的表驱动测试，记录修复前实际结果。分别检查纯匹配、带实参的推断、普通图与层次图，固定权威来源、历史兼容和分析边界。 |
| P1 合并候选 | 完成第 2.1、2.2 节，保留对外查询入口。仅查询类型时返回候选，Cell Config 草稿继续使用 `AUTO`，只改显示名再保存不能锁死为黑盒。用未在代码中出现的前缀验证。 |
| P2 合并接口 | 完成第 2.3 节。普通图和层次图共用解析及定案，`graph_operator_profiles.js` 只保留必要的实参适配。删掉重复验证和按另一结果过滤诊断的逻辑。直接传入及经 Cell Config 传入的 profile 行为一致。 |
| P3 统一消费 | 核对 Inspector、Compare、层次概览、跨层投影、寄存器链、标题及符号。区分无可下钻实现、未知功能和未验证接口。保留 canonical ID、搜索、实际及所选总线宽度、选择端角色、导航和原始显示名。Debug 外形与标题覆盖只影响展示。 |
| P4 缓存和验收 | 在 `moduleWorkspace.js`、`netlist_feature.js`、`netlist_graph_projection.js` 及 Worker 路径统一传参和缓存身份。更新命名与算子规则版本，覆盖库、配置、别名、方向覆盖、实例参数、位展开上限及兼容模式。验证热缓存与重建相同、Compare 两侧独立、旧 Session/Golden 冻结投影不漂移。同步实际变化的设计与架构契约。 |

P3 的三个分析入口分别验收。

- 单层 Show Path 沿有效方向和实连端点追踪，保留黑盒、模块、寄存器和多输出的结构路径。
- [跨层连接](../../src/domains/netlist/cross_hierarchy_connections.js)需要逐输出、逐位区间的依赖证据，不能只看 `recognized`。保留已证明的接线和端口角色。
- [重收敛](../../src/domains/netlist/reconvergence_scope.js)只采用有支持的组合依赖模型。不得从外形或 `gateKind` 直接取得许可。即使 `$pmux` 接口已验证，也不能套用普通 MUX 的 B 低位和 S[0] 模型。

## 4. 回归矩阵

| 组别 | 输入和预期 |
| --- | --- |
| 替换前缀 | 对每个已支持的门族及算子族，固定合法接口与一组非法接口，组合空前缀、`xxx_`、`LIB_`、`RTL_`、`OP_`、`CORE_`、`WORD_`、`VENDOR_` 和可复现生成的陌生前缀。分别比较族、端口、验证状态、来源类别和诊断原因。精确类型及显式配置另测。 |
| 名称与歧义 | `prefixAND2suffix`、`prefixMUX2suffix`、`ßAND2suffix`、`ALPHA_ADFFR_PN_CELL` 保持命中和位置。`AND2_INV`、`prefixAND2_INVtail`、`NAND2NOR2`、`AND2AND3`、`ADFFR_PN_MUX2`、`DFF_PMUX`、`AND_MUX`、`OP_ADD_MUX`、`OP_SUB_MUX` 必须保留冲突。 |
| map 前 | 无库、无配置的 4 位 `xxx_MUX2`、`xxx_MUX_X1`、`CORE_MUX2` 验证成功。`LIB_PMUX2X1` 不得命中 MUX。测 W/K 为 4/1、4/2、4/3，以及错误 B 宽、缺属性和显式属性。用含三元表达式和 case 的小设计检查 Yosys `proc` 与 `opt` 后的真实单元及参数，另测包装名。 |
| 全族与别名 | 4 位 `OP_AND`、`xxx_AND`、`WORD_OR` 的接口验证成功，分类与算子一致。无配置的 `LIB_ADD_X1` 和 `OP_ADD_X1` 在 A/B/Y 均为 8 位时同样验证为 ADD。测 `PICK → MUX`、`CORE_MUX → PMUX`、`CORE_PMUX → MUX`、非法 profile、同名模块、强制黑盒、Liberty 缺项、builtin 拒绝和引脚冲突。 |
| 兼容与失败 | 无配置的 `OP_XYZ` 与普通未知名同样处理。显式声明命名空间后仍报 `operator-family-unknown`。把样例 06 及旧断言拆成默认与显式两组，保留混宽和可靠路径断言。打乱实例、pin 和规则顺序，比较冷启动、切换配置、恢复后及不同参数实例。 |

优先扩展 `tests/unit/` 中的 `default_cell_rules`、`builtin_cell_recognition`、`builtin_cell_connection_validation`、`builtin_cell_editor`、`multibit_operator_profiles`、`multibit_operator_integration`、`multibit_vector_mux`、`yosys_operator_semantics`，再覆盖 `multibit_operator_symbols`、`multibit_operator_inspector`、`cell_kind_paths`、`cross_hierarchy_path`、`hierarchy_overview` 和 `cell_recognition_log` 等现有测试。

## 5. 验收与风险控制

- **诊断**　复用 [Process Log 入口](../../src/app/cell_recognition_log.js)与有界清洗。按原因区分未知、歧义、接口错误、属性缺失及超限。实际异常由操作边界记录一次，含 operation、code、文档、视图、任务、可用位置和 `details.error`，跨 Worker 保留 stack/cause。验证取消、迟到、去重、日志接收失败、Log 详情及 JSONL 导出。
- **规模**　沿用类型长度 4096、候选 32、profile 引脚及别名各 256、算子诊断 32 的现有上限并测临界值。扫描有界，不按位展开总线来统计支路。只按类型缓存与实例无关的事实。用 `npm run benchmark` 对照相同输入的耗时、内存和缓存结果。
- **功能**　执行聚焦用例、`npm test`、`npm run test:architecture`、`npm run test:docs`、`npm run test:multibit-fixtures`、`npm run test:multibit-browser` 和 `node tests/e2e/naming_fallback_e2e.mjs`。核对 Single、Compare A/B、Bus/Bits、SVG/Canvas、Golden 和失败路径。涉及几何时另跑 `layout-determinism` 与 `layout-fixtures`。
- **综合设计**　在 `mfs-remote` 使用完整阶段清单和默认 `DEFAULT_LAYOUT_PROVIDER_ID` 执行 `MAPPED_CASE_NO_COLLAPSE=1 npm run test:mapped-cases`。全图严格 mapped 47/47，加上 47 个设计 × proc/coarse/mapped × Bus/Bits 共 141 个输入、282/282 个视图，每视图原限时 45000 ms，硬违规和回退均为 0。缺数据算失败。阶段工具会注入部分定义，必须另跑无配置的 map 前用例。
- **交付**　运行时代码改动进入 Windows 包时执行 `npm run release:windows`，核对离线启动和 ELK 许可证。正式发布执行 `npm run test:release`。记录本轮命令、版本、失败样例与结果，旧修复的通过记录不能替代本轮验收。

## 6. 实施与验收记录

### 6.1 阶段检视

| 阶段 | 提交 | 检视及修复 |
| --- | --- | --- |
| P0 | `5aa8f8ee` | 用 150 项聚焦测试固定可复现的失败和原有成功路径，包括实际 `proc` 与 `proc; opt` 产物。后续提交把基线中的错误行为改为目标断言。 |
| P1 | `6eb35c45` | 合并门与算子名称扫描，删除默认命名空间和图层的前缀判断。修复包装词干扰、独立核心冲突和顺序单元长名。151 项聚焦检查通过。扩展回归暴露两处无法求值的标量输入诊断，转入 P2 处理。另一次综合超时测试失败，单独复测通过。 |
| P2 | `dd215968` | 普通图、层次模板、编辑器复用候选。修复降解前的方向证据、显式黑盒引脚方向和跨族别名，保留可靠接线。322 项聚焦检查通过。 |
| P3 | `bf8e661c` | Inspector 和 Compare 读取原始分类。跨层按已证明的位依赖追踪，重收敛对打包 PMUX 停在边界。修正分立选择端和不完整区间的处理。508 项聚焦检查通过，含布局确定性和 fixture 不变量。 |
| P4 | 本节所在提交 | 统一工作区配置和缓存身份，检查真实 Worker、Compare 两侧、参数化实例、热缓存和兼容投影。浏览器回归暴露单比特 `clocked_on/next_state` 端口角色丢失，已修复。补测显式命名范围外的 `WORD_SUB`、未知尾段的 `PMUX_EXTRA` 和真实 `case` 生成的 `$eq`、`$logic_not`。 |

### 6.2 功能验证

- 计算和浏览器验证在 `mfs-remote` 的隔离副本执行，使用 Node.js v24.16.0 与 Yosys 0.53（`53c22ab7c`）。`NGB_YOSYS_BINARY` 指向该版本，确保真实综合用例参与运行。保留诊断和状态的区别，打包形状正确但缺少编码或顺序的 PMUX 仍显示未验证。
- 聚焦测试 522/522。47 个算子族分别组合 9 种前缀和两种接口，共 846 组。18 组标量门模板在普通图和层次图分别校验合法和缺输入的连接。另测 4096 字符、32 个候选、256 个别名或引脚、32 条诊断的边界。
- `npm run test:architecture` 验证 621 个模块，未解析依赖、越层、环均为 0。`npm run test:multibit-fixtures` 在 AnchorLayered 和 ELK 下通过 40/40，涉及 48 个模块视图。
- 启用真实 Yosys 的 `npm test` 在 `d3911b16` 加本次改动的副本上通过 4167 项。依次纳入并行布局提交 `e30c05f2`、`53a65502` 和相应新增用例，复测分别通过 4173 和 4177 项。三次均为 0 失败，仅 macOS 专用的 Apple `lsof` 检查在 Linux 上跳过。
- `node tests/e2e/naming_fallback_e2e.mjs` 和 `npm run test:multibit-browser` 通过。检查 Single、Compare A/B、Bus/Bits、选择端与接线、旧 Golden 恢复、切换、取消、故障恢复、Log 详情和 JSONL。
- Windows 专用打包和启动检查留在本机，使用 `npm run release:windows -- -PackageSuffix cell-refactor-20261214 -SkipTests`，测试单独在服务器执行。在 `53a65502` 加本次改动的副本上生成验证包，包内 32 个相关运行时文件和 ELK 许可证逐一核对 SHA-256。该包用于本轮验证，未执行正式发布流程。

**综合设计**　`MAPPED_CASE_NO_COLLAPSE=1 npm run test:mapped-cases` 使用冻结的 `d3911b16` 加本次门识别改动，布局器为 `native-layered`。严格 mapped 通过 47/47，硬违规为 0。阶段清单 SHA-256 为 `0b80059254ccd2db2aa21e49e57eb3c4d16cbebe952bcbf345e4f79ed3ba2e86`。47 个设计的 141 份输入均使用全图。报告中有 282 个不同组合，proc、coarse、mapped 各 94/94，Bus 和 Bits 各 141/141，硬违规和回退均为 0。单项上限 45,000 ms，最慢的 `dp_020/mapped bus` 耗时 41,226 ms。

### 6.3 性能对照

在同一台共享服务器运行三组成对的 `npm run benchmark`，两侧固定 `d3911b16` 的布局实现。对照侧使用 `a141b785` 的门识别代码，实验侧使用本轮 P0 至 P4 的实现。运行顺序为新旧、旧新、新旧。每次命令按规模报告三次运行的中位数，下表取各侧三次命令结果的中位数。所有规模均完成布线，违规数为 0。

| 单元数 | 构图前 / 后（ms） | 流水线前 / 后（ms） |
| --- | --- | --- |
| 1,024 | 102.0 / 104.2 | 999.5 / 1060.1 |
| 4,096 | 315.0 / 303.5 | 5150.8 / 5031.8 |
| 8,192 | 621.0 / 618.9 | 12617.9 / 12533.6 |

`/usr/bin/time` 测得整次命令峰值 RSS 中位数从 496,552 KiB 变为 498,112 KiB（+0.3%）。小图流水线中位数增加 6.1%，另外两档分别下降 2.3% 和 0.7%。共享服务器有并发负载，各档样本区间都有重叠。
