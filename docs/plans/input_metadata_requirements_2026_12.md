# Liberty 信息、BLIF 原始编号与 CI 初始 Level 需求计划

日期：2026-12-02。状态：**已完成实施、代码检视、问题修复和最终验收**。

本轮包含三个事项：确认加载 Liberty 后的 cell 信息；按源名称前缀展示 BLIF 节点；新增以 `ci` 标识输入、以 `newCiLv` 指定初始层级的多列表格。本文是开发与验收的执行依据；用户已于同日授权完整实施并检视修复。

## 1. 需求范围

| 编号 | 事项 | 交付范围 |
| --- | --- | --- |
| R1 | Liberty 导入后的 cell 详情 | 记录现有字段和适用条件，保留其回归要求；本轮未指定新增库字段 |
| R2 | BLIF 节点原始编号 | 单字母前缀保留完整源名称；其他前缀显示源名称的数字部分；保留内部稳定身份 |
| R3 | CI 初始 Level 多列表格 | 第一列 `ci`；仅 `newCiLv` 参与初始层级计算；其余列仅在对应 CI 的右侧 Inspector 展示 |

用户已明确：输入编号不重复；节点的单字母前缀需要保留；`ci` 使用完整原始名称，不限制前缀。`n10` 只是名称示例，`x20`、`node_30` 或其他合法源 CI 名称同样支持。这些事项已确定，不再作为开发前的待答问题。

下文对前缀解析、无编号名称、派生节点、文件替换和异常处理给出具体实施约定。R2/R3 限于现有 AIG 工作流；Simple 保持冻结，AIG 自研布局研究保持冻结，生产 AIG 继续使用 Graphviz。

## 2. R1 Liberty cell 信息

当网表中的 cell 类型精确命中库定义时，现有界面提供：

| 位置 | 内容 |
| --- | --- |
| Inspector 摘要 | 库名、源文件名、门类别及推断来源 |
| Attributes → Definition & inference | `Library`、`Library file`、`Library logic`、各引脚原始 `Function <pin>` |
| Connections | 依据库声明解析后的引脚方向和连接关系 |

显式 Cell Config / 实例方向覆盖和真实 module 定义继续遵循既有优先级。库未命中时仍使用既有回退和诊断。

目前没有 cell 面积、引脚电容、功耗、延时表等显示，也不由 Liberty 执行 STA。R1 在本轮作为现状确认与既有能力保留项；新增库字段属于后续明确字段后的独立需求，不阻塞 R2/R3。

验收时，库匹配的 cell 应能查看上述信息；无库、库未命中和显式配置覆盖仍遵循原有行为。仅为本计划不改写 Liberty 解析、推断或显示代码。

依据：[Inspector 字段](../../src/analysis/graphInspector.js)、[语义解析](../../src/infer/cell_semantics.js)、[Liberty 使用说明](../guide/02-import-and-libraries.md)。

## 3. R2 BLIF 原始编号展示

### 实施前确认的现状

所有 BLIF 均进入统一规范化流程，内部节点重新分配 `n1`、`n2` 等 ID；AND 的画布标签采用内部 ID 的数字部分。没有“仅保留 n 前缀”的分支。原名仍保存在来源索引，可在 Source 中查看和搜索。

有三个输入的同一拓扑中，源 AND 名 `n10/n20/n40` 和 `x10/x20/x40` 均得到内部 `n4/n5/n6`，画布均显示 `4/5/6`。

### 3.1 名称规则

对真实 BLIF 源对象的名称，把**末尾连续的十进制数字**作为数字部分，前面的完整字符串作为前缀：

1. 前缀恰好为一个英文字母 `A–Z/a–z`：显示完整源名称，保留大小写。
2. 有末尾数字，但前缀不是一个英文字母：只显示该数字部分。纯数字名称属于前缀为空的情况，原样显示。
3. 没有末尾数字：保留完整源名称，不猜测编号、不重新分配显示数字。
4. 数字部分始终作为文本处理，保留前导零和超长整数，不经 `Number()` 转换。

| 源名称 | 显示标签 | 原因 |
| --- | --- | --- |
| `n42`、`x42`、`N42` | 分别为 `n42`、`x42`、`N42` | 前缀为一个字母 |
| `node42`、`ab42`、`node_42` | `42` | 前缀不是一个字母 |
| `n_42` | `42` | 前缀 `n_` 包含额外字符 |
| `42` | `42` | 纯数字 |
| `n0042` | `n0042` | 保留完整源名与前导零 |
| `node0042` | `0042` | 保留源数字文本 |
| `path/n42`、`foo2bar03` | 分别为 `42`、`03` | 前缀按末尾数字之前的完整字符串计算 |
| `signal`、`bus[42]` | 分别为 `signal`、`bus[42]` | 没有末尾连续数字 |

实施范围约定：编号式名称的 BLIF 输入、AND 和输出对象统一使用此规则；普通无编号端口名完整保留。ABC DOT 的原有标签策略保持原状。完整源名称始终可在 Inspector 的 Source 中查看和复制。

### 3.2 来源选择与派生对象

- 选择真正定义该节点的来源引用，排除 `alias` 和 `generatedFor`；不能直接取已排序的 `sourceRefs[0]`，以免别名排序在前时替换真实名称。
- PI 使用 `.inputs` 的原始声明名，PO 使用 `.outputs` 的原始声明名。BLIF 名称映射注释仍作为附加来源和搜索入口，不覆盖本次源名称规则。
- BUF/NOT 折叠后不新增实体节点；所有别名及极性在 Source 中保留。选中驱动节点时，其主标签来自真实定义名。
- XOR/XNOR 根节点具有真实源名，按 3.1 显示。两个辅助 AND 使用源模型已保留的生成名称替换当前数字标签，例如 `XOR 0 n42`、`XOR 1 n42`，并展示 `Generated for .names`；这是本轮的派生节点展示约定，生成名称不套用尾部数字截取。
- 合并后的常量继续使用常量标签，并保留全部源引用；没有唯一真实源名的派生对象使用已有生成标签，不伪造原始编号。

### 3.3 一致性与身份

- 两种生产视图 Logic / Standard、Whole / Focused、对象列表、连接目标、选中摘要和 SVG 导出共用同一命名策略。
- 搜索继续收录完整源名称、显示标签和映射名。命中别名或映射名时，搜索结果可展示命中来源，但跳转对象保持正确；不要为标签一致删掉有用的命中上下文。
- 名称格式化放在规范化身份确定之后的 AIG 派生显示边界，不进入 BLIF 结构 parser，不参与 canonical 排序键。一般输入的内部节点/边 ID 与存档关联保持不变；检视发现原先对称分支存在源身份随语句顺序交换的缺陷，实施中仅为结构 canonical code 完全相同的候选增加完整源身份的稳定决胜规则，并对旧存档的选区、Focused 和 Show Path 引用做版本迁移，防止错选。
- 用户已保证原始编号不重复。实现仍不得把显示标签作为对象键；若合法完整名称截取后出现同标签，保留独立对象，用完整源名称消歧，不合并、不自动重编号。
- 标签变长可能影响 Graphviz 的文字测量和几何。验收要求拓扑和内部身份保持、相同输入在语句/数组排列变化后仍确定；新旧标签不要求像素坐标相同。

依据：[规范化](../../src/domains/aig/aig_normalize.js)、[BLIF 名称映射](../../src/domains/aig/blif_names.js)、[AIG Inspector](../../src/ui/aig_panels.js)。

## 4. R3 CI 初始 Level 多列表格

### 4.1 格式与示例

新增一种带表头的 Level 输入格式。第一列列名为 `ci`；后面列数可变，必须且只能出现一个 `newCiLv`，该列的位置不固定。其余列无需预先登记字段名。

```csv
ci,oldCiLv,newCiLv,score,remark
n10,2,5,0.87,"critical input"
x20,1,3,1.20,"normal input"
node_30,0,2,0.50,"multi-character prefix"
clk,0,0,0.00,"name without a number"
```

此例把源 CI `n10`、`x20`、`node_30`、`clk` 的初始 level 分别设为 5、3、2、0，名称必须与 BLIF 的原始输入声明一致。`oldCiLv`、`score`、`remark` 是示例附加列，不是固定格式要求。

文件约定如下：

- UTF-8 文本，兼容 BOM、LF/CRLF；一条记录占一个物理行，忽略空行和以 `#` 开头的整行注释。
- 支持 CSV、Tab 和空白分隔。表头必须存在，第一列严格为 `ci`，唯一计算列严格为 `newCiLv`，大小写按本拼写。其他表头非空且不能重名，保留原始拼写。
- CSV 和 Tab 格式保留中间/末尾空单元格；空白分隔的可选缺项使用 `-` 占位。CSV 字段含逗号、空白或引号时使用双引号，双引号用两个双引号转义。首版不接受带跨行内容的单元格。
- 每行字段数与表头一致。附加字段允许整数、小数、科学计数法和普通文本，统一按字符串保存；`1.20` 不改为 `1.2`，空值不转换为 0。
- 文件入口接受 `.level`、`.csv`、`.tsv`、`.txt`；通用文件导入和粘贴根据 `ci` 与 `newCiLv` 表头识别，防止被默认识别成 Netlist Timing。
- 沿用现有 AIG 文件/文本输入容量约束；新格式支持五列以上，不按旧固定列清单拒绝附加字段。处理复杂度与实际输入大小成正比，资源超限明确失败，禁止只读取前几列并静默丢弃后续数据。

### 4.2 对象绑定与层级语义

- CI 对应当前组合 BLIF `.inputs` 声明的输入，即 AIG 中的 PI；不会把任意内部节点或输出作为初始输入。
- `ci` 是用户提供的完整原始名称，支持任意前缀，也支持纯数字或不带数字的合法源 CI 名称。按完整源声明名、区分大小写精确绑定，不要求 `n` 前缀，不删除任何前缀、不转数字、不按行序，也不使用画布标签或规范化内部 ID。
- 显示规则与匹配规则独立：源输入 `node_30` 即使在画布显示 `30`，文件仍须填写 `node_30`。只有源输入本身确实叫 `30` 时，`ci=30` 才能匹配它，不能用数字后缀回退匹配其他输入。
- 本格式不把映射注释名、折叠到 PI 的内部 BUF/NOT 别名当作原始 CI。旧 Level 格式既有的名称匹配规则保持不变。
- 即使源 CI 名 `n42` 恰好等于另一对象的内部 ID `n42`，也必须绑定源 CI；`n0042` 不等同于 `n42`。
- `newCiLv` 是唯一计算列，沿用既有初始层级约束：非负十进制整数，须在精确整数范围内；缺失、空白、`-`、负数、小数和下游溢出均报错。
- 依照现有 AIG 规则传播：AND 为两个输入 level 的最大值加 1；反相边和输出端口加 0；常量从 0 开始。
- 即使附加列名为 `at_level`、`rt_level`、`slack`，在此新格式中也仅展示，不解释为计算或时序报告指标。
- 未列出的 CI 沿用既有 Level 替换规则，从 0 开始。每个 CI 一行；重复行即报出重复 CI 及首次出现位置，不依赖文件行顺序覆盖，即使 level 相同也不静默丢弃不同元数据。
- 应用初始层级会重新计算下游层级与逻辑关键路径；不得改变节点/边 ID、逻辑连接和输入极性。只修改附加列时，层级、关键路径和图几何应保持一致。

### 4.3 Inspector 展示

选中对应 CI 后，在右侧 Inspector 的 Analysis 中增加 CI 输入数据区域：显示源 `ci`、`newCiLv`、来源文件，以及其余字段的原始列名和原值。额外字段按文件列顺序展示，保留小数格式、文本和空值，不擅自计算、换单位或重命名。

区分“输入文件中的 newCiLv”和现有“Topology level”；附加字段不改变拓扑、层级、关键路径、着色或排序，也不传播到后继节点。字段较多时复用面板分页规范，每页最多 100 条字段记录，底层数据完整保留；长文本和特殊字符安全显示。

元数据用有序字段记录保存，避免 `constructor`、`__proto__` 等合法列名影响对象原型。列名和值通过共享转义函数进入 DOM。节点没有对应表格记录时，不制造空的导入记录；未列 CI 仍可从现有 Topology level 查看默认层级。

### 4.4 导入、替换与恢复

- 保留现有两列简写及 `point at_level rt_level slack_level` 格式；新格式采用独立解析分支，避免放宽旧格式的未知列校验。
- 复用现有 Level 加载、拖放、粘贴、批次配对及工作台命令入口；新文件可随 BLIF 一起导入，也可补载到当前 AIG。
- 沿用“一张 AIG 一份有效 Level 附件”：新旧格式都在完整成功后替换旧附件，同时替换初始值和附加字段；不自动合并两份报告。切回旧 Level 时清理新表格元数据，切到新表格时清理旧报告值。
- 附件跟随所属图保存和恢复；切换 AIG 不串数据，替换附件时清理旧字段。
- 列数不一致、重名表头、缺少 `ci/newCiLv`、未知 CI、非输入对象或绑定歧义均给出文件与行列位置。导入失败、取消或过期请求不得覆盖已生效附件与当前画布。

现有边界：[Level 格式](../design/aig_level_format_spec.md)、[文本解析](../../src/domains/aig/aig_level_text.js)、[对象绑定和传播](../../src/domains/aig/aig_level.js)、[导入上下文](../../src/app/aig_level_input.js)。

## 5. 实现边界与数据流

| 边界 | 实施内容 | 约束 |
| --- | --- | --- |
| AIG 名称策略 | 在领域内增加共享纯函数，解析源名称并生成显示标签 | 使用真实定义来源；身份确定后处理；不改结构 parser 和 canonical 排序 |
| 两种 AIG projection、查询与 Inspector | 消费一致显示策略，保留源名/映射名搜索与复制 | 不在多个 UI handler 里各写一份截名逻辑；ABC DOT 保持既有行为 |
| CI 表格文本解析 | 在领域内新增独立新格式分支或专用模块，保留行列和有序字段 | 新旧格式分别验证；只有 `newCiLv` 转为计算数值；无 DOM/日志依赖 |
| Level 对象绑定 | 为新格式建立原始 CI 精确索引，复用层级传播 | 不复用可把别名当报告对象的宽松匹配来设种子；不修改原导入模型 |
| 派生数据 | 节点保留与所属附件关联的 CI 数据，区分原始字段与计算值 | 冻结源模型；替换时从新附件生成；元数据不参与拓扑算法 |
| 通用导入识别 | 识别新表头，复用 Level 的加载、配对、请求和取消生命周期 | 兼容分块读取时跨块表头；不另建全局附件状态 |
| Inspector | Analysis 中增加 CI 数据区域、分页、完整文本及来源 | 只读展示；字段多少不影响选择身份；安全转义 |
| 集合、恢复和命令 | 复用每图 `levelFile` 源附件，恢复时重新解析相同规则 | 不把元数据误挂到当前另一张图；新旧附件正确清理 |

优先核对的现有实现包括：

- [aig_normalize.js](../../src/domains/aig/aig_normalize.js)、[aig_semantics.js](../../src/domains/aig/aig_semantics.js)、[aig_query.js](../../src/domains/aig/aig_query.js)。
- [abc_projection.js](../../src/domains/aig/abc_projection.js)、[aig_projection.js](../../src/domains/aig/aig_projection.js)、[aig_panels.js](../../src/ui/aig_panels.js)。
- [aig_level_text.js](../../src/domains/aig/aig_level_text.js)、[aig_level.js](../../src/domains/aig/aig_level.js)、[aig_feature.js](../../src/domains/aig/aig_feature.js)。
- [quickInput.js](../../src/app/quickInput.js)、[aig_source_actions.js](../../src/app/aig_source_actions.js)、[aig_level_input.js](../../src/app/aig_level_input.js)、[aig_collection_storage.js](../../src/persistence/aig_collection_storage.js)。

准确模块拆分在实施时结合已有未提交工作核对；新用例不进入 `main.js`，公共应用与渲染层不新增 AIG 专用分支。搜索、Level 匹配和显示分别使用所属语义，避免把“看起来一样”当作同一对象。

## 6. 实施顺序与交付物

| 阶段 | 工作 | 验收要点 |
| --- | --- | --- |
| P0 | 固化本文规则与小型验收数据 | 本计划已写明命名、CI 身份、默认值和替换语义；开发时建立小型 BLIF/表格 fixture |
| P1 | BLIF 名称策略与各入口消费 | 命名例表、来源选择、别名和辅助点用例通过；两种视图、Focused 和导出一致 |
| P2 | CI 表格解析与初始层级绑定 | 多列输入、任意 `newCiLv` 列位、源 CI 精确匹配和旧格式回归通过 |
| P3 | Inspector 与附件生命周期 | 全部额外字段可查；切图、替换、恢复、批次导入和命令路径正确 |
| P4 | 集成回归、日志验收与正式文档 | 完成下述验收矩阵、失败详情/JSONL 核对和正式格式说明 |

P0–P4 已完成；检视发现的问题及最终证据见第 10 节。每阶段的功能、相应失败路径和日志验证同批完成；P4 只做集成复核，不把错误处理留到最后补。实施期间在本文追加真实完成状态、命令、结果和证据路径，不预先把计划写成已完成。

## 7. 验收矩阵

| 编号 | 场景 | 必须满足的结果 |
| --- | --- | --- |
| N1 | 单字母、多字母、下划线、纯数字、无尾数字 | 逐项满足 3.1 例表，原始名称完整保留 |
| N2 | 前导零、超长数字、同标签对象 | 文本不失真；对象不合并、不重编号；完整源名可消歧 |
| N3 | BUF/NOT、常量、XOR/XNOR | 主源名选择正确；别名/极性不丢；辅助 AND 不冒充源节点 |
| N4 | Logic/Standard、Whole/Focused、搜索与 SVG | 基础标签一致，完整源名仍能定位、查看和复制 |
| N5 | BLIF 语句/节点/边排列变化及旧存档恢复 | 拓扑与内部身份保持，显示策略确定；旧存档重新读取后无错选 |
| C1 | `.inputs n10 x20`，表中分别为 5、3 | `AND(n10,x20)` 得到 level 6；再过一个 AND 得到 7；反相/PO 不加级 |
| C2 | 源 CI 与他人内部 ID 同名，或有折叠别名 | 仅命中直接原始 CI；内部 ID、映射名、别名不抢占绑定 |
| C3 | `newCiLv` 第二列、中间列、最后一列；超过五列 | 所有布局均按列名计算，附加数据全部保留 |
| C4 | 仅修改 `oldCiLv/score/remark/at_level/rt/slack` | 层级、关键路径、拓扑与几何不变，Inspector 对应值变化 |
| C5 | 修改 `newCiLv`、省略某 CI、打乱数据行 | 按新种子传播；省略 CI 恢复 0；行顺序不影响结果 |
| C6 | BOM/CRLF、引号、空单元格、科学计数法、特殊列名 | 正确解析，保留原文本与字段顺序，HTML 安全展示 |
| C7 | 100 条以上字段、长文本、缺少该 CI 的记录 | 分页可访问所有字段，不截断底层数据，不伪造记录 |
| C8 | 新旧格式互换、多图切换、关闭/恢复和批次配对 | 附件归属正确，旧指标/元数据不残留，恢复结果一致 |
| C9 | 同文件含 `n10`、`x20`、`node_30`、`clk`、纯数字及带前导零的源 CI 名称 | 不限制前缀或编号形式，均按完整源名精确匹配；画布标签 `30` 不代替源名 `node_30`，大小写和前导零不折叠 |
| F1 | 缺/重表头、列数不齐、重复 CI、无数据行 | 清晰失败，文件与行列可定位，旧状态保留 |
| F2 | 未知/非 CI 对象、非法值、整数/下游溢出、输入超限 | 明确诊断，无部分提交或静默截断 |
| F3 | 取消、快速连续导入、切图后迟到结果 | 取消/旧任务不提交、不污染新图、不产生多余 error |
| F4 | 解析成功但候选工作区/渲染失败、日志接收端失败 | 区分失败阶段，保留原异常；日志异常不覆盖业务异常 |
| L1 | Liberty 有库/无库、库未命中、显式配置覆盖 | 保留第 2 节列出的既有字段与优先级 |

测试起点为现有 [AIG 导入](../../tests/unit/aig-import.test.js)、[AIG 面板](../../tests/unit/aig-panels.test.js)、[AIG Level](../../tests/unit/aig_level.test.js)、[Level 集合](../../tests/unit/aig_level_collection.test.js)、[通用输入识别](../../tests/unit/quick-input.test.js)和[导入控制器](../../tests/unit/quick-input-controller.test.js)。新增独立边界测试遵循现有顶层 `.test.js` 发现规则。

验证执行要求：

- 普通实现改动执行聚焦测试、`npm test`、`npm run test:architecture`、`npm run test:docs`。
- 涉及布局/路由时执行确定性和 fixture invariant 测试；本轮标签投影变更另验证两种 AIG 视图及排列确定性。
- 对可影响综合设计的 parser、graph、layout 或 renderer 改动，执行 `MAPPED_CASE_NO_COLLAPSE=1 npm run test:mapped-cases`；产品 provider 使用 `DEFAULT_LAYOUT_PROVIDER_ID`，保留显式覆盖并报告所用 provider。
- 涉及复杂度敏感的图、布局、路由或渲染路径时执行 `npm run benchmark`；附加字段解析、CI 绑定保持输入规模线性，Inspector 使用有界 DOM。
- 若发布输入改变，执行 `npm run release:windows`，验证离线包和 vendored ELK 许可证。发布产物不作为计划文档提交内容。
- 构建、完整测试、benchmark 和大型产物优先放在 `mfs-remote` 的用户项目目录，带回摘要与日志路径。实施轮次的完整测试与基准在远程隔离副本执行；Windows 离线打包需要 Windows CPython 和 .NET，只在本地做该平台特定发布检查。

## 8. 失败日志与事务要求

| 失败类别 | 记录边界与行为 |
| --- | --- |
| 新表格语法、匹配、数值或资源失败 | parser/领域层保留结构化 diagnostic 并抛出，由 Level 导入拥有者记录一次；诊断保持 `aig.level` 前缀以沿用阶段识别 |
| 候选图计算或挂载失败 | 使用现有工作区/渲染拥有者区分阶段，绑定原 document/request/job；保留旧附件和画布，不把新附件解析成功当作整个操作成功 |
| 保存或恢复失败 | 由对应存储/恢复边界记录，不能把错误挂到后来切换的图 |
| 取消或被新请求替代 | 沿用取消语义，不记 error，不提交旧结果 |
| 正常缺少 CI 附加数据、非编号名称、无搜索结果 | 正常业务状态，不增加错误噪声 |

失败详情必须包含实际掌握的 `details.error`、code、operation、文件名、行列、对象及 request/document/job 上下文；保留 stack/cause 和 Worker 诊断，不记录整份输入、图或附件。遵循现有有界脱敏和去重，日志接收端故障不能掩盖原异常。

以真实操作边界注入失败，验证旧状态、日志归属、取消和重复报告；浏览器实际打开 Log 详情并复制或导出 JSONL，核对必要字段仍可读。规则见[日志验收要求](../SKILLS_AND_RULES.md#7-错误日志开发与验收要求)。

## 9. 完成标准与交付清单

- [x] R2 命名例表、源身份与派生对象策略全部实现，所有展示入口和导出验证通过。
- [x] 新 CI 文件只用 `newCiLv` 计算，`ci` 不限前缀，按完整源名精确绑定且独立于显示标签；任意附加列在 Inspector 可完整查看。
- [x] 新旧 Level 格式、单附件替换、切图、批次、恢复、取消与失败保旧全部验证。
- [x] 错误日志、真实失败注入、Log 详情及 JSONL 导出通过验收。
- [x] 对应自动化、浏览器和条件门禁执行完成，保留命令、结果与证据。
- [x] 更新 [Level 正式格式说明](../design/aig_level_format_spec.md)、[导入与库指南](../guide/02-import-and-libraries.md)及确实改变的架构/设计契约，不把路线细节复制到全局规则。
- [x] 提供命名例表、小型 BLIF 与 CI 数据 fixture、使用示例和验证摘要；代码与文档状态一致。

本计划没有未决的用户命名或 CI 标识问题。非编号名称保留、PI/PO 编号名共用规则、非负整数、未列 CI 默认 0、单附件替换和 Analysis 展示位置，是本文明确采用的实施约定。上述完成状态以第 10 节真实命令和验证记录为依据。


## 10. 实施与检视记录（2026-12-02）

- R2：源显示名在归一化后派生，空查询对象列表保留基础标签并附完整源名/映射名消歧，显示版本升级为 9；ABC DOT 标签规则保持。
- R3：新增独立 CI 文本解析与源 PI 绑定，复用旧 Level 传播/候选提交；完整原文本字段使用有序记录，Inspector 每页 100 字段。通用导入支持跨分块长表头，新旧附件互相替换且清理旧字段。
- 检视修复：对称非 twin 分支原先在相同 canonical code 时按遍历先后选择，导致调换语句后源名对应内部 ID 变化。BLIF 升级归一化版本，结构相同候选用完整源身份决胜；旧版规则仅用于存档迁移，ABC DOT 保留原规则。未修改 Simple 或 AIG 研究布局算法。
- 回归脚本修复：Liberty 文件读取已改为流接口，旧浏览器脚本仍拦截 `File.text` 导致等待超时；改为拦截实际的 `File.stream` 并验证卸载后迟到分块不会重载库，测试通过。
- 首轮证据：123 项聚焦测试通过；CI 浏览器全流程、旧 Level、两种视图、Focused 和 Liberty 浏览器回归通过；47 个 full-node mapped 全通过，`provider=native-layered`（产品默认）、总违规 0；架构依赖无违规/环/未解析模块，文档无断链。
- 基准：产品默认 provider，1024/4096/8192 cells 各三次，中位 layout 分别 256.0/1285.8/3851.3 ms，全部 routed、违规 0。该数据为本轮回归证据，不声称相对加速。
- 执行目录：`mfs-remote:/home/wzh/my_code/netlistGraphBuilder/input_metadata_20261202`。完整单测、浏览器、mapped 与 benchmark 日志保留于该目录 `dc_runs/`，截图 `dc_runs/ci_input/inspector.png`。最终版本结果见下表。

### 最终验证结果

| 命令 / 检查 | 结果 | 证据（远程目录下） |
| --- | --- | --- |
| `npm test` | 2277 项，2276 通过、1 跳过、0 失败；包含 layout-determinism、layout-fixtures、CI、归一化、旧存档迁移及提交前复检回归 | `dc_runs/unit_review_final.log` |
| `npm run test:architecture` | 446 modules、1118 dependencies；未解析、越界和环均 0 | `dc_runs/architecture_review_final.log` |
| `npm run test:docs` | 无断链 | `dc_runs/docs_review_final.log` |
| `npm run test:aig-browser` | 12 项原 AIG 工作台场景、旧 Level、新 CI 端到端全部通过；含来源悬停、混合分隔粘贴、错误表头保旧、当前/过期文件读取、SVG、真实 Log/JSONL 和旧 v1 选区/Focused/Show Path 恢复 | `dc_runs/aig_browser_review_final.log` |
| `node tests/e2e/aig_views_e2e.mjs` | 两种生产视图、选择高亮、切换、IME 和 Level 期间的展示设置通过 | `dc_runs/aig_views_e2e.mjs.log` |
| `node tests/e2e/aig_focused_e2e.mjs` | Focused、搜索、快速切换、历史、恢复、SVG 和失败日志通过 | `dc_runs/aig_focused_e2e.mjs.log` |
| `node tests/e2e/blif_names_e2e.mjs` | XOR、映射名搜索、来源、Names、SVG 与诊断 JSONL 通过 | `dc_runs/blif_names_browser.log` |
| `node tests/e2e/liberty-e2e.mjs` | 库导入、cell 详情、覆盖/卸载/取消与三个窗口宽度回归通过 | `dc_runs/liberty_browser.log` |
| `MAPPED_CASE_NO_COLLAPSE=1 npm run test:mapped-cases` | 47/47，默认 `native-layered`，全节点，违规 0 | `dc_runs/mapped.log` |
| `npm run benchmark` | 三档均 routed、违规 0；数值见上文 | `dc_runs/benchmark.log` |
| `npm run benchmark:aig` 及 `AIG_BENCHMARK_VIEW=standard npm run benchmark:aig` | 两种视图各 4 种结构全部完成、重复几何一致 | `dc_runs/benchmark_aig_logic.log`、`dc_runs/benchmark_aig_standard.log` |

Windows 平台检查在本地执行 `npm run release:windows -- -SkipTests -PackageSuffix ci-input-20261202`（完整单测已在远端通过）。首次冒烟因沙箱拒绝本机命名管道失败；使用受审权限重跑通过，并将宿主日志限定在本任务目录。提交前复检修复后已重建并再次通过启动检查。离线包内全部 447 个当前运行时模块/页面资源与工作区内容逐一一致，新 CI 示例/格式文档及 ELK/Graphviz 许可证存在；远端全部 43 个变更实现/测试文件的 SHA-256 与待提交文件一致。产物 `dist/NetlistGraphBuilder-v1.7.4-win-x64-ci-input-20261202.zip`，SHA-256 为 `4a1cb4dc1cbf3ca7e6919f8bed4385138c62175076da17a6a3439638712e6d11`；本地证据 `dc_runs/input_metadata_review/windows_release_review_final.log`。

### 检视结论与边界

- 已修复对称 BLIF 源身份不稳定、旧身份存档可能错选、缺少 `newCiLv` 的 CI CSV 被误分到 Timing 的问题，均有专项回归。
- 提交前再次独立检视并修复：画布与 Connections 对相同数字标签补充完整来源标题；保留名为 `ci` 的旧 Timing 数值行识别；含 `newCiLv` 的错误首列表头交给 CI parser 明确失败；兼容空格/Tab 混用的空白格式，同时保留真正 TSV 的空字段和带空格表头。
- 通用 CSV/TSV 首有效行跨 64 KiB 采样边界时，先在既有限额内补齐再分类，避免错误首列掩盖后置 `newCiLv`；普通 Timing 首行完整时不额外扫描后续内容，取消仍忽略迟到读取。真实 Blob、实际 CI parser 和日志回归均通过。
- Add AIG 文件读取回调移入已有输入动作边界：过期或取消的读取结果与异常均忽略；当前错误记录发起时的 document/session、请求号、实际读取失败文件名及有界文件名样本。浏览器回归验证当前错误的 Log/JSONL 和旧读取失败不污染新图状态。
- 旧跨格式几何完全相同断言已按新标签契约改为拓扑/身份/极性相同、分别验证标签、同源重复导入几何相同。标签长度改变 Graphviz 测量是预期行为。
- 用户在本次实施中明确允许仅适配冻结研究测试的一条 `cOut` 断言：改为按输出端口 ID 核对标签。研究算法、几何期望及其他冻结测试未改变。
- 原始 CI 表格仅适用于 BLIF；ABC DOT 使用原 Level 格式。额外列保留原文但不进入时序计算；单行 CSV 不支持跨物理行字段。这些均为本文已明确的范围。
- 本轮未新增运行时依赖，没有变更 `main.js`、Simple 算法或 AIG 自研研究布局；检视后无未解决的已知功能问题。

使用：[示例 BLIF](../../examples/aig_ci_inputs.blif)与[示例 CI 表格](../../examples/aig_ci_inputs.csv)一起从 Open design 打开，或先打开 BLIF 再 Open levels；选中输入后查看 Analysis → CI input data。
