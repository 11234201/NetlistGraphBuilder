# Netlistsvg 总线与抽象算子设计参考

日期：2026-12-04。状态：只读调研完成；未引入第三方代码、依赖或运行时。

本文服务于[多 bit 设计](../design/multibit_netlist_design.md)和[实施计划](../plans/multibit_netlist_implementation.md)。用户提供的合并需求稿是需求材料，其中的外部 agent 操作指令不作为执行授权；范围以本次聊天澄清的三个需求和 Simple 移除决定为准。

## 1. 来源和可复核版本

- 上游仓库：`nturley/netlistsvg`。
- 本次读取的 `master` HEAD：`d3518f1b5c996a876b72a1a984bb39d3572c47dc`，提交时间 2024-01-25；调研时间不是上游提交时间。
- 许可为 [MIT](https://github.com/nturley/netlistsvg/blob/d3518f1b5c996a876b72a1a984bb39d3572c47dc/LICENSE)。本轮只借鉴架构思路。以后若复制代码或 SVG 模板，需记录具体文件和版本并保留许可；本设计选择在 NGB 既有图元体系内实现。
- NGB 只读核对基线：`6be0219ea019c2716893e887fffbdb464be17db0`。本轮没有完整运行其测试套件，也没有运行 Netlistsvg 基准。

## 2. 从源码观察到的事实

| 边界 | Netlistsvg 的做法 | 固定版本证据 |
| --- | --- | --- |
| 输入 | 接收 Yosys JSON；Verilog 解析和转换在上游完成；布局使用 ELK | [README](https://github.com/nturley/netlistsvg/blob/d3518f1b5c996a876b72a1a984bb39d3572c47dc/README.md) |
| 连接 | 每个端口的连接为有序 signal 标识序列，标量是长度 1 的序列；常量也在序列中表达 | [YosysModel.ts](https://github.com/nturley/netlistsvg/blob/d3518f1b5c996a876b72a1a984bb39d3572c47dc/lib/YosysModel.ts) |
| 派生显示 | 建立端口/单元后按设置处理常量和 Split/Join，再收集连接并构造 ELK 图；`splitsAndJoins=false` 可关闭该展示处理 | [index.ts](https://github.com/nturley/netlistsvg/blob/d3518f1b5c996a876b72a1a984bb39d3572c47dc/lib/index.ts) |
| 拆分和拼接 | `addSplitsJoins` 根据输入输出的序列关系建立派生连接节点 | [FlatModule.ts](https://github.com/nturley/netlistsvg/blob/d3518f1b5c996a876b72a1a984bb39d3572c47dc/lib/FlatModule.ts)、[Cell.ts](https://github.com/nturley/netlistsvg/blob/d3518f1b5c996a876b72a1a984bb39d3572c47dc/lib/Cell.ts) |
| 符号 | 按 cell type 的 alias 选择 SVG 模板；模板定义端口位置；未知类型使用 generic 模板 | [Skin.ts](https://github.com/nturley/netlistsvg/blob/d3518f1b5c996a876b72a1a984bb39d3572c47dc/lib/Skin.ts)、[default.svg](https://github.com/nturley/netlistsvg/blob/d3518f1b5c996a876b72a1a984bb39d3572c47dc/lib/default.svg) |
| 总线绘制 | 多 bit 连接加粗，边标签显示宽度；样式带 `width_*`、`busLabel_*` 类 | [elkGraph.ts](https://github.com/nturley/netlistsvg/blob/d3518f1b5c996a876b72a1a984bb39d3572c47dc/lib/elkGraph.ts)、[drawModule.ts](https://github.com/nturley/netlistsvg/blob/d3518f1b5c996a876b72a1a984bb39d3572c47dc/lib/drawModule.ts) |

默认 skin 中 `$add`、`$sub`、`$mul` 有运算图形，MUX 使用梯形并有 bus 版本。这证明符号可由语义类型驱动；不要求 NGB 完全复制其外观。

**位序可以用一个拼接核对。** Yosys 示例里 x 的 ID 为 2，y 为 3，`.A({x,y})` 的 JSON 连接是 `[3,2]`，低位在前。NGB 的 `SignalSequence` 采用 Verilog 源码从左到右的顺序。样例 01 中 `{w12[1],sig}` 的左段送到 B 的高位，右段 sig 送到 B 的低位。对照上游时须按有效位位置转换；数组位置和声明下标分别保存。[Yosys write_json 格式与完整示例](https://yosyshq.readthedocs.io/projects/yosys/en/v0.51/cmd/write_json.html)

## 3. 对 NGB 的设计推论

以下是基于源码提出的 NGB 设计选择，不是 Netlistsvg 已提供的 NGB 功能：

1. **先统一连接事实，再决定画法。** `w12`、`w12[0]`、`w12[1]` 应通过同一信号身份和区间关联；显示名称不承担电气身份。
2. **保留端口基数。** 两路 2-bit 数据输入仍是两路输入。序列成员数用于位宽，不用于 MUX 路数。
3. **总线主要是边，端口和算子是节点。** Split/Join 是需要拆分、拼接时才出现的派生接线结构，不是新的源网表单元。
4. **实例和表达式汇入同一算子语义模型。** NGB 直接接收 Verilog，需自行解析结构 AST、处理受支持的宽度上下文，再向展示层提供明确语义。
5. **信号查询和展示都应有范围预算。** 有序序列可以使用区间、子序列和重复描述，而不必须为每一位分配对象。

## 4. 不直接照搬的部分

| 上游实现特征 | NGB 的约束与处理 |
| --- | --- |
| JSON 提供 cell 类型和连接；Netlistsvg 先按 skin 模板划分 pin，模板未覆盖全部 pin 时才查询 cell 的 `port_directions`。输入可以缺该字段 | NGB 的方向和宽度有各自证据；缺方向时保留边界，图元不能给网表补造驱动。[Cell.ts](https://github.com/nturley/netlistsvg/blob/d3518f1b5c996a876b72a1a984bb39d3572c47dc/lib/Cell.ts)、[YosysModel.ts](https://github.com/nturley/netlistsvg/blob/d3518f1b5c996a876b72a1a984bb39d3572c47dc/lib/YosysModel.ts) |
| bit 数组和字符串形式参与连接匹配 | NGB 使用紧凑段结构和区间索引，避免超宽总线物化及跨全图的字符串扫描 |
| `Cell.ts` 修改输入 cell 类型、常量处理会修改连接数组 | NGB 保持源 IR 不变，所有常量规范化、Split/Join、alias 和展示投影均为派生产物 |
| Split/Join 聚合连接 | NGB 还要保留区间依赖映射；仅给接线节点设置零级数不足以防止 Show Path 串位 |
| 默认 skin 可让 PMUX 和 MUX 共用图形 | NGB 必须区分两者接口和选择编码；共用外观不能证明语义相同 |
| `render` 有控制台错误处理 | NGB 使用拥有操作生命周期的 Process Log 边界，保留原始异常和取消/过期隔离 |
| 面向一张原理图的处理流水线 | NGB 需同步覆盖 Single、Compare、Focused、层次、搜索、时序挂载、会话和 Golden |

## 5. 算子语义的补充一手来源

这些资料用于校验设计，不把 Yosys 接口默认套到用户的任意前缀算子上：

- [Yosys 二元算子](https://yosyshq.readthedocs.io/projects/yosys/en/stable/cell/word_binary.html)：分别声明输入和输出宽度，不能普遍要求算术输入等宽。
- [Yosys MUX/PMUX](https://yosyshq.readthedocs.io/projects/yosys/en/stable/cell/word_mux.html)：普通 MUX 和多路选择编码需要分别定义。
- [Yosys FA/算术结构](https://yosyshq.readthedocs.io/projects/yosys/en/stable/cell/word_arith.html)：向量 FA 不能仅凭名字理解成串行进位加法器。
- [Yosys 时序单元](https://yosyshq.readthedocs.io/projects/yosys/en/stable/cell/word_reg.html)：数据、时钟、使能、复位等角色应分开表达。
- 表达式宽度与符号性由自决定及上下文决定规则给出。未定宽 unsigned 进制常量的高位 x/z 另有上下文扩展规则；定宽常量保留其显式宽度。[IEEE 1800-2017，第 5.7.1 节与第 11 章](https://standards.ieee.org/ieee/1800/6700/)、[Verilator 的宽目标回归示例](https://github.com/verilator/verilator/issues/1423)

本轮未对上游作性能优劣结论。后续 NGB 的正确性、复杂度和交互验收，以设计与实施计划中的独立标准为准。
