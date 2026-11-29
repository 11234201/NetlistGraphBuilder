# AIG 自研布局布线研究冻结记录

日期：2026-11-29（Asia/Shanghai）。状态：**按用户要求冻结，停止继续优化，保留以后恢复使用的入口**。冻结标记为 `aig-layout-research-freeze-20261129`。这次提交保存研究成果，不代表性能目标已达成或生产集成完成；当前产品 AIG 继续使用 Graphviz，Simple 冻结范围不变。

## 冻结内容

- [自研布局源码](../../tools/research/aig_fast_layout/README.md)、[Graphviz 基线工具](../../tools/research/aig_dot_baseline/README.md)、[统一 API 性能工具](../../tools/research/aig_provider_performance/README.md)，以及对应单元测试。
- [EPFL 原始 BLIF、许可证和来源哈希](../../tests/fixtures/aig/epfl/manifest.json)，包含 128 位加法器。
- [E3 视觉报告](../experiments/aig_fast_layout_e3.md)、[最终端点对比图](../research/assets/aig_fast_layout_2026_11_29/endpoint_review_v1/index.html)、[P1 保真优化](../experiments/aig_fast_layout_p1.md)及[P2 完整性能报告](../experiments/aig_fast_layout_p2.md)。早期基线、消融和失败报告一起保留。
- Git 保存源码、测试、报告、数值摘要及 PNG 预览。完整几何、原始 JSONL、CPU profile 和大型 SVG 图册留在原远端研究目录。四个历史图册的位置、大小与 SHA-256 见[归档清单](../research/assets/aig_fast_layout_2026_11_29/freeze_archives.json)；冻结时逐项核对远端字节，已有本地副本仅作忽略的便利缓存。

冻结的 P1 布局模块共 48 个文件，指纹为 `3a47bfd145aa9e8d172a65090d8188bf632ad1b4bea5a4565456fd556e76bb1e`，逐文件哈希保存在[P2 manifest](../research/assets/aig_fast_layout_2026_11_29/performance_p2_v1/api_manifest.json)。`core_curve_geometry.mjs`、`core_visibility.mjs` 原含 CRLF；仅对这两个文件设置 Git 原字节保留，避免检出时归一化换行破坏历史指纹。算法和既有 README 均未为本次归档改写。

## 已验证结果与限制

用户已初步验收 E3 `dot-box` 视觉。P1 的 42 项完整几何及全部统计与验收版相同；P2 的 18 项 EPFL、108 个正式样本及 36 个预热也保持冻结几何与统计。

统一 model→geometry 口径下，Standard 128 位 adder 为候选 35.509 秒 / dot 64.935 秒；18 项只有 2 项中位数更快，priority Standard 的微弱优势尚不稳定，其余 16 项更慢。9 项 Logic 的逐例中位数之和为 27.941 / 11.969 秒，候选约为 dot 的 2.33 倍。该合计不是一次批处理实测。

当前候选为混合流程：为保留验收测量，每次先完整运行原记录来源的 Graphviz，再执行自研布局。前置费用已全部计入 P2；无边测量会使 17/18 项输入漂移，尚无独立节点测量方案。自研核心自身也存在坐标、通道布线与排序成本，不能把去掉前置 dot 等同于实现全面提速。未完成生产 provider 接入、独立内存评估或浏览器端到端性能验收。

最新 P2 验证为 `npm test` 1951 通过、1 跳过、0 失败，20 项专项通过，架构检查无违规。P1 的 47 项 full-node mapped 和产品三档 benchmark 属于先前兼容性证据。冻结仅改归档/状态文档与两项字节保留规则，沿用已完成的测试；新增核对文档链接、暂存范围、源码/语料指纹及归档哈希，不重跑性能来改写结论。

## 恢复入口

收到新的恢复需求后，可从该标记建立独立工作区：

```sh
git worktree add -b codex/aig-layout-resume ../netlistGraphBuilder-aig-resume aig-layout-research-freeze-20261129
```

先阅读本记录与 P2 报告，核对 manifest 的源码、vendor、原始输入、验收选项及测量来源。继续在 `mfs-remote` 上构建、测试与计时，使用新的输出目录，原记录只读保留。复现命令见[统一 API 工具说明](../../tools/research/aig_provider_performance/README.md)。以下历史完整资产不是 Git 内附件，恢复严格历史对照需要能够访问远端目录：

| 资产 | `mfs-remote` 路径 |
| --- | --- |
| 已验收 42 项几何与测量 | `/home/wzh/my_code/netlistGraphBuilder/aig_fast_layout_20261129_e3_endpoints/dc_runs/full_quality_dot_box_v1` |
| 原始 EPFL dot 基线与超时 | `/home/wzh/my_code/netlistGraphBuilder/aig_dot_baseline_20261129_0035/dc_runs/epfl_baseline` |
| 三项 Standard 延长诊断参考 | `/home/wzh/my_code/netlistGraphBuilder/aig_fast_layout_20261129_e3/dc_runs/phase_reference_v1` |
| P1 源码冻结及配对结果 | `/home/wzh/my_code/netlistGraphBuilder/aig_fast_layout_20261129_p1/dc_runs/p1_paired_v1` |
| P2 完整 API 比较与日志 | `/home/wzh/my_code/netlistGraphBuilder/aig_fast_layout_20261129_p2/dc_runs/p2_epfl_api_v1` |

历史默认参数和示例不全等于最终验收配置；恢复时以 manifest 中规范化选项为准，尤其是 `quality` 工作配置和 `dot-box` 端点策略。旧版仅核心计时不能替代 P2 完整 API 口径。若后续改变测量或布线规范，应独立验证视觉、语义、排列不变性和失败路径，不覆盖原验收证据。

本记录覆盖[研究路线](roadmap.md)和执行历史中较早的“继续优化”“下一步”等安排；在用户提出新需求前不继续推进该研究分支。
