# P1：保持已验收视觉的性能优化

日期：2026-11-29（Asia/Shanghai）。用户已初步验收 E3 `dot-box` 视觉，并明确要求优化性能。本轮冻结该版本的完整几何；研究后端仍独立于生产 provider。

本轮已完成。Standard 128 位加法器同口径旧新配对由63.56秒降至32.07秒，42项几何和布局统计完全一致。完整性能矩阵、唯一疑似回退的独立复测、生产Graphviz加法器对照及测试均已收齐。

后续全部EPFL的统一model→geometry比较见[P2报告](aig_fast_layout_p2.md)。P2发现旧测量含位置序列化偏移，保持验收几何时需把实际完整采集成本纳入候选；以下P1数字保留原有“自研核心”及明确不同边界的含义，不应作为P2完整API结果引用。

## 冻结范围与实现

视觉基线为 `aig_fast_layout_20261129_e3_endpoints/dc_runs/full_quality_dot_box_v1`，源码树 SHA-256 为 `1e686d7e6f275d73d93e445bee877f2d5962a832c4c2290c0a0c5e475c2f8f6d`。`quality / dot-source / dot-ns / source / dot-corridor / rank-plane / dot-box` 及全部规范化选项保持不变。每项输入仍为完整图，候选只读取拓扑和相对节点测量，不读取参考坐标或路径。

优化集中在两个实际热点：

- `core_network_simplex.mjs`：复用增量 DFS 的三个 typed-array 栈；源码遍历的树邻接改为固定容量的连续入/出数组，并缓存不变的相邻节点索引。删边仍采用原 swap-last 顺序，所有 cut、pivot、零 slack 换基、工作配额及异常位置保持。
- `core_dot_order.mjs`：复用每节点、每方向的邻居排序数组；将反复读取的 rank 和缓存版本存入数值数组，零/单邻居省去无意义的排序对象。只有完整填充与排序成功后才发布缓存版本。版本和 rank 使用 Float64，保留原 Number 范围。

没有减少搜索轮次、路由候选、避障证明或输入规模。canonical NS、旧 dot 排序及生产 Simple 均保持原策略。source 邻接容量为 `O(V+E)`：Standard adder 的辅助图有 163852 个节点、245903 条约束，新增连续邻接占约 6.56 MB；极密通用图可能付出更多存储，不能据此宣称整体峰值内存下降。索引继续沿用原 NS 的 Int32 边界。

最初 CPU profile 的 Standard adder 总耗时为 61.69 秒，排序 19.49 秒、坐标 38.24 秒；最终候选单次 profile 为 33.93 秒，排序 11.42 秒、坐标 18.55 秒。它们仅定位热点，正式结论使用下文独立、不带 profiler 的配对实验。仅复用 DFS 栈的中间版本未显示稳定时间收益，该消融保留在远端。

## 保真与回归

[完整几何等价记录](../research/assets/aig_fast_layout_2026_11_29/performance_p1_v1/geometry_equivalence.json)覆盖 42/42 项，包含全部 9 个 EPFL 用例的 Standard / Logic：

- 在反转原始 node/edge 数组的输入上运行，完整 geometry 哈希与验收版相同。
- 每项 `stats` 整体深比较相同，包含规范化选项、工作量、搜索与回退统计；输入未修改。
- 坐标、每个曲线控制点、箭头与语义字段均未变化。沿用相同几何的已完成独立质量报告，42 项 hard violations 仍为 0；本轮没有把质量评价器放进性能计时。
- [NS 差分](../research/assets/aig_fast_layout_2026_11_29/performance_p1_v1/solver_differential.json)覆盖 374 个完整结果、1,484,252 个逐次 tick 数值、170 个软截断和 34 个原始异常。单测另覆盖深树、退化零 slack、SCC、平行边、rebuild/canonical，以及排序缓存填充/排序中断后的快照恢复与跨次隔离。

远端最终验证：`npm test` 1931 通过、1 跳过、0 失败；架构检查 428 模块 / 1073 依赖边，未解析依赖、越界和环均为 0。`MAPPED_CASE_NO_COLLAPSE=1 npm run test:mapped-cases` 使用默认 `native-layered`，47/47 通过、违规 0；`npm run benchmark` 的 1024/4096/8192 节点档全部 routed、违规 0。后两项为产品兼容性冒烟，其计时不作为本轮 AIG 加速证据。

新增 `performance.mjs` 在 owning boundary 记录原始 Worker error / cause / stack、用例/视图/阶段及部分样本。失败测试覆盖几何漂移、输入变异、超时、源码/冻结资产哈希不符、输出目录冲突与原始异常传播；失败或不完整运行不能产出成功结论。

## 正式计时方法

独立目录：`/home/wzh/my_code/netlistGraphBuilder/aig_fast_layout_20261129_p1`。环境为 Node v24.16.0、Linux 6.2.0-32、Xeon Gold 6248R @ 3.00 GHz，96 个逻辑 CPU。旧版仍从只读验收快照导入。本任务的其他重计算全部结束后运行正式比较；没有独占整个主机或宣称硬件级隔离。

每例旧/新各一个 persistent Worker，各自先预热一次，再串行执行 AB / BA / AB，共三对样本。只测量同步 `layoutMeasuredDag`，双方都不计字体/形状测量、Worker 启动、输入克隆、几何校验与文件 I/O。每次预热及正式样本均校验完整验收几何和有效选项，运行首尾校验源码指纹。完整参数见[研究工具说明](../../tools/research/aig_fast_layout/README.md#geometry-preserving-performance-comparison)。

内存记录只是快照；Worker 的 RSS / resourceUsage 共享整个 Node 进程，且未测量每版本独立峰值。本轮不作峰值内存优化结论。三次重复用于第一轮优化检查，不等于跨机器、浏览器或冷启动性能保证。

## 正式旧新结果

Standard 128 位加法器中位数 **63.563 秒 → 32.070 秒，耗时减少 49.55%，约 1.982 倍速度**。旧版三次为 62.750 / 63.563 / 64.131 秒，新版为 31.734 / 32.070 / 32.443 秒；三对逐对比值为 1.977 / 1.982 / 1.977。它们不是从超时阈值推算的数字。

42 项各三对，共 252 个正式样本及 84 个排除的预热样本全部完成，均匹配已验收几何。41/42 项首轮中位数下降；逐例中位数之和从 164.661 秒变为 101.593 秒，下降 38.30%。这个合计是固定语料的摘要，不是一次批处理实测，也不能代替逐例回归。小图只有几毫秒，单次预热后的 JIT/GC 波动较大，不把其比例外推到生产。

所有 EPFL 原始首轮数据如下；单位毫秒，正百分比表示耗时减少，负值表示变慢。

| 用例 | Standard 旧 → 新 | 耗时减少 | Logic 旧 → 新 | 耗时减少 |
| --- | ---: | ---: | ---: | ---: |
| 128 位 adder | 63563.19 → 32070.09 | 49.55% | 855.87 → 756.21 | 11.64% |
| bar | 26561.48 → 18033.19 | 32.11% | 7442.44 → 6468.33 | 13.09% |
| cavlc | 2091.23 → 1713.29 | 18.07% | 1531.50 → 1323.92 | 13.55% |
| ctrl | 384.16 → 321.46 | 16.32% | 173.25 → 163.91 | 5.39% |
| dec | 1036.66 → 1096.26 | **−5.75%** | 1019.05 → 982.35 | 3.60% |
| i2c | 10623.01 → 8072.35 | 24.01% | 4251.42 → 3479.94 | 18.15% |
| int2float | 478.33 → 397.20 | 16.96% | 394.41 → 358.36 | 9.14% |
| priority | 34453.02 → 18910.01 | 45.11% | 2112.57 → 1696.22 | 19.71% |
| router | 1389.18 → 1039.20 | 25.19% | 580.08 → 432.91 | 25.37% |

完整数据：[全部 42 项表格](../research/assets/aig_fast_layout_2026_11_29/performance_p1_v1/p1_table.md)、[逐样本及分阶段摘要](../research/assets/aig_fast_layout_2026_11_29/performance_p1_v1/paired_summary.json)、[环境/选项/源码与冻结资产指纹](../research/assets/aig_fast_layout_2026_11_29/performance_p1_v1/paired_manifest.json)、[聚合结果](../research/assets/aig_fast_layout_2026_11_29/performance_p1_v1/p1_results.json)。完整原始 JSONL 留在远端 `dc_runs/p1_paired_v1`。

模块目录指纹（范围不同于上述完整验收源码树 SHA）：旧版 `4648e3a3d756d6c8c4189c98e530fd38461f688ced46e873e7b1fc2338d48939`，新版 `3a47bfd145aa9e8d172a65090d8188bf632ad1b4bea5a4565456fd556e76bb1e`，运行前后保持一致。

### Standard adder 的收益来源

| 阶段 | 旧版中位数 / 秒 | 新版中位数 / 秒 |
| --- | ---: | ---: |
| 排序 | 18.938 | 10.225 |
| 坐标求解 | 40.123 | 17.890 |
| 初始几何构建 | 0.318 | 0.304 |
| 可见性与曲线布线 | 3.438 | 3.460 |

分阶段中位数不要求恰好相加为整体中位数。主要收益确实来自两个修改的热点；坐标仍占候选总耗时的一半以上，是后续性能研究重点。布线算法未为追求速度降低质量或检查范围。

### dec Standard 的独立复测

首轮三对均慢 3.8%–6.9%，不能丢弃为一个异常点。其排序/坐标合计变快约 22ms，增量集中在未改算法的布线阶段，中位增加约 82ms。另开新 Worker，以每版本三次预热、五对串行样本复测：旧版中位 **1055.68ms**，新版 **1034.18ms**，新版约快 2.04%；范围分别为 986.11–1119.63ms、992.14–1060.56ms，五对中四对变快、一对变慢。布线中位分别为 896.51 / 889.85ms。

这次没有复现持续变慢；也不足以认定具体原因就是 JIT 或 GC。保留首轮 −5.75% 和复测结果，不能将原 41/42 改写成全部确定提速。两轮均完整几何一致；[独立复测样本](../research/assets/aig_fast_layout_2026_11_29/performance_p1_v1/dec_confirmation.json)与[独立 manifest](../research/assets/aig_fast_layout_2026_11_29/performance_p1_v1/dec_confirmation_manifest.json)可复核。

## 与生产 Graphviz 的加法器对照

单独一轮、每视图新 Worker，候选与生产 Graphviz 16.1.0 WASM 各预热一次，再串行 AB / BA / AB。各次候选必须与验收版几何相同，dot必须与其自身的冻结完整参考几何相同。两视图共12个正式样本及4个排除的预热样本全部完成；源码、vendor及输入来源首尾指纹通过。

| 128位加法器视图 | 候选中位数 | 生产 Graphviz WASM 中位数 | 不同边界时钟的比值 |
| --- | ---: | ---: | ---: |
| Standard | 33.629 秒 | 65.021 秒 | 1.933 |
| Logic | 804.85 毫秒 | 856.35 毫秒 | 1.064 |

Standard候选三次33.629 / 33.959 / 33.238秒，dot三次65.076 / 65.021 / 64.883秒。该对照独立成轮，以同轮数值比较；不与旧新实验中候选32.070秒的中位数拼接。Logic差距较小，不能外推为所有图都稳定超过dot。

候选只计`layoutMeasuredDag`，不含字体/形状测量；dot计生产WASM的`render + JSON.parse`，包含测量、布局、布线及JSON生成。几何转换和验证不在两者引擎计时内。因此这里的比值仅为明确边界的诊断，**不是相同边界的端到端加速，也不是对原生C版Graphviz的性能比较**。旧新自研对照才是本轮相同计时边界的确定收益。

原始Standard基线的20秒超时保持不变；本次使用与原输入、vendor完全一致的已冻结完整参考，另设180秒逐阶段诊断期限，真实dot样本均完成后计时，没有将超时值当实测耗时。[全部对照样本与检查](../research/assets/aig_fast_layout_2026_11_29/performance_p1_v1/dot_adder_summary.json)、[输入/版本/参考来源](../research/assets/aig_fast_layout_2026_11_29/performance_p1_v1/dot_adder_manifest.json)保存完整证据；可复现脚本留在远端`dc_runs/aig_fast_transfer/paired_dot_performance{,_worker}.mjs`，同目录`p1_vs_dot_v1`保存原始输出。

## 完成范围

本轮完成几何保真的第一批性能优化；[验证摘要](../research/assets/aig_fast_layout_2026_11_29/performance_p1_v1/validation.json)记录所有命令与日志位置。生产默认、Simple与离线发布输入未变。独立字体测量、真正浏览器端到端延迟、按版本独立峰值内存、其余EPFL与dot的同轮性能矩阵仍未完成；这些限制不能由本轮旧新速度或用户的初步视觉验收代替。
