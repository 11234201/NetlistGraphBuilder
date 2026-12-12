# AIG Graphviz dot 视觉与性能基线

日期：2026-11-29（Asia/Shanghai）。目标与确认口径见 [问题定义](../problem/aig_layout_baseline.md)。本报告记录参考引擎，不代表新后端已经完成或更快。

## 固定条件

- Graphviz 16.1.0 / Viz.js 3.31.0，使用项目 vendored WASM；字体 Arial 12，显示版本8。
- Standard：`nslimit=nslimit1=2`；Logic View（内部abc）：另加`mclimit=0.25`。完全沿用生产投影、几何适配与Scene SVG导出，无新优化。
- 每项独立Worker，初次1次+warm3次+逆序数组1次oracle；每次布局20秒硬预算，不自动更换策略或延时。
- 远端独立工作区：`/home/wzh/my_code/netlistGraphBuilder/aig_dot_baseline_20261129_0035`。
- 环境：Node v24.16.0，Linux 6.2.0-32-generic x64，Xeon Gold 6248R 3.00GHz（主机96逻辑CPU）；各case串行使用一个Worker。初始load average约1.24/0.92/0.67。该共享服务器结果不代表其他机器延迟承诺。
- HEAD `3e4995310474052c828a8e5345c31a0d600b0051`只是起点；当前工作树含其他任务修改。快照逐文件哈希保存于`snapshot_manifest.json`，采集另存实际源码树hash；不得用HEAD声称工作树干净。

## 可复跑入口

从仓库根目录执行（计算在mfs-remote，输出目录必须不存在）：

```sh
node --test tests/unit/aig_dot_baseline.test.js
node tools/research/aig_dot_baseline/run.mjs --output dc_runs/builtin_baseline
node tools/research/aig_dot_baseline/run.mjs \
  --corpus tests/fixtures/aig/epfl/manifest.json \
  --output dc_runs/epfl_baseline
node --test tests/unit/aig_epfl_corpus.test.js
```

工具说明见 [README](../../tools/research/aig_dot_baseline/README.md)。每个case保留源BLIF/DOT、投影DOT、源模型、Graphviz JSON、曲线几何、生产SVG、请求策略、计时和有界失败JSONL；主manifest保留vendor校验、源码哈希、环境、选中语料与策略；`artifacts.sha256.json`固定采集产物。

## 第一批基线结果

12类语料×2视图，24/24完成。shared DOT/BLIF在Standard和Logic View均语义与几何相等。所有完成项的重复与逆序输入检查通过，节点包围盒重叠筛查为0。

| 代表图 | 节点/边 | Standard warm中位数ms | Logic View warm中位数ms |
| --- | --- | --- | --- |
| shared-cone BLIF | 15 / 19 | 5.34 | 4.60 |
| 宽图 | 242 / 240 | 53.30 | 50.80 |
| 长链 | 163 / 161 | 222.23 | 298.96 |
| 深重汇聚 | 323 / 481 | 1811.96 | 1937.24 |
| 高扇出 | 242 / 240 | 52.91 | 55.49 |

原始输出：远端`dc_runs/builtin_baseline`；工具/运行时源码树SHA-256 `61ce0f2a55b3207c783edd4f2c8a69d2804c8d354b1bb93747585a97b87e842e`。

视觉初检：shared-cone、结构识别样例、names与Focused两模式共8图，正倒三角端口、椭圆AND、箭头、反相虚线、边界框与标签正常。Standard与Logic View的端口位置差异属于既有策略；不将它们相互比较成质量回归。

## EPFL扩展

官方EPFL固定commit `82d8cc6910419298e713a46644ed59fd3df53038`的9份原始BLIF均已收入[离线fixtures](../../tests/fixtures/aig/epfl/README.md)，附MIT许可、Git blob与SHA-256。原始`.names`均最多两输入，未调用ABC转换或优化逻辑。

9例×2view共18项：15完成、3项Standard的初次布局20秒超时。完整矩阵如下，单位为warm engine API中位数ms；超时不赋精确20秒再计算加速比。

| EPFL图 | 显示节点/逻辑边 | Standard | Logic View |
| --- | --- | ---: | ---: |
| ctrl | 208 / 374 | 153.72 | 91.71 |
| int2float | 278 / 527 | 201.21 | 202.41 |
| router | 348 / 544 | 917.09 | 448.38 |
| cavlc | 714 / 1397 | 1026.43 | 737.51 |
| dec | 568 / 864 | 204.94 | 220.30 |
| priority | 1114 / 1964 | 超时 | 1680.93 |
| i2c | 1632 / 2826 | 6876.31 | 2437.45 |
| **adder（128位）** | **1405 / 2169** | **超时** | **828.60** |
| bar | 3599 / 6800 | 超时 | 5478.24 |

远端结果`dc_runs/epfl_baseline`，源码树hash与第一批相同。全部完成项的排列/重复检查通过，bbox重叠筛查为0。三个失败都明确为`layout-cold`，`AIG_BASELINE_TIMEOUT`、case/view/job、原始超时stack保存到各自`failure.jsonl`，采集进程以exit 1结束。整个基线合计42项尝试、39项完成、3项保留失败；“基线已建立”不表示所有参考图均能在预算内完成。

加法器核查：原始BLIF接口为`a[0..127]`、`b[0..127]`、`f[0..127]`和`cOut`；生产归一化为1020 AND / 256 PI / 129 PO。独立布尔求值对109组零值、全1、长进位、字节/字边界、固定种子向量，与129位BigInt `a+b`全部一致。官方配对AIG与远端已有mockturtle的`adder.aig`逐字节相同；当前仓库此前未收录对应BLIF，已检索旧聊记录尚不能证明用户某次历史性能对比使用的就是该文件，不能混用旧耗时。

## 可查看的基线资产

- 完整图册 `visual_reference_v1.tar.gz` 约4.3MB，已按冻结决定保存在[远端归档清单](../research/assets/aig_fast_layout_2026_11_29/freeze_archives.json)所列位置；展开后打开`visual_reference_v1/gallery.html`。包含39份完整生产SVG、42项outcome、3项失败、环境/版本/源码manifest、来源许可及哈希。没有改图或简化边。展开约55MB，完整原始几何JSON仍在上述远端任务目录。
- [基础图形预览](../research/assets/aig_dot_baseline_2026_11_29/builtin_preview.png)；[EPFL整图概览](../research/assets/aig_dot_baseline_2026_11_29/epfl_preview.png)；[EPFL局部细节](../research/assets/aig_dot_baseline_2026_11_29/epfl_detail_preview.png)。局部预览只改变SVG查看窗口，未重新布局或删除原图内容。
- [基础指标](../research/assets/aig_dot_baseline_2026_11_29/builtin_summary.json)；[EPFL指标](../research/assets/aig_dot_baseline_2026_11_29/epfl_summary.json)。压缩包SHA-256：`c87945948fcf18c54a7e46959fe7bbad957ef20d442628afd8c5e361dc1b52eb`。

EPFL概览显示明显的尺度问题：adder的Logic View跨约26101×24611坐标单位呈长斜向展开，bar约43713×1241，非常扁宽。在“整图适配窗口”下文字不可读，这是必须保留的Graphviz参考局限，不能把“计算完成”误写成“全图缩略可读”。未来后端需要比较完整图组织和局部阅读效果；局部细节的视觉检查不替代所有曲线的自动碰撞评价。

## 验证与指标限制

- 基线工具专项7/7、EPFL来源/算术专项2/2、准备器Python失败测试4/4通过；最终实验源码快照`npm test`共1709项，1708通过、1跳过、0失败。采集使用固定快照，其他聊天持续修改的本地工作树不冒充该已测快照。工具/文档变更不改变生产布局，未重跑Netlist mapped/release。
- 自动验证覆盖身份、端点、标签、箭头、BT方向、Standard分层、反相虚线、输入槽、命中区、重复/排列、配对格式；负对照覆盖缺边、端点错误、箭头缺失、极性错误。Worker失败、原因链、独立超时、取消、旧phase、日志故障与禁止覆盖均有专项测试。
- `engineCold/Warm`包含`viz.render`与JSON解码，不是纯WASM算法时间；Node Scene导出不等于浏览器首帧。
- 3个warm样本仅作为初始参考，其P95等于最大样本，不能当作稳定尾延迟。RSS是整个Node进程历史峰值/快照，不是逐case隔离峰值。
- 曲线交叉数、曲线穿节点数尚未实现，指标为null；bbox筛查不能替代真实形状/曲线几何验证。当前结果不是完整候选质量评价器。
- 预览由CairoSVG2.9.1/Pillow12.3.0生成；远端`fc-match Arial`解析为Liberation Sans Regular。字体替换与真实浏览器差异需后续单列验证。完整SVG与曲线坐标保留为权威参考，不以缩略图无异常声称任意图可读。局部检查中ctrl和bar的通道非常密集，这是参考结果的一部分，并非已经证明每条线可轻松追踪。

后续路线见 [研究路线](../plans/roadmap.md)；需补真实大图留出集、独立曲线评价、阶段剖析后才开始受控优化。

## 2026-12-12 大图 Shell 协作基线

在 mfs-remote 的 /home/wzh/my_code/netlistGraphBuilder/large_shell_1m_1212/base 上以 e9315415 加入探针，保持运行时代码不变。使用 Node 24.16、Chrome、Tcl、AnchorLayered。端到端时间从 Node 写 Tcl 到收到 onRendered 后第二个动画帧的通知，含 CDP 通知成本。下表单位为毫秒。每个数据集执行一次，服务器同时有其他负载。

| 设计 | Whole 节点 | Whole | 首次聚焦 | 深度更新 | 同步返回 | 五任务队尾 | 帧间隔 P95 | TBT | 选区回传 P95 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 10K 合成 | 10,100 | 18,910.7 | 5,120.0 | 8,157.0 | 8,230.4 | 11,383.2 | 71.9 | 553 | 397.7 |
| soc_opt_demo_large | 3,547 | 33,897.2 | 4,354.7 | 7,092.1 | 7,218.8 | 14,954.9 | 109.9 | 592 | 299.0 |

原始报告在上述目录 dc_runs/large_shell_baseline 下的 interaction-synthetic-e8SEKP/report.json 和 interaction-yosys-aM7GRH/report.json。复测用 npm run benchmark:large-shell-baseline。改造后代理与基线的设计、ROI 大小和并发负载不同，不据此直接推断加速比。
