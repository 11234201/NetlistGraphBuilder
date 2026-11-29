# E3：源码分层、完整通道及端点裁切

日期：2026-11-29。状态：**用户已初步验收本轮 dot-box 视觉效果，授权转入性能优化。**

冻结性能阶段的视觉基线为 `full_quality_dot_box_v1`，源码 SHA `1e686d7e6f275d73d93e445bee877f2d5962a832c4c2290c0a0c5e475c2f8f6d`。首轮性能优化要求 42 项完整几何与此基线逐点一致，不改变搜索顺序、工作预算或已验收的曲线路径。以下交叉回归和曲率差距保留为初步验收前的技术记录；用户的初步验收不抹去这些测量，也不等于已经完成生产集成或性能验收。

[P1性能报告](aig_fast_layout_p1.md)已取得旧新版完整配对结果：Standard adder中位数63.56→32.07秒（减少49.55%），42项几何及全部布局统计相同。首轮41/42项中位下降，唯一dec Standard小幅回退在独立复测未复现；两轮原始数据均保留。

## 自由端点：router 的 0 与 dec 的 74

本轮再次逐函数阅读固定 Graphviz 16.1.0 源码，确认旧共享扇出槽并不是 dot 的默认端点机制。`shapes.c` 的空端口使用未约束的 `Center`；普通矩形、椭圆及三角形没有额外的强制端口路径。`splines.c beginpath/endpath` 从完整横宽的端点半盒出发，自由拟合后由 `clip_and_install/shape_clip0` 裁切形状。真实端点使用 `dotsplines.c maximal_bbox/neighbor/pathscross`，不会统一挤进固定高度的小扇出槽。

新增显式 `--dot-corridor-endpoint-policy dot-box`，采用每边的真实端点半盒，区分真实/虚拟邻居间距，并按当前边向前或向后查看至多两层、有限扫描邻居。保留全部通道、节点形状、箭头与同源直线重叠检查；不读取 dot 的全局坐标或路径。旧 `center-clip` 策略仍可对照，未切换生产默认或触及 Simple。

同时修复两条导致旧路径回退的边界问题：

- 形状裁切此前使用“允许侵入误差”的判据定位边界，使 dec 的箭头尖落在椭圆归一化平方距离 `1−1e−10`。箭头翼边反向重算仅差 `2.22e−16` 就被判进入目标。现在裁切定位真实边界，碰撞校验默认容差不变；保留 48 次 de Casteljau 分割及原曲线轨迹。裁切后从原中心通道截取子区间，保留原墙面和已耗配额，避免浮点外侧端点被原固定入口门误拒。
- router 的竖直边仍被另一条已改为侧向出线的旧竖直预留阻挡。仅在 `dot-box` 下，完成首轮后建立一次冻结的实际路径索引，对“曾被同源预留拒绝且仍保留原路径”的边进行一次完整直线复证；不再运行样条或循环释放预留。仍存在的真实预留继续拒绝。

实际端点变化见[逐边方向数据](../research/assets/aig_fast_layout_2026_11_29/endpoint_review_v1/endpoints.json)：

| 用例 / 边 | 旧行为 | 本轮结果 |
| --- | --- | --- |
| router Logic，0 → po12 | 左向边被挤到顶面，初始单位切线约 `(-0.299,-0.954)` | 从左侧出线，切线 `(-0.995,-0.095)`；dot 为 `(-0.995,-0.097)` |
| router Logic，0 → po15 | 从偏左位置弯到同中心线目标 | 恢复居中竖直直线；旧预留不再阻挡 |
| dec Logic，32 → 74 | 从右到来，却接到中心左侧约 11.96 单位 | 从右下接入，横向偏移约 +20.66；dot 约 +22.32 |
| dec Standard，43 → 155 | 同类右来左入回退 | 从右下接入，横向偏移约 +21.38；dot 约 +22.43 |

两种 dec 视图都已检查：原图中 74 的左绕发生于 Logic，Standard 的对应同类问题为 155；Standard 74 的实际两条入边也纳入图集复核。

[九张三方图集](../research/assets/aig_fast_layout_2026_11_29/endpoint_review_v1/index.html)按左 dot、中旧版、右本轮排列，包含 router 0、dec 两视图、Standard 128 位加法器首尾，以及沿用上轮节点/边对/视口的 i2c、bar Logic。来自完整图的实际 Scene SVG，在同规范节点与相同绘图单位尺度下裁图；高亮只复制实际路径改变颜色，不移动节点或修饰曲线。前七张图源探针与四例最终矩阵的完整几何等价证据单独记录，保留原始来源；i2c/bar 两张直接使用最终矩阵。它们的固定局部显示出点改善，但不是全图新增交叉的穷尽定位。

![router 0 自由出点](../research/assets/aig_fast_layout_2026_11_29/endpoint_review_v1/01_router_n0.png)

![dec 74 右侧入点](../research/assets/aig_fast_layout_2026_11_29/endpoint_review_v1/07_dec_logic_n74_edge0.png)

### 本轮完整矩阵与回归

远程隔离快照 `aig_fast_layout_20261129_e3_endpoints`，输出 `dc_runs/full_quality_dot_box_v1`，显式启用 `dot-box`，其它排序、坐标、质量容量及容差与上一轮一致。[完整逐项摘要](../research/assets/aig_fast_layout_2026_11_29/endpoint_review_v1/full_matrix_review.json)包含冻结源码 SHA、所有回归、路由类别、语义检查和计时范围；验收后逐一核对源文件仍与 manifest 相同。

**42/42 输出并完成评价；42/42 原始曲线穿节点、箭头侵入、重叠歧义、节点包围盒重叠及自交均为 0；42/42 节点几何保持不变；身份、连接、标签、Scene、排列/重复与输入不变性通过。** Logic 的 Standard 层语义项保留 `not-applicable`，不改写为执行过该项。

相对上一轮 `full_quality_fan_v1`，**26/42 项交叉增加**；这是本轮明确的回归风险，不能用整体线长下降或低于 dot 的交叉数抵销。用户此前关注的六项如下，其余增加项完整保存在 JSON：

| 用例 | 旧版 | 本轮 dot-box | 增量 | dot 参考 |
| --- | ---: | ---: | ---: | ---: |
| router Logic | 348 | 623 | +275 | 723 |
| dec Standard | 31,123 | 32,811 | +1,688 | 60,812 |
| dec Logic | 31,170 | 32,788 | +1,618 | 56,032 |
| i2c Logic | 79,700 | 85,923 | +6,223 | 126,478 |
| adder Standard | 1,652 | 2,333 | +681 | 45,673 |
| bar Logic | 380,689 | 514,283 | +133,594 | 897,873 |

另外 chain Standard 从 0 增为 2,775、Logic 16→2,866；priority Logic 1,564→1,612，已略高于 dot 的 1,590。不能只选端点改善的局部作为所有用例通过的证据。长度仅 reconvergent Logic 小增约 0.033%，其余没有超过汇总阈值的增长；此项不代表交叉或曲率没有退化。

Standard 加法器保持 1,405 真节点 / 2,169 边 / 257 层，926 条直连、982 条新样条、258 条旧 taut、3 条原路径回退。Logic 加法器为 643 交叉，与 dot 相同。全矩阵一次预留重检恢复 33 条直线，最终仅 cavlc Logic 1 条及 Standard adder 3 条保留原路径；旧 taut 仍单独计数，不能宣称全部边已通过新的完整通道。

远程 `npm test` **1,917 通过、1 跳过、0 失败**；包括端点半盒、真边界裁切、已用预算保留、同源预留重检、置换、原始异常及真实 CLI/Worker 参数和日志测试。默认产品 `native-layered` benchmark 的 1,024 / 4,096 / 8,192 全节点三档均 routed、违规 0。研究源码未接入生产，未改冻结 Simple，未修改发布输入。

矩阵 Standard adder warm 样本约 **63.98 秒**，但它从已测量节点开始、只做一次 warm，且本轮测试有并行负载；这只是复现记录，不用于与 dot 声称加速。性能比较仍等待整体图形质量达标。

### 尚未消除的曲线差距

dec 的方向已纠正，末端仍比 dot 转得急。两条 n74 入边在目标半盒角附近连续两次拆分，切线连续，但长跨段的 handle 被斜墙压缩到 `0.015625` 倍；上一档确实越墙约 3.65 / 4.96 单位，并非证明器过于保守，也不是箭头裁切造成折角。

当前层间通道仍用斜墙连接端点盒。源码 `dotsplines.c rank_box` 则插入整个 rank 净间隙矩形，并与端点盒连接为联合区域。下一步应补齐该矩形链及其联合区域证书，先验证相邻 rank 的真实端点，再推广长虚拟链；不能靠取消证明或调整单例控制点掩盖差距。放开端点后交叉数可增加，必须同时检查实际图形与全矩阵，不自动晋级。

## 上轮用户视觉复核：ctrl 的反向扇出与多余弧线

用户指出 `opcode[1]` 若干右向连接先向左绕行，以及 `26 → 133` 本可竖直却画成侧弧。对冻结的 `full_quality_multitrim_v1` 实际输入复现后，节点与完整几何 JSON 均与原输出一致，确认属于端点窗口算法缺陷。

- `26`、`133` 的中心 x 均为 **2024**。裁切后的竖直线和箭头没有节点碰撞，也没有同源预留冲突；但旧目标入口窗口为 **[2049.251, 2114.499]**，误把 x=2024 拒为 `target-slot`，强迫路径向右绕行。
- `opcode[1]` 的中心 x=2066，41 条出边中有 **11 条**下一 proper 节点在右、最短引导线却先被推向左。例如到 `82` 的旧 source-exit 为 **[1991.431, 1998.048]**，整个窗口都在源中心左侧。
- 根因是整组投影的平移压缩：它保持左右排序，却不能保持各射线相对节点中心的方向。修复改为**固定节点中心的统一正比例缩放**，用于扇出与扇入两侧。槽序、避障、箭头与完整通道证明继续保留；容量或浮点方向异常仍走原有有界拒绝诊断。

修复后 `26 → 133` 通过原有直线证明，恢复竖直线；上述 11 条错误反向引导归零。实际输出中从源左侧出线的右向边则为 **10 → 0**（引导与最终回退路径的统计分开保留）。ctrl Logic 节点位置全部不变，交叉 **1461 → 1452**，总线长 **207679.40 → 200814.07**（−3.31%），曲线碰撞、箭头碰撞及重叠歧义仍为 0。新通道样条 285 条、直接连接 88 条、旧 taut 0 条、原路径回退 1 条。这里没有把“右侧最终目标”当成所有长边必须单调向右的硬规则，方向依据相邻 proper 节点。

[原始诊断](../research/assets/aig_fast_layout_2026_11_29/ctrl_fan_fix_v1/before_diagnosis.json)、[修复后诊断](../research/assets/aig_fast_layout_2026_11_29/ctrl_fan_fix_v1/after_diagnosis.json)保留确切坐标、窗口、实际路径和拒绝项。两幅下图左旧右新，红色仅强调实际输出边；没有移动节点或修改用于展示的曲线。

![26 到 133 的竖直连接修复](../research/assets/aig_fast_layout_2026_11_29/ctrl_fan_fix_v1/01_edge_26_133.png)

![opcode 扇出方向修复](../research/assets/aig_fast_layout_2026_11_29/ctrl_fan_fix_v1/02_opcode_fan.png)

[无高亮完整上下文局部](../research/assets/aig_fast_layout_2026_11_29/ctrl_fan_fix_v1/03_ctrl_context.png)及[图像来源清单](../research/assets/aig_fast_layout_2026_11_29/ctrl_fan_fix_v1/manifest.json)。新增测试覆盖源/目标两侧的全左、全右、不对称双侧与中心射线，原数组排列、输入不变性、垂直接入及异常容量拒绝。远程 focused **15/15**；`npm test` **1901 通过、1 跳过、0 失败**（其后仅追加一项垂直接入测试，已由 focused 单独通过）。

### 本轮完整回归

独立远程快照 `aig_fast_layout_20261129_e3_fan`，输出 `dc_runs/full_quality_fan_v1`，保持相同质量配置、输入、容差和工作上限。[完整逐项结果](../research/assets/aig_fast_layout_2026_11_29/ctrl_fan_fix_v1/full_matrix_review.json)：**42/42 输出及完整检查，42/42 硬违规为 0，42/42 节点几何不变**。连接、标签、箭头、层语义、Scene、输入不变性及排列/重复确定性检查均通过。测试与矩阵在服务器执行，未接入生产后端。

交叉数并非全部单调改善；以下是相对修复前 E3 的全部增加项，不隐藏、不用总体改善抵销：

| 用例 | 修复前 | 修复后 | 增量 |
| --- | ---: | ---: | ---: |
| router Logic | 343 | 348 | +5 |
| dec Standard | 30,919 | 31,123 | +204 |
| dec Logic | 31,068 | 31,170 | +102 |
| i2c Logic | 79,692 | 79,700 | +8 |
| adder Standard | 1,647 | 1,652 | +5 |
| bar Logic | 376,383 | 380,689 | +4,306 |

Standard 128 位加法器仍是全量 1,405 真节点/2,169 边，直接连接 **873 → 894**、原路径回退 **15 → 6**，线长 **11,670,505 → 11,667,867**。Logic 交叉仍为 642。bar Standard 交叉 **579,124 → 552,951**、原路径回退 **954 → 83**；bar Logic 回退 **1,204 → 430**，但交叉增加如上。上述为正确性及视觉诊断，本轮未做受控的成对性能验收。

### 六项交叉增加的三方实图复核

[离线三方图集：Graphviz / 修复前 / 修复后](../research/assets/aig_fast_layout_2026_11_29/crossing_visual_review_v1/index.html)共 10 张，点击可查看原尺寸。所有图取自上述冻结输出，匹配规范节点与相同绘图单位尺度；修复前后节点位置一致。高亮只强调实际路径，保留实线/虚线和背景边。每图来源 SHA、视口与实际交叉边对均保存在图集链接的清单中。

Standard 加法器按边对交叉次数完整比较，新增 5、减少 0，涉及四对边：`n505:1 / n506:0` 为 1→3；`n1131:0 / n1131:1`、`n1276:0 / n1276:1`、`n640:1 / n998:0` 各为 0→1。两张双行特写覆盖这四对边，另有输入、主体和输出三处无高亮原图。1131/1276 的新增交叉在特写中可直接看见；输入束近乎平行的两边差异很细微，不能只凭 +2 宣称明显观感退化。

其余五项各选一对修复前 0 交叉、修复后出现交叉的真实边对，上行完整局部上下文，下行放大。按边对计数增加/减少分别为 router Logic 5/0、dec Standard 900/696、dec Logic 879/777、i2c Logic 42/34、bar Logic 6081/1775；这说明净增数不能表示所有改变的数量。图集提供实际可读性复核证据，不将代表性局部等同于整图穷尽验收。

## 修复前的完整通道验收记录

最终 `full_quality_multitrim_v1` 包含源码后序范围、多段箭头裁切和此前的连续通道、中心端点拟合后形状裁切。源码 SHA **`6026db994ce133729665fd204017ce288f19cd6435f610900fef3d5c0bf3da65`**。候选只读拓扑与相对节点测量，不读 dot 的坐标、排序或曲线。

[完整逐例验收 JSON](../research/assets/aig_fast_layout_2026_11_29/e3_quality_final_review.json)：**42/42 输出、42/42 完整检查；曲线穿节点、箭头侵入、线段重叠歧义、节点包围盒重叠均为 0**。标识、连接、标签、箭头、方向、Standard 层语义、反相表示、pin slot、hit area、排列/重复确定性和输入不变性全部通过。

在 E2 能完整评价的用例中，没有交叉数高于 E2 的项；E2 的 5 项不完整评价不参与该比较。硬检查通过与交叉数降低，均不等于视觉验收通过。Standard 长边仍有明显曲率差距，cavlc/int2float 线长、bar 大量原路径回退仍需处理。

### 工作配置分开保存

原 50M 配置继续作为 `bounded`，不覆盖失败。为执行“先图形、后性能”，新增显式 `--work-profile quality`。**提高容量不是性能优化，也不表示坐标已求至最优。**

| 容量 | bounded | quality |
| --- | ---: | ---: |
| 总布局工作 | 50M | 2B |
| 排序搜索 | 坐标流程内最多 15M | 240M |
| 坐标搜索 | 30M，受总额预留限制 | 1B |
| 通道 / 样条总工作 | 各 3M | 各 100M |
| 每条通道 / 样条 | 100K / 200K | 各 2M |
| 单阶段墙钟上限 | 20 秒 | 180 秒 |
| 离线相交候选检查 | 20M | 1B |

两配置保持 2N 坐标 pivot、原容差 0.2、原硬性判据、64 段拟合上限。quality 没有开启下述 `source-box` 或 `aligned` 消融。原 `full_center_clip_v1` 的 3 项不完整评价已独立扩大离线检查容量，几何/容差不变，最终也为 42/42 完整 hard=0；见[扩展后的摘要](../research/assets/aig_fast_layout_2026_11_29/e3_complete_review.json)。原容量不足记录仍保留。

### 完整 EPFL 矩阵

下表是最终曲线交叉数，不能与 proper-layer inversion proxy 混用。

| EPFL | Standard E3 / dot | Logic E3 / dot | Standard / Logic 线长比 dot | Standard / Logic 原路径回退 |
| --- | ---: | ---: | ---: | ---: |
| ctrl | 2,903 / 3,556 | 1,461 / 2,683 | 1.034 / 1.058 | 18 / 26 |
| int2float | 7,770 / 9,662 | 6,692 / 8,163 | 1.196 / 1.034 | 30 / 18 |
| router | 755 / 3,406 | 343 / 723 | 0.965 / 1.125 | 11 / 5 |
| cavlc | 55,987 / 70,579 | 53,510 / 68,004 | 1.287 / 1.159 | 115 / 97 |
| dec | 30,919 / 60,812 | 31,068 / 56,032 | 1.008 / 1.007 | 150 / 149 |
| priority | 13,667 / 46,699¹ | 1,569 / 1,590 | 1.038 / 1.028 | 70 / 15 |
| i2c | 74,059 / 155,563 | 79,692 / 126,478 | 0.804 / 1.013 | 210 / 21 |
| adder | 1,647 / 45,673¹ | 642 / 643 | 1.126 / 1.020 | 15 / 2 |
| bar | 579,124 / 1,302,023¹ | 376,383 / 897,873 | 0.968 / 1.004 | 954 / 1,204 |

¹ 同一原始 DOT、同一生产 WASM 的独立 120 秒诊断；原 20 秒超时不变。dot priority/adder/bar Standard 自身分别有 19/201/1,150 对 overlap ambiguity，bar Logic 有 8,942 对；不抹去，也不作为候选穿节点的许可。

chain Standard/Logic 为 **0/16**，E2 为 493/583；reconvergent 为 **288/258**，E2 为 628/1,016，dot 为 7,187/715。此前 bounded 中 reconvergent、cavlc Standard、dec 的交叉退化在质量配置中已消除。

多段裁切参考 `common/arrows.c:285 arrowEndClip` 的短末段回退机制，向前查找并裁切真实 Bézier，再验证新箭头中心线、翼和所有曲段。所有 EPFL 的 `trimRejected` 降到 0，但最终箭头/通道证明仍会拒绝不合法替换，所以不是原路径回退全消失。相对裁切前的 quality，priority Standard 交叉 **13,664→13,667**；这一小幅增加明确保留，其余 EPFL 不增加。不能宣称对所有前代策略严格单调改进。

九个 EPFL 两视图的同节点同尺度局部图均已实际查看：[ctrl / int2float / router](../research/assets/aig_fast_layout_2026_11_29/e3_epfl_quality_1.png)、[cavlc / dec / priority](../research/assets/aig_fast_layout_2026_11_29/e3_epfl_quality_2.png)、[i2c / adder / bar](../research/assets/aig_fast_layout_2026_11_29/e3_epfl_quality_3.png)。每组四列依次为 Standard dot / E3、Logic dot / E3，均为 700×460 SVG 单位，共同节点记录在同名 JSON。局部审查不代表整图穷尽验收。

| 用例 | 实图观察与未解决项 |
| --- | --- |
| ctrl | 局部行组织接近参考，扇出束更整齐，但仍有过大的端部弧线 |
| int2float | 节点排列及局部路径不同；Standard 仍有较长水平线束，+19.6% 总线长不能忽略 |
| router | 主体长边和局部竖向链更接近 dot；Logic n268 附近仍有额外外绕 |
| cavlc | 稠密行间束保持可分层组织，但局部额外弯折和 +28.7% / +15.9% 线长未通过 |
| dec | 两视图局部节点组织接近参考，源图本身极密集；仍有约150条原路由回退，不能凭局部图晋级 |
| priority | Logic 局部重汇聚结构可追踪；Standard 若干长边仍呈台阶过渡 |
| i2c | 充分求解后不再有 bounded 的严重线长膨胀；局部线束仍密且有多余 S 弯 |
| adder | Logic 接近参考；Standard 主体长边仍可见更明显的直线—急转—直线段 |
| bar | 两视图都极稠密，候选仍有大量长束及原路径回退，尚无等质结论 |

### Standard 128 位加法器实图

仍为 1,405 真节点、2,169 逻辑边、257 层、80,139 虚拟节点，没有换成 Logic 层语义或删节点。排序 proxy 为 **1,507，与 native dot 相同**；坐标用满 2,810 pivot，达到 `maxPivots`，并非最优认证。

最终 2,169 条边：873 条直接连接、1,021 条新完整样条、260 条旧 taut、15 条原路径。相比 E2 和早期 50M 配置，重复台阶显著减少，但整图尚不能称为新通道样条。

![Standard 加法器：dot、E2、E3 同节点同尺度实图](../research/assets/aig_fast_layout_2026_11_29/adder_standard_e3_final.png)

左 dot、中 E2、右 E3。局部共同节点 n409，1000×650 SVG 单位。已实际查看：连接组织与下端输入顺序接近参考，仍存在多余 S 弯。整图缩略线条很淡，不能凭缩略图判定全部长边等质；完整 SVG 留在服务器。

[主体 n656 的 dot / E3 同尺度细节](../research/assets/aig_fast_layout_2026_11_29/adder_standard_e3_body_detail.png)更直接显示残余问题：dot 转弯更连续，候选部分长边仍有明显的直段—急转—直段过渡。这张图同样来自原始 SVG，没有平滑或图像修饰。

| 曲线诊断 | dot | E3 quality / multitrim |
| --- | ---: | ---: |
| 总线长 | 10,360,978 | 11,670,505（+12.6%） |
| cubic 数 | 23,935 | 64,829 |
| 累计绝对转角（弧度） | 8,393 | 17,880 |
| 转向符号变化事件 | 18,736 | 28,859 |
| 横向方向变化事件 | 827 | 1,015 |

转角来自 tolerance=0.2 的折线近似，用于解释观感，不是解析曲率判据。Standard **尚未通过视觉验收**；Logic 保持 642/dot643 交叉、线长 +2.0%、hard=0。

### 有对照但未晋级的源码实验

所有路由消融从同一候选坐标开始，保存 prepared graph，不使用 dot 坐标。

[八组消融摘要与原始几何 SHA](../research/assets/aig_fast_layout_2026_11_29/e3_route_ablation_summary.json)保留全部诊断结果，包含未改善项；八组硬几何检查均完整且为 0，但未据此判定视觉通过。

| 实验 | 实测 | 决策 |
| --- | --- | --- |
| 源码后序范围 | 两种编号的加法器坐标 SHA、2,810 pivot、目标 16,864,777、3,518 次 balance 均相同；工作 729,634,238→729,575,479，仅约 -0.008% | 保留源码对应和前序消融；不是有意义的加速。[等价性记录](../research/assets/aig_fast_layout_2026_11_29/e3_source_range_equivalence.json) |
| source-box，64 段 | 交叉 1,647→1,652；cubic 64,829→54,722；累计转角 17,880→17,174 | 默认关闭，收益不足且新增交叉 |
| 原通道，256 段 | 旧 taut 260→3，但横向转向 1,015→5,702，累计转角升至 24,232 | 不增加默认拟合段数 |
| source-box、256 段、corner reserve=0 | cubic 23,036、转向符号事件 18,665 接近 dot；但累计转角仍 13,442、横向转向 3,009、线长 +11.6% | 未达等质，保留失败证据 |
| aligned 长直段，source-box、256 段 | cubic 27,683、累计转角 18,563、横向转向 3,962 | 未优于对应 whole-path 消融，不采用默认 |

`source-box` 对照 `dotsplines.c maximal_bbox/neighbor/pathscross`，两层前后查看、最多 16 个邻居，保留真实节点障碍和端点联合扇出。`aligned` 对照 `straight_len/straight_path`，四个连续等 x 虚拟节点的内部直段单独证明，连接段约束竖直切向。两者仍非完整上游 box 调整与 mutable `recover_slack`。接口、确定性和失败路径已测试，但这两项配置未跑全 42 项，不得套用默认矩阵结论。默认保持 **partition / whole / 64**。

### 最新验证与复现

- 当前代码 `npm test`：**1,898 通过、1 跳过、0 失败**（35.39 秒），包括架构、fixture、确定性、真实 Worker、限额恢复、原始异常和新增裁切/通道/分段测试。
- 初始隔离快照两次因缺少 examples/reference 资源退出；补齐原始资源后通过，原日志保留，没有修改产品测试期望。
- 产品默认 native-layered 的 1024/4096/8192 全节点 benchmark 均 routed、违规 0；只证明现有流程可用，不是 AIG 性能收益。
- 仅研究工具、测试和研究文档改动，生产与发布输入未变；没有重跑 mapped synthesis/Windows release，没有暂存、提交或推送。

```sh
node tools/research/aig_fast_layout/run.mjs \
  --baseline /absolute/path/builtin_baseline \
  --baseline /absolute/path/epfl_baseline \
  --output dc_runs/new_quality_run --work-profile quality --repeats 1 \
  --ordering-policy dot-source --coordinate-policy dot-ns \
  --logic-rank-policy dot-ns --dot-coordinate-traversal source \
  --routing-policy dot-corridor --portal-policy rank-plane
```

远端 `/home/wzh/my_code/netlistGraphBuilder/` 下：`aig_fast_layout_20261129_e3` 保存 bounded/首轮 quality/独立参考；`aig_fast_layout_20261129_e3_ranges/dc_runs/full_quality_multitrim_v1` 保存最终 42 项；`aig_fast_layout_20261129_e3_boxes/dc_runs/box_probe` 保存固定坐标消融；`aig_fast_layout_20261129_e3_sections/dc_runs` 保存 aligned 诊断与最终单测。

下一步仍是 Standard 长边曲率、cavlc/int2float 线长和 bar 原路径回退，重点核对上游 box 调整、逐边 slack 回收与实际路径间约束；不能靠提高段数或放宽检查宣称解决。全语料视觉质量通过后才做隔离、多次配对性能和真实浏览器验收。当前没有新的等质性能结论。

<details>
<summary>历史：早期 50M 检查点（保留当时失败与待办，不代表最新结果）</summary>

用户验收口径是视觉与布局质量一致，允许坐标、曲线路径不同。重点为 Standard 128 位加法器，并检查其它 EPFL 和合成 BLIF。所有布局、测试、绘图在 mfs-remote 的 `/home/wzh/my_code/netlistGraphBuilder/aig_fast_layout_20261129_e3` 运行；生产 `src/` 和冻结的 Simple 没有改动。

## 实现与源码边界

参考固定 Graphviz 16.1.0，commit `e41c710710be080ad37af1b51c6e2f8beffa9ee5`。源码位于远端 `/home/wzh/open_source/graphviz-16.1.0-aig-research/graphviz-16.1.0`。候选输入只含拓扑和相对节点测量，不读取参考全局坐标、层序或曲线路径。

| 环节 | 已完成的实现 | 源码对应与限制 |
| --- | --- | --- |
| Logic 分层 | 原 DAG unit-weight/minlen=1 network simplex、TB 人口平衡、可证明理论下界早停 | `rank.c rank1`、`common/ns.c TB_balance`；全图共用 2N pivot 上限比上游每分量独立额度更保守。多个最优解可不同，不强行拟合参考 rank |
| 排序 | 与 literal 逐项等价的批量 median reorder，反向等 median 保留原交换语义 | `mincross.c reorder/mincross`；虚拟链不合并；Standard 大图仍会截断 |
| 坐标 | dirty checkpoint、源码节点/辅助边插入序列、紧树和 pivot 遍历策略 | `position.c make_LR_constraints/make_edge_pairs`、`common/ns.c`；canonical 保留作消融，source 显式选用 |
| 完整通道 | 真实节点包围盒间隙、虚拟列的整层厚度、每个层间隙的连续墙、共享扇入扇出窗口 | 对照 `dotsplines.c` 的邻居/rank box/complete path、`routespl.c` 的 polygon；是受限 AIG 适配，尚非上游完整 box 调整/neighbor skipping/recover_slack 的移植 |
| 端点 | 从中心端口拟合，de Casteljau 裁切真实 Bézier 到形状边界，再裁箭头并重新验证全部节点 | `common/splines.c beginpath/endpath`、`routespl.c`、`pathplan/route.c`；拟合时暂时允许经过两个端点内部，最终验证不豁免任何节点 |
| 几何验证 | 共用 shape BVH，完整通道证明，直线优先后样条，复用同一路由的不可变 cubic 证明 | 路由仍有独立/总工作硬上限；失败保留原路由，旧 taut 回退与新通道接受分别计数 |

源码适配的样条 fitter 与辅助坐标构建保留 EPL-2.0 声明和 vendored license。其它模块为独立实现，不声称完整翻译 Graphviz。完整通道 containment 本身不证明全局交叉数不增加，必须看逐例曲线评价。

## 最新固定配置和完整矩阵

`full_center_clip_v1`：`dot-source / dot-ns / logicRankPolicy=dot-ns / dotCoordinateTraversal=source / dot-corridor / rank-plane`，端点 `center-clip`。总布局预算仍为 50M。源码 SHA：`d3490c9d6d7b177d282e0fddc2ada5bc9bbe9b10ba476f842ef8b76da6b04ad9`。每例冷启动、一次 warm、反转输入数组的确定性验证、Scene 语义与输入不变性检查；混跑计时不是性能结论。

42/42 计算完成，原固定离线检查容量内 39 项完整，完整项的曲线穿节点、箭头侵入、重叠和节点包围盒重叠均为 0。i2c Standard、bar 两视图仍需要独立扩大离线**检查容量**；不修改其几何、精度或原失败记录。原始与扩展结果分别保存，不能把不完整 observed 指标当通过。

完整逐例数字见 [42 项摘要](../research/assets/aig_fast_layout_2026_11_29/e3_center_clip_quality_matrix.json)。下表是最终曲线交叉点计数，不能与 proper-layer inversion proxy 混用。

| EPFL | Standard E3 / dot | Logic E3 / dot | Logic 线长比 dot | 尚待解决 |
| --- | ---: | ---: | ---: | --- |
| ctrl | 2,903 / 3,556 | 1,461 / 2,683 | 1.058 | 仍有少量旧路径回退，实图审查 |
| int2float | 7,772 / 9,662 | 6,693 / 8,163 | 1.034 | Standard 线长 +19.6% |
| router | 871 / 3,406 | 343 / 723 | 1.125 | Standard 样条预算截断 |
| cavlc | 61,132 / 70,579 | 56,245 / 68,004 | 1.151 | Standard 相比 E2 的 56,457 退化，线长 +35.5% |
| dec | 31,575 / 60,812 | 31,693 / 56,032 | 1.010 | 相比 E2 31,550 / 31,574 小幅退化，大量样条回退 |
| priority | 18,189 / 扩展参考单列 | 1,573 / 1,590 | 1.029 | Standard 路由/坐标截断 |
| i2c | 原容量不完整 / 155,563 | 85,696 / 126,478 | 1.170 | 大量旧路径回退；Standard 扩展评价 |
| adder | 2,644 / 45,673¹ | 642 / 643 | 1.020 | Standard 实图仍未达标；不能只看交叉数 |
| bar | 原容量不完整 / 扩展参考单列 | 原容量不完整 / 扩展参考单列 | 待完整评价 | 最密集图，路由截断和线长仍需修复 |

¹ Standard adder 的 dot 数字来自独立 120 秒诊断，同一原始 DOT、同一生产 WASM。原 20 秒基线超时不变。该参考本身有 201 对 overlap ambiguity，不能抹去或将其解释为候选穿节点许可。

其它重要回归：chain Standard/Logic 从 E2 的 493/583 降至 **0/16**，两视图无旧路由回退；确认的源端两边新增交点反例已受完整通道约束。reconvergent Standard/Logic 仍为 **1,680/1,292**，相比 E2 的 628/1,016 退化，Logic 也高于 dot 715，明确不通过。

## Standard 加法器实际效果与预算诊断

Standard 仍保持 1,405 真节点、2,169 逻辑边、257 层、80,139 虚拟节点，未换成 Logic 层语义。排序 proxy 从 E2 152,956 降至 2,252；原生 dot 为 1,507。当前坐标 NS 35 pivot 后达到搜索工作限制，不能写成已收敛。

最新 2,169 条边中：850 条直接连接，61 条完整新样条，473 条回退旧 taut，785 条保留原始逐层路径。最终几何独立检查完整且 hard=0，但大量保留路径仍带重复转向。因此“已选择 dot-corridor”不等于每条边都已走新路由。

已实际查看 [dot / E2 / E3 前一中心扇出版本对照](../research/assets/aig_fast_layout_2026_11_29/adder_standard_e3_v2.png) 和 [dot 局部参考](../research/assets/aig_fast_layout_2026_11_29/adder_standard_dot_extended_detail.png)。此图不是最新 center-clip 的验收截图，保留为变化过程证据；最新图形审查继续进行。

单独 `quality_profile_v1` 诊断把总工作容量设为 400M、排序 90M、坐标搜索 180M、通道/样条各 30M，最多 180 秒；它不是原 50M 验收配置。实际使用 313.47M，排序仍截断（proxy 1,557），坐标 884 pivot，833 条完整样条，397 条原路径回退，最终交叉 8,511、hard=0。增加容量未自动达成等质，不能将其包装为性能改进。更充分的独立收敛诊断另列，生产和研究默认不随之增加预算。

## 参考和检查记录

- 原 dot 20 秒失败全部保留；独立 120 秒诊断补齐 Standard adder、priority、bar 的完整参考，分别约 65.74、23.71、23.85 秒，后两者并行运行，均不是隔离性能样本。
- `full_center_fan_v3` 保留此前预选边界点的整套 42 项结果。两个粗细分碰撞报告在 tolerance 0.001/0.0001 下均消失，记录于 `e3_collision_probe_v1.json`；未降低标准或删除原失败。最新 center-clip 在原 tolerance 0.2 下 39 个完整项 hard 全 0。
- 最新 `npm test`：**1,890 通过、1 跳过、0 失败**（35.52 秒）。覆盖架构、确定性、fixture、真实 Worker、预算、原异常/日志作用域和新增裁切测试。
- 产品默认 `native-layered`，1024/4096/8192 全节点 benchmark 均 `routed`，违规 0。该结果只证明默认流程仍可用，不是 AIG 的性能收益。
- 改动仅研究工具、专项测试和研究文档，生产运行/发布输入不变；本轮不重跑 mapped synthesis 和 Windows release。没有暂存、提交或推送。

## 下一验收点

1. 收敛 Standard 的排序/坐标搜索，减少长边反复转向及新通道预算回退；保留原 50M 配置与充分求解诊断的区别。
2. 修复 reconvergent、cavlc Standard 等相对 E2 的退化，不用单例 ID/坐标规则绕过。
3. 完成 bar/i2c 及所有补齐参考的离线评价和逐例实图审查；有失败或不完整就不晋级。
4. 等质后再运行隔离、多次配对性能；候选计时排除独立字体测量的边界仍须明确。

</details>
