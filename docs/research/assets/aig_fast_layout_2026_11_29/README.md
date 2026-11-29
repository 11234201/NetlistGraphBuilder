# AIG E1 / E2 可复核产物

**2026-11-29 已按用户要求冻结。** 当前验收状态及恢复入口见[冻结记录](../../../plans/aig_fast_layout_freeze.md)，最新视觉和性能分别见[E3](../../../experiments/aig_fast_layout_e3.md)、[P2](../../../experiments/aig_fast_layout_p2.md)。以下 E1/E2 内容保留为历史；所有 `.tar.gz` 图册留在 `mfs-remote`，准确路径及哈希见[归档清单](freeze_archives.json)，不纳入 Git。

## 当前E2：源码排序、NS坐标、整体样条

最终显式配置为`dot-source / dot-ns / dot-spline / rank-plane`。128位adder Logic的主体、首尾及全部曲边已实际复核，达到了dot同类视觉风格；其它图仍有明确退化，尚未替换生产后端。完整结论见[E2报告](../../../experiments/aig_fast_layout_e2.md)。

- [加法器曲边三列图](adder_e2_spline_curve_detail.png)：左dot、中前一版局部圆角、右整体样条；旧新同位置和尺度。
- [加法器首尾](adder_e2_spline_endcaps.png)、[全图与主体](adder_e2_spline_comparison.png)：左dot、右最终候选。
- [Standard加法器实际总览与局部](adder_e2_standard_effect_v1.png)：大量跨层线束与弯折仍在，视觉未通过；不是上述Logic结果。
- [ctrl](ctrl_e2_spline_comparison.png)、[router](router_e2_spline_comparison.png)：保留实际退化图，不只展示加法器。
- [层间新增交叉的独立证据](e2_spline_crossing_counterexample.json)：同源边对旧0/新2，包含控制点、真实多项式交点、残差和源码对应。
- [最终42项摘要](full_e2_spline_summary.json)：42项计算完成、37项评价完整；交叉退化与5项评价不完整明确记录。
- [最终加法器配对样本](adder_e2_spline_paired_summary.json)：同轮5次warm，398.90ms对dot820.72ms；候选不包含独立字体测量，不是端到端加速。
- 完整42项离线SVG图册 `review_e2_spline.tar.gz`（[远端归档清单](freeze_archives.json)）：解压打开gallery.html。17,287,889字节，SHA256 `fbb94b7f719eb1deccaf63971f2f93aa7c6fb5027db0c2d43497a543b162c7d9`。

最终源码快照hash为`229761e6359668b5e669b06303ce916a060983e202e5e41e9581bd513713ea87`，矩阵和配对一致。完整原始几何、测量和日志留在`/home/wzh/my_code/netlistGraphBuilder/aig_fast_layout_20261129_e2/dc_runs/`。

`full_e2_summary.json`、`adder_e2_paired_summary.json`是早期dot排序+NS+局部圆角的阶段结果；`full_e2_source_summary.json`是源码排序但尚未整体拟合的消融；无`spline`后缀的E2图片均是对应历史阶段，不能和最终性能组合。旧图与数据不覆盖。

## E1历史产物

本目录初始文件对应 E1-D5（远端归档名 `full_dot_final`）；不是视觉验收通过声明。用户指出残留长边连续S弯后，D6继续修正路由，修订产物将使用独立名称保留前后对照。

最新D9修订：`adder_d9_detail.png`三列依次为Graphviz、D5、D9，同一节点及尺度。`adder_d9_paired_summary.json`、`full_d9_summary.json`和`adder_d5_d9_style_summary.json`保存对应指标。`review_d9.tar.gz`包含D9全42项SVG/结果/图册，15,843,277字节，SHA256 `69ca739a5a51fa7d4f602292658e19bcc54e225f38c14bedc8ca3c37798d70a0`。D9仍有明显视觉不足及其他图交叉回退，未设默认；下列无D9后缀文件保留D5原样。

- `adder_detail.png`：同一n409节点、相同700×500图形单位窗口；左Graphviz，右D5原型。
- `adder_comparison.png`、`ctrl_comparison.png`、`router_comparison.png`：全图加同节点局部。
- `full_summary.json`：42项D5完整指标，含交叉退化、评价不完整及参考超时。
- `adder_paired_summary.json`：D5加法器同轮5次候选/Graphviz API样本。
- `review.tar.gz`：42项候选/可用参考SVG、逐项outcome/日志、summary/manifest、EPFL许可和gallery.html；解压后离线打开图册。

归档大小15,727,207字节，SHA256：`21cb1bc636c9d362cc9159763df2c626ddd24cc6f48bbb13a119d0888f709624`。

原始几何、测量、所有失败日志和各轮消融留在
`/home/wzh/my_code/netlistGraphBuilder/aig_fast_layout_20261129_e1/dc_runs/`。
PNG由远端CairoSVG2.9.1/Pillow12.3.0渲染，Arial使用Liberation Sans回退；不是浏览器首帧测试。两侧使用同一渲染器和相同尺度的局部窗口。图片不修改布局几何。

算法、统计与计时边界见[实验报告](../../../experiments/aig_fast_layout_e1.md)：候选时间不含独立字体测量；交叉数接近不能代替曲线观感与全用例验收。
