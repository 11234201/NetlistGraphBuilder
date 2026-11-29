# AIG 分层布局方法研究

访问日期：2026-11-29。用户目标为与 Graphviz dot 相同的视觉风格及布局质量，允许不同坐标/曲线。代码对应关系见 [开源实现调研](open-source-landscape.md)，实验路线见 [roadmap](../plans/roadmap.md)。仅使用论文作者、期刊与项目官方来源。

## 1. Graphviz 的质量目标和阶段划分

Gansner、Koutsofios、North、Vo，*A Technique for Drawing Directed Graphs*，IEEE Transactions on Software Engineering，1993。[Graphviz 官方全文](https://graphviz.org/documentation/TSE93.pdf)。

- **论文事实：** 四阶段分别处理秩、层内次序、具体坐标和样条。布局目标包括方向明确、减少交叉/急转、较短连线、对称平衡；它们相互冲突，不能同时全局最优。
- **与本任务关系：** 新布局器只保留相同节点外观远远不够。层次清楚、共享逻辑布局、曲线走向和紧凑度也属于“效果一致”的研究范围。坐标阶段与样条阶段需要独立验证，不能只统计层内交叉代理分数。
- **适用限制：** 这是算法基础，不是 Graphviz 16.1.0 每条实现路径的证明。论文速度和历史硬件不能用作当前浏览器性能承诺。
- **可验证实验：** 固定排序，再替换坐标阶段，观察面积、边长、曲线质量；固定位置后替换样条，隔离排序变化与路由变化。

## 2. Brandes–Köpf 坐标分配及勘误

Brandes、Köpf，*Fast and Simple Horizontal Coordinate Assignment*，GD 2001，LNCS 2265，31–44（卷出版于 2002）。[作者单位全文](https://kim246.wwwdns.kim.uni-konstanz.de/publications/bk-fshca-01.pdf)，[作者发表目录与早期勘误](https://www.inf.uni-konstanz.de/exalgo/members/brandes/publications/)。

- **论文事实：** 在给定分层和层内次序的条件下，使用对齐块与压紧获得坐标；其线性时间结论是这一子问题的结论。
- **与本任务关系：** 与现有 ELK/AnchorLayered 的四方向候选天然对应。AIG 形状有限，适合检验专用间距与对齐策略。
- **适用限制：** 不解决层内排序、样条避障、节点形状裁剪或完整布局的最坏时间；不能据此声称整个后端线性。

Brandes、Walter、Zink，*Erratum: Fast and Simple Horizontal Coordinate Assignment*，2020。[作者提交全文入口](https://arxiv.org/abs/2008.01252)。该勘误指出两个原算法问题，其中一个修正并非仅更改单个条件。后续实现应以修正算法及已有测试为参考，并独立检查块/类位移和不重叠；不能照抄旧伪代码而忽略勘误。本轮不判定当前 BK 存在缺陷，不借文献阅读修改共享模块。

## 3. 稀疏长边表示

Eiglsperger、Siebenhaller、Kaufmann，*An Efficient Implementation of Sugiyama’s Algorithm for Layered Graph Drawing*，JGAA 9(3)，305–325，2005。[期刊全文](https://www.jgaa.info/index.php/jgaa/article/download/paper111/2849/2656)。

- **论文事实：** 传统跨层长边拆分可能产生大量 dummy。论文提出稀疏归一化及配套的排序/坐标算法，在其问题和算法假设下将空间降至 `O(V+E)`，运行时间为 `O((V+E) log E)`。
- **与本任务关系：** 当前 `proper_graph.js` 逐中间层生成 dummy，可先测 `D = sum(max(0, targetRank-sourceRank-1))` 与实际相位时间的关系。只有证明放大显著，才投入稀疏版本。
- **适用限制：** 稀疏表示要求排序与压紧一起理解跨层段，不能简单删 dummy 后继续调用原算法，也不能省略长边对交叉的贡献。论文结论不涵盖本项目所有端口/标签/样条处理。
- **可验证实验：** 相同输入、分层和种子，对照完整 proper 与稀疏表示的排序结果/质量、内存和阶段时间；深链、跨层扇出与重汇聚分别报告，保留不受益图形。

## 4. ELK 的工程化组织与样条边界

Sören Domrös，*Layered (overview)*，2025-08-21。[ELK 官方文章](https://eclipse.dev/elk/blog/posts/2025/25-08-21-layered.html)。该文介绍五阶段及其可选策略，便于将实验限定在单一职责；不能仅凭策略名推导质量等价。本文的源码核查固定在 `28e5173243cab0cf4e2c9816c803bc0d5c47ab24`，没有把动态网页视作固定版本源码。

样条细节以固定 [SplineRoutingMode](https://github.com/eclipse-elk/elk/blob/28e5173243cab0cf4e2c9816c803bc0d5c47ab24/plugins/org.eclipse.elk.alg.layered/src/org/eclipse/elk/alg/layered/options/SplineRoutingMode.java) 与 [FinalSplineBendpointsCalculator](https://github.com/eclipse-elk/elk/blob/28e5173243cab0cf4e2c9816c803bc0d5c47ab24/plugins/org.eclipse.elk.alg.layered/src/org/eclipse/elk/alg/layered/intermediate/FinalSplineBendpointsCalculator.java) 为依据。曲线柔和程度、控制点数量与避障之间存在取舍；需将曲线节点穿越、平行边可辨识性、端点切向和箭头位置列入检查。

## 研究顺序与尚未证明的事项

1. 先记录固定生产 Graphviz 的最终几何、两种视图和失败，用同口径完整流水线计时。
2. 再做相位分析，验证长边展开、排序或坐标求解何者主导；不能因论文匹配直觉直接启动全部重写。
3. 优先单独试验“排序/坐标”，最后攻样条。每个候选均与未改动的 Graphviz 结果并排评审，采用质量门槛后再比较速度。

本轮文献调查没有建立大规模真实 AIG 的性能分布，没有证明将 Java/JS 改写为 C++/WASM 会提高速度，也没有证明某个参考算法能同时达到所有质量指标。公开一手全文可访问，无需用户补充下载论文。
