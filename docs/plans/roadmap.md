# AIG 专用曲线布局研究路线

**2026-11-29 冻结决定：用户要求提交保存，后续有需要再恢复。当前研究停止推进，源码、视觉验收、性能限制及恢复入口见[冻结记录](aig_fast_layout_freeze.md)。以下路线和待办保留为历史，不自动继续实施。**

2026-11-29。最终目标：视觉与布局质量达到 Graphviz dot 水平，允许坐标和路径不同，同时提高性能。**以Graphviz dot源码为AIG主要实现对照，ELK/Netlist路线不作为AIG默认技术路线。** 用户已初步验收 E3 dot-box 视觉效果，授权转入性能优化。冻结 `full_quality_dot_box_v1` 的 42 项完整几何作为本阶段保真基线；历史交叉回归和曲率差距保留，不重开视觉算法调参。未切产品默认，当前以[E3报告](../experiments/aig_fast_layout_e3.md)为准；[E2](../experiments/aig_fast_layout_e2.md)保留历史结果。

| 阶段 | 目标 | 入口条件 | 当前状态 |
| --- | --- | --- | --- |
| AIG-B0 | 固定问题、策略、语料与环境 | 用户目标明确 | completed |
| AIG-B1 | 采集 Graphviz 几何、SVG、图册及分阶段性能 | 版本/输入可追溯 | completed（42尝试，39完成，3超时保留） |
| AIG-B2 | 研究 Graphviz/ELK 源码与算法参考 | 固定版本且基线口径明确 | completed（源码审计范围见调研） |
| AIG-B3 | 基线复跑、负对照、图像复核、文档收尾 | 工具完成 | completed（证据见基线报告） |
| AIG-E1 | 专用后端受控原型与消融 | B0–B3 完成；质量与性能门槛明确 | completed（研究迭代完成，D9仍未通过视觉/全质量，不晋级） |
| E2-COORD | Graphviz辅助坐标、真正NS与长边对齐 | E1失败证据和同WASM phase3 oracle可用 | implemented（可行紧树、增量cut/DFS、LR平衡；adder原预算内完成求解） |
| E2-ORDER | 固定源码的分量初序、median局部交换及停止规则 | proper身份与相位oracle可核对 | implemented（`dot-source`；adder 257层/1786 proper的rank/order逐项同dot） |
| E2-SPLINE | 候选通道折线的整体拟合与完整几何证明 | 坐标/排序明确，安全回退路由存在 | adder Logic passed（首尾/细节已复核；不是逐坐标/逐路径一致） |
| E2-VALIDATE | 其它BLIF、Standard、完整质量及隔离配对性能 | 冻结最终策略与完整失败分母 | completed（42输出、37完整评价；4项交叉退化、5项评价不完整，未全局晋级；adder配对398.90/820.72ms） |
| E3-CORRIDOR | 端点扇出及层间连续通道，抑制样条新增交叉 | E2保存的chain二边反例与14项交叉增加 | implemented subset（dot-box视觉已初步验收；未移植上游全部box调整/slack回收，历史差距保留） |
| E3-QUALITY | Standard及其它EPFL充分求解、完整几何/视觉验收 | 原50M配置与失败不覆盖，质量配置显式单列 | 用户初步验收dot-box；42项完整hard0，历史交叉/曲率指标保留 |
| E3-PERF | 保持已验收几何的隔离配对性能 | 冻结full_quality_dot_box_v1及全部选项/哈希 | P1 completed：Standard adder63.56→32.07s，42项几何/统计相同；生产dot独立对照33.63/65.02s，计时边界不同；端到端/集成后续 |
| P2-API | 全部EPFL与dot统一model→geometry计时 | 冻结P1源码/视觉，真实测量获取成本纳入 | completed：18项/108样本全部几何统计相同；2项中位较快、16项较慢。Standard adder35.509/64.935s；当前混合依赖与测量量化限制见[P2报告](../experiments/aig_fast_layout_p2.md) |

候选阶段必须以相同生产 Graphviz 配置对照。不得将缓存命中、减少输入规模或放弃样条/反相语义计作布局加速。依据见 [固定源码研究](../research/open-source-landscape.md)、[方法研究](../research/literature-review.md)、[语料范围](../research/dataset-survey.md)。

## E1历史与E2实现证据

| 实验 | 可证伪假设 / 证据 | 实现与成本 | 对照、验收和停止条件 |
| --- | --- | --- | --- |
| AIG-E1 | 深链/重汇聚成本与跨层展开规模有关 | 已证实原型adder Logic：latest-feasible使dummy63885→381；这是当前原型证据，不是Graphviz内部profiling结论 | 保留input-only消融；其他图逐例验证，不能假定latest-feasible等于NS |
| E1排序子集 | 有界median/transpose可减少交叉，但交叉达标不保证曲线观感 | 旧`dot`策略adder639交叉对dot643是历史结果；首尾外绕仍失败。先前ELK/BK优先安排撤回 | 保留旧`dot`、`prototype`和transpose消融，不以E2结果改写历史 |
| E2源码排序与坐标 | 精确初序/局部交换和坐标目标能自然恢复长边组织 | `dot-source`复现class2邻接、decompose DFS、每分量三pass；Logic实际mclimit=.25→6/2、Standard→24/8。`dot-ns`实现辅助约束、真正NS和LR平衡 | adder proper的rank/order与dot逐项相同；oracle不作算法输入。其它图的rank、合并虚拟图、预算截断仍独立验证 |
| E2整体样条 | 在候选自己的通道折线上整体拟合，避免逐层控制点反复S弯 | 已按Graphviz `route.c`改编弦长拟合、柄缩放及误差分割；独立完整portal、凸包/形状、source-ray、箭头证明，未证即回退 | adder整体及端部已复核；统一评价交叉642/643、非直边5/8、转向事件0/1，hard0。不把同类观感表述为精确几何一致 |

E1的同生产WASM phase oracle、整层平移、D6–D8直线/单弧消融和D9通道短路径均保留。D9累计转角下降44.3%，但adder非直边仍254对dot8，不能把该阶段判为视觉通过。E2随后完成原计划中的`position.c`辅助图与虚拟边权重、NS求解、源码排序和整条样条拟合，已不再是“下一步待实现”。v2 native oracle还修正了postprocess后真实/虚拟节点混框的问题，观察proper记录与重建aux目标分别标识。

最终adder Logic的257层、1786 proper节点rank/order完全相同，proper交叉双方642；最终曲线评价的642/643则是另一指标。整体、首尾与细节复核支持本例的视觉与布局质量可比，允许坐标和曲线路径不同。最终`npm test`为1859通过、1跳过、0失败。接下来依据E2完整矩阵逐例处理其它BLIF和Standard的退化、预算截断及评价不完整，不能把42项几何完成数当作42项等质通过。已冻结EPFL其余案例用于未参与本轮adder调参的验证，但未新增完全独立的盲测语料；ELK研究只保留为背景。

## 候选后端的晋级门槛

1. 生产接口与离线资源契约不变，源AIG不变；新provider在独立实验入口接入，不向公共层添加AIG类型分支，不修改Simple。
2. 同版本Graphviz参考集完整；新增EPFL（含128位adder）与独立留出集均进入成功/超时分母。Whole与Focused分开，标准与Logic View分开。
3. 严重视觉/语义缺陷为零。交叉、避障、文本、尺寸比例与曲线可追踪性逐例对照；不把几何哈希相等要求施加于新后端，也不把单一面积改善当作等质证明。
4. 原型阶段把同质量下warm engine API时间中位数下降30%作为研究目标（不是当前实测或用户承诺）；正式晋级需更多重复、隔离进程内存、真实浏览器首帧与交互验证，报告每例与汇总，不能仅用几何均值隐藏回归。
5. 只有同输入同质量的证据支持才推进产品集成。Graphviz完整图超时样例可报告“新增可完成能力”，不能给超时赋精确20秒后计算虚构加速倍数。

第一轮B0–B3仅建立基线；E2当时只完成adder Logic的视觉与质量复核。当前用户已初步验收E3 dot-box，P1以42项逐点几何保真推进性能，见[P1报告](../experiments/aig_fast_layout_p1.md)。独立字体测量、生产接入与浏览器验收仍未完成。速度数字必须来自最终策略的同轮隔离配对结果，注明候选从measured input开始、字体/形状测量不计入；不能称端到端等质加速，也不能沿用早期视觉未通过配置的速度代替最终测量。

原样Graphviz证据见[基线报告](../experiments/baseline.md)；早期实现、消融和失败矩阵保留在[E1实验报告](../experiments/aig_fast_layout_e1.md)，当前实现、最终图像、验证与性能见[E2实验报告](../experiments/aig_fast_layout_e2.md)。历史基线的128位adder Logic View为828.60ms warm中位数，Standard初次布局20秒超时；两项一起保留，但不把历史单项时间当作E2同轮配对结果或两模式统一基线。
