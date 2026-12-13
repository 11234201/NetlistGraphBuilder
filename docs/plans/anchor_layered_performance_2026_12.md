# AnchorLayered 布局布线性能总结、优化计划与修复边界

2026-12-13 · 诊断基线 `dfdbd174`（含 `69fc7430` 的布局优化）· 落地进度见[独立执行计划](anchor_layered_execution_2026_12.md)

## 1. 结论与决策

**先解决三类可复现的工作量放大。** 长边把小电路展开成大图，密集边界产生大量布线依赖，同一行或列的局部查询反复遍历整个桶。三者的主导因素不同，单看门数或总耗时无法选对修复点。

| 场景 | 证据 | 首选动作 |
| --- | --- | --- |
| 深层数据通路 | `dp_003` 从 1,134 个节点展开到 45,382 个。拆分、排序、合并及坐标分配合占 71.3% | 复用不可变拓扑索引，减少校验时重建索引及新对象分配，再评估紧凑长边表示 |
| 宽层、高互联 | `sop_004` 的 P5 占 38.7%。`sop_014` 最拥挤的一个边界产生 1,577,051 条依赖 | 先压缩依赖记录和邻接存储，保持每条依赖及其决策顺序 |
| 同行或同列密集 | 8,192 个 BUF 的标签查询扫描 67,125,249 条桶记录，轴向包围盒命中为零 | 先给只读线段桶增加沿线方向的区间查询，再按需扩展到校验器 |

按 47 个映射网表的**布局布线主区间**累计，P5 是最大的单个阶段，占 **21.28%**。从长边拆分到 P4 的连续四项合占 **38.21%**，这四项也包含正常节点工作，不能全部算作虚拟节点开销。P2 占 **5.89%**，优先保留其分层质量和确定性。当前没有证据支持靠削减扫层次数、放宽校验或更换语言解决上述问题。

### 统计范围

- **起点**为已经准备好的显示图。**终点**为 [MeasuredAnchorLayoutProvider](../../src/layout/measured_anchor_layout.js) 完成原生布局、端口投影、标签、物理线树和产品校验。含布局前的节点几何测量及调用开销。下文简称主区间。
- [实测入口](../../tools/layout_product_graph.mjs) 在 provider 返回后还执行 `placeNetlistBusJoins`。本报告从原计时中逐例扣除该调用的整个区间，包含其内部重布线和复验，单独列账。保留相同的输入图，未关闭产品行为。
- **暂不分析多 bit 处理性能**。Verilog 解析、连接区间解析、位展开、别名、Hub 和 [Buses 显示图投影](../../src/domains/netlist/netlist_bus_projection.js) 都在起点之前。Bus 只标识本批显示图的来源。本文不比较 Bus 与 Bits 的处理速度，也不安排相关算法改动。
- 不含页面挂载、Worker 传输、交互帧率、Shell 通信、ELK、AIG 或百万门整图测试。普通全图的 P5 与 [局部重布线](../../src/layout/positionedRouting.js) 走不同路径，不共用耗时结论。

## 2. 性能基线

### 2.1 测量方法与两种计时口径

在 `mfs-remote`（Linux x86_64，Node.js 24.16.0）使用本提交的 47 个 `*_mapped.v`。参照 [单例入口](../../tools/test-one-mapped-case.mjs)，选择 `tc`，找不到时选首个模块。使用 `connectionMode=bus`、默认图变换、完整显示图、默认 [provider](../../src/layout/providerDefaults.js) `native-layered`，不使用折叠或备用引擎。

按文件名排序后分三组并行，每个进程用 96 个 BUF 预热，再按组内正序和逆序各测一次。通过远端隔离副本的 Node 模块加载钩子在函数边界计时，保持 `observe=false`，无 `onPhase`。两轮规模计数一致。94 次均为 `routed`，额外的全图硬规则检查均为 0 违规，该次额外检查在计时之外。**这是诊断样本，不构成 47 + 282 项正式回归通过的证明。**

| 口径 | 47 例合计 | 单例中位数 | 最慢单例 | P5 占比 | P3 占比 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 上轮完整 `layoutProductGraph` | 219.41 s | 3.06 s | `dp_020` 27.19 s | 20.22% | 15.91% |
| 本文主区间，扣除自动 Join | 208.46 s | 2.45 s | `dp_020` 27.18 s | 21.28% | 16.75% |

自动 Join 调用共 10.95 s，占上轮完整区间的 4.99%。每例先取两轮均值，再汇总耗时。阶段占比为阶段合计除以同口径总计。中位数取 47 个单例均值的第 24 项。合计为各样本耗时之和，不代表并行批次墙钟时间。

共享主机负载会改变绝对秒数。例如 `dp_020` 原口径两次分别为 30.47 s 和 23.91 s。仅两轮不足以估计稳定尾延迟或承诺加速比。另见[共享验收机超时排查](../reports/netlist_stage_regression.md#共享验收机上的-mapped-超时排查2026-12-13)。旧提交、不同主机和不同测量入口的数据不合并计算。

### 2.2 代表性全图

下表中 V、E 是进入测量的节点数和逻辑边数。展开与合并分别取 `buildProperGraph` 和 `mergeHyperedgeDummies` 的输出。依赖数取各层间边界首次 `buildDependencies` 的返回值，保留双向和零权依赖。层数取最大分量层数，计时为主区间均值。

| 设计 | V / E | 层数 | 展开节点 → 合并后 | 扫层次数 | 全图依赖 / 单边界峰值 | P3 / P4 / P5（s） | 合计（s） |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| dp_003 | 1,134 / 2,998 | 95 | 45,382 → 45,148 | 14 | 44,295 / 38,156 | 4.38 / 2.87 / 2.70 | 14.53 |
| dp_018 | 1,824 / 4,665 | 70 | 33,709 → 30,386 | 18 | 176,002 / 90,732 | 3.64 / 2.36 / 2.25 | 13.52 |
| dp_019 | 1,844 / 4,841 | 74 | 34,497 → 31,213 | 20 | 182,921 / 90,723 | 3.49 / 1.89 / 1.79 | 12.06 |
| dp_020 | 3,792 / 11,408 | 71 | 41,917 → 38,182 | 21 | 2,465,766 / 1,056,448 | 5.77 / 3.07 / 5.86 | 27.18 |
| sop_004 | 3,225 / 9,353 | 9 | 7,317 → 7,069 | 20 | 2,972,031 / 1,441,273 | 0.87 / 0.58 / 4.29 | 11.09 |
| sop_014 | 3,227 / 9,933 | 11 | 7,047 → 6,858 | 19 | 3,417,567 / 1,577,051 | 0.88 / 0.62 / 3.84 | 12.68 |
| sop_015 | 3,956 / 10,814 | 20 | 13,498 → 12,598 | 21 | 1,890,693 / 476,065 | 1.70 / 1.01 / 3.55 | 15.29 |
| eq_011 | 2,286 / 7,280 | 10 | 4,372 → 4,369 | 19 | 1,679,565 / 744,219 | 0.49 / 0.36 / 1.72 | 7.02 |

- **长边影响多个阶段。** 47 例合计从 55,587 个节点增至 335,618 个，累计约 6.04 倍，单例倍数的中位数为 2.50。P3 在合并前运行。`dp_003` 展开约 40 倍，合并只减少 234 个节点。提前合并会改变排序问题，不能作为普通内存优化直接落地。
- **同一阶段内部也有不同热点。** `sop_004` 的 P5 中建依赖 2.04 s、依赖定向与分槽 1.29 s、边界构造 0.26 s。`dp_003` 则分别约 0.07、0.11、1.07 s。边界构造包含锚点分组、排序和 ID 生成，尚未单独量出字符串占比。
- **P2 有质量与时间的权衡。** 47 例中有 27 例至少一个分量报告 `termination=iteration-limit`，保留可行秩，未证明达到最优。降低预算可能增加长边跨度，进而增加后续开销。应同时比较分层目标、展开规模和总时间。
- **CPU 自耗时与阶段墙钟时间不能相加。** 独立采样中 [validateProperGraph](../../src/layout/anchor_layered/validate_proper.js) 在 `dp_003`、`dp_020` 分别占 17.36%、10.13%，GC 占 6.51%、7.56%，`freezeRecord` 占 4.43%、3.33%。这些开销已分布在各阶段。补测确认无分组提示的单分量案例调用该校验 8 次，双分量 `sop_015` 为 16 次，输入快照并非次次相同。

### 2.3 两份分析为何给出不同热点

另一份分析的原始脚本与完整运行参数未随报告提供。为核对口径，另取 5 个网表，用同一提交、同一测量入口做单轮计数对照。原始图直接取 `buildSchematicGraph` 的结果，产品图经过 [工作区图变换](../../src/domains/netlist/netlist_graph_projection.js) 和显示投影。两种图均在准备好后才开始布局，以下差异不能用于估算投影本身的耗时。

| 用例 / 输入 | 节点 | 层数 | 展开节点 | P2 换基 | P5 初始依赖 | 标签查询扫描水平 / 垂直桶记录 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| dp_020 原始图 | 5,687 | 69 | 42,070 | 2,100 | 430,649 | 597,420 / 19,438,755 |
| dp_020 产品图 | 3,792 | 71 | 41,917 | 1,708 | 2,465,766 | 689,815 / 18,171,350 |
| sop_004 原始图 | 4,609 | 7 | 8,701 | 1,010 | 40,630 | 237,894 / 44,505,952 |
| sop_004 产品图 | 3,225 | 9 | 7,317 | 1,568 | 2,972,031 | 206,487 / 1,288,867 |

原始图的节点、层数、展开节点和换基次数与另一份分析吻合，依赖数未完全复现。进一步将同一 `sop_004` 原始图交给兼容入口 [provider.layout](../../src/layout/anchor_layout_provider.js)，得到 391,461 条初始依赖。测量几何、排序摘要、策略、入口及计数时点都应登记，不能仅按文件名合并样本。

**采纳轴桶退化的机制，修正受影响方向和适用范围。** `sop_004` 原始图的主要扫描量来自垂直段所在的 X 桶。此轮原始图的标签 / P5 分别约 1.08 / 0.51 s，产品图为 0.24 / 3.38 s。标签可能主导特定几何，不能据此断定所有宽浅图都由水平标签主导。两组数字只用于解释归因，不作为前后优化收益。

### 2.4 不含层间依赖的长链对照

[项目基准](../../tools/benchmark-large.mjs) 使用 BUF 链，每档 3 次取中位数。最后两列来自独立计数运行，仅统计初次 `placeWireLabels` 进入线段 `queryBox` 后的轴桶记录访问及包围盒命中，不含节点查询、几何校验或增量标签。一次访问指检查一条桶内记录，同一记录可能被多次检查。

| BUF 数 | 项目基准布局耗时 | 线段框查询次数 | 扫描记录 | 包围盒命中 |
| ---: | ---: | ---: | ---: | ---: |
| 1,024 | 558.2 ms | 1,025 | 1,050,625 | 0 |
| 4,096 | 2,885.4 ms | 4,097 | 16,785,409 | 0 |
| 8,192 | 8,259.4 ms | 8,193 | 67,125,249 | 0 |

这三张图均只扫层一次、换基零次、P5 初始依赖为零。标签查询在同一水平桶中对 n 条线段各扫 n 条记录，直接观察到 n² 次访问。8K 独立 CPU 采样中 `spatialIndex.js` 文件占 39.53%，包含节点查询、标签和校验等多个调用者。长链适合验证索引是否退化，不能替代真实映射网表验收。

## 3. 算法复杂度与放大条件

[相位流水线](../../src/layout/anchor_layered/index.js) 逐连通分量运行。下表给出普通全图的主要工作量，分量内按各自规模计算后求和。时间占比沿用第 2 节主区间，包含函数内部校验、冻结和当时发生的 GC。空间列为阶段主要存储量，不能相加当作实测峰值 RSS。默认 Map / Set 平均常数访问，键长按常数处理，长文本和摘要另计字节成本。所有对数项对小规模按至少 1 计。

- `V, E, P, L` 分别为输入节点、逻辑边、规范化端口及层数，`N = V + E + P`。P0 另计序列化字节数 `J`。
- 对非自环边，`D = Σ max(0, span(e) − 1) + D_inv`，包含反向端口虚点。展开后有 `V + D` 个节点、`E − 自环数 + D` 条分段边、`P + 2D` 个端口，记总规模为 `M`。合并后为 `M_m`，边仍按逻辑链保留。
- 边界 b 上有 `H_b` 个超边段、`K_b` 对去重候选、`A_b` 条初始依赖。恢复后共有 `S` 个几何段。各类空间查询的 `Q` 包括桶遍历、记录访问及实际候选整理成本。索引占用 `B` 按实际入桶条目及索引结构计，跨桶对象可有多份记录。

| 阶段与实现 | 时间主项及适用条件 | 主要空间 | 占比 |
| --- | --- | --- | ---: |
| [测量、P0、摘要](../../src/layout/anchor_layered/ir.js) | 规范化排序和摘要 `O(N log N + J)`，高引脚数节点另查端口查找成本 | `O(N + J)` | 8.24% |
| [P1 加权破环](../../src/layout/anchor_layered/p1_orientation.js) | `O(N + V log V + kV)`，k 次无源无汇时扫描剩余节点，最坏加 `O(V²)` | `O(N)` | 0.74% |
| [P2 分层](../../src/layout/anchor_layered/network_simplex.js) | 保守界 `O(N log N + (g+i)(V+E_r) + VL)`，见下文 | `O(N+L+i)` | 5.89% |
| [长边拆分](../../src/layout/anchor_layered/proper_graph.js) | `O(M log M)`，虚点最坏可达 `O(EL)` | `O(M)` | 3.92% |
| [P3 层序与交叉计数](../../src/layout/anchor_layered/p3_ordering.js) | 常规路径 `O((1+R) M log M)`，按实际扫层次数 R 计 | `O(M)`，观察模式另存候选 | 16.75% |
| [同网合并](../../src/layout/anchor_layered/hyperedge_merge.js)、端口、[自环](../../src/layout/anchor_layered/self_loops.js) | 通常 `O(M log M)`。另计共享虚点归属检查、自环候选对、依赖处理及逐侧端口扫描 | `O(M + 自环候选及依赖数)` | 7.10% |
| [P4 四向 BK](../../src/layout/anchor_layered/p4_placement.js) | 邻接排序与四次对齐、压紧 `O(M_m + Σ d_v log d_v)`，d 为邻接度，校验另计 | `O(M_m)` | 10.45% |
| [P5 正交布线](../../src/layout/anchor_layered/p5_routing.js) | 有限端点度、无拆环时估为 `O(M_m log M_m + Σ_b (H_b+K_b+A_b) log H_b)` | 一般 `O(M_m + max_b A_b)`，拆环记录另计 | 21.28% |
| [逻辑边恢复](../../src/layout/anchor_layered/restore_edges.js)与[分量打包](../../src/layout/anchor_layered/component_packing.js) | `O(M + S + N log N)`，含稳定输出排序 | `O(M + S)` | 2.33% |
| [内核几何校验](../../src/layout/anchor_layered/validate_routes.js) | `O(N + E log E + S + Q)`，多分量打包前后均检查 | `O(N + S + B)` | 4.60% |
| [线网标签](../../src/layout/wireLabelPlacement.js) | `O(V + E log E + S + Σ h_e log h_e + Q)`，h 为边上合格水平段数，默认每段最多 3×4 个位置 | `O(N + S + B)` | 3.32% |
| [物理线树](../../src/layout/wireRoutes.js) | 正常测量路径约 `O((S+I) log(S+I) + U log(1+F))`，见下文 | `O(S+I+U)` | 6.86% |
| [产品最终校验](../../src/layout/layoutValidator.js) | 逻辑及物理段合计为 Z，主要为 `O(N + Z log Z + Q)`，端口线性查找另计 | `O(N + Z + B)`，另计实际候选 | 4.30% |
| 其余适配和调度 | 包含图物化、坐标转换、边界计算、分量组织和让出执行权等。用总时间减去上列互斥计时，未逐项定阶 | 随记录数与点数变化 | 4.21% |

### 3.1 影响优化选择的实现细节

**P0 的三个摘要有不同用途。** [完整输入摘要](../../src/layout/anchor_layered/ir.js)保留输入溯源，[结构排序摘要](../../src/layout/anchor_layered/structural_ordering_key.js)排除显示名与局部 `nodeSpacing`，决定 P3 扰动序列，[profile 摘要](../../src/layout/anchor_layered/anchor_profile.js)覆盖独立的提示策略。前两者都涉及 JSON、UTF-8 和[同步 SHA-256](../../src/layout/anchor_layered/input_digest.js)。有 c > 1 个分量时，前两类共执行两次全图摘要及 2c 次分量摘要，分量输入各自只包含局部图。8K 链上 `inputDigest` 自耗时采样为 7.11%。[深冻结](../../src/layout/anchor_layered/protocol.js)已跳过冻结对象，优先追踪新建记录及重复序列化字节数。

**P2 的有效规模取决于剥离后的核心。** 剥离度 1 子树后记剩余规模为 `V_r, E_r`。紧树最多扩展 `g ≤ V_r` 轮，每轮重做紧边 DFS，必要时扫描核心边。每次换基扫描候选边并重建生成树 DFS、子树区间及割值。部分数组按最大保留整数 ID 加一分配和填充，长度可能接近原 V。平衡时按节点遍历可行层区间，最坏 `O(VL+E)`。单分量换基预算为 `4T⌊√V⌋`，[T 默认 7](../../src/layout/anchor_layered/policy.js)。是否耗尽按每个分量的 `termination` 与剩余负割判断。

**P3 的尝试次数与扫层次数不同。** 每次尝试在交叉数严格下降时可以继续，47 例实测每图完整扫层 14–26 次。[交叉计数](../../src/layout/anchor_layered/crossing_counter.js)已预计算端口分组并复用树状数组。只有当前分量存在有效 `orderGroups` 时才额外执行一次整套排序，随后对[四个候选](../../src/layout/anchor_layered/order_group_candidates.js)检查拓扑、位序、交叉和分组质量。普通 DFF 的 `orderChains` 是独立约束。Focused 的额外成本尚无本批全图计时支持。

**共享虚点与高扇出有额外成本。** 合并后若一个虚点由 f 条链共享，逐链 `lineage.includes` 可累计 `O(f²)` 次比较。物理线树先做区间合并和[同网垂直相交报告](../../src/layout/orthogonal_crossing_index.js)，再做[多源 Dijkstra](../../src/layout/netTreeRouter.js) 与[目标归属合并](../../src/layout/measured_tree_membership.js)。I 是同网交点报告数，F 是最大扇出，U 是实际物化的逻辑边归属条目数。无分支段可共享数组，梳状逐级分叉的 U 仍可能达到平方级。这是待测内存风险。

**P5 的候选数量与依赖数量不能互换。** [区间和端点邻近查询](../../src/layout/anchor_layered/routing_dependencies.js)先产生候选，再判定冲突、方向及权重，一对可产生 0、1 或 2 条依赖。47 例累计 13,660,091 对候选、20,137,085 条依赖。密集时二者均可达 `O(H_b²)`。高扇出还须计邻近端点命中及候选对的端点列表扫描。[关键环拆分](../../src/layout/anchor_layered/routing_split.js)每个原段至多拆一次，但逐空隙逐邻居打分，在端点度有限时该项保守可达 `O(H_b³)`。本批实际拆分为 0，不能拿理论上界解释当前耗时。

**共享局部路由单独守护。** 自动 Join、旧覆盖和 Debug 调整可使用同一局部路由器。一次提交仍可能全图建索引、排序、更新受影响物理网和邻近标签、复验。局部工作随每条受影响边的候选数和查询成本增长。[障碍物导出的 Y 候选](../../src/layout/localRouteCandidates.js)需要去重、排序，数量随条带内障碍变化。[64 条边](../../src/domains/netlist/netlist_bus_adapter_placement.js)是自动 Join 的重布线预算，不能用作通用候选数或 P5 的上界。本文仅记录兼容要求。

## 4. 优化计划

先完成可重复计量。随后 A、B 可以独立开展，C 以同一基线做单独对照。D、E 根据剩余热点决定是否实施。每次只改变一种主要机制，单独记录收益和回退点。以下为拟议工作，不表示已有对应工具、实测加速或新的发布门槛。

| 顺序 | 工作与责任模块 | 先做的改动 | 主要验证和停止条件 |
| --- | --- | --- | --- |
| 0 计量 | `tools/` 离线诊断，复用产品入口 | 固化阶段计时、计数定义、输出差分和按案例聚合。对照无插桩总时间 | 首先复现第 2 节图规模与依赖数。计时开关若改变输出或观察模式，先修测量 |
| A 空间查询 | [spatialIndex.js](../../src/layout/spatialIndex.js)、[routeSegmentIndex.js](../../src/layout/routeSegmentIndex.js) | 从标签使用的只读线段集开始。横线桶加 X 区间剪枝，竖线桶加 Y 区间剪枝。可另测只问是否存在冲突的精确短路 | BUF 水平链与转置纵链、`sop_004`、`eq_011`。比较访问数、查询时间、构建时间和内存。若仅命中数减少或长线复制导致内存回退，不扩展至动态索引 |
| B 展开图 | [validate_proper.js](../../src/layout/anchor_layered/validate_proper.js)、[p3_ordering.js](../../src/layout/anchor_layered/p3_ordering.js)、[bk_alignment.js](../../src/layout/anchor_layered/bk_alignment.js) | 测量节点、端口、分段边索引的重建数。让同一不可变拓扑复用只读索引，变化的层序、坐标、归属仍逐次检查。共享虚点可一次建立成员查询 | `dp_003/018/019/020`。降低索引重建次数、验证自耗时和峰值分配。用破坏链、端口、层序和归属的输入确认相同失败位置 |
| C 密集边界 | [routing_segments.js](../../src/layout/anchor_layered/routing_segments.js)、[routing_dependencies.js](../../src/layout/anchor_layered/routing_dependencies.js)、[routing_cycles.js](../../src/layout/anchor_layered/routing_cycles.js)、[routing_slots.js](../../src/layout/anchor_layered/routing_slots.js) | 在现有 ordinal、序列化排序名次及堆内 rank 上继续压缩。先测键字节和比较次数，再试分边界的紧凑邻接数组与整数引用 | `sop_004/014/015`、`dp_020`。对照候选对、依赖多重集及顺序、反馈弧、槽位、峰值 RSS。若仍需双份完整依赖图，重新评估 |
| D 摘要及临时对象 | [index.js](../../src/layout/anchor_layered/index.js)、[结构排序键](../../src/layout/anchor_layered/structural_ordering_key.js)、[protocol.js](../../src/layout/anchor_layered/protocol.js) | 分别计完整、排序、profile 的字节和时间。多分量先验证能否省去无人消费的整图排序键。对相同不可变记录做结构共享 | 单分量、`sop_015`、大量孤立节点、长转义名。若摘要、相位快照或异步隔离有差异，立即撤回 |
| E 分层与扫层 | [network_simplex.js](../../src/layout/anchor_layered/network_simplex.js)、[crossing_counter.js](../../src/layout/anchor_layered/crossing_counter.js) | 分开计紧树、进入边搜索、割值重建、平衡及每次扫层。先试缩小剥离后的工作数组、复用扫层临时区。增量割值维护另做差分原型 | `sop_015`、`eq_011`、`dp_020`、分数权重、零位移和多分量。逐步核对换基序列与秩。若只省 DFS、全扫边仍主导，停止扩大改动 |
| 后续研究 | 紧凑或隐式长边、依赖稀疏化 | 先在独立实验中保持逻辑链和可验证的完整参考输出。记录表示规模、恢复代价与视觉质量 | 任何改变候选空间、布局顺序、物理共享或最终几何的方案转到独立算法评审，不混入等价修复 |

### 第一轮如何判断值得继续

1. **先看能解释成本的计数。** A 以同桶、等长、互不相交的 n 与 2n 段进行检查，分别覆盖水平和垂直。现状记录访问量约增至 4 倍，目标是消除无命中时的平方扫描。可将翻倍后访问量低于 3 倍作为实验筛选线，同时统计索引节点访问和建表开销，防止把扫描转移到另一处。
2. **再做同机成对计时。** 建议固定 Node、代码输入、运行参数、负载范围和并发度。在代表用例上预热后交错运行基线和候选，至少 5 对，记录逐对差、各自中位数、最慢样本、进程峰值 RSS、堆使用量和 GC。无改动重复测量给出噪声范围。单例低于噪声的改善标为未证实，不能由一次最快值签收。
3. **最后看整体收益。** 比较目标阶段、主区间和完整入口，报告 47 例总时间、中位数、P95、最大值及变慢案例。时间优化应在目标样本上稳定超过噪声，内存优化应降低峰值且无可重复的时间回退。若收益只在合成图出现，保留其适用范围。若真实性能回退、硬规则失败或差分不一致，撤回当前改动，保留反例和原始记录。

## 5. 修复边界

等价优化遵循[相位契约](../design/elk-native-phase-contracts.md)、[产品 profile](../design/elk_anchor_package.md) 和[架构边界](../ARCHITECTURE.md)。以下为代码评审清单。

| 边界 | 可以调整 | 必须保留 |
| --- | --- | --- |
| 输入与快照 | 私有临时数组、同一操作中已知不可变数据的索引、确定性整数映射 | 不改 Netlist IR、调用方图和自动布局结果。完整、结构、profile 摘要各自一致。不能只凭外层冻结或相同 ID 复用旧索引。观察者修改原输入不得影响后续分量 |
| P1–P4 | 等价的查找、存储、排序预计算和缓冲复用 | 原始端口角色、边反转及恢复、最小层距、首负割与最小松弛决胜、浮点累加顺序、层内固定端口、位序、随机种子、完整扫层、分组候选、四向 BK 和自环边距。保留相位不可变性及首次错误 |
| P5 | 内部整数索引、压缩记录、精确候选过滤 | 同物理网、同节点、同侧、同局部坐标时才共享锚点。保留逻辑端点独立身份、原 ID 方向次序、JSON 转义后的输出次序、平行弧、零权边、临界拆分、反馈及槽位决策。不能按规模截断依赖 |
| 空间索引和标签 | 缩小候选集、复用已证明有效的只读结构 | 仍由精确几何谓词裁决。保留正负坐标、边界相切、短段方向、padding、超长跨桶、重复记录、稳定访问顺序、同网排除、owner 替换与移除、重建失效及标签优先级。不得用隐藏标签换速度 |
| 校验和物理树 | 同一坐标系和相同内容下共享索引，等价重用归属列表 | 保留正交、引脚接入、端点本体、节点避障、异网重叠与间距、边界、物理树连通性和逻辑边归属。保留诊断顺序、上限和上下文。不得删除任何一层校验 |
| 工作区与运行时 | 已有共享入口内的优化和离线工具侧观测 | 默认 AnchorLayered，失败仅可尝试一次 ELK，显式 ELK 失败和取消直接停止。Single/Compare 行为一致，保留旧档覆盖、Debug 门禁、取消、旧任务隔离及离线原生 ES 模块。高频手势不触发全图重算 |

**两层几何校验覆盖不同产物。** [validateRoutes](../../src/layout/anchor_layered/validate_routes.js) 在原生端口锚点上拒绝首个硬错误，多分量还要检查打包前后的几何。[finalizeLayoutGraph](../../src/layout/layoutValidator.js) 检查端口重投影和边界转换之后的逻辑边、节点及物理树，汇总产品诊断。前者的通过标记不能证明后者的新增几何有效。

**改变语义时分开立项。** 提前合并虚点、删除依赖、改变换基或分组规则、减少候选、改变评分或容差均需要独立的质量对照及适用的契约版本评审。不得通过关闭 Hub、切换视图、折叠图、修改样例、引入名称或坐标特判、提高超时或恢复旧引擎掩盖问题。多 bit 图处理、自动 Join 策略、前端渲染、Worker 调度及后端移植均不在本轮实施范围。

## 6. 验证、诊断与复现

### 6.1 对照与回归

**每个工作包先做差分。** 在同一输入和策略下按稳定 ID 关联记录，独立检查有语义的数组次序。逐项比较节点与端口、逻辑边及折点、物理线树与归属、标签位置及可见性、边界、诊断和三个摘要。对四向候选、排序和依赖变更，用小图的 `onPhase` 查首个分歧。另行核对关闭观察时的最终输出，对调节点、边和语句顺序复验。差异需要记录首个具体对象，不能只比较违规数或截图。

下表为 [tests/unit/](../../tests/unit/) 内的聚焦测试起点。实现时在相应边界补齐新增行为和反例。

| 工作 | 已有测试文件（省略 `.test.js`） | 应补的反例 |
| --- | --- | --- |
| A 空间查询、标签和两层校验 | `spatial-index`、`spatial_index_precision`、`foreign_net_spatial_index`、`route_segment_scale`、`wire-label-placement`、`foreign_net_validator`、`wire-routes` | 同桶零命中、竖向镜像、超长线、动态 owner 失效、投影后才出现的违规 |
| B 展开图与对齐 | `anchor_layered_proper`、`anchor_layered_p3`、`anchor_layered_p4`、`anchor_layered_bk_threshold`、`dff_bit_order_layout` | 共享 lineage、重复端口、浅冻结后修改、同图改变层序 |
| C 边界路由 | `anchor_layered_p5_dependency_identity`、`anchor_layered_p5_reference`、`anchor_layered_p5_slots`、`anchor_layered_physical_anchor`、`anchor_layered_p5` | 转义及长公共前缀 ID、同名异网、临界拆环、零权平行弧、候选无依赖 |
| D 摘要与隔离 | `anchor_layered_input_digest`、`elk_quality_structural_group_key`、`anchor_layered_package`、`anchor_layered_zero_score` | 相同拓扑改显示名、多分量异步修改输入、摘要指纹不一致 |
| E 分层与排序 | `anchor_layered_p2_identity`、`anchor_layered_large_ranks`、`anchor_layered_crossing_cache`、`anchor_layered_focused_self_loops` | 剥离后稀疏编号、零位移、刚好在预算处最优、有提示与无提示分量混合 |
| 共享路径 | `positioned-routing`、`positioned_wire_label_invalidation`、`legacy_join_placement`、`workspace_compute_worker`、`process-log` | 旧覆盖恢复、局部失败回滚、取消及后到的旧任务异常 |

**异常与取消随改动一起验收。** 依[日志规范第 7 节](../SKILLS_AND_RULES.md#7-错误日志开发与验收要求)，在所属用例边界用 Process Log 记录一次原始 `details.error`。布局失败核对 `layout.provider`、`layout.provider-failed`、实际 provider、文档和任务、视图侧别、阶段、堆栈及 cause。预算耗尽保留 `ranking-iteration-limit` 警告，空结果、主动取消和已取代任务不报错。注入坏几何、Worker 异常及日志写入失败，验证降级或保留旧画布、去重、脱敏和 JSONL 导出。不得在候选或指针循环逐项记日志。

**后续实现的门禁**依 [AGENTS.md](../../AGENTS.md) 与[标准发布验收](../release_acceptance.md)执行。

```sh
node --test tests/unit/layout-determinism.test.js tests/unit/layout-fixtures.test.js
npm test
npm run test:architecture
npm run test:docs
npm run benchmark
npm run test:mapped-cases
```

严格 mapped 47/47 之后必须有 47 个设计 × proc/coarse/mapped × Bus/Bits 的 282/282。保留完整图、默认 provider、每项 45,000 ms、零硬违规和无回退检查，manifest 缺失或不匹配即失败。Bits 仍属于兼容性门禁。正式发布另按同一提交执行 `npm run test:release`，保留每组 30 分钟限制。涉及 Windows 发布输入时按仓库规则运行 `npm run release:windows` 并核对离线资源及 ELK 许可证。本次仅记录诊断和计划，未进行发布验收。

### 6.2 如何复查本次证据

- 项目内可直接运行 `npm run benchmark` 复查长链，运行 `node tools/test-one-mapped-case.mjs tests/fixtures/mapped/sop/sop_004_mapped.v --hard` 复查单例规模和完整入口。内置基准目前未提供这套逐函数耗时，`benchmark:mapped` 还含工作区、移动和 Focused 缓存，计时范围不同。
- 诊断脚本和数据保存在 `mfs-remote:/home/wzh/my_code/netlistGraphBuilder/profile_dfdbd174_0F5Nd0zF/dc_runs/`，未加入运行时或随文提交。两轮计时为 `probe.mjs` 与 `slice0.jsonl` 至 `slice2.jsonl`，长链为 `benchmark.log` 和 `chain.jsonl`，独立 CPU 自耗时采样为 `cpu.mjs` 与 `cpu.jsonl`。原始图和产品图对照为 `compare_projection.mjs` 与同名 JSONL，兼容入口对照用 `compare_legacy.mjs` 的 `legacy` 记录。
- 在上述隔离副本根目录可用下列命令复算已保存数据。脚本只读三组原始记录，`total`、`time` 单位均为毫秒。P5 子函数已计入 `routeEdges`，不能再次求和。重建计时脚本时避免使用进度事件相减，[进度通知](../../src/layout/anchor_layered/progress.js)按阶段节流，且首个 P0 通知晚于规范化。

```sh
python3 - <<'PY'
import json, statistics
from collections import defaultdict
from pathlib import Path

samples = defaultdict(list)
for i in range(3):
    for line in Path(f"dc_runs/slice{i}.jsonl").read_text(encoding="utf-8").splitlines():
        row = json.loads(line)
        assert row["provider"] == "native-layered" and row["mode"] == "bus"
        assert row["status"] == "routed" and row["bad"] == 0
        samples[row["name"]].append(row)
assert len(samples) == 47
assert all(sorted(r["trial"] for r in rows) == [1, 2] for rows in samples.values())
main = {name: statistics.mean(r["total"] - r["time"]["placeNetlistBusJoins"] for r in rows)
        for name, rows in samples.items()}
total = sum(main.values())
print("sum_s", total / 1000, "median_s", statistics.median(main.values()) / 1000)
for phase in ("assignLayers", "orderAnchorLayers", "placeNodes", "routeEdges"):
    elapsed = sum(statistics.mean(r["time"][phase] for r in rows) for rows in samples.values())
    print(phase, round(elapsed / total * 100, 2))
PY
```
