# AIG E2：Graphviz 源码坐标与长边对齐

日期：2026-11-29。目标是视觉与布局质量达到 dot 水平，允许坐标/路径不同；先验128位加法器，再验其它BLIF，最后比较性能。

**本轮结论：128位adder的Logic View已达到与dot同类的布局组织和连续曲线观感，完整语料尚未等质。** 最终采用显式研究配置 `dot-source / dot-ns / dot-spline / rank-plane`。实际复核了主体、首尾与全部5条曲边，原反复S弯/局部折角已消除；交叉642对dot643，严格复核无硬违规。空闲服务器同轮5次warm中位数398.90ms对820.72ms，但候选未包含独立字体测量，不能称端到端加速。其它图存在明确交叉/长度退化，5项评价不完整，未切换产品默认。最终结果见本文后半部分；前半部分保留各阶段的失败、诊断与旧测量，不能混为最终配置。

## 来源与实现边界

固定 Graphviz 16.1.0，commit `e41c710710be080ad37af1b51c6e2f8beffa9ee5`。原源码在远端 `/home/wzh/open_source/graphviz-16.1.0-aig-research/graphviz-16.1.0`，未修改。E2隔离目录为 `/home/wzh/my_code/netlistGraphBuilder/aig_fast_layout_20261129_e2`；E1输出和冻结基线保留。

- `position.c:make_LR_constraints`：相邻节点左右半宽加nodesep，按原ROUND取整数，建立零权重最小间距约束。
- `position.c:make_edge_pairs`：每条proper边建立SLACKNODE及两条minlen=1约束；目标等价于加权水平L1长度加常数。AIG当前无显式物理端口。
- `class2.c`、`fastgr.c`：虚拟节点半宽为1+floor(nodesep/2)，本例为13；不能继续用原型宽2替代dot宽26。
- `mincross.c:virtual_weight`：普通端点权重1，singleton相关连接2，virtual-virtual为4；singleton按真实节点原始总度数判定。该版本没有`straighten_vnodes`函数，不能冒称移植了这一阶段。
- `common/ns.c`：真正的可行紧树、负cut离树边、最小slack入树边、子树平移/tree exchange，以及零cut的LR平衡。新求解器是独立JS实现，非median/BK近似。

候选只读取测量后的相对形状/标签、拓扑、rank和order，不读dot位置或曲线。默认仍保留E1策略；`coordinatePolicy=dot-ns`是显式研究选项。未修改生产provider或Simple。尚未完整移植cluster/flat/loop/leaf expansion/merged virtual graph；真实形状保守包络与native ND_lw/rw/ht存在小量测量差异。

## 独立相位证据

**v1坐标框架限制。** 原native诊断在`gvLayout`之后读取`fastNodes`；`dotinit.c:510–518`已调用`dotneato_postprocess`，而`common/postproc.c:153–171`仅遍历真实CGraph节点进行旋转/平移，虚拟节点保留旧坐标。因此v1的真实、虚拟节点坐标混框，不能用该数组证明长边对齐；已保存的v1证据不改写。

**v2直接观察值。** 原创适配器`dot_oracle/oracle.c`、`proper_snapshot.h`通过链接器`--wrap=dotneato_postprocess`在原函数入口保存proper图，然后调用`__real_dotneato_postprocess`。只重新编译适配器、复用E1的原生静态库，第三方源码与库均未修改；编译清单记录适配器、二进制和库的SHA-256。`properGraph`的真实与虚拟坐标属于同一未平移框架；普通`nodes`仍在postprocess后采集，用于生产WASM对照。phase 2只输出rank/order、尺寸与拓扑，不把未布局坐标当位置；phase 3才输出proper位置。

adder Logic的phase 2/3各有1,405真实节点、381虚拟节点、2,550 proper段、2,169原边和257层。两次与冻结生产WASM的真实节点比较，rank/order与尺寸量化mismatch均为0；phase 3位置量化mismatch也为0。尺寸和坐标按Graphviz `%.5g`逐值量化区间比较，这不意味着内部双精度逐位相同，也不能证明WASM不可见的虚拟图完全相同。

直接观察到的proper权重为2,424条weight1、126条weight4、0条weight2，所有count=1、无虚拟链合并；381个虚拟节点均左右半宽13、高1，nodesep25、ranksep47。原边链全部可解析。126个virtual→virtual段严格同x，说明内部长链对齐已经发生在坐标阶段，不能归功于后续曲线平滑。

源码与候选实现对应关系如下，均以固定16.1.0为准：

| 原源码机制 | 独立实现/审计对应 | 证据边界 |
| --- | --- | --- |
| `class2.c:49`、`mincross.c:1695–1732`：virtual半宽`1+floor(nodesep/2)`、端点分类权重1/2/4 | `core_dot_coordinates.mjs`构造proper尺寸与段权重；`proper_audit.mjs`独立核对native记录 | 本adder无parallel合并；其它图不能用乘法替代`merge_chain`逐段累加语义。 |
| `position.c:219–267`：相邻节点LR约束；`:327–349`：SLACKNODE双边；`:534–581`：移除aux后恢复proper rank并输出x | `core_dot_coordinates.mjs`构造/恢复；`proper_audit.mjs`从proper记录重建约束与目标 | wrapper触发时aux已删除，所以这是reconstructed，绝非observed raw aux。 |
| `common/ns.c:778–794,951–1018`：可行紧树、负cut换树与零cut LR平衡 | `core_network_simplex.mjs`独立整数NS，保留全重建消融与增量cut/DFS实现 | 独立小图穷举与增量/全重建一致测试核算法；native目标值不充当候选输入。 |
| `dotsplines.c:1780–1802,2031–2046`：连续virtual严格同x后识别straight run | 本轮先修坐标，再由独立可见性/shape检查选择直线 | 此固定版本不存在`straighten_vnodes`；full spline阶段还会调整virtual边界，不能替代phase 3坐标证据。 |

**独立重建值。** 在无cluster、label、flat、显式port的本例中，native记录重建出1,529条LR约束，违反数0、最小slack为0；加权水平L1为126792，slack-pair常数5856，最小辅助目标为132648。该目标是对观察到的proper坐标做代数重建，既不是原始aux捕获，也不是native最优性证明。候选包络、层内order有差异，不能直接把两个目标之差解释为同一优化问题的优劣。

**order独立核对。** 只以冻结measured输入和已记录options重放候选rank/order，再用原边ID加rank识别未合并virtual；oracle坐标不进入候选算法。1,405真实节点rank全部一致，381个virtual和2,169条原边完整一一对应。257层中17层order不同，涉及54个真实节点和13个virtual，共105个层内成对逆序；候选最终geometry的1,405个真实节点按层x顺序全部与重放结果一致。独立proper交叉计数为dot 642、候选639；**dot最终曲线交叉643是另一个指标**，不可混用。

这些差异符合当时的有界mincross实现：原`mincross.c:677`持续transpose至无下降，候选最多4轮；`:1403`通过重复局部交换处理median平局，候选使用确定性排序；`:1754`基础MaxIter=24、MinQuit=8，生产Logic的mclimit=.25实际缩放为6/2，旧候选第三pass最多8轮。当时审计未发现身份/层序完整性错误；后续首尾图发现外绕质量差距，才触发下文的源码排序续查，目的不是逐坐标相同。

可复现工具与小报告都留在远端E2，未把oracle数据接入运行时：

```sh
cd /home/wzh/my_code/netlistGraphBuilder/aig_fast_layout_20261129_e2
sh tools/research/aig_fast_layout/dot_oracle/build_proper_oracle.sh \
  /home/wzh/open_source/graphviz-16.1.0-aig-research/graphviz-16.1.0 \
  /home/wzh/my_code/netlistGraphBuilder/aig_fast_layout_20261129_e1/dc_runs/dot_oracle_build \
  "$PWD/dc_runs/proper_oracle_build_reproduce"
node tools/research/aig_fast_layout/dot_oracle/run_native.mjs \
  --binary "$PWD/dc_runs/proper_oracle_build_reproduce/dot_proper_oracle" \
  --input /home/wzh/my_code/netlistGraphBuilder/aig_fast_layout_20261129_e1/dc_runs/adder_dot_oracle/input.dot \
  --phase 3 --output "$PWD/dc_runs/adder_proper_phase3_reproduce"
node tools/research/aig_fast_layout/dot_oracle/compare_native.mjs \
  dc_runs/adder_proper_phase3_reproduce/result.json \
  /home/wzh/my_code/netlistGraphBuilder/aig_fast_layout_20261129_e1/dc_runs/adder_dot_oracle/phase-3/nodes.json
node tools/research/aig_fast_layout/dot_oracle/audit_proper.mjs \
  dc_runs/adder_proper_phase3_reproduce/result.json dc_runs/adder_proper_phase3_reproduce/audit.json
```

将phase 3及其新输出路径换成phase 2即可重做另一次捕获。每次native运行20秒硬超时；报告写入新文件并记录输入/二进制hash。现有小报告为`dc_runs/adder_proper_phase{2,3}_v1/{audit,wasm_comparison}.json`、`dc_runs/adder_order_audit_v1.json`；order复现脚本为`dc_runs/order_audit_v1.mjs`，记录输入、算法模块和自身hash，写报告使用`wx`，重跑需选择新的报告文件名。新proper审计/失败路径测试远端5/5通过，既有oracle兼容测试4/4通过。适配器和重放均只作诊断，不能用其原生耗时替代生产WASM性能。

## 首轮坐标诊断

`adder_ns_v1`保留30M坐标搜索、50M整体预算。完整几何生成，但862次pivot后搜索截断，尚未最优；151条非直线路径，不作为等质通过。

为区分模型错误与搜索不足，仅在独立诊断`adder_ns_diagnostic_v1`中显式使用150M搜索、200M整体预算，**不用于性能排名**。固定rank/order和路由，实现1284次pivot后收敛，634次零cut平衡：

| 指标 | Graphviz冻结基线 | 完整求解候选 |
| --- | ---: | ---: |
| 真实曲线交叉（统一近似评价） | 643 | 639 |
| 非直线边 | 8 | 2 |
| 有转向符号变化的边 | 1 | 2 |
| 转向符号变化事件 | 1 | 5 |
| 累计绝对折线转角（弧度） | 4.668 | 9.003 |
| 总线长 | 188245.44 | 192208.49（+2.11%） |
| 节点/箭头穿越、节点重叠、边共线歧义 | 0 | 0 |

候选2167/2169边可直连，其中253/255长边可直连。实际同节点图已检查，主体的重复S弯消失、组织接近dot；剩余两条边仍须检查首尾局部。源权重L1目标dot126792、候选126586；两者order/包络并不完全相同，不能把目标差直接解释为同问题优劣。

首版每次pivot重建全部树元数据，实际52.17M工作量超过默认总预算。当时据此转向源码所示的增量cut/range更新；实现及原预算下的验收记录如下。

测量口径继续保持：字体/形状来自已冻结测量，候选计时不含独立字体测量；即使后续更快，也不能直接宣称端到端加速。

## 增量求解、通道约束与完整回归

`common/ns.c`所示的增量cut更新与DFS子树缓存已实现，保留完整重算消融，60组树交换与小图独立穷举通过。DAG用Kahn快路径，存在环才走零长度SCC凝聚。adder在原30M坐标搜索/50M整体上限内1284 pivot收敛，126个高权重虚拟段的对齐机制不再缺失。

大图先验检查发现两份30M搜索配额可累计超过50M整体上限。dot-ns现在独享命名份额：排序搜索最多整体30%；建立完整可行树后按真实剩余额度分配NS搜索，并预留线性终验、原子快照最大计费块、完整解应用及整体20%的布线额度。初始化/整体hard错误不转成功，所有搜索截断均明确warning。Standard adder从失败恢复为完整输出，但14个pivot后仍停止，不能把完整输出等同视觉通过。

`visible-all`会跨越中间层序；新增`visible-portal`直线通道谓词后，shared Logic交叉5恢复3。最后加入`visible-taut`：先用通道内直线，只有失败的长边才懒创建共享短路径router，沿已有通道保留必要圆角。原策略保持，不通过ID特判修图。

固定配置`dot-ns / dot ordering / visible-taut / rank-plane`的`full_ns_taut_final`是一个归档名称，**不是全局等质通过声明**。其源码集合SHA256为`fa03fb396848869516ada692b71c64db7b05cfd723175032527f6bf1c2ba06f7`，42/42完成几何，39项完成独立评价且硬违规全部0，19项NS搜索截断。筛查为34待视觉、7拒绝、1参考不可用。

| EPFL用例 | Standard候选/dot交叉 | Logic候选/dot交叉 | 限制 |
| --- | ---: | ---: | --- |
| ctrl | 3753 / 3556 | 3450 / 2683 | 两模式均退化 |
| int2float | 8660 / 9662 | 7585 / 8163 | 比E1交叉增加，仍少于dot |
| router | 1123 / 3406 | 927 / 723 | Logic退化 |
| cavlc | 60721 / 70579 | 63467 / 68004 | 比E1交叉增加，仍少于dot |
| dec | 31474 / 60812 | 31474 / 56032 | 完整评价 |
| priority | 23552 / 不可用 | 22047 / 1590 | Logic严重退化；NS截断，不能晋级 |
| i2c | 92367 / 155563 | 91306 / 126478 | 比E1增加；完整评价 |
| adder | 评价不完整 / 不可用 | 639 / 643 | Standard不算通过 |
| bar | 评价不完整 / 不可用 | 评价不完整 / 评价不完整 | 不将null当0 |

其它合成图也有相对E1退化：chain两模式18→57，reconvergent Standard4→689、Logic20→87。它们仍少于dot，但必须保留旧候选对照，不能只列有利基线。全部42项指标在本地assets的`full_e2_summary.json`，原始geometry/Scene/日志在远端同名目录。

adder Logic最终该阶段为2163条精确直线+6条避障短路径，10个必要圆角；交叉639、hard0、线长192152.94（dot188245.44，+2.08%）。0.001精度独立复核也无穿节点/箭头/自交/共线，端点与箭头附着逐条复算。默认0.2精度的累计绝对转角9.744、转向事件7，dot分别4.668/1。首尾图片同时交付；红色末端长边仍有明显外绕，不能用主体截图宣称整体视觉一致。

在其它计算结束后，`adder_ns_paired_final`同轮5次warm：候选474.35ms（386.92–505.58），dot845.26ms（836.66–876.05），该计时边界下降43.9%，约1.78倍。6次参考重测geometry hash均与冻结结果一致；此数字是**仍有末端视觉差距的阶段结果**，不是等质晋级证明，更不是端到端加速。

该阶段`npm test`：1830通过、1跳过、0失败（34.21秒）；专项包含原异常/预算恢复/排列/独立穷举和native oracle审计。默认产品provider `native-layered`的`npm run benchmark`全节点1024/4096/8192均routed、违规0，仅冒烟不计为AIG收益。无`src/`、生产provider或发布输入变动，因此不触发mapped/release重新验收。

## 末端排序继续定位

固定总预算，仅将transpose上限4→32的`adder_ns_transpose32`消融未改善：交叉641、累计转角13.239（原9.744）、总长192868.91，拒绝作为候选。继续精读源`reorder`的相等median局部交换与最优状态初始化；原型的全排序反转不等价，由此新增下述显式源码策略。旧配置及上述完整结果不覆盖。

## 最终实现：源码排序、NS坐标与整体样条

`core_dot_order.mjs`新增`dot-source`，逐项实现`class2`邻接创建顺序、`decompose`双向DFS、相等median的局部交换、三阶段best保存与transpose停止条件。Logic沿用生产mclimit=.25，MaxIter6/MinQuit2；Standard为24/8。初始canonical序只作中断回退，不作为源码best的初值。所有排序只依赖稳定拓扑与视图投影，不读取oracle排序；旧`dot`策略保持为消融。

独立`adder_dot_source_order_audit_v1.json`核对：257层、1786个proper节点的rank/order与固定Graphviz逐项一致，层内逆序0、身份缺失0；2169条原边链完整。这个相位证据解释了MSB原外绕消失，而非靠边ID特判或复制参考坐标。NS在原预算内1314次pivot最优、630次平衡移动；总工作19,941,280，小于50M硬上限。真实尺寸使用测量包络，故最终坐标允许不同。

仅有正确位置还不够：`adder_dot_source_ns_v1`的5条避障曲边仍有明显圆角折线感。新增`core_dot_spline.mjs`和`core_dot_spline_routing.mjs`，直接对照固定`pathplan/route.c`的`Proutespline / reallyroutespline / mkspline / splinefits`及`common/routespl.c`的自由端点调用：弦长参数、2×2最小二乘控制柄、源规则的缩柄序列、最大误差确定性分割和共享切向。5个native libpathplan探针在1e-10内逐控制点一致，覆盖非平凡的正最小二乘解。

拟合输入是候选通道短路径自身的点列；不采用逐拐点圆角，也不读取dot曲线。自由端点仍固定候选已有的源附件和目标箭头尖，尚未实现dot通用端点clip。完整cubic用控制凸包细分证明避开实际shape（包括源/目标），检查中间portal与同源射线；最后一段精确分割后重定向箭头，再验证完整路径和箭头。无法证明或达到每边200k/共享3M预算时原子回退，不放宽几何判断。原异常及cause保留在拥有操作的Process Log边界。

`core_dot_spline.mjs`属于`route.c`源码改编，已保留AT&T版权、EPL-2.0通知、固定commit和既有vendored许可证引用。其它独立模块按上述机制实现；不能将整个实现笼统称为“没有上游改编代码”。

adder的5条拟合全部通过，只用11个cubic、6次分割和23,309工作量，没有拟合配额回退。2条含多个cubic但共线的路径仍是数学直线，故不能用SVG命令数直接推算曲边数。

## 最终128位adder验收

实际已查看[全图与主体](../research/assets/aig_fast_layout_2026_11_29/adder_e2_spline_comparison.png)、[首尾](../research/assets/aig_fast_layout_2026_11_29/adder_e2_spline_endcaps.png)以及[全部曲边三列对比](../research/assets/aig_fast_layout_2026_11_29/adder_e2_spline_curve_detail.png)。三列依次dot、源码排序/NS加局部圆角、最终整体样条；旧新共用节点位置与viewport。MSB两条原坏边均直连；LSB红色长弧、蓝/橙连接成为连续曲线，绿/紫源端短竖stub造成的反曲也消除。仍有曲线更宽、个别dot直线在候选中浅弯的差异，符合允许路径不同的验收口径，不宣称像素相同。

| Logic View指标 | Graphviz dot | 最终候选 |
| --- | ---: | ---: |
| 节点 / 原边 | 1405 / 2169 | 1405 / 2169 |
| 最终曲线交叉 | 643 | 642 |
| 数学非直线边 | 8 | 5 |
| cubic段数 | 2179 | 2178 |
| 转向符号反复事件（0.2精度） | 1 | 0 |
| 累计绝对转角（弧度，0.2精度） | 4.668 | 6.292 |
| 总曲线长度 | 188245.44 | 192673.84（+2.35%） |
| 节点/箭头碰撞、自交、共线歧义、节点重叠 | 0 | 0 |

独立0.001精度复核完整，交叉仍642、硬违规0。最终与前一版本的节点逐字相同，仅5条目标边路径改变；没有更改语义、极性、槽位和命中区。所有排列、重复几何、输入不变性检查通过。上述样式数据是按声明精度展开的诊断，不是解析曲率证明。结论限于该adder Logic View；Standard虽然完成输出，评价达到1M展开段上限，且dot冷布局20秒超时，不能宣称该模式等质。

### Standard加法器实际效果补查

用户进一步要求查看Standard实施效果。已直接渲染同一`full_dot_spline/epfl-adder--standard/scene.svg`，不重新布局、不改几何；[总览与局部](../research/assets/aig_fast_layout_2026_11_29/adder_e2_standard_effect_v1.png)显示大片空白、密集跨层线束及反复弯折，当前视觉明确未通过。原SVG SHA256为`91a05f9a23d5b67b68c4dec02680a66b603bca3570e7ba2438660c2a3c76821c`。

两模式同为1405真实节点、2169边、257层，但Standard按逻辑level固定节点（本例PI在level0）、PO全部放最后一层；Logic允许前驱靠近使用者。Standard跨层跨度总和82308，逐层展开为80139个dummy，Logic分别2550/381。最终cubic数为163406对2178；Standard评价报告里的104279只是停止前已扫描的cubic数，不能当总数。

Standard排序15M搜索截断，NS辅助图163852节点/245903约束，在22个完整pivot后用完owner分配的约3.83M搜索额度，未最优、未进入LR平衡。632次taut请求没有一条完成接受（单边/共享配额回退），因此没有提供seed启动整体样条，许多长边仍使用逐层原路由；新样条选项被选中不等于本例实际用了新拟合。只有889条直线通过，其中长边2条。1M细分段评价中止后无法给出完整交叉/碰撞结论。本轮单次warm记录约2.91秒，采集时有并行验证，且缺失同模式完整dot参考，不作性能优势证据。

## 最终42项回归与反例

`full_dot_spline`覆盖12个内建图和9个原样EPFL BLIF、每例Standard/Logic，共42项。42/42完成几何，37项完成候选评价；这37项所有硬违规均0。i2c两模式、bar两模式达到20M候选检查上限，adder Standard达到1M展开段上限，**不把5项不完整评价的observed零当作通过**。冻结dot有3项冷布局超时、bar Logic评价不完整；双方完整可比36项。

自动筛查32项待视觉、9项拒绝、1项参考不可用；所有`acceptedReplacement`保持false。9项拒绝包括5个评价不完整以及reconvergent/ctrl/router/priority的Logic交叉退化。19项NS截断、10项排序截断、9项整体样条搜索截断均保留warning；它们返回完整可行快照或既有路径，不能据此声称已最优。

| EPFL BLIF | Standard交叉：候选 / dot | Logic交叉：候选 / dot | Logic线长比（候选/dot） |
| --- | ---: | ---: | ---: |
| ctrl | 3415 / 3556 | **3815 / 2683** | **1.841** |
| int2float | 8475 / 9662 | 7587 / 8163 | 1.264 |
| router | 1221 / 3406 | **1178 / 723** | **2.151** |
| cavlc | 56457 / 70579 | 56985 / 68004 | 1.160 |
| dec | 31550 / 60812 | 31574 / 56032 | 1.008 |
| priority | 44510 / 超时 | **13584 / 1590** | **15.688** |
| i2c | 评价不完整 / 155563 | 评价不完整 / 126478 | 不可用 |
| adder | 评价不完整 / 超时 | 642 / 643 | 1.024 |
| bar | 评价不完整 / 超时 | 双方评价不完整 | 不可用 |

同时对照同源码排序/NS、仅路由为`visible-taut`的`full_dot_source_ns`：37项完整评价中14项交叉增加、23项不变、没有减少。chain Standard55→493、Logic87→583；reconvergent Standard510→628、Logic134→1016（dot715）；ctrl Standard3169→3415、Logic3283→3815；router Standard895→1221、Logic1057→1178；adder642不变。相对更早E1-D5，chain两模式18的优势也已丢失。旧结果全部保留；不能用adder的成功掩盖推广退化。

实际查看[ctrl反例](../research/assets/aig_fast_layout_2026_11_29/ctrl_e2_spline_comparison.png)及[router反例](../research/assets/aig_fast_layout_2026_11_29/router_e2_spline_comparison.png)：候选的宽度、长连线与弯曲组织仍明显不如dot。只有穿节点检查及rank-plane次序约束，不能证明两层之间的边间交叉不增加；完整dot路由多边形/边间相对顺序还未移植，下一步须针对该边界作受控实验。priority、Standard大图的NS截断和merged virtual/rank模型差异是独立的未解决问题，不能全归咎于样条。

已定位一组明确反例：`chain--abc`中同源`n2→n123`（`n123:1`）与`n2→n124`（`n124:1`），旧taut相交0次、新整体样条2次。直接求解保存的首段cubic多项式，交点为约`(198.208679,6765.452553)`、`(2070.377120,6725.776701)`，求交残差小于1.5e-10，交点两侧差值变号；不是flatten假象。两交点都在源row中心6789.96与首个后继rank-plane6700.48之间：自由切线让同源曲线交换次序再换回，shape检查与后续rank-plane均放行，source-ray只阻止共线区间。下一项应依据`dotsplines.c`的`make_regular_edge / beginpath / endpath / maximal_bbox / neighbor / pathscross / rank_box / completeregularpath`构造包含端点扇出及层间区域的连续box通道，再接`routesplines_ → polygon → Pshortestpath → Proutespline`。仅切换row-slab也不能证明层间无新增交叉。

该[交叉反例证据](../research/assets/aig_fast_layout_2026_11_29/e2_spline_crossing_counterexample.json)保存了旧/新几何hash、边对、cubic控制点、求交残差/变号、rank信息和固定源码位置；完整几何留远端，可独立复核。

## 视觉复核后的配对性能与验证

待全矩阵、完整单测和图片渲染结束后，在mfs-remote单独执行`adder_dot_spline_paired`，五次warm重复；冻结参考DOT同轮重测。完整矩阵与配对运行的源码集合SHA256均为`229761e6359668b5e669b06303ce916a060983e202e5e41e9581bd513713ea87`，候选几何hash一致，6次参考几何hash一致且与冻结语义几何一致。该hash描述运行时快照；本轮结果写回文档及工具README发生在测量之后，未修改算法。

| 计时 | 候选布局内核 | Graphviz render+JSON API |
| --- | ---: | ---: |
| cold（ms） | 489.98 | 894.92 |
| warm中位数（ms，5次） | **398.90** | **820.72** |
| warm范围（ms） | 356.11–508.81 | 815.57–823.46 |

这一计时边界下耗时下降51.4%，约2.06倍；候选从冻结测量后输入开始，不包含字体/形状测量，Graphviz含测量与JSON输出，双方均不含生产Scene/SVG绘制和独立质量评价。**不是端到端等质性能承诺，也不是其它BLIF的加速证明。** 42项矩阵运行时有并行验证任务，只作为质量/完成性证据，不排名其时间。

最终`npm_test_dot_spline.log`为1859通过、1跳过、0失败，总1860，34.26秒；包含架构、确定性/fixture不变量、穷举NS与全重建消融、源码顺序探针、native样条探针、完整cubic/箭头/portal安全、预算原子回退、Worker原异常/cause、日志隔离等测试。默认产品`native-layered`全节点1024/4096/8192 benchmark均routed、违规0。此次只更改独立研究工具/测试/文档/语料，没有生产`src/`或发布输入变动；mapped和Windows release未重复运行，不将产品冒烟当AIG收益。

复现最终单例（完整42项增加builtin baseline并去掉case/view；输出必须新建）：

```sh
cd /home/wzh/my_code/netlistGraphBuilder/aig_fast_layout_20261129_e2
node tools/research/aig_fast_layout/run.mjs \
  --baseline /home/wzh/my_code/netlistGraphBuilder/aig_dot_baseline_20261129_0035/dc_runs/epfl_baseline \
  --output dc_runs/adder_dot_spline_reproduce --case epfl-adder --view abc \
  --ordering-policy dot-source --coordinate-policy dot-ns \
  --routing-policy dot-spline --portal-policy rank-plane \
  --remeasure-reference --repeats 5
```

本地保存[完整矩阵摘要](../research/assets/aig_fast_layout_2026_11_29/full_e2_spline_summary.json)、[配对样本](../research/assets/aig_fast_layout_2026_11_29/adder_e2_spline_paired_summary.json)。42项离线SVG图册 `review_e2_spline.tar.gz` 已按后续冻结决定留在[远端归档清单](../research/assets/aig_fast_layout_2026_11_29/freeze_archives.json)所列位置；图册17,287,889字节，SHA256 `fbb94b7f719eb1deccaf63971f2f93aa7c6fb5027db0c2d43497a543b162c7d9`，解压后打开gallery.html。完整几何、独立审计、原始日志及各轮消融都在远端E2的dc_runs。本E2实验结束时没有暂存、提交或推送；后续提交状态见冻结记录。
