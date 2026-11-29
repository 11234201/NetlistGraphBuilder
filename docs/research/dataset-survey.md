# AIG 布局基线语料

2026-11-29。计划使用仓库内已拥有的 ABC DOT/BLIF 成对真实样例、命名/极性/共享逻辑样例、Focused 派生视图，以及确定性生成的宽层、长链、深重汇聚、高扇出压力图。源文件、生成参数、查询范围与哈希进入每次 manifest。

## 已核查来源与选择

| 语料 | 来源 / 用途 | 分布与限制 |
| --- | --- | --- |
| `tests/fixtures/aig/shared_cone.dot` / `.blif` | 仓库已有 ABC 导出配对；核查格式间拓扑、极性与几何一致 | 真实工具生成但规模小；不能推导大图性能 |
| `tests/fixtures/aig/duplicate_and.*` | 重复结构但身份不同的 AND | 防止结构合并被误认为优化 |
| `tests/fixtures/aig/escaped_labels.blif` | 转义名称、标签完整性与渲染 | 标签几何不能仅依据画布缩略图判断 |
| `tests/fixtures/aig/structure_analysis.blif`、`examples/aig_structure_demo.blif` | XOR/XNOR/MUX 与重汇聚、共享逻辑 | 保留原始 AND 图，不替换为逻辑块 |
| `examples/aig_mapped_names.blif` | 原始名/映射名显示 | 源身份与展示文本分别记录 |
| Focused 派生视图 | 从已固定真实图以固定根和深度提取 | 单独记录查询和边界节点；不与 Whole 混合求加速 |
| wide / chain / reconvergent / high-fanout | 仓库 benchmark 组织方式的确定性生成器，size=80 | 有意隔离拓扑特征；规模参数并不等于节点数 |

上述首批资料均已随用户仓库提供；用户随后要求的开源扩展单列于下节。输入字节 SHA-256、规范化图哈希、生成器源码哈希和查询配置由采集 manifest 保存；不要仅以文件名或 Git HEAD 替代它们。

采集两种 view：`standard` 和 `abc`（产品名 Logic View）。生产默认为 Logic View；两者均为正式参考，不将任一模式偷偷换成另一模式来获得速度。每个 case 的初次与 warm 次数分开保存。

## 尚未覆盖

当前首批语料不包含用户实际大型 AIG、随机广泛拓扑、完整 `.level` 输入偏移组合、全量 Show Path、真实跨平台字体与浏览器端首帧。它建立可复跑的初始参考集，不构成未来后端大规模发布验收。后续必须增加独立留出集与真实大图，保持本批原始结果不可变。

## 2026-11-29 增补：用户要求的开源 BLIF 语料

本节更新上文首批仅仓库内数据的范围：用户要求丰富开源 BLIF 用例并纳入此前使用的 128 位加法器。选用官方 [EPFL combinational benchmarks](https://github.com/lsils/benchmarks/tree/82d8cc6910419298e713a46644ed59fd3df53038) 的原始数据，固定提交 `82d8cc6910419298e713a46644ed59fd3df53038`，不选 `best_results` 中持续变化的优化获胜实现。[固定 LICENSE](https://github.com/lsils/benchmarks/blob/82d8cc6910419298e713a46644ed59fd3df53038/LICENSE) 为 MIT；来源、Git blob 和内容 SHA-256 随 manifest 保存。

| case | 固定源码路径 | 原始字节数 | 覆盖结构 |
| --- | --- | ---: | --- |
| epfl-ctrl | random_control/ctrl.blif | 5739 | ALU 控制、多输出共享逻辑 |
| epfl-int2float | random_control/int2float.blif | 6984 | 编码与数据转换 |
| epfl-router | random_control/router.blif | 9369 | 路由选择/控制 |
| epfl-cavlc | random_control/cavlc.blif | 23118 | 编码控制、重汇聚 |
| epfl-dec | random_control/dec.blif | 14042 | 8 输入、256 输出译码 |
| epfl-priority | random_control/priority.blif | 28185 | 优先编码、长依赖 |
| epfl-i2c | random_control/i2c.blif | 40779 | 控制器组合逻辑部分 |
| epfl-adder | arithmetic/adder.blif | 31721 | 128 位加法器，256 输入、129 输出 |
| epfl-bar | arithmetic/bar.blif | 103384 | 桶形移位、MUX 网络 |

合计原始 BLIF 263321 bytes；另保存 LICENSE 与 adder.aig 用于身份核对，不下载 MtM 或整库。原始 BLIF 保存在 `/home/wzh/open_source/epfl-aig-layout-82d8cc6/`；运行输入和 manifest 保存于 `/home/wzh/my_code/netlistGraphBuilder/aig_dot_baseline_20261129_0035/dc_runs/epfl_corpus/`。每个文件下载后与官方固定 Git blob SHA-1 核对，再生成 SHA-256。现有文件不同则拒绝覆盖。

准备器：[prepare_epfl_aig_corpus.py](../../tools/research/prepare_epfl_aig_corpus.py)。原始 flat BLIF 的 `.names` 最多两输入时保留原字节；仅出现更多输入时才用 ABC `read_blif; strash; write_blif` 转换，并单独保留原始与派生哈希。不运行 rewrite、balance、resyn。生产导入与后续几何采集还须实际执行，不能把下载成功记成布局通过。

```sh
cd /home/wzh/my_code/netlistGraphBuilder/aig_dot_baseline_20261129_0035
python3 tools/research/prepare_epfl_aig_corpus.py \
  --source-dir /home/wzh/open_source/epfl-aig-layout-82d8cc6 \
  --output dc_runs/epfl_corpus \
  --abc /home/wzh/my_code/netlistGraphBuilder/aig_visualization_research_20261114/same_aig_comparison/abc_build/abc \
  --compare-adder /home/wzh/open_source/mockturtle/experiments/benchmarks/adder.aig
python3 tools/research/test_prepare_epfl_aig_corpus.py
```

远端已有 mockturtle 语料的 `adder.aig` Git blob 为 `08d4902faaaa4f55616d0e5288e4d583a8e219c4`，与上述固定 EPFL `arithmetic/adder.aig` 官方 blob 一致；AIGER 头为 `aig 1276 256 0 129 1020`。这证明两个具体文件相同，不独自证明它就是某次旧对话实际导入的文件，旧对话身份另行核对。

准备边界失败验证 4/4 通过（远端 Python）：损坏源哈希拒写、原字节复制/已有输出保护、跨行多输入与时序指令拒绝、CLI 原始异常/调用栈/operation/code/commit 单次 JSONL 导出。日志使用现有 `TerminalLog`，不记录网表正文。

### 增补语料准备结果

9/9 原始 BLIF 的 `.names` 最大 fanin 均为 2，全部保持原始字节，未执行 ABC 转换或逻辑优化。全部经真实 `importAigSource` 成功导入；实际规范化节点/边为：ctrl 208/374、int2float 278/527、router 348/544、cavlc 714/1397、dec 568/864、priority 1114/1964、i2c 1632/2826、adder 1405/2169、bar 3599/6800。它们是生产规范化图计数，不是 README 中的 LUT 数。

结果：远端 `dc_runs/epfl_corpus/manifest.json` 和 `import-verification.jsonl`。准备器利用已有固定哈希缓存再次执行通过；不需要联网，也不覆盖内容不同的文件。`adder.aig` 官方副本和既有 mockturtle 副本实际逐字节相等，SHA-256 均为 `60a28c90dc413ab479e07aba13185ae71ab7ffd3fd256c5e631212ee46170bcd`。

失败历史：首次 raw GitHub 网络请求在第 7 例发生 `URLError: Network is unreachable`，完整原异常保留于 corpus `logs/aig-corpus-1795884064981-499136.error.jsonl`。第二次按原固定版本恢复后完成；期间通过 GitHub connector 获取缺失文件的小型临时中转与第二次完成交错，三个补传文件均核对为相同 Git blob，未改变原始输入。本地 176KB 中转文件已删除。保留首次失败，不能写成首次网络下载全部成功。

以上只证明数据来源、完整性与生产导入；两视图的布局、图册、超时与质量结果仍由主基线采集报告给出。

为使后续基线完全离线可复跑，9个小型原始BLIF、MIT许可证及manifest已收录到 [`tests/fixtures/aig/epfl`](../../tests/fixtures/aig/epfl/README.md)，合计约274KB。它们是任务明确要求的固定输入；原始大型几何/日志仍留在远端。
