# AIG 自研后端 E1：Graphviz 源码相位实验

2026-11-29。本轮完成独立原型、Graphviz源码相位对照及D5–D9受控实验；**整个后端尚未达到全部案例的等质验收，不接入产品默认后端。** 用户进一步指出跨层边的弯折难看，D6–D9已实际实现/验证路由修订，结论仍是视觉未达标。下列final为D5归档名，并不表示视觉验收通过；最新前后图及结果见文末D9。

## 本轮方向与实现边界

用户指出初始图的效果不佳，并明确AIG应以Graphviz源码为主要参考，不能沿用ELK/Netlist的实现路线。本轮已按此纠正；早期简化原型和失败对照完整保留。

- 原型入口：[layout.mjs](../../tools/research/aig_fast_layout/layout.mjs)，产物为现有 `curve-geometry.v1`，通过现有AIG Scene/SVG输出；没有生产 `src/` 改动。
- 真实输入、PI/PO/AND形状、标签、极性、slot和全部边保持；测量输入去除参考位置、层内次序及边路径。
- **计时边界：候选从已测量节点开始；Graphviz API计时包含测量、render与JSON解码。** 本轮数字不能称端到端等质加速，更不能按超时20秒计算精确倍数。
- 完整独立字体测量、Graphviz network-simplex坐标、polygon通道最短路径与受障碍约束样条尚未实现。仅交叉指标达标不等于整体视觉达标。

## 源码、输入与环境

- Graphviz16.1.0、Viz.js3.31.0，与[冻结基线](baseline.md)一致。官方源码tag commit `e41c710710be080ad37af1b51c6e2f8beffa9ee5`；官方包SHA256 `0f661718f3e5268dc3bad0fb53ab646605d26db70f4080799aff1dc2f61783c3`。源码只读放 `/home/wzh/open_source/graphviz-16.1.0-aig-research/graphviz-16.1.0`，独立实现未复制上游代码。
- 远端实验目录：`/home/wzh/my_code/netlistGraphBuilder/aig_fast_layout_20261129_e1`。原始几何、测量、SVG、source hashes、日志和所有失败保存在其中 `dc_runs/`。Node v24.16.0、Xeon Gold6248R；各候选计时串行，避开本任务编译/单测/栅格化。
- 语料仍为12个既有/结构/Focused合成案例和9个官方EPFL BLIF，各Standard/Logic两种视图，共42项。主要调试adder；其余冻结案例用于未参与参数选择的验证，但不能称全新独立盲测集。
- 128位adder：256PI、129PO、1020AND，布局1405节点、2169边。源文件及109向量BigInt算术oracle沿用既有测试。

## 受控实验台账

| 实验 | 主要变化 | adder Logic候选warm中位数 | 实际曲线交叉 | 结论 |
| --- | --- | ---: | ---: | --- |
| initial | 首版分层/排序/通道 | 未完成 | 未评估 | 真实shape包络与名义尺寸差使通道方向检查拒绝；原异常留存 |
| v02 | 修复shape包络；仅PI层靠近使用者 | 870.90ms（3次） | 评价预算不足 | 63885个dummy，ordering成为原型主要开销 |
| v03 | 内部节点latest-feasible分层 | 36.08ms（5次） | 1741 | dummy降到381，但共线1000、线长1.836倍，质量拒绝 |
| v04 | 按相邻通道排序和分散端点 | 38.39ms（5次） | 1421 | 共线0，交叉仍高于dot643，线长1.794倍，质量拒绝 |
| v05 | 源码对照dot weighted median与transpose | 93.46ms（5次） | 639 | 碰撞/自交/共线/端点侵入0，线长仍1.601倍，整体视觉尚未等质 |
| v06 | 全局整层中位数平移 | 95.72ms（5次） | 639 | 水平L1下降43.8%，实际线长降至1.147倍 |
| v07 | AIG自由端点可见直线 | 137.84ms（5次） | 639 | 1914条直连、255条保留长边曲线，线长1.02367倍，所有碰撞/共线0 |
| final | 独立30M排序搜索子预算；总50M不变 | 143.51ms（配对5次） | 639 | Logic几何保持；Standard完成，明确标记搜索截断 |

v03/v04/v05同轮Graphviz API中位数分别822.57/826.18/819.06ms（各5次）；每次重计几何都与冻结参考一致。原始样本保存于各 `summary.json`，不把5次的最大值当可靠P95。

按输出几何只读审计：adder Logic的1405节点在候选与dot中的层分配逐节点相同，均257层、跨度2550、381个对应dummy，最大边跨度3。因此v04的1421对643交叉差异可明确定位到排序；这不是对所有案例的rank等价证明。

## 质量评价与有效性边界

独立评价器在固定0.2图形单位误差下展开cubic，采用空间索引及ellipse/polygon内部谓词；返回交叉、自交、节点/箭头碰撞、共线、长度及实际工作量。统一离线预算为1M段、8M索引格、20M候选检查、32M路径字符，耗尽返回 `incomplete` 和 `null` 总量并记录warning，不能算作零违规。

端点连续短侵入单列：仅对应source首端/target末端，长度≤0.25、保守深度上界≤0.1。Graphviz adder的46项原始碰撞均为自身source的微小裁切侵入，单列后硬碰撞0；原始计数仍保存。不相关节点和后来重入不豁免。原型另用0.001出口净空防止路径四位小数舍入造成微小侵入；不是放宽评价阈值。

本评价是有界近似筛查，尚不是精确cubic clearance证明、文字避让证明或全部端点/箭头接入证明。图像必须人工对照；全图与同一节点的局部窗口都保留。

## 相位oracle

[dot_oracle](../../tools/research/aig_fast_layout/dot_oracle/README.md) 利用源码内置 `phase=1/2/3`，在同一vendored生产WASM中分别采集rank、mincross order、坐标及完整结果。adder四阶段均真实完成、1405节点身份一致，full几何与冻结基线相同。早期阶段不把pos当已完成布局；时间包含此前所有相位和两种格式输出，不能相减后宣称精确相位耗时。

固定官方源码还完成远端native诊断构建，原源码未修改、未系统安装。native仅用于内部数据检查，不替代WASM基线或混算加速。

## D5存档：128位加法器与图像

最终同轮配对：候选143.51ms（133.14–184.46），Graphviz805.93ms（799.60–811.05），各5次warm。候选不含独立测量成本，约5.6的数值比值不能称端到端等质加速。候选639交叉，参考643；总曲线长度192701.81对188245.44，多2.37%；节点/箭头碰撞、自交、共线、端点侵入全部0。两次独立采集的候选几何hash一致。

Standard候选3172.94ms完成，保留逻辑层约束和80139个dummy，搜索在30M工作子预算停止并恢复best，最终总work34.52M；结果为1890交叉，碰撞/共线0。Graphviz同view原基线20秒超时，没有完成的质量参考，因此只能报告可计算能力，不能报告该view已等质。

![同一节点的局部对比，左dot右候选](../research/assets/aig_fast_layout_2026_11_29/adder_detail.png)

[加法器全图及局部对比](../research/assets/aig_fast_layout_2026_11_29/adder_comparison.png) · 全42项SVG对照图册 `review.tar.gz`（位置见[远端归档清单](../research/assets/aig_fast_layout_2026_11_29/freeze_archives.json)，解压后打开gallery.html）· [全部指标](../research/assets/aig_fast_layout_2026_11_29/full_summary.json) · [加法器同轮原始样本](../research/assets/aig_fast_layout_2026_11_29/adder_paired_summary.json)。

视觉复核：相邻层多余S弯减少，反相虚线、自由端点、箭头和节点风格保持；但用户明确拒绝残留长边的弯折观感。局部图仍有逐层竖直切线导致的连续S弯，属于未解决的路由缺陷，不能用“坐标允许不同”或交叉数达标解释为通过。E1-D6固定节点布局继续修正路由，保留这里的D5图像作为修订前证据。

## D5存档：完整矩阵

42/42计算完成，重复、排列、源模型不变、身份/极性/slot/生产Scene检查均通过。38项候选评价完整且各类硬碰撞/共线0；另4项达到评价器候选预算，明确partial warning，不当作零违规。

- 34项通过必要数值筛查，状态仍为 `requires-visual-review`。
- ctrl两view和router Logic共3项交叉高于参考，拒绝晋级。
- priority/bar两view共4项曲线评价不完整，拒绝晋级。
- adder Standard缺成功的Graphviz同view参考。

下表候选为本轮5次warm，参考为冻结基线3次warm；只有上面的adder配对是同轮5次重计。`—`表示未完成/未得到完整评价。

| EPFL | view | 候选ms | dot API ms | 交叉 候选 / dot | 状态 |
| --- | --- | ---: | ---: | ---: | --- |
| ctrl | Standard | 45.58 | 153.72 | 3583 / 3556 | 交叉退化 |
| ctrl | Logic | 42.61 | 91.71 | 3395 / 2683 | 交叉退化 |
| int2float | Standard | 51.32 | 201.21 | 8415 / 9662 | 待视觉复核 |
| int2float | Logic | 68.09 | 202.41 | 7512 / 8163 | 待视觉复核 |
| router | Standard | 183.15 | 917.09 | 1064 / 3406 | 待视觉复核 |
| router | Logic | 147.44 | 448.38 | 873 / 723 | 交叉退化 |
| cavlc | Standard | 148.43 | 1026.43 | 58865 / 70579 | 待视觉复核 |
| cavlc | Logic | 204.02 | 737.51 | 62193 / 68004 | 待视觉复核 |
| dec | Standard | 46.00 | 204.94 | 31481 / 60812 | 待视觉复核，线长约1.38倍 |
| dec | Logic | 45.51 | 220.30 | 31481 / 56032 | 待视觉复核，线长约1.38倍 |
| priority | Standard | 2655.42 | 20s超时 | — / — | 评价不完整 |
| priority | Logic | 2265.27 | 1680.93 | — / 1590 | 性能退化、评价不完整 |
| i2c | Standard | 433.73 | 6876.31 | 79512 / 155563 | 待视觉复核 |
| i2c | Logic | 352.70 | 2437.45 | 82051 / 126478 | 待视觉复核 |
| adder | Standard | 3172.94 | 20s超时 | 1890 / — | 参考不可用，搜索截断 |
| adder | Logic | 124.40 | 828.60 | 639 / 643 | 另见同轮配对与图像 |
| bar | Standard | 947.34 | 20s超时 | — / — | 评价不完整 |
| bar | Logic | 518.40 | 5478.24 | — / — | 评价不完整 |

因此不能宣称全套用例均更快或等质。尤其priority Logic出现耗时回退，应作为下一轮必须解决的反例，而非从汇总中删除。

## 复现和证据身份

所有工具命令见[研究工具README](../../tools/research/aig_fast_layout/README.md)。最终矩阵源文件集合hash：`acbbb216b6346495f51693f33bac35c281211fc24913eaa662835438082e6801`；原始目录 `dc_runs/full_dot_final`、配对目录 `dc_runs/adder_final_paired`。历史 `adder_initial`、v02–v07、`full_v04`、`full_dot_v07` 和预算/快照/精度比较失败全部保留。

本轮算法原子消融路径均保留：input-only / latest-feasible分层、prototype / dot排序、transpose=0、有无整层平移、fixed / ordered附件、corridor / visible路由。台账中的版本一次隔离一项主要假设，不能把所有最终收益归因于某单一算法。

当前源码及原始语料仍在本地仓库；重型构建、完整几何、原始日志留在远端。源码读到的固定Graphviz版本和native输出已与同production WASM的rank/order及坐标文本精度分别核验；原型仍不是完整Graphviz重写。

## 下一阶段与未完成项

1. 使用同WASM phase oracle定位ctrl/router/priority的rank、虚拟边合并和排序差异；推进Graphviz的network-simplex分层/辅助坐标，而非ELK/BK替代路线。
2. 对长边实现可用通道、最短路径和受障碍约束样条；改善dec的线长，以及Standard/priority的长边展开成本。
3. 提升独立评价器在高交叉密度图上的可评估规模，保持有界工作和明确partial；补完整独立盲测集。
4. 独立节点测量、真实浏览器首帧/交互、内存隔离测量及产品接入，均在全质量门槛通过后进行。

## D5 测试与验证

- 远端完整 `npm test`：1756通过、1跳过、0失败，总1757；`dc_runs/npm_test_complete.log`。
- 专项研究/质量/相位oracle：46/46通过；`dc_runs/focused_final_all.log`。
- 常规产品benchmark：`BENCHMARK_SIZES=128,512,1024 BENCHMARK_RUNS=1 npm run benchmark`，默认native-layered、全部full graph完成且违规0。此项只验证未修改产品路径，不作为AIG性能收益。
- 初次完整测试因远端快照缺少原始index.html失败两项；补传原文件后通过，旧日志保留。未修改产品代码或测试期望。
- D6为后续算法变化，必须另跑相应验证，不能借用本节结果覆盖新代码。

## 用户反馈后的曲线诊断与失败消融

用户明确指出“弯折的曲线好丑”。独立`curve_style.mjs`在0.2单位展开精度下发现，D5加法器255条长边均有折线转向符号变化，Graphviz仅1条；非直线边255对8，累计绝对转角967.12对4.67弧度。该近似软指标用于解释视觉问题，不是解析曲率证明或自动验收。旧路由在每层dummy处重复竖向切线，是人为S弯的主要来源。

| 实验 | adder Logic变化 | 质量/结论 |
| --- | --- | --- |
| D6 visible-all | 255条长边中54条变直；639交叉，碰撞/共线0 | 42项全算完，但chain交叉18→299、reconvergent Standard4→2273；跳过层序不可接受，保留失败消融 |
| D7 smooth + row-slab | 1条长直线+3条单弧；639交叉 | 恒x整行通道过保守，S弯基本未消除；新增1项共享源重叠，拒绝 |
| D8 smooth + rank-plane | 2条长直线+6条单弧；641交叉、碰撞/共线0 | 单弧无法适应大部分通道，视觉改善不足，不设为默认 |

D7共线来自候选中心直线与同源另一边的原始附件首段重叠，并非两个目标中心同射线。必须用真实source stem作通用检查，不能靠改实例或放宽评价器修补。

D9改用通道内短折线，再对必要拐点做受约束圆滑；不继续增加单弧参数。原型仍需相同节点图和完整矩阵验收；上述失败不因单元测试通过而抹除。

## D9 结果：有改善，仍不采用

实现：[core_taut_routing.mjs](../../tools/research/aig_fast_layout/core_taut_routing.mjs)。沿每层可用区间形成水平portals，funnel得到预留圆角空间的内通道短折线；原通道和实际shape分别约束圆角的完整控制凸包。保留原端点、出口短段和箭头。每边30K/全路由3M搜索子预算、全布局50M总预算不变；到软预算保留已有安全路径并记录warning，硬异常原样传播。Funnel可能重扫portal，不声称严格线性；固定预算限制最坏成本。`--taut-corner-radius 0`保留数值内缩，作为不预留圆角空间的短折线消融。

![左Graphviz、中D5、右D9；相同节点与相同尺度](../research/assets/aig_fast_layout_2026_11_29/adder_d9_detail.png)

加法器Logic的255条长边全部采用新路由，755个必要转角中701个圆滑通过、54个保持已证明安全的折线；639交叉对dot643，全部节点/箭头碰撞、自交、共线和端点侵入0。总线长190037.67对dot188245.44，多0.95%。同轮5次warm候选181.59ms（151.61–217.79），Graphviz811.00ms（802.81–819.51）；候选不含独立字体测量，仍不能称端到端等质加速。

**视觉不足没有解决：** D5→D9累计绝对转角967.12→538.32，下降44.3%，但反复转向的边255→254、转向符号变化764→751。Graphviz同精度仅8条非直边、1条有转向符号变化。新图弯曲幅度较小，仍明显不如dot简洁；不把755个“必要转角”解释成全图布局下不可避免，它们只是固定当前布局和收缩通道之后的结果。

全42项D9均完成、重复/排列与语义检查通过。40项评价完整且所有硬碰撞/共线0，bar两view评价达到固定候选预算；priority两view与adder Standard的路由搜索预算截断已记录。34项状态为待视觉复核，6项数值拒绝（ctrl两view、router Logic、priority Logic交叉超参考，以及bar两view评价不完整），2项无成功同view参考（priority Standard、adder Standard）。相对D5也有回退：chain交叉18→62，reconvergent Standard4→101；通道节点避障不保证最终交叉不增。因此D9仅保留可选实验策略，不设为研究默认或产品后端。

最近的关键判断：D6在当前坐标下已有201条长边的直线被节点挡住，D9改通道后仍254条非直边。后续优先实现Graphviz `position.c` 的辅助坐标约束/目标及长边对齐，并联合核对虚拟边合并与层内次序；继续只调固定位置下的曲线控制点收益不足。ELK/BK不是本次AIG路线。

- D9全42项SVG图册 `review_d9.tar.gz`（[远端归档清单](../research/assets/aig_fast_layout_2026_11_29/freeze_archives.json)）、[完整指标](../research/assets/aig_fast_layout_2026_11_29/full_d9_summary.json)、[加法器同轮原始样本](../research/assets/aig_fast_layout_2026_11_29/adder_d9_paired_summary.json)、[转角诊断摘要](../research/assets/aig_fast_layout_2026_11_29/adder_d5_d9_style_summary.json)。D5文件不覆盖。
- 远端D9完整 `npm test`：1792通过、1跳过、0失败，共1793，日志`dc_runs/npm_test_d9.log`；专项82/82通过，含120个固定seed独立endpoint-DAG最短路对照、几何负控、确定性、预算与原异常诊断。
- `BENCHMARK_SIZES=128,512,1024 BENCHMARK_RUNS=1 npm run benchmark`：默认native-layered全节点均routed、违规0，仅作未修改产品路径冒烟。
- 最终矩阵源文件集合SHA256：`e43227385501b3e71e897cb73f9cf61f98ef79563c9a9ff6162cc52a0bc95743`；原始目录`dc_runs/full_d9_taut`、`dc_runs/adder_d9_taut`，旧D6–D8失败全部保留。
