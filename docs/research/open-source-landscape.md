# AIG 布局开源实现调研

访问日期：2026-11-29。范围与验收见 [问题定义](../problem/aig_layout_baseline.md)。用户确认视觉与布局质量一致即可，允许不同坐标和曲线路径。以下总结固定源码与E2实现；完整实验和性能口径以[E2报告](../experiments/aig_fast_layout_e2.md)为准。

**本轮方向已按用户纠正：AIG以Graphviz dot源码及效果为主要对照。** 下文ELK/AnchorLayered比较保留为调研历史，不代表下一步实施路线；不能假定Netlist的端口/正交/BK路线适配AIG。新原型的相位实现深度与差距须逐项声明。

## Graphviz完整源码核查与E2实现

官方 [16.1.0源码包](https://graphviz.org/download/source/) 已下载至 `/home/wzh/open_source/graphviz-16.1.0-aig-research/graphviz-16.1.0`，包SHA256 `0f661718f3e5268dc3bad0fb53ab646605d26db70f4080799aff1dc2f61783c3` 与官方checksum相同。[固定commit](https://gitlab.com/graphviz/graphviz/-/tree/e41c710710be080ad37af1b51c6e2f8beffa9ee5) 对应tag16.1.0，许可EPL-2.0。先前“部分源码不可取得”是B阶段历史；本轮已从官方release补齐，不依赖返回403的raw网页。

| 相位与固定源码位置 | 已核对的dot行为 | 研究原型当前边界 |
| --- | --- | --- |
| `dotgen/rank.c` rank1:453、dot1_rank:509；`common/ns.c` | rank约束/分量处理后network simplex；nslimit1限制pivot | 最长路与latest-feasible启发式，非NS复现。adder逐节点层分配相同不代表全部图相同 |
| `dotgen/class2.c`、`decomp.c`；`mincross.c` build_ranks、reorder、mincross_step、transpose | 按建图顺序组织proper邻接、分量DFS、双BFS初序；相等median重复局部交换、三pass与下降停止；虚拟边可合并、penalty累加 | 显式`dot-source`已复现无cluster/flat/port的源码行为，并受固定工作预算约束；Logic的mclimit=.25对应MaxIter=6/MinQuit=2，Standard为24/8。保留旧`dot`和`prototype`消融，未移植合并虚拟图 |
| `dotgen/position.c` dot_position:127、make_LR_constraints:219、make_edge_pairs:327、set_xcoords:571 | 相邻节点间距约束和每边SLACKNODE构造辅助图，network simplex求x；不是BK | E2已实现无cluster/port/flat子集的辅助图、真正NS和LR平衡；保留旧isotonic消融，模型/最优性/样式证据见E2报告 |
| `dotgen/dotsplines.c` make_regular_edge:1707、rank_box:2016、maximal_bbox:2175 | 基于层与相邻节点构造连续可用box通道 | 使用候选proper通道、portal约束直线及funnel折线，未完整移植dot的box/polygon构造；逐层dummy点不再直接决定最终曲线控制点 |
| `common/routespl.c` routesplines_:294；`pathplan/shortest.c`；`pathplan/route.c` | box转polygon，三角剖分/funnel短路径，再受barrier约束拟合与端点裁切 | `core_dot_spline.mjs`已按固定`route.c`改编弦长参数、最小二乘柄、4→0柄缩放、最大误差分割与共享切线，对候选自己的整条折线拟合；`core_dot_spline_routing.mjs`独立证明完整曲线/portal/形状/source-ray与箭头，末段精确拆分后重定向箭头。未移植通用polygon triangulator或完整中心曲线裁切，未证候选保留已验证路由 |
| `dotgen/dotinit.c` attach_phase_attrs:279、phase分支:296 | phase=1/2/3分别可在rank/mincross/position停止，真实节点暴露rank/order；早期pos不是完成的几何 | 同vendored WASM相位oracle已实现；v2 native包装在postprocess前捕获完整proper图，避免v1真实/虚拟节点混框；仅用于研究审计 |

E2已实现源码排序、辅助坐标约束、真正的network simplex及整条样条拟合，文件头保留固定来源与许可说明。NS包含可行紧树、负cut换树、增量cut/DFS维护和LR平衡，不能用旧median/isotonic实现描述当前坐标策略；也不能将这些子集表述为完整dot移植。native包装不改第三方源码，观察到的proper图与重建aux目标分别标识，oracle位置和顺序均不作为候选输入。

最终adder Logic配置的整体、首尾和曲线细节已按dot视觉基线复核，达到本例的可比视觉与布局质量。独立身份审计确认257层、1,786个proper节点（1,405真实+381虚拟）的rank/order逐项同dot；这不是坐标或路径相等声明。统一曲线评价中，候选/dot交叉为642/643，非直线边5/8，近似折线转向符号变化事件0/1；候选节点/箭头穿越、节点重叠及边共线歧义为0。源码proper交叉双方为642，不能与最终曲线交叉混为同一指标。最终`npm test`为1859通过、1跳过、0失败。证据、图像、固定版本和消融见[E2报告](../experiments/aig_fast_layout_e2.md)。

`full_dot_spline`已完成42项几何输出，但完成数不代表42项等质通过。其它BLIF、Standard模式、搜索截断及参考/评价不完整案例仍须逐例保留结论；E1的失败不能被本例通过覆盖。候选从冻结measured形状/标签开始，独立字体测量、生产provider接入和浏览器验收仍未完成；最终策略的性能只能采用E2同轮隔离配对结果，不沿用早期视觉未通过配置的速度作为等质收益。

## 版本与复现身份

| 对象 | 本轮固定身份 | 核查结果与角色 |
| --- | --- | --- |
| 生产 Graphviz | `@viz-js/viz 3.31.0`，内嵌 Graphviz `16.1.0` / Expat `2.8.5` | `vendor/graphviz/manifest.json` 与 `viz.js` SHA-256 一致：`b9840ae5b70681356c207510db8820ac3f883607740616455d9c7c47d67ea646`；它是实验 oracle，不用系统 dot 的版本替代 |
| ELK Layered 源码 | `28e5173243cab0cf4e2c9816c803bc0d5c47ab24` | 与本项目既有相位研究固定版本相同；GitHub connector 已按该 SHA 读取分层、排序、BK、样条路由与后处理源码 |
| 远端 ELK 源码副本 | `/home/wzh/open_source/elk-research-28e5173/` | 只读检查；目录不是 Git checkout，不将目录名当成独立完整性证明。已有归档 `/home/wzh/open_source/elk-28e5173.tar.gz` SHA-256 为 `f432e8f53006e96f178da9470ced34f551bbb278ffce52ea094a3fe54cb3420c`；关键源码另用固定 SHA 官方链接交叉核对 |
| 本项目 AnchorLayered | 工作树，HEAD `3e4995310474052c828a8e5345c31a0d600b0051` | 包含其他任务未提交修改；这里只读，不将 HEAD 视为当前文件内容的完整身份，不借 AIG 研究修改 Netlist/Simple |

ELK 论文介绍页面与实际研究 SHA 分开固定，不能把 2025-08-21 博文中的所有最新选项都当成该 SHA 已实现的行为。官方 [ELK Layered 概览](https://eclipse.dev/elk/blog/posts/2025/25-08-21-layered.html) 用破环、分层、排序、坐标分配、布线五阶段解释算法；阶段间还有处理器。Graphviz [dot 文档](https://graphviz.org/docs/layouts/dot/) 则定义有向分层绘图，并将减少交叉和边长作为布局目标。

## Graphviz：视觉标准与算法对照

现有生产路径为 AIG → 稳定 DOT → Graphviz JSON → `curve-geometry.v1` → AIG Scene。`AIG_DISPLAY_VERSION=8`，字体 Arial 12，BT、椭圆 AND、三角 PI/PO、虚线反相、样条和箭头均保留。Standard 固定逻辑深度分组，Logic View 允许输入输出就近分层。两者均采用 `nslimit=nslimit1=2`，Logic View 另有 `mclimit=0.25`。这些已存在的成本/质量策略是本轮基线的一部分，不以放开上限的慢配置充当对手。

核查入口：[生产投影](../../src/domains/aig/aig_projection.js)、[Logic View 投影](../../src/domains/aig/abc_projection.js)、[vendor 元数据](../../vendor/graphviz/README.md)。Graphviz 官方说明 [nslimit](https://graphviz.org/docs/attrs/nslimit/) 控制坐标求解的 simplex 迭代预算，[mclimit](https://graphviz.org/docs/attrs/mclimit/) 缩放交叉减少的退出和迭代参数；它们不是任意输入的完成时间保证。

固定 `16.1.0` 的 [dotinit.c](https://gitlab.com/graphviz/graphviz/-/raw/16.1.0/lib/dotgen/dotinit.c) 已核对 `dotLayout`：依次调用 `dot_rank`、`dot_mincross`、`dot_position`、`dot_splines`。这给后续性能分析提供明确相位边界。B阶段先读到 [mincross.c](https://gitlab.com/graphviz/graphviz/-/raw/16.1.0/lib/dotgen/mincross.c) 和 [position.c](https://gitlab.com/graphviz/graphviz/-/raw/16.1.0/lib/dotgen/position.c)，其余网页抓取曾失败；E1已用官方完整源码包补齐rank、dotsplines、routespl与pathplan核查，具体范围见顶部表格。算法背景另见 [Graphviz 原论文](https://graphviz.org/documentation/TSE93.pdf)。

## ELK 固定源码 → 本项目映射

表中 ELK 路径均相对 `plugins/org.eclipse.elk.alg.layered/src/org/eclipse/elk/alg/layered/`；本地路径相对 `src/layout/anchor_layered/`。只列已核对文件或现有项目明确记录的参考关系，不表示可无修改地相互替换。

| 阶段 | ELK 类/文件 | 本项目现有实现 | AIG 借鉴点与限制 |
| --- | --- | --- | --- |
| 输入/方向 | `ElkLayered.java`、P1 破环 | `ir.js`、`p1_orientation.js` | 当前组合 AIG 为 DAG，可校验后使用拓扑方向；不能跳过非法环诊断，也不能沿原数组顺序决胜 |
| 分层 | [NetworkSimplexLayerer.java](https://github.com/eclipse-elk/elk/blob/28e5173243cab0cf4e2c9816c803bc0d5c47ab24/plugins/org.eclipse.elk.alg.layered/src/org/eclipse/elk/alg/layered/p2layers/NetworkSimplexLayerer.java) | `p2_layering.js`、`network_simplex.js` | 借鉴可行秩、紧树和有界迭代；Standard 的显示层级与 Logic View 的自由分层必须各自实现，不能统一用最长路径替换后称为视觉一致 |
| 长边 | `intermediate/LongEdgeSplitter.java` | `proper_graph.js` | 当前本地循环对每个跨越的中间层创建 dummy；深长边可能扩大中间图。记录 `sum(span-1)`、dummy/segment 数后再决定稀疏表示实验 |
| 层内排序 | [LayerSweepCrossingMinimizer.java](https://github.com/eclipse-elk/elk/blob/28e5173243cab0cf4e2c9816c803bc0d5c47ab24/plugins/org.eclipse.elk.alg.layered/src/org/eclipse/elk/alg/layered/p3order/LayerSweepCrossingMinimizer.java)、`BarycenterHeuristic`、`ForsterConstraintResolver` | `p3_ordering.js`、`order_constraints.js`、`port_ranks.js` | 借鉴双向扫层、排序约束和保留最佳候选；新增 AIG 版本必须稳定决胜、明确工作预算，不能依赖未限定次数的改善循环作为实时保证 |
| 交叉计数 | P3 交叉计数器 | `crossing_counter.js` | 本地 Fenwick 与共享端口分组可作为设计参考；其计数针对 Proper 图/端口关系，不是最终样条几何交叉数，不能拿它替代视觉验收 |
| 坐标 | [BKNodePlacer.java](https://github.com/eclipse-elk/elk/blob/28e5173243cab0cf4e2c9816c803bc0d5c47ab24/plugins/org.eclipse.elk.alg.layered/src/org/eclipse/elk/alg/layered/p4nodes/bk/BKNodePlacer.java) | `p4_placement.js`、`bk_alignment.js`、`bk_compaction.js` | 四方向对齐/压紧与平衡候选，适合固定层内序的独立实验；本地实现依赖 W/E 端口、anchor、margin 和正交约束，不能仅转轴就假定 AIG 椭圆裁剪与样条已正确 |
| 曲线路由 | [SplineEdgeRouter.java](https://github.com/eclipse-elk/elk/blob/28e5173243cab0cf4e2c9816c803bc0d5c47ab24/plugins/org.eclipse.elk.alg.layered/src/org/eclipse/elk/alg/layered/p5edges/splines/SplineEdgeRouter.java) | 现有 `p5_routing.js` 是正交实现，无同等曲线阶段 | 先构造相邻层 spline segments、分配 slot、确定层间距；参考通道与控制点生成职责分离，不能使用现有正交输出替代 Graphviz 样条 |
| 样条恢复 | [FinalSplineBendpointsCalculator.java](https://github.com/eclipse-elk/elk/blob/28e5173243cab0cf4e2c9816c803bc0d5c47ab24/plugins/org.eclipse.elk.alg.layered/src/org/eclipse/elk/alg/layered/intermediate/FinalSplineBendpointsCalculator.java)、`NubSpline.java` | AIG 消费 `graphviz_geometry.js` | 后处理将路由段转换为 Bézier 控制点；新实现还需节点形状裁剪、箭头、平行输入槽与反相可区分性，最后输出已有曲线契约 |

## 直接移植的两个重要限制

**事实：ELK 的样条模式也有明显的质量取舍。** 固定版本 [SplineRoutingMode.java](https://github.com/eclipse-elk/elk/blob/28e5173243cab0cf4e2c9816c803bc0d5c47ab24/plugins/org.eclipse.elk.alg.layered/src/org/eclipse/elk/alg/layered/options/SplineRoutingMode.java) 明确区分 `CONSERVATIVE`（规避节点但曲线观感偏正交）、`CONSERVATIVE_SOFT`（更柔和的端部，有局部重叠风险）、`SLOPPY`（更少控制点，有更高穿节点风险）。因此开启 `SPLINES` 仅说明输出类别，不证明符合 dot 的视觉基线。

**事实：样条通道依赖建立包含相邻层段的成对循环。** 固定 `SplineEdgeRouter` 的约第 331–339 行逐对调用 `createDependency`，后者再判断区间是否相交。将该循环原样搬入新后端不符合本项目避免全量两两扫描的目标。**设计推断：** 可用区间/空间索引筛选候选，再用相同几何谓词裁决；退化重叠的工作量与失败策略仍须测量，索引不自动产生线性上界。

## B阶段历史取舍（已由顶部Graphviz路线修订）

- 首要参考是 Graphviz 的最终结果和分阶段决策；ELK 是排序、BK 与路由组织方式的代码参考，不预设整套替换会更快。
- 现有 AnchorLayered 适合复用稳定身份、邻接/计数组织、不可变边界、诊断和相位测试经验；是否直接复用算法模块，需先剥离与 Netlist 固定端口/正交几何绑定的条件。共享修改不得改变 Simple 输出。
- mockturtle 的 [可视化文档](https://mockturtle.readthedocs.io/en/latest/debugging.html) 是 DOT 输出后交给 Graphviz；它不是独立的布局质量/速度竞争基线。
- **待验证假设 H1：** 长跨层边造成中间图放大，是深重汇聚案例的主要耗时因素之一。需相位分析与 dummy 统计，不能从总耗时直接推定。
- **待验证假设 H2：** 有界扫层 + BK 在允许坐标不同的口径下，可接近 dot 的组织质量；仍需对交叉、面积、曲线追踪性和标签做完整对照。
- **待验证假设 H3：** 专用样条通道、形状裁剪和空间筛选可避免通用路径成本；这是风险最高、不能省略几何验证的阶段。

B阶段当时未复制上游代码；E2的`core_dot_spline.mjs`已明确标识为Graphviz `route.c`的源码改编，保留AT&T版权、固定commit、EPL-2.0说明及vendored许可证引用，不能继续笼统声称“本轮没有上游改编代码”。未增加产品运行依赖。许可事实：Viz.js 的 [固定发布源码](https://github.com/mdaines/viz-js/tree/release-viz-3.31.0) 为 MIT；Graphviz 本地通知为 EPL-2.0；ELK 固定 SHA 的 [NOTICE.md](https://github.com/eclipse-elk/elk/blob/28e5173243cab0cf4e2c9816c803bc0d5c47ab24/NOTICE.md) 声明 EPL-2.0。来源、修改和相应通知须随实现保留。

B阶段调查完成边界：当时已核对生产分发哈希、固定 ELK 关键相位/样条实现、当前 AnchorLayered 对应代码与 Graphviz 部分固定源码；E1补齐的Graphviz完整源码范围见顶部，旧BK假设不再作为实施优先项。未运行 ELK AIG 性能实验，未把旧小图实验当作性能排名。[E1实验报告](../experiments/aig_fast_layout_e1.md)保留早期质量/耗时与D6–D9失败；当前源码排序、NS和整体样条的结果与未解决范围见[E2实验报告](../experiments/aig_fast_layout_e2.md)。
