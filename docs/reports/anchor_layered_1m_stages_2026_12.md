# 百万门网表的 AnchorLayered 布局布线实测

2026-12-13 · 代码快照 `56c9a825` · [布局性能基线](../plans/anchor_layered_performance_2026_12.md) · [百万门输入来源](../../tools/prepare_1m_benchmarks.md)

## 结论

**百万门全图首先受限于 P0 的内存和整图序列化。** `bp_quad` 三个阶段和 `netcard` 都未完成全图布局。proc 首轮在图准备期间分配失败，主动回收后与其余三图一样，在 P0 触发单字符串长度限制。四图均未到达 P5，没有全图布线完成时间。用分块摘要继续诊断，`netcard` 在 P1 反复扫描待选集合，`bp_quad` mapped 在重建最大分量时内存分配失败。

**在能跑完的模块中，少数慢例决定了总耗时。** 计入加时复测后，三个阶段都成功的 486 个模块中，长边展开、排序和合并合计占主区间的 36%–49%，规范化与排序键占 20%–23%，P5 布线占 7%–11%。建议依次处理摘要与峰值内存、P1 反复扫描、长边展开和排序。

## 整芯片扁平全图

用同一份 `bp_quad` RTL 比较三个综合阶段。proc 保留过程转换后的逻辑，coarse 做粗粒度综合，mapped 映射到 Nangate45 标准单元。另用已经扁平化的 `netcard` 作独立对照，现有语料只提供它的 mapped 网表。表中的叶实例含 SRAM，显示图还可包含端口、赋值、Hub 和适配节点。

从准备好的显示图进入 [layoutProductGraph](../../tools/layout_product_graph.mjs) 开始计时。计入节点几何测量、端口转换和布局内部校验。排除文件读取、解析、构图、Buses 投影、Worker、Shell 和渲染。失败时截到首个异常，排除事后长度统计。RSS 为整个 Node 进程的峰值，包含图准备及事后诊断。各项按未取整时间独立四舍五入，分项合计可能相差 0.01 s。

| 设计与阶段 | 叶实例 | 显示节点 / 边 | 进入布局至失败 | 峰值 RSS | P0 JSON 码元 / 上限倍数 |
| --- | ---: | ---: | ---: | ---: | ---: |
| bp_quad proc（回收后复测） | 1,083,723 | 1,836,348 / 3,400,693 | 141.68 s | 19.26 GiB | 4,396,141,145 / 8.19× |
| bp_quad coarse | 638,819 | 1,471,956 / 2,494,361 | 123.40 s | 19.56 GiB | 3,423,383,313 / 6.38× |
| bp_quad mapped | 1,037,494 | 1,499,785 / 2,840,941 | 136.65 s | 20.09 GiB | 3,696,024,029 / 6.88× |
| netcard mapped | 982,258 | 1,029,662 / 1,933,885 | 74.52 s | 11.42 GiB | 2,725,742,925 / 5.08× |

proc 首轮在投影期间报 `std::bad_alloc`，峰值 19.38 GiB，进程映射条目数 65,532，已触及主机 `vm.max_map_count=65530`。复测保留相同 38,000 MiB 老生代配额、输入和布局逻辑，使用 `--no-decommit-pooled-pages --expose-gc`，在构图后、投影后和规范化前主动回收。表中包含布局区间内 7.42 s 的主动回收，不能直接用这三个时间比较阶段快慢。没有修改系统参数。

### 第一处限制在 P0 的整图摘要

[createCanonicalGraph](../../src/layout/anchor_layered/ir.js) 规范化节点、端口、边和物理网络，完成 `validateP0` 后用 `inputDigest(JSON.stringify(canonical))` 算摘要。当前 Node 的单字符串上限为 536,870,888 个 UTF-16 码元。逐项序列化并加上键名、分隔符和括号后，单是 `bp_quad` mapped 的边数组就需要 1,982,964,407 个码元。这里抛出 `RangeError: Invalid string length`，尚未调用这次 SHA-256，增大堆配额不能消除单字符串上限。

| 全图 | 入口到规范化前 | 构造规范图到校验前 | P0 校验 | 校验后至抛错 |
| --- | ---: | ---: | ---: | ---: |
| bp_quad proc（回收后复测） | 99.15 s | 19.55 s | 11.18 s | 11.80 s |
| bp_quad coarse | 79.62 s | 19.43 s | 14.03 s | 10.32 s |
| bp_quad mapped | 71.18 s | 41.61 s | 13.41 s | 10.45 s |
| netcard mapped | 45.18 s | 13.06 s | 7.87 s | 8.42 s |

[布局入口](../../src/layout/anchor_layered/index.js) 在 P0 后才划分连通分量。即使输入有多个分量，也要先处理整图。随后 [结构排序键](../../src/layout/anchor_layered/structural_ordering_key.js) 还会序列化分量，[摘要实现](../../src/layout/anchor_layered/input_digest.js) 会再分配 UTF-8 和填充缓冲区。修复要覆盖这两处摘要及编码过程。

### 分块摘要对照实验

仅在远端诊断进程通过模块加载钩子替换两处 JSON 摘要输入。按原键顺序逐条编码，保留分隔符，用 Node 增量 SHA-256 更新摘要。402 节点的链上，两种摘要都与原实现逐字相同，结果为 `routed`。大图的原版无法产生摘要，无法做同等比对。这组实验只用于定位下一个阻塞点，不计入产品成绩。

- **netcard** 的 1,029,662 个显示节点全在一个连通分量里。跨过整图和分量摘要后进入 [P1 定向](../../src/layout/anchor_layered/p1_orientation.js)。没有源或汇可取时，代码会遍历整个待选集合找最大净出流。首次进入这个分支有 1,027,172 个待选节点。接下来的 800 次选择期间共遍历 812,817,101 个候选，历时 423.79 s，待选集合仅缩小 1.80%，仍有 1,008,722 个节点。这段还包含邻居更新和源汇剥离。进程到 680 s 的实验上限后终止，未到 P2。重复扫描的工作量为各轮待选数之和，最坏为节点数的平方。
- **bp_quad mapped** 通过整图摘要后得到 16,623 个分量，最大分量有 1,183,599 个节点，占全图 78.9%。[分量输入重建](../../src/layout/anchor_layered/index.js) 后再次进入 `createCanonicalGraph`，尚未完成该分量的规范化就报 `std::bad_alloc`，进程峰值 19.77 GiB。仅切分连通分量，仍需同时考虑全局快照、分量输入和局部规范图的内存。

## 同一芯片的层次模块

每个阶段都对 `bsg_chip` 及其子模块共 495 个定义逐一运行完整模块图，保留子实例端口，不递归复制每个实例。首轮每个定义计一次。按定义累加不能用来推算整芯片时长，也不能与 [Shell 局部锥与路径首帧](../progress/large_shell_1m_2026_12.md) 直接比较。

### 首轮覆盖和同名对照

首轮每例的外部观察上限为 150 s，覆盖构图至额外校验和结果哈希。下表每行合计 495。超时只是该次进程被中止，不能用 150 s 替代样本的布局耗时。

| 阶段 | 完成并通过复验 | 超时 | P0 字符串超限 | 合并后校验失败 |
| --- | ---: | ---: | ---: | ---: |
| proc | 487 | 5 | 1 | 2 |
| coarse | 486 | 5 | 1 | 3 |
| mapped | 485 | 5 | 1 | 4 |

以下只用三阶段都在首轮成功的 **483 个同名模块**，只比较成功路径。主区间为产品入口耗时扣除 `placeNetlistBusJoins` 整段，仍执行自动 Join。额外复验检查节点和边数、provider、`routed` 状态、障碍、重叠和边界，不计时。P95 取升序第 459 个样本。合计为逐例求和。各阶段最慢的三个样本分别占主区间累计耗时的 44.92%、39.55%、23.03%。

| 阶段 | 主区间合计 | 单例中位数 | P95 | 最大 | 自动 Join 另计 |
| --- | ---: | ---: | ---: | ---: | ---: |
| proc | 669.50 s | 27.33 ms | 4.61 s | 104.06 s | 30.71 s |
| coarse | 522.98 s | 19.34 ms | 4.08 s | 94.73 s | 52.35 s |
| mapped | 504.44 s | 23.36 ms | 4.81 s | 45.13 s | 164.55 s |

| 阶段 | P0 规范化与排序键 | P1 定向 | P2 分层 | 展开、P3 排序与合并 | P4 坐标 | P5 布线 | 摘要函数占比（嵌套） |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| proc | 26.71% | 0.73% | 3.62% | 36.55% | 7.04% | 9.48% | 22.39% |
| coarse | 28.45% | 0.41% | 2.88% | 34.08% | 7.90% | 10.85% | 24.15% |
| mapped | 33.43% | 1.06% | 5.93% | 22.28% | 4.77% | 9.22% | 27.97% |

阶段占比按耗时加权，未列出的测量、打包、标签、线树和验证仍在分母中。P0 列只含 `createCanonicalGraph` 和 `withStructuralOrdering`，含分量级调用。最后一列统计主区间内嵌套的 `inputDigest`，含配置摘要，不含调用前的 `JSON.stringify`，不能再与其他列相加。P5 只指 `routeEdges`。

- **长边展开**。同一个 `bp_be_csr_05` 在 proc 从 5,896 个节点变成 263,455 个，展开、排序、合并耗时 64.64 s，主区间 104.06 s。coarse 从 5,786 变成 230,927 个，三项耗时 61.57 s，主区间 94.73 s。mapped 从 5,354 变成 38,564 个，三项耗时 8.01 s，主区间 18.98 s。
- **层次入口**。顶层 `bsg_chip` 只有 21 个直接实例，三个阶段显示节点分别为 447、445、448。关闭探针后各测三轮，含 Join 的入口中位数为 958、644、698 ms。这些时间只覆盖顶层。另测 `bp_tile_05` 和 `bp_be_dcache_05`，共 27 次无探针对照的节点、边、线树及其余输出哈希均与各自首轮一致。
- **计时波动**。以 `bp_be_dcache_05` 为例，三次无探针完整入口耗时范围分别为 19.04–20.43、18.18–19.52、21.79–25.94 s。主机负载、GC 和探针开销会影响绝对值，不能据此把两个接近的合计解读为稳定加速比。

### 超时样本的加时复测

三个阶段的首轮超时集中在相同的五个模块。每项独立启动进程，12 项完成并通过复验。下表成功项为主区间秒数，末列为整个加时进程的限时，含启动、图准备及验证。`BHT` 为 `bp_fe_bht_bht_idx_width_p9`，其余四行是 `bsg_mem_1r1w_synth_width_p…_els_p…_read_write_same_addr_p0_harden_p0`，按宽度和深度标识。

| 模块 | proc | coarse | mapped | 加时进程上限 |
| --- | ---: | ---: | ---: | ---: |
| BHT | 超时 | 456.74 | 200.17 | 620 s |
| 16 × 64 | 354.13 | 264.89 | 315.50 | 600 s |
| 640 × 2 | 超时 | 222.48 | 超时 | 490 s |
| 620 × 2 | 409.46 | 259.51 | 341.34 | 600 s |
| 572 × 2 | 387.42 | 307.20 | 388.57 | 600 s |

BHT 的 proc 最大分量从 29,705 个节点展开到 3,818,793 个，约 128.6 倍。仅 `buildProperGraph` 含校验已用 391.82 s，最后记录到进入 P3 排序。coarse 展开到 679,607 个节点，531 层，展开、排序、合并耗时 285.31 s。mapped 展开到 30,087 个节点，23 层，三项耗时 113.19 s。

640 × 2 的 proc 和 mapped 已完成的排序分别耗时 295.05、299.99 s。最后一次采样分别在 `createRoutingBoundaries` 和 `validateProperGraph`，采样只能说明执行到过该处。mapped 有 4,499 个显示节点，最大分量从 4,497 个节点展开到 7,058 个节点。该模块的规范图 JSON 已有 349,188,721 个码元，最长节点 ID 有 21,952 个字符。需要同时调查排序中处理长标识符的代价，不能只看展开倍数。

**慢例对统计的影响**。加时后，proc、coarse、mapped 通过复验的定义总数分别为 490、491、489。将三阶段都补齐的 16 × 64、620 × 2、572 × 2 加到首轮同名集合，共 486 个。以下合计只取每例成功那次的主区间，仍排除未三方完成的 BHT 和 640 × 2。加时与首轮进程配置、主机负载有差异，本表用来检验结论是否依赖筛选条件。

| 阶段 | 486 个合计 | 其中新增 3 个占比 | 规范化与排序键 | 展开、排序与合并 | P5 布线 |
| --- | ---: | ---: | ---: | ---: | ---: |
| proc | 1,820.51 s | 63.2% | 19.53% | 49.23% | 6.92% |
| coarse | 1,354.58 s | 61.4% | 23.03% | 36.04% | 11.26% |
| mapped | 1,549.85 s | 67.5% | 20.85% | 46.56% | 7.30% |

只增加三个模块，就改变了 mapped 中耗时最高的阶段，并改变了阶段合计的相对次序。比较优化前后时应固定同名集合，保留失败清单和慢例单独计时。

### 小模块也会超出字符串上限

`bsg_mem_1rw_sync_mask_write_bit_synth_width_p15_els_p128` 在三个阶段都于 P0 报同一异常。proc、coarse、mapped 的显示节点分别只有 8,926、7,092、11,743。对 mapped 逐项核算得到 801,546,347 个码元，其中节点 333,432,418，边 402,007,035，物理网络 66,106,490。

[构图逻辑](../../src/netlist/graph.js) 用赋值两端的文本生成标识符，再为每一位派生节点 ID。该例的 `assign mem` 含 1,920 项，实测最长节点 ID 为 33,472 个字符，最长边 ID 为 33,513 个字符，均含拼接文本。边 ID 又出现在 `id`、`logicalEdgeId`、`lineage` 和物理网络成员中。评估规模时应同时统计标识符总长度、节点、端口和边数。

### 独立的正确性失败

9 个失败的阶段与模块组合在关闭探针后全部复现。栈指向 [hyperedge_merge.js 第 60 行](../../src/layout/anchor_layered/hyperedge_merge.js) 的合并后校验。[validateProperGraph](../../src/layout/anchor_layered/validate_proper.js) 发现同层线段的两端都没有反向端口虚拟节点归属，抛出 `unowned-in-layer-segment`。报错的连通分量没有进入 P4、P5，先处理的其他分量可能已完成。保留硬校验，单独追查合并时端口归属的变化。

- 三阶段都有 `bsg_wormhole_concentrator_out_flit_width_p128…`。
- proc 和 coarse 另有 `bsg_chip_io_complex_links_ct_fifo_link_width_p64…`。coarse 还包括 `bp_fe_icache_05`。
- mapped 另有 `bp_me_cce_to_cache_05`、`bsg_counter_clear_up_max_val_p8` 和 `bsg_counter_clear_up_max_val_p9_init_val_p0`。后两个仅 29 个显示节点，适合做最小复现。完整名称、段 ID 前缀及栈见 `*.failcheck.jsonl`。

## 建议的修复顺序

1. 让规范输入摘要和结构排序键支持增量编码，逐字保持原有排序、转义、UTF-8 和 SHA-256 语义。缩短全局快照和分量副本同时存活的时间，分别记录存活对象及临时缓冲区。对宽赋值，评估布局内部使用短序号和映射表，保留规范 ID、持久化引用、显示名及确定性。
2. 给 P1 的最大净出流选择维护增量优先队列。只更新受删点影响的邻居，保持源、汇优先级及相同分值时的 ID 顺序。验证逐步决策与反转边集合一致。按连通分量拆分对单一巨型分量帮助有限。
3. 在 proc 和 coarse 的长边样本上压缩虚拟节点、段和排序索引，保留候选顺序和全部硬规则。跟踪展开节点、边、扫层次数和峰值内存。另建合并归属回归。现有全芯片数据尚未到达 P5，没有据此削减布线搜索预算的依据。

## 复测口径

- 使用 `mfs-remote`，Linux x86_64，Xeon Gold 6248R，96 个逻辑核，251 GiB 内存，Node.js 24.16.0，Yosys 0.53。共享主机并行实测，除 proc 另行复测外，整图每项一次，时间用于定位量级。调用默认 `native-layered` 时传入 `strictRouting: true`，保留引擎自身的 `validateRoutes` 与 `finalizeLayoutGraph` 检查，无 ELK 回退、折叠或局部裁剪。只测一种 Bus 显示输入，不比较多 bit 处理性能。
- 沿用[登记脚本](../../tools/prepare_1m_benchmarks.md)的库、RTL 和顶层。proc 执行 `proc; opt_clean`，coarse 执行 `synth -top bsg_chip -run coarse`，mapped 直接读登记的网表。先分别保留层次，再由 Yosys 执行 `flatten -noscopeinfo` 和 `rename -hide`，用 `write_verilog -noattr -noexpr -nohex` 生成扁平诊断输入。内部名称经缩短，长度只对应本次输入。解析实例数与各阶段 Yosys 统计吻合。原综合告警仍在，未做逻辑等价性签核。
- 用 [Yosys 阶段算子配置](../../tools/netlist_stage_semantics.mjs)、Nangate45 Liberty 和 SRAM 引脚定义识别方向。`netcard` 按原标量库约定以 `o` 为输出。模块按直接实例数降序分四组，每个进程用 96 个 BUF 预热。通过[阶段探针](../../tools/anchor_layout_probe.mjs)计时，不开启 `onPhase`。此专项独立于正式 47 + 282 项回归，不改变原门限。
- 远端隔离目录为 `/home/wzh/my_code/netlistGraphBuilder/layout_1m_56c9a825_lExyAnzX`。脚本、网表、哈希、耗时、失败栈和原始记录均在其 `dc_runs/` 下。原始语料位于同一项目的 `large_shell_1m_1212/dc_runs/benchmarks_1m/`。

在隔离目录下读取记录或复跑单例。本次整图程序均以非零退出码结束。批量采集需使用新的输出目录以免重复追加样本。

```sh
python3 dc_runs/fullstat.py
python3 dc_runs/agg.py top errors extra base && python3 dc_runs/supplement.py
python3 dc_runs/slow.py
python3 dc_runs/audit_m.py
node --max-old-space-size=38000 --no-decommit-pooled-pages --expose-gc dc_runs/flat_gc.mjs flat_proc
node --max-old-space-size=38000 dc_runs/flat.mjs flat_coarse
node --max-old-space-size=38000 dc_runs/flat.mjs flat_mapped
node --max-old-space-size=65536 dc_runs/full.mjs netcard
node --max-old-space-size=9216 dc_runs/mod.mjs coarse 0 1 sample bp_be_csr_05
```
