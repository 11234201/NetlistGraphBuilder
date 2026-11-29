# P2：EPFL 全部用例的统一 API 性能对照

日期：2026-11-29（Asia/Shanghai）。用户要求全部EPFL与dot完整比较、统一计时口径，并保持已验收视觉。P1的48个研究布局文件及全部验收选项冻结，不调整算法、字体、形状、布局或曲线；生产provider及Simple保持原状。

**已完成18/18项。** 108个正式样本和36个排除的预热样本均保持各自冻结几何，候选实时测量及全部布局统计也完全相同。统一完整API口径下，候选仅2项中位数较快、16项较慢；明确优势是Standard 128位adder，不能宣称全面超过dot。

## 统一边界及测量依赖

双方均以**已解析的不可变 AIG model 为输入，到完整 `curve-geometry.v1` 返回为止**。计入标签映射、DOT投影、引擎计算、JSON解析和几何转换；候选额外计入真实测量采集与自研布局。输入克隆、模块导入、WASM初始化、输出校验和文件IO双方对称排除。该边界是warm provider API，不是BLIF解析、浏览器首帧或交互性能。

本轮发现，旧验收输入并非完全与位置无关的字体/形状测量。Graphviz将`pos`按五位有效数字输出，而draw图元使用另一种精度；`createMeasuredDag`相减后保留了量化偏移。例dec Standard的n10，`pos.x=29805`、draw中心`x=29804.82`，所以验收相对中心为−0.18。

实际无边重测18项，仅ctrl Logic与冻结测量完全相同；其余17项相对图元/标签坐标有差异，最大5.08绘图单位，宽高及椭圆半径则相同。无边图自身很宽也会带来量化差异。不能套回冻结偏移、删掉测量成本，或静默把新测量当作原视觉验收通过。[完整诊断与测量来源](../research/assets/aig_fast_layout_2026_11_29/performance_p2_v1/measurement_probe.json)。

因此本轮比较的是**保持原视觉的当前混合实现**：候选每次重新执行原来源视图的完整Graphviz采集，再提取相对测量、运行自研核心；前置完整dot的费用全部计入候选。dot侧直接执行当前选定视图并转换几何。这是当前依赖下真实、统一输入输出边界的比较，不能称为完全独立自研后端，也不能将完整Graphviz采集误标为仅字体测量。

| 用例 | Standard候选的测量来源 | Logic候选的测量来源 |
| --- | --- | --- |
| ctrl、int2float、router、cavlc、dec、i2c | 原Standard | 原Logic |
| adder、bar、priority | 原Logic | 原Logic |

三个Standard原本在20秒基线超时，验收候选沿用了当时完成的Logic测量。这些来源从冻结`candidate_result.json`的`measurementDirectory`读取，并核对同输入、model、DOT和几何，不按本轮测得的速度选择。内层测量对象的旧`performanceScope`仅描述P1核心输入；外层本轮manifest明确规定完整采集已计时。

## 方法与保真门槛

远端独立目录为`/home/wzh/my_code/netlistGraphBuilder/aig_fast_layout_20261129_p2`。9个EPFL×两视图共18项，每例新Worker，候选采集和dot各有独立WASM实例与缓存；分别预热一次，再串行AB/BA/AB三对测量。正式运行期间不并行本任务的其他重计算。

整次model→geometry调用共用180秒deadline，候选内部测量和核心不能重置期限。原始20秒超时证据保留；adder、bar、priority的Standard完整参考来自独立冻结的full诊断，不将超时阈值当作实测耗时。

每个预热及正式样本均要求：源model/选项不变；实时测量hash与验收输入相同；候选全部stats与验收版相同；双方各自完整geometry与自身冻结参考相同。Worker不接收冻结measured、geometry、纠偏表或缓存结果，只接收原model、配置和校验hash。P1源文件、vendor、工具及所有消费过的冻结数据在首尾复核。质量评价不进入性能时钟；几何完全一致时沿用原已完成的质量证据。

RSS和Worker JS heap仍共享，不能从快照推断各后端独立峰值内存。每例均保留三次原始样本、分阶段时间、失败日志及来源，不用合计掩盖个别回退。

## 完整性能结果

以下为同轮三次中位数，单位秒。Graphviz为产品固定的16.1.0 WASM，并非原生C进程。候选列包含本报告所述的实时完整采集、自研布局布线和必要转换；两方从同一已解析model开始，到同种完整几何契约结束。

| EPFL | Standard候选 | Standard dot | Logic候选 | Logic dot |
| --- | ---: | ---: | ---: | ---: |
| 128位 adder | **35.509** | 64.935 | 1.652 | 0.845 |
| bar | 24.185 | 23.150 | 11.695 | 5.349 |
| cavlc | 2.718 | 0.983 | 2.072 | 0.756 |
| ctrl | 0.453 | 0.149 | 0.275 | 0.092 |
| dec | 1.331 | 0.226 | 1.257 | 0.228 |
| i2c | 14.828 | 6.837 | 6.136 | 2.483 |
| int2float | 0.640 | 0.197 | 0.597 | 0.203 |
| priority | **21.591** | 22.874 | 3.351 | 1.581 |
| router | 1.939 | 0.880 | 0.905 | 0.433 |

Standard adder耗时减少45.32%，速度比1.829；候选三次34.589/35.576/35.509秒，dot三次65.082/64.834/64.935秒，优势在三对中均存在。priority Standard中位只少5.61%，候选20.872–23.548秒与dot22.854–22.907秒的范围重叠，三对中有一对候选更慢，不能将其小幅中位优势认定为稳定胜出。bar Standard候选慢4.47%；其余15项候选完整流程均明显更慢，全部Logic项均较慢。

逐例中位数之和为候选131.136秒、dot132.201秒，仅差0.81%，近乎持平。这是固定语料的加总，既不是一次批处理实测，也不是统计显著性结论；大adder的节省抵消了多数慢项，不能用该合计证明全面提速。

### 采集与核心拆分

| 用例 / 视图 | 候选实时采集 / 秒 | 自研核心 / 秒 | 候选完整API / 秒 | dot完整API / 秒 |
| --- | ---: | ---: | ---: | ---: |
| adder Standard | 0.853 | 34.663 | 35.509 | 64.935 |
| adder Logic | 0.861 | 0.789 | 1.652 | 0.845 |
| bar Standard | 5.432 | 18.753 | 24.185 | 23.150 |
| dec Standard | 0.228 | 1.101 | 1.331 | 0.226 |
| i2c Standard | 6.857 | 7.971 | 14.828 | 6.837 |
| priority Standard | 1.579 | 20.020 | 21.591 | 22.874 |

采集包括投影、full-dot render/parse、几何转换和`createMeasuredDag`。各阶段中位数不要求恰好相加为整体中位数。完整18项拆分见[逐例阶段表](../research/assets/aig_fast_layout_2026_11_29/performance_p2_v1/p2_table.md)。核心列只用于定位成本，不单独当作与dot完整API的同口径速度比。

数据同时暴露两项后续工作：需要解除测量对完整Graphviz布局及其量化偏移的依赖；多数中小图的核心也仍偏慢，例如dec Standard核心约1.101秒，已明显高于dot完整API的0.226秒。本轮不修改任何已验收几何来换取速度。若后续改测量规范，需要独立验证新几何，而不能直接沿用本轮冻结等价证据。

## 验证、来源与复现

真实ctrl Logic冒烟通过。pipeline/真实Worker与协调器20项专项测试全部通过，覆盖完整时钟、每次采集、输入与排列不变性、双实例、ABBAAB、测量漂移拒绝、原异常stack/cause、整次API超时、错误冻结资产、排他输出和首尾来源变化。

`npm test`：1951通过、1跳过、0失败；架构428模块/1073边，未解析、越界和环均为0。只改研究比较工具，没有重跑或冒用P1的mapped/产品benchmark为本轮证据。验证结束后才开始正式串行运行。18项全部完成、无新超时或失败，所有预热和正式调用均通过完整几何核对；最终来源复核通过。[验证摘要与日志位置](../research/assets/aig_fast_layout_2026_11_29/performance_p2_v1/validation.json)。

运行环境为Node v24.16.0、Linux 6.2.0-32-generic、Xeon Gold 6248R @ 3.00GHz，96个逻辑CPU。本任务的重计算串行，但没有独占整台主机。只有三次正式重复，小幅差异保留原样，不外推跨机器、冷启动或浏览器端到端性能。

证据入口：[完整样本、预热及分阶段摘要](../research/assets/aig_fast_layout_2026_11_29/performance_p2_v1/api_summary.json)、[输入/配置/源码/参考与首尾复核manifest](../research/assets/aig_fast_layout_2026_11_29/performance_p2_v1/api_manifest.json)、[汇总及每例范围](../research/assets/aig_fast_layout_2026_11_29/performance_p2_v1/p2_results.json)。原始JSONL及失败日志保留在远端`dc_runs/p2_epfl_api_v1`；P1布局文件指纹仍为`3a47bfd145aa9e8d172a65090d8188bf632ad1b4bea5a4565456fd556e76bb1e`。

实现及复现命令见[统一API比较工具](../../tools/research/aig_provider_performance/README.md)。历史P1的“只计自研核心”对照保留在[P1报告](aig_fast_layout_p1.md)，不升级或改写为本轮完整API结果。
