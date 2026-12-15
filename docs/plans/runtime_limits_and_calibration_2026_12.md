# 运行限制与参数调整计划

2026-12-15 · 参考版本 `4be62805cef8`（v1.10.2） · [执行登记](execution-plan.md) · [过程记录](../progress/work-log.md)

> **2026-12-16 范围更新，优先于下文原计划。** 百万门全图已列为[已知限制](../../CHANGELOG.md)，[此前复测](../reports/anchor_layered_1m_retest_and_limits_2026_12.md)未达到生产使用要求。按用户决定停止整个专项，包括模块分片、独测、固定样本配对、模拟百万门交互和 LIM-08 后续实验。下文相关配额、命令和验收表仅作历史记录。常规开发与发布不以这些结果为门槛，按[产品验收说明](../release_acceptance.md)执行。超大设计优先搜索，再用 Focused 查看局部。见[本轮执行报告](../reports/runtime_limits_execution_2026_12.md)。

## 1. 调整结论

第一批先解决三个会影响判断的问题。**把超时和内存失败分开记录，让用户知道哪些连接没有分析完整，验证并清理失效的路由参数。** 首批保持产品数值不变。随后用同一批输入验证 10 万条记录、4096 位和 64 条边能否用更低的成本获得更完整的结果。

| 关键问题 | 本轮拟采取的动作 | 可以改变默认值的证据 |
|---|---|---|
| BHT 的 620 秒 | 降为历史比较线。常规分片仍按 150 秒判定，大内存独测单列。诊断观察最多 3600 秒 | 当前没有新增 BHT 服务目标。两次独测不能据此定 900 秒或估计 P95 |
| 完整图的 1200 / 1800 / 3600 秒 | 旧数据保留 1200。正式清单使用已有的每图 1800 秒目标。3600 秒长测只用于定位 | 四图原配额各自按时退出并通过复验。超时不触发自动加时 |
| 区间记录 100000 | 先补完整性证据，再试紧凑记录和分信号查询。第一轮维持总量限制 | 已知缺口得到恢复，既有完整答案无一退化，内存、查询耗时和最坏工作量都通过复核 |
| 显式展开 4096 bit | 分离连接展开、显示投影、标签检查和紧凑片段的计量。先提高紧凑表达覆盖，再分别试相邻档位 | 新增可核对的真实位或分支，所有原先可证实的位序、身份和查询仍正确 |
| Join 64 条边 | 保持两道检查。离线比较 32、64、128，再单独验证同为 64 时能否更好分配 | 更多 Join 在最终图中真正靠近目标，既有合法布线和整体可读性不退化 |
| 旧路由 512、256 等 | 核对使用方、测试和兼容边界，逐字段移除确认失效的声明 | 行为、结果指纹和失败路径一致。发现消费者就保留并登记 |
| 单表 2²⁴ 键、宿主映射数 65530 | 在产品内处理索引容量和峰值，保持宿主设置与正式内存配额 | 独立容量验证通过后，还须在完整图证明进度、资源和复验结果 |
| P2–P5、显示、服务、回归 | 保留算法行为、既有体验要求及发布门槛。按附表补边界证据 | 有可复现缺陷再单独比较。不能借调低质量、少画连接或延长回归时限取得通过 |

### 证据范围

- 清单编号来自 `dc_runs/time_limits_9beaa356/limits.csv` 的 67 行，见文末逐项处置。原始 HTML、解释版和 CSV 仅作本机辅助，检出仓库后可独立阅读本计划。[复测报告](../reports/anchor_layered_1m_retest_and_limits_2026_12.md)记录了时间、容量、复验和未完成项。源码扫描的 10803 条候选包含样例、算术和注释，不按条数立项。
- **历史复测**中，BHT proc 大内存独测为 740.374 和 858.313 秒，指纹相同。普通分片延长观察仍耗尽堆。该次普通分片完成 1484/1485，含独测去重后 1485/1485。四图在原条件下三张分配失败、一张超时。另一次降低映射数量的诊断仍为 0/4。上述记录都不能充当 v1.10.2 新基线。
- **需要重测的影响**。[早期 Join 统计](../reports/anchor_layered_1m_p2_execution_2026_12.md)中 proc 的 3013 个候选有 2207 个因抽头预算被跳过，约 73.2%。该检查早于碰撞及可移动性检查，不能将这 2207 个都算成可改善的 Join。[部分输出与 Join](partial_output_and_join_routing_2026_12.md)已引入端段复用和质量检查，[总线身份改造](bus_signal_identity_and_attributes_refactor_2026_12.md)也改变了查询和投影。
- **新基线要回答的问题**包括当前真实语料中区间超额的比例、4096 位造成的实际细节损失、64 条边的净收益、主干四张全图的首个瓶颈。不要用只保留少量样本的日志倒算发生率。

## 2. 执行顺序与交付

下表为 2026-12-15 登记的原始范围，最新状态见[执行登记](execution-plan.md)。工作量是便于排期的工程人日估计，包含专项测试和两遍检视，另计远端排队与长测。先执行 LIM-00 至 LIM-02，产出第一份可据以取舍的报告。以后仅在对应证据成立时开工。

| 编号 | 依赖、负责边界 | 产物与结束条件 | 估计 / 主要风险 |
|---|---|---|---|
| LIM-00 | 清单、源码和测试 | 67 项对应表、引用清单、输入和运行环境锁定。每项能定位调用或说明缺失 | 0.5–1 日，漏掉动态引用 |
| LIM-01 | 00，监督器与离线工具 | 版本化实验配置、计时及失败分类、反例测试。错误配额和不完整输出不能计通过 | 1–2 日，工具改变计时或放行错配输入 |
| LIM-02 | 01，当前产品和历史入口 | 同版无探针基线、预算消耗、质量和失败分布、噪声范围。锁定样本和比较规则 | 1–2 日，版本、预热或负载差异 |
| LIM-03 | 02，连接、查询、显示与日志 | 完整性传递及用户可见验证，已知不完整的结果不会被误判为完整 | 2–3 日，影响多个视图和旧缓存 |
| LIM-04 | 02，局部路由 | 清理失效字段，等价收拢几何参数，保留实际行为测试 | 0.5–1 日，旧导出、测试或探针引用 |
| LIM-05 | 03，区间索引 | 首次查询优化和超额覆盖实验分别出结论，允许只采用前者 | 2–5 日，工作量转移、遗漏冲突 |
| LIM-06 | 03，连接与 Bus 投影 | 各自独立的位预算对照和紧凑表示样例，给出保留或变更理由 | 2–4 日，位序与显示身份错误 |
| LIM-07 | 04，Join 与局部布线 | 按相同输入比较候选，输出质量、耗时、回退及选值决定 | 2–4 日，较大批次可能更常整体失败 |
| LIM-08 | 02，布局容量与全图 | 先逐图定位，再按下文拆包。每项有独立反例、同进度资源对照和全图结论 | 先用 2–3 日定位，每个候选另估 2–5 日，可能仍未达 4/4 |
| LIM-09 | 02，显示与服务 | 核对剩余边界、配置一致性和缺口清单。只有可复现问题才开独立调整 | 1–2 日，跨平台行为不一致 |
| LIM-10 | 拟合入的工作包，集成与发布 | 独立版本复核、逐项决定、验收报告与回退记录。失败项继续列出 | 1–2 日加长测，组合回归 |

03、04、08 的定位和 09 的审查可以分开开发。05 与 06 分支各从同一已验收版本起步，合并前补组合对照。07 固定输入投影后比较，再用最终投影复验。**同一台机器上不并跑计时对照、全图长测或发布回归。** 第一遍检视核对契约、调用链、边界和失败处理，第二遍按独立反例、输入排列与真实工作区复核。每包单独提交、单独撤回，记录未入选方案。

## 3. LIM-00 至 02　先让结果可比

### 3.1 固定输入与执行口径

在 `mfs-remote:/home/wzh/my_code/netlistGraphBuilder/` 下建隔离快照。2026-12-15 只读核对 Node v24.16.0、Linux x86_64、`vm.max_map_count=65530`。下列路径相对该根目录。专项清单引用的 11 份不同输入与库逐一核对 SHA-256，全部匹配。阶段矩阵本次只核对清单文件，实施时仍须由正式工具逐项校验。

| 资料 | 相对路径 | 本次核对的 SHA-256 |
|---|---|---|
| 单图 30 分钟目标 | `layout_r3_da3b383e_F3o3hNqF/master_joined/dc_runs/time_all_LJ0B06py/goal_30min.json` | `ab3242f729a93f8e360456ae6c4c6e41be4e02676a31ea03ae70f3a522d80994` |
| 原始分片与旧全图 | `layout_run_8c8dc54e_wH0HXq9h/dc_runs/inputs.json` | `e319d4b9c400f38f2ae3a4c3e250340faf954e266ae4c9ec60a2869a5601f638` |
| 固定 483 个定义 | 按[第二轮手册](anchor_layered_1m_p2_execution_2026_12.md)从上行同目录三阶段 `*.sweep*.jsonl` 成功名取交集，码点序、UTF-8、逐行 LF | `f515dbe8986031e3b8647680f5db564780d246f430749516943b538676e776fa` |
| 47 设计阶段矩阵 | `dc_runs/netlist_stages/manifest.json` | `0b80059254ccd2db2aa21e49e57eb3c4d16cbebe952bcbf345e4f79ed3ba2e86` |

每次登记 Git 提交和未提交差异摘要、Node/V8、Yosys、CPU 和内存限制、系统映射上限、并发负载、输入与库摘要、顶层、阶段、识别策略、别名、Hub、Bus/Bits、布局策略、随机种子和实际 provider。缺文件、哈希不匹配或配置发生漂移时停止对应验收，先查版本和清单，不替换语料。使用新快照的 `dc_runs/limits/<实验编号>/<运行编号>/`，保留配置、原始 JSONL、失败记录、分阶段摘要、比较报告和恢复命令。输入、日志及大型产物留在远端。

**分开记三种入口。**

1. [百万门专项](../../tools/anchor_1m_graph.mjs)沿用 `buildSchematicGraph → applyWorkspaceGraphTransforms → projectNetlistBuses`，默认 Hub 开启。保留完整 Buses 路径和加强后的物理复验。四图目标沿用此口径。
2. 产品 Whole 另经 [工作区查询](../../src/domains/netlist/netlist_view_query.js)的部分输出投影、别名处理及外部端子 Join 等步骤。在代表性模块上对照 `buildModuleWorkspace`，记录原始图、显示图、初排、自动 Join 后的规模和差异。未实际完成工作区或浏览器绘制时不声称首帧达标。
3. [严格 mapped](../../tools/test-one-mapped-case.mjs)与[完整矩阵](../../tools/test_netlist_stages.mjs)都保留自己的生产准备逻辑，矩阵显式关闭 Hub。分别报结果。禁止为获得更小输入改动视图、换引擎、折叠图或跳过难例。

### 3.2 把实验配额放回工具层

在 [profile_anchor_1m](../../tools/profile_anchor_1m.mjs) 及[监督器](../../tools/anchor_1m_supervisor.mjs)旁建立有版本的离线配置和验收校验。保留通用诊断 CLI。正式核对以独立冻结的输入身份、配额和允许参数为准，不能只确认清单与自己提供的哈希一致。产品不新增统一配置中心、调参 UI 或 Session 字段。

| 目的 | 时限与计时范围 | 老生代 / RSS 上限 MiB |
|---|---|---|
| 全图正式 | 每图 1800000 ms，从启动子进程到 close。含读入、96 BUF 预热、准备、布局与 Join、复验和指纹。父进程预检单列 | 三个 flat 为 38000 / 45000，netcard 为 65536 / 70000 |
| 模块首轮 | 每阶段四分片，单例从 start 到 result 150000 ms，每进程 3600000 ms | 9216 / 10500 |
| 18 项历史独测 | 六组各跑三阶段，按完整进程统计。BHT 620 秒、640×2 为 490 秒，其余 600 秒 | BHT 15000 / 17000，640×2 为 12500 / 14500，15×128 为 9216 / 10500，其余 8600 / 10600 |
| 慢例诊断与覆盖补测 | 用原独测内存档，至多观察 3600 秒，保留是否越过旧线。带探针另跑。首轮和独测的成功、失败永远分列 | 与该例原独测相同，改变内存须另列实验 |

- 补父进程单调时钟的 start、result、截止与 close 时间，关联分片、进程、尝试和模块。`prepMs + ms + verifyMs` 只用于归因。保留监督器现有 `>=` 到期判断、同刻先判进程超时、RSS 超上限才终止和映射只采样的语义。独测 `--only` 配合 `--timeoutMs` 会移除单例时限，不改变内存。全图只用清单指定时限。
- 正式全图拒绝单例时限、探针、截断、非默认 provider 和配额替换。核对 `config → ready → start → result → done → process → summary` 的数量、顺序及身份。要求 CLI 与子进程均正常返回 0、无信号、无失败进程、结果唯一、`routed`、零硬违规、[verifyProduct](../../tools/anchor_1m_graph.mjs) 通过且有指纹。成功行后异常退出仍失败。另核对未取整的 `process.elapsedMs` 在正式时限内，首次成功的图无探针重跑核对确定性。
- 模块保留首轮失败，只有允许恢复的中断才在新进程继续未开始项。覆盖按阶段与定义名去重，重复成功须同指纹。超时只知截至中止仍未完成，内存失败只报退出和最后进度，不给两者填充完成时间。
- 以合成事件和可控时钟测试边界前、等于、超过，覆盖伪造配置、缺 done、输出过长、过期回包、写盘失败、信号退出、取消与旧进程事件。扩展 [profile](../../tests/unit/anchor_1m_profile.test.js)、[监督器](../../tests/unit/anchor_1m_supervisor.test.js)和[物理复验](../../tests/unit/anchor_1m_graph.test.js)测试。验收器还要用真实小图验证。

### 3.3 可以复跑的基线入口

下列命令供实施时在远端新快照根目录执行，使用现有工具。先核对上表摘要和实际输入。保留四次退出码，即使首图失败也继续。命令收集原始记录，正式判定另按 3.2 复核。

```sh
root=/home/wzh/my_code/netlistGraphBuilder
goal="$root/layout_r3_da3b383e_F3o3hNqF/master_joined/dc_runs/time_all_LJ0B06py/goal_30min.json"
ref="$root/layout_run_8c8dc54e_wH0HXq9h"
unset BENCHMARK_PROVIDER NODE_OPTIONS LD_PRELOAD
mkdir -p dc_runs/limits || exit 1
out=$(mktemp -d dc_runs/limits/LIM-02.XXXXXXXX) || exit 1
printf '%s\n' "$out"
failed=0
for key in flat_mapped netcard flat_coarse flat_proc
do
  rc=0
  node tools/profile_anchor_1m.mjs --manifest "$goal" --key "$key" --plain \
    --output "$out/$key.jsonl" >"$out/$key.stdout" 2>"$out/$key.stderr" || rc=$?
  printf '%s\t%s\n' "$key" "$rc" >>"$out/exits.tsv" || exit 1
  if [ "$rc" -ne 0 ]; then failed=1; fi
done
test "$failed" -eq 0
```

模块批次在同一 shell 另用新目录跑完 `proc coarse mapped`，把 `--manifest` 换成 `"$ref/dc_runs/inputs.json"`。慢例取 `"$ref/b4/dc_runs/extbht.json"` 等六份配置及 `retry/` 中的完整模块名。例如 BHT proc 的无探针诊断为

```sh
slow=$(mktemp -d dc_runs/limits/LIM-02-slow.XXXXXXXX) || exit 1
node tools/profile_anchor_1m.mjs --manifest "$ref/b4/dc_runs/extbht.json" \
  --key proc --only bp_fe_bht_bht_idx_width_p9 --timeoutMs 3600000 \
  --plain --output "$slow/proc.bht.jsonl"
```

四图单批最多约 2 小时进程时限，另计预检和进程回收。不要让每个参数组合都跑四图。先用小反例和代表模块筛选，再对入围方案做全量比较。`--timeline` 与 `--plain` 互斥。探针依赖源码位置，先查插入点唯一、缺失时明确失败、开关前后指纹相同，再使用探针解释耗时。

## 4. LIM-03 至 07　正确性与局部调整

### LIM-03　让不完整的结果可识别

沿[建图收集](../../src/netlist/graph_signal_connections.js) → [区间查询](../../src/netlist/signal_connection_query.js) → [部分输出](../../src/domains/netlist/partial_output_projection.js)与[总线投影](../../src/domains/netlist/netlist_bus_projection.js) → Inspector、路径、Timing 和日志逐层核对。先构造失败用例，已有正确行为用测试锁定。

| 检查点 | 风险 | 修改和验证 |
|---|---|---|
| 建图 | 驱动、负载、别名和 wiring 合计超过 100000 后，整批区间、冲突及信号映射失效。普通边仍可能存在 | 在丢弃前记录触发阶段、额度、已接收量和首个超限下界。已停止扫描时报告“至少 100001”，不可声称知道最终总数 |
| 查询 | wiring 派生的查询记录可再次触顶。按名解析失败、已证实无驱动和未查完容易混淆 | 分别测试按 ID、按名和按位查询。保留现有返回契约，必要时由调用方结合完整性状态显示“证据不足”。未知不当作无驱动，不能据此隐藏端点或判无冲突 |
| 展示 | 逻辑完整的宽总线可使用紧凑表示。重叠、Split、Join 细节可能被省略 | 分列逻辑未知、精确紧凑、显示遗漏。记录被省略的组数和原因。验证原始图、查询、端点身份和可见抽头，不用 `routed` 或相同 SHA 证明全部语义 |
| 用户反馈 | [现有汇总](../../src/app/cell_recognition_log.js)一般只展示 20 个样本。大量其他警告可能挤掉预算原因 | 保持样本上限和已有优先样本，增加有界的原因汇总。构图和投影在工作区提交后按侧去重，查询在所属请求结束时记一次。日志截断不丢失完整性标志 |

用固定小图逐位手算真值，另用受控大图的生成规则校对期望计数。覆盖别名链、逆序切片、位宽截断与扩展、重复与拼接、多驱动、空结果、局部 Provider、切换文档、取消、旧任务晚到。通过条件是受影响范围全部可定位，未受影响对象无新警告，未知不会变成肯定结论，真实空结果保持为空。同步检查 Single 和 Compare 两侧、Log 详情及 JSONL。

### LIM-04　清理失效策略，隔离有效策略

1. 在 [routeSearchPolicy](../../src/layout/routeSearchPolicy.js) 逐字段核对静态访问、方括号、解构、对象转发、外部导出、测试、插桩及旧档。原第 29 项含 `expandedLocalChannelAlternatives`、`maximumExpandedLocalCandidateAttempts`、`maximumOuterLaneAttempts`、`maximumGlobalLaneCandidates`、`maximumCarrierCombinationGroups`、`maximumCarrierCombinationStates`、`maximumBoundaryCarrierTracks` 和 `ROUTE_SELECTION_POLICY` 下三个字段。另核对 `boundaryCarrierTrackPitch`，单列为新候选。
2. [现有测试](../../tests/unit/route-search-policy.test.js)仍比较部分旧值。先补真实候选数量、顺序、合法性和终止行为断言，再删无消费者且无兼容义务的字段。外部接口仍需要的字段只在兼容入口保留，写明生效范围。不得把旧数重新接成有效上限。
3. 单独提交源端与目标端 2、24、12 的共用几何规则，保留正向、反向、窄缝及垂直接入分支。当前两项 8 仍生效，保持不变。验收要求普通路由、自动 Join、Debug 调整、旧覆盖回放、诊断和结果指纹一致。

### LIM-05　区间索引的两项独立实验

- **05a 首次查询开销。** [已有选中开销](bus_signal_identity_and_attributes_refactor_2026_12.md)中，256 组样例取反顺序复测首次选中由 13.52 升至 17.01 ms。先复现并拆出区间构造用时。对照 [buildTrees](../../src/netlist/signal_interval_index.js) 全量建树和按信号首次查询建树。保留全量输入验证、不可变端点快照、比较规则、中点和遍历次序。每桶首次构树后替换原桶，防止同时常驻两份数据。查询缓存随源数组、长度、文档或语义版本失效。若仅将成本移至后续查询、增加全扫开销或改变截断次序，撤回。
- **05b 超额覆盖。** 05a 不会恢复收集阶段已清空的记录。先比较 99999、100000、100001 条和建图未超但 wiring 查询超限的输入，分别统计触及的模块、信号、查询和真实丢失。若有可恢复缺口，先试在原预算内紧凑保存连续且来源、方向、端点、驱动重数一致的记录。保持反向定位和冲突可还原。不能证明时不合并。只在离线隔离构建用 50000 / 100000 / 200000 做敏感性对照，完整性真值来自独立生成规则。不能只取前 N 条、靠输入顺序选择保留信号或用无上限缓存绕过限制。
- **决定。** 优先采用等额紧凑方案。仅当真实输入及独立验证集都恢复了正确答案，所有原有完整答案和多驱动冲突均保留，最坏资源受控时，才考虑调整上限。整批仍超限时保留 `partial`。若新建分信号索引，还需证明跨桶别名与 wiring 依赖完整，否则继续按模块报告未知。

### LIM-06　把位宽、展开和显示分开验证

[连接解析器](../../src/netlist/connection_resolver.js)按稳定拓扑键预留累计位数，现有参数只能下调。投影引用相同常量但独立记账，重叠细化先用、Split 再用余额。`sourcePositionRangeLabel` 还用该值控制标签检查。紧凑连接的 4096 **片段**是另一单位。

1. 先保持全部数值，给位物化、投影余额和标签检查分别命名计数，紧凑片段与边单列。载入与投影分别做零预算、4095/4096/4097 需求、65535/65536/65537 位、许多窄总线、重叠先消耗余量、重复和截断的边界测试。
2. 固定投影和标签，只比较解析端 2048 / 4096 / 8192 位。再固定同一原图，只比较投影端三档。倍增和减半用于测敏感度。超过现有上限的候选限离线专用变体，先验证 4096 对照与主干一致。不得直接把 8192 传给会钳制它的产品参数。另用相同 4096 试紧凑范围表达和按需读取小切片，保持重叠组原子处理。
3. 逐项核对真实位号、声明范围、驱动与负载、别名、扩展和重复、可见抽头、遗漏分组、首选与复选成本。回放身份专项的 8/64/256 组、449 个端点及 6 份浏览器输入，验证复制后找回原对象和 Compare 侧别。小范围精确查询不应强制物化整根。仅显示改善时只动投影策略。无可靠收益保留原值和紧凑回退。

### LIM-07　先量 Join 的净收益，再动局部搜索

[Join 选取](../../src/domains/netlist/netlist_bus_adapter_placement.js)先按 `taps + 1` 累计。超额跳过当前候选，后续小候选仍有机会。[共享重布](../../src/layout/positionedRouting.js)再限制实际失效边，先检查预算再考虑端段复用。初始无覆盖时有质量审查，混合批失败还可验证一次已复用子集。显式编辑和旧覆盖须保持原语义。

| 对照 | 唯一变化 | 如何取舍 |
|---|---|---|
| 07a 总预算 | 32 / 64 / 128，选取和实际失效两道限额同步。固定相同初排、候选顺序和评分 | 先做每档边界前后与恰好相等，再做高扇出、共享树、碰撞和多 Join。比较最终成功靠近的数量及距离，禁止只比较入选数 |
| 07b 固定 64 | 若 07a 暴露整批回退，离线试一次稳定排序，按可缩短主干距离与关联成本选择，稳定拓扑键决胜 | 不增加候选重试，保持两道上限。对比现行次序和 07a 入围者。若系统性牺牲宽 Join、增加回环或出现排列差异则撤回 |
| 07c 局部搜索 | 仅当实测局部搜索主导才分别试中点两侧或外围上下各 4 / 8 / 16 轮，另一项固定 8 | [局部 Y 候选](../../src/layout/routeLaneCandidates.js)另计生成、去重、验证和首个零交叉位置。17 与 16 只描述两类采样。不能用旧 512 截掉整套搜索 |

[现有探针](../../tools/anchor_1m_details.mjs)分列候选、抽头拒绝、实际失效、整批拒绝、复用、寻路、弃用、质量拒绝、保留子集尝试、最终采用与回退。`retainedBatch` 只表示尝试。用最终几何逐 Join 验证是否真实移动，分母固定为同一初排的候选集合。再以[物理质量](../../src/layout/routeScoring.js)核对交叉、外围、额外绕行、折点和标签隐藏。额外绕行按路径长度扣除端点曼哈顿距离。要求无新增硬违规、无新增物理交叉或外围回环，逐例复核绕行、折点和隐藏标签回退。若 128 只增加尝试、未改善验证集或显著拖慢尾部，保留 64。只有 32 完成相同质量和覆盖且稳定更快才下调。

## 5. LIM-08 与 09　容量、耗时和交互

### LIM-08　四张全图按失败原因拆开（已停止）

下列工作只在 LIM-02 复现相应首障或直接证明容量不足后启动。每项先做同输入、同进度的等价实验，记录最早差异，采用后继续测到下一阶段。沿用[第三轮报告](../reports/anchor_layered_1m_round3_execution_2026_12.md)的检查点与[后续映射对照](../reports/anchor_layered_1m_retest_and_limits_2026_12.md)。

| 顺序 | 实验与主要指标 | 停止或转向条件 |
|---|---|---|
| 08a　flat_proc，flat_mapped 交叉验证 | 测投影、测量、规范化 P0 和冻结前后同时存活的原图、端口、临时表与副本。逐个缩短私有中间结果的生命周期。相同进度比较堆、RSS、映射峰值和可到达阶段 | 共享数据被修改、快照不完整、只把峰值推迟到下一步或没有可重复收益就撤回。正式运行不注入内存库、不强制 GC、不改内核 |
| 08b　展开索引 | [当前校验](../../src/layout/anchor_layered/validate_proper.js)仅端口使用[分页插入](../../src/layout/anchor_layered/port_index.js)。先验证节点 ID，再按实际需求验证段与下游索引。小页模拟加真实 2²³ 和 2²⁴ 边界前后，复现所测 Node 单表第 16777217 个不同键抛错 | 核对跨页重复、长键碰撞、顺序、前缀复用、值更新、诊断先后与取消。索引上限按各表表示范围推导。单表探针成功仅允许进入整图验证 |
| 08c　flat_coarse | 按各边层跨度和反向端口计算新增量。历史列式原型首分量已达 15009505 点、32218658 端口、16070342 段。先做计数预测与实际校对，再分别验证紧凑存储经过校验、排序、虚点合并、自环、放置、布线和恢复的峰值 | 禁止长期保留列和完整对象两份副本。任一阶段只能靠省掉虚点、归属或验证才能继续就停止该方案。原型未走完下游时不计正式成功 |
| 08d　netcard | 历史时间线 P3 用 640.54 秒，P5 开始剩 316.471 秒，索引和层对齐后剩 82.555 秒。重测逐扫收益、交叉计数、边界构造、依赖、拆分、分槽和写回。先验证等价复用工作数组与及时释放临时表 | 稀疏进度采样不能定位到某个未报告边界。无证据时不减扫层、不删依赖。逐扫交叉、稳定顺序、四向放置、物理锚与最终几何须相同 |
| 08e　串行复验 | 全部分量、打包、逻辑恢复、自动 Join、复验和正常退出纳入原进程。对首个成功结果再跑一次 | 未达到 4/4 时列各图首障、最后可信进度、剩余预算与下一项可验证假设。等价优化可以独立验收，四图目标仍记未通过 |

**优先优化计算与存储，保留算法行为。** [固定 ELK 行为审计](../research/elk-layered-source-audit-2026-09-24.md)支持 P2 剥树起点 40、默认搜索强度 7、P4 四向、P5 的 0.5 / 0.2 与 1 / 16。`thoroughness` 同时进入 P2 换基预算、P3 尝试次数和[结构排序摘要](../../src/layout/anchor_layered/structural_ordering_key.js)。若等价路线不够且计时证明有必要，另立质量实验，先固定 P2 输出、排序输入与随机流回放 P3 前缀，再单测 P2 预算改变引起的层跨度，最后用真实策略端到端复验。不得将一次改 7 的结果归因于单个阶段。任何行为变更另行评审，不能混入等价优化。

### LIM-09　其余默认值的维护方式

- **显示和传输。** 维持 Search-first 的 500、Focused 的 512、Auto 的 1000 / 8000 和 Canvas 的 1500 / 6000 各自口径。前后一个单位、恰好相等和大扇出分别验证。8 ms 是协作让步目标。若有卡顿，先测同场景首绘、帧间隔、输入延迟、选择 P95、取消及恢复，再单独比较批次。Worker 用长 ID、高扇出和 [88 组寄存器复现](../reports/netlist_cycle_review_2026_12.md)检查双向分片与取消，禁止只调大单包。
- **解析、分析和服务。** 以附表为审查范围，先复用现有测试。发现缺口时只在所属层加边界用例。输入上限、工作计数、客户端等待、服务器终止、任务保留和诊断截断各有不同含义。对同协议的 Node、Python、Tcl、C++ 核对单位、默认值、可覆盖范围、错误码和任务是否仍在执行。按最先实际生效的一层解释失败。
- **长期维护。** 对修改过的值在拥有者旁保留名称、单位、作用域、默认值与允许范围、来源、触发动作及对应测试。离线清单从所属模块或清单读取生效值，避免维护第二套运行时默认值。自动检查针对已登记策略的漂移、孤立字段和缺少边界覆盖，普通坐标、版本号和算术常量不触发全仓禁令。

## 6. 如何选值与验收

### 实验判据

以下是本计划建议的选值方法，不改现行发布规范。

1. **先锁定分母。** 构造边界样例用于定位，按模块族、宽度、扇出、层跨度和命中预算类型挑选探索集。把未参与选值的模块族与完整回归留作验证，同一设计的三个阶段和两种模式放在同一组。登记名单摘要、主指标和判据后再看候选。不要按哪个版本成功来挑样本。
2. **测自然波动。** 对固定性能集和拟宣称提速的专项，锁定输入、机器、版本对、负载、次序和预热。先做同版基线五对，逐指标以 `max(abs(A2/A1 − 1))` 估计本批波动。再交错先后跑基线 A 和候选 B 五对，取 `median(B/A − 1)`。若指标可能为零，两组统一用同单位绝对差测波动、有符号差测效果。只对两边都有完整成功记录的固定样本求速度变化，缺对不缩分母。四张全图按达标与确定性复跑判定，无需将整套长测乘以五对。正式耗时无探针，质量和归因单独采集。保留原始值，报告中位数、范围、各阶段 P50/P95、最大值及逐例回退，标明分位数样本总体。历史 BHT 两次样本单列原值。
3. **选最小充分方案。** 性能主张要求配对中位改善超出上述波动范围，换序独立复测仍同向。时间和 RSS 任一出现超出波动的回退，先定位并隔离复测，无法排除就不晋级。没有配齐、噪声过大、差异不足或复测反向均保留原值。基线失败、候选成功仅按容量或覆盖判定，不计算加速比。容量或覆盖改进至少恢复一个可重复的真实失败，同时在独立样例验证机理，既有成功无丢失。多个候选都达标时，先保正确性和质量，再选资源更少的，效果相同保留现值。
4. **区分等价修改和有意变化。** 清理、分页、延迟构树等要求同一输入的决策、诊断、顺序与几何指纹逐项一致。允许变化的投影或 Join 需事前列出可变字段及影响对象，用独立的连接真值和几何校验解释每项差异。旧指纹保留，禁止直接覆盖基线。每个变体加节点、边、语句排列测试，验证稳定拓扑决胜。发现首个未解释差异立即停止并缩小反例。
5. **一次改一个因素。** 试验变体只在隔离快照提供，当前 CLI 没有通用扫参开关。验证实际生效值，超出产品入口范围的候选需专用离线实现，不放宽生产归一化。单项通过后再与直接前版和本轮起点分别对照，最后复核组合效果和缓存版本。不能通过按实例名、图规模突变、额外无界重试或全对扫描补救个例。

### LIM-10 的验收表

| 验收对象 | 成功标准 |
|---|---|
| 工具与日志 | 失败类型和计时范围正确。操作边界按[日志规范](../SKILLS_AND_RULES.md#7-错误日志开发与验收要求)记录一次，含 operation、code、文档、视图、侧别、任务、预算与 `details.error`。Worker 保留 stack / cause。原生崩溃保留信号与可用证据。验证脱敏、截断、日志写入失败、取消、去重、过期隔离和旧画布保留 |
| 语义与图形 | 明确区分完整、紧凑、部分结果、空结果与失败。覆盖 Bus/Bits、Single/Compare、Whole/Focused、Show Path、旧 Session/Golden、Debug 限制和用户覆盖。源 IR 与自动布局不变。正交、端口侧、避障、异网重叠、物理树连通与分支归属、命中和标签全部核对 |
| 模块覆盖 | 495 × 3 的普通首轮与独测分别计数，另报合并后是否 1485/1485。常规失败保留，复验失败不算覆盖。全部新增成功重验。记录每类 partial 与受影响范围 |
| 固定性能 | 完整运行后按固定 483 × 3 提取 1449 项，无缺对。每对用无探针 `row.ms` 合计计算候选 / 基线 − 1，另列 `prepMs`、`verifyMs`、进程峰值和各阶段慢例。不得用快例抵消未解释的重复退化 |
| 百万门目标 | 3.2 所述四图串行 4/4，逐张 1800 秒目标，各自完整复验。逻辑覆盖另报，未完成的上游分析不得称为完整。不能用模块、诊断环境或其它回归替代 |
| 正式合成回归 | 默认 `DEFAULT_LAYOUT_PROVIDER_ID`，报实际 provider，保留普通工具显式覆盖能力。严格 47/47 加 141 份输入 × Bus/Bits 的 282/282，每项 45000 ms、全图、无回退、零硬违规。缺数据即失败。发布每条子命令的 30 分钟总限另计 |
| 交付 | 工作包、完整回归、百万门目标三列独立定性。只有相应通过才标完成。保留失败和未决事项，报告基线版本、配置摘要、改值前后、收益与代价、复现位置和撤回办法 |

实施时按触及边界补聚焦测试。工具与产品修改执行完整单测和架构检查。涉及综合网表的解析、推断、建图、布局或渲染运行完整 mapped。布局与路由加确定性和夹具，复杂度敏感修改跑基准。以下在独立 Linux shell 内按需分组执行，逐条保留退出码，任何失败都要保留记录。

```sh
unset MAPPED_CASE_ROOT EXPECTED_MAPPED_CASES MAPPED_CASE_TIMEOUT_MS MAPPED_CASE_PROVIDER
unset MAPPED_CASE_CONNECTION_MODE MAPPED_CASE_DISPLAY_SCENE MAX_CASE_VIOLATIONS MAX_TOTAL_VIOLATIONS
unset NETLIST_STAGE_PROVIDER BENCHMARK_PROVIDER BENCHMARK_SIZES BENCHMARK_RUNS NODE_OPTIONS LD_PRELOAD
export NGB_NETLIST_STAGE_MANIFEST=/home/wzh/my_code/netlistGraphBuilder/dc_runs/netlist_stages/manifest.json
node --test tests/unit/anchor_1m_*.test.js
node --test tests/unit/multibit_interval_index.test.js tests/unit/multibit_signal_query.test.js \
  tests/unit/multibit_compound_budget.test.js tests/unit/multibit_bus_projection.test.js \
  tests/unit/bus_*test.js tests/unit/cell_recognition_log.test.js
node --test tests/unit/partial_output_*.test.js tests/unit/legacy_join_placement.test.js \
  tests/unit/positioned-routing.test.js tests/unit/route-*.test.js tests/unit/local-route-candidates.test.js
node --test tests/unit/anchor_layered_proper*.test.js tests/unit/anchor_layered_port_index.test.js \
  tests/unit/anchor_layered_ordinal_sweep.test.js tests/unit/layout-determinism.test.js tests/unit/layout-fixtures.test.js
node tests/e2e/bus_signal_identity_e2e.mjs
node tests/e2e/partial_output_e2e.mjs
npm run test:brief
npm run test:architecture
npm run test:docs
npm run benchmark
MAPPED_CASE_NO_COLLAPSE=1 npm run test:mapped-cases
```

`npm run test:brief` 与 `npm test` 同套件。涉及用户交互时加跑 `npm run benchmark:frontend` 和相关 Worker 真浏览器测试。正式候选依[发布说明](../release_acceptance.md)在同一提交的干净检出中运行 `npm run test:release`。发布输入改变时另在 Windows 执行 `npm run release:windows`，核对无网启动、Worker 和 ELK 许可。诊断与性能数据不进入发布包。

**撤回时**保留原策略与最小反例。候选未过则丢弃该实验变体并保留失败证据。已集成后出现问题，按依赖逆序撤回对应策略、缓存键和关联测试期望，保留仍适用的回归反例与独立诊断修复。旧版本重跑失败样本和受影响门禁，确认恢复后关闭该项。记录格式为实验 ID、基线与候选提交、输入及环境摘要、唯一变量、预期、实测、异常、决定、产物路径、下一步。

## 7. 按原清单逐项查阅

编号与清单一致。对象名链接到主要实现或历史配额，第三列标出负责的工作包。下列原值用来识别项目，实际执行配置以第 3 节为准。A 是[有方案对照的补充案例](renderer_auto_thresholds_2026_12.md)，不计入 67 组。各项实施状态继承第 2 节。

### 百万门实验

| 编号 | 对象与原值 | 工作包 | 处置及检查点 |
|---|---|---|---|
| 01 | [BHT 独立进程](../reports/anchor_layered_1m_stages_2026_12.md) · 620 s | LIM-01 | 仅作历史线。大内存另跑，保留首轮和旧限判定 |
| 02 | [其他独立慢例](anchor_layered_1m_execution_2026_12.md) · 490 s、600 s | LIM-01 | 保留独测配置和当时截止点。620×2 是规格 |
| 03 | [模块分片](anchor_layered_1m_execution_2026_12.md) · 4 分片，每项 150 s，每进程 3600 s | LIM-01 | 保留。记录父进程事件时间和未开始项续跑 |
| 04 | [四张完整 Buses 图](anchor_layered_1m_round3_execution_2026_12.md) · 1200 s | LIM-01 | 归档 1200，正式清单使用每图 1800 秒 |
| 05 | [堆与 RSS 上限](anchor_layered_1m_execution_2026_12.md) · flat 38000 / 45000，netcard 65536 / 70000 MiB | LIM-08 | 固定，分报堆耗尽、RSS 中止与其它分配失败 |
| 06 | [模块堆与 RSS](../reports/anchor_layered_1m_round3_execution_2026_12.md) · 普通和 15×128 为 9216 / 10500，BHT 为 15000 / 17000 MiB | LIM-02 | 按组锁定，不把加内存的结果算进普通分片 |
| 07 | [监督器](../../tools/anchor_1m_supervisor.mjs) · 100 ms、1 s、1048576、4096 | LIM-01 | 保留。分别检查采样、超长行失败与错误尾部截断 |
| 08 | [Linux vm.max_map_count](../reports/anchor_layered_1m_round3_execution_2026_12.md) · 65530 | LIM-08 | 记录实值，只读。采样峰值不能独自证明根因 |
| 09 | [单 Map、Set 与 IdMap](../reports/anchor_layered_1m_round3_execution_2026_12.md) · 16777216 键 | LIM-08 | 复测单表边界，分开查展开节点、端口和段 |
| 10 | [独立容量探针](../../tools/anchor_1m_capacity.mjs) · 180 s，4096 / 6144 MiB | LIM-08 | 隔离运行，区分容量异常与进程内存失败 |
| 11 | [监督器允许的时限](../../tools/anchor_1m_supervisor.mjs) · 1–2147483647 ms | LIM-01 | 保留正整数校验，测 0、1、上界和上界加一 |

### 回归与发布

| 编号 | 对象与原值 | 工作包 | 处置及检查点 |
|---|---|---|---|
| 12 | [严格 mapped 及完整矩阵](../../tools/test-mapped-cases.mjs) · 45 s / 项 | LIM-10 | 固定。完整矩阵拒绝改变 45000 ms |
| 13 | [发布验收子命令](../../tools/release_acceptance.mjs) · 30 min | LIM-10 | 固定。检查子进程组回收和整步超时 |
| 14 | [发布数量下限](../../tools/release_policy.mjs) · 3574 项、465 文件、47 mapped、3 基准、282 矩阵 | LIM-10 | 保留下限，核对已发现文件集。更新需另有完整发布基线 |
| 15 | [mapped 基准与多位夹具](../../tools/benchmark-mapped-cases.mjs) · 60 s、45 s | LIM-09 | 保留各自时限和输出限制，超长输出单列 |
| 16 | [Yosys 离线综合](../../tools/synthesize_netlist_stages.py) · 180 s / 例、15 s、1–4 并行 | LIM-09 | 保留。分开验证版本查询、综合超时和并行上限 |
| 17 | [大图交互性能](../../tests/e2e/large_shell_interaction_performance.mjs) · 30 / 400 / 20 / 50 / 100 ms | LIM-10 | 固定。分别验证投递、首绘、帧间隔、阻塞、选择 |
| 18 | [AIG 基准与结构基准](../../tools/benchmark-aig.mjs) · 20 s、15 s | LIM-09 | 保留原基准与超时，AIG 布局研究继续冻结 |

### 布局与布线

| 编号 | 对象与原值 | 工作包 | 处置及检查点 |
|---|---|---|---|
| 19 | [P0–P5 进度](../../src/layout/native_layout_execution.js) · 8 ms、100 ms | LIM-09 | 保留。分别测试进程内让步和 Worker 进度节流 |
| 20 | [P1 方向计算](../../src/layout/anchor_layered/p1_orientation.js) · 节点和边各受 Uint32 约束 | LIM-08 | 保留计数检查。用模拟边界验证双倍偏移换型 |
| 21 | [P2 单纯形](../../src/layout/anchor_layered/network_simplex.js) · 40 节点，4 × thoroughness × ⌊√N⌋ | LIM-08 | 保留。测 39/40/41 点、预算用尽与最优终止 |
| 22 | [P2 后的长边展开](../../src/layout/anchor_layered/proper_graph.js) · 每个跨过的中间层加 1 点、2 端口 | LIM-08 | 保持展开语义，预测和实测中间层及反向端口成本 |
| 23 | [展开端口索引](../../src/layout/anchor_layered/port_index.js) · 每页 2²³，最多 512 页，合计 ≤ 2³²−1 | LIM-08 | 保留页宽，试复用到其它索引。分别推导容量 |
| 24 | [P3 层内排序](../../src/layout/anchor_layered/policy.js) · thoroughness = 7，扰动系数 0.07 | LIM-08 | 保留。逐扫核对种子、计数、保留顺序和分组二次排序 |
| 25 | [P4 放置](../../src/layout/anchor_layered/p4_placement.js) · 4 个方向 | LIM-08 | 保留全部候选，验证选择与几何 |
| 26 | [P5 布线](../../src/layout/anchor_layered/policy.js) · 0.5、0.2、权重 1 / 16、容差 10⁻³ / 10⁻⁸ | LIM-08 | 保留判定与容差。弧表块大小只做等价内存实验 |
| 27 | [自动 Bus Join 调整](../../src/domains/netlist/netlist_bus_adapter_placement.js) · 64 条边 | LIM-07 | 比较两道预算，按最终几何和回退取舍 |
| 28 | [局部路由候选](../../src/layout/routeSearchPolicy.js) · 8、8 | LIM-07 | 仅在出现热点时分别测局部与外围，独立记录 Y 候选 |
| 29 | [路由策略中未见使用的值](../../src/layout/routeSearchPolicy.js) · 64、512、32、512、8、1024、256，以及 96、4、6 | LIM-04 | 先查接口和测试依赖，再逐项清理 |
| 30 | [端点几何与评分](../../src/layout/localRouteCandidates.js) · 2 / 24 / 12，100000 / 120 / 40 / 1 | LIM-04 | 收拢重复几何，冻结代价。确认次折触发条件 |
| 31 | [图间距](../../src/layout/layoutPolicy.js) · 48 [8,200]，0 [0,800]，8 [4,320]，36 [18,72] | LIM-09 | 保留现有间距范围。测越界、缺省和旧档恢复 |
| 32 | [布局诊断](../../src/layout/layoutValidator.js) · 256、64 条 | LIM-09 | 保留。诊断截断和布线失败分别验证 |

### 解析与图构建

| 编号 | 对象与原值 | 工作包 | 处置及检查点 |
|---|---|---|---|
| 33 | [Verilog 解析](../../src/parser/verilog_conditionals.js) · 256 层、128 层、1000 条 | LIM-09 | 保留。测试嵌套过深、跳组和模块诊断截断 |
| 34 | [常量表达式](../../src/parser/constant_expression.js) · 10 万 token、10 万节点、128 深 | LIM-09 | 保留。分别测词元数、深度、节点与求值步数 |
| 35 | [always 解析与建图](../../src/parser/always_parser.js) · 64 深、1 万语句、10 万 token | LIM-03 | 保留。区分跳过单块与模块候选整批撤销 |
| 36 | [表达式建图与索引](../../src/netlist/expression_graph.js) · 2 万操作符，2 万索引候选 | LIM-03 | 保留。测建图超额与搜索候选清空，检查用户提示 |
| 37 | [向量与连接显式展开](../../src/netlist/model.js) · 65536 bit、4096 bit | LIM-06 | 逐位、整根与紧凑段分开，先测同额度可恢复范围 |
| 38 | [Bus 投影](../../src/domains/netlist/netlist_bus_projection.js) · 4096 bit | LIM-06 | 独立测重叠、Split、标签和累计余量 |
| 39 | [信号区间索引](../../src/netlist/graph_signal_connections.js) · 10 万记录、5 万查询步、1 万匹配、1 万分段 | LIM-05 | 优先核对收集与查询两次超额，验证完整性 |
| 40 | [紧凑连接显示](../../src/netlist/compact_signal_display.js) · 10 万记录、4096 片段、16384 边、20 万查询步、64 条诊断 | LIM-06 | 维持各上限，按记录、片段、边、查询分开报损失 |
| 41 | [Liberty 读取](../../src/contracts/liberty.js) · 16 GiB 源文件、64 MiB 接口、10 万单元、65536 引脚 / 单元 | LIM-09 | 保留源与接口两种上限。测压缩与解压和真值表边界 |
| 42 | [Timing](../../src/timing/timingParser.js) · 512 路径、32 端点、1024 字符 | LIM-09 | 保留。核对路径截断、超额整条跳过和匹配歧义 |
| 43 | [AIG](../../src/contracts/aig_import_limits.js) · 16 Mi 个 UTF-16 码元、10 万对象、200 万 token、64 深、800 万工作量 | LIM-09 | 保留。分开检查码元数、对象数和保存额度 |

### 视图与分析

| 编号 | 对象与原值 | 工作包 | 处置及检查点 |
|---|---|---|---|
| 44 | [初始模式](../../src/domains/netlist/netlist_graph_projection.js) · 超过 500 个节点或单元 | LIM-09 | 保留。测 500/501、未水合 Provider 和手动 Whole |
| 45 | [Focused 与锥图](../../src/foundation/view_policy.js) · 32 根、512 可见节点、1024 前沿 | LIM-09 | 保留。单测根数、前沿与高扇出截断 |
| 46 | [高扇出 Hub](../../src/analysis/fanoutHub.js) · ≥ 8 条边 | LIM-09 | 保留。7/8/9 同源同网分支与显式关 Hub 对照 |
| 47 | [Show Path](../../src/contracts/show_path.js) · 起点、终点、经过点各 32 个，40 万对象，每侧 4096 报告端点 | LIM-09 | 保留。输入拒绝、报告截断和空闲回收分开 |
| 48 | [跨层路径](../../src/domains/netlist/cross_hierarchy_path.js) · 256 可见、16 层、8192 状态 | LIM-09 | 保留。核对状态数与连接检查 12 倍关系 |
| 49 | [层次和概览](../../src/domains/netlist/module_hierarchy.js) · 2000 节点、64 深，胶合深 6、4096 次、2000 边 | LIM-09 | 保留。测层次树和概览独立截断 |
| 50 | [结构分析](../../src/analysis/structure_policy.js) · 15 s（0.1–60 s）、800 万工作量、2000 结果 | LIM-09 | 保留。工作量部分结果与超时终止分别验证 |
| 51 | [映射比较](../../src/domains/netlist/mapping_compare.js) · 每侧 10 万单元、8 Mi 身份字符、1600 万签名值、128 深 | LIM-09 | 保留。测每侧单元上限和两侧共享签名额度 |

### 显示与诊断

| 编号 | 对象与原值 | 工作包 | 处置及检查点 |
|---|---|---|---|
| 52 | [渐进式 SVG](../../src/render/progressiveSvgRenderer.js) · ≥ 400 项、默认批 120、目标 8 ms、自适应批上界 1024 | LIM-09 | 保留。核首批、批量自适应、取消和完整命中 |
| 53 | [Canvas](../../src/render/canvas/canvas_renderer.js) · 6000 项、8 ms、1500 项、16384 像素 | LIM-09 | 保留。分开测手势预览、首绘分帧与像素比 |
| 54 | [Worker 回传](../../src/domains/netlist/workspace_compute_worker.js) · 特定 ID 累计 ≥ 2²⁰ 字符，每片 65536 token、262144 字符 | LIM-09 | 保留。验证双向分片、失败恢复、取消与过期 |
| 55 | [缓存与历史](../../src/app/workspaceArtifactCache.js) · 24 项、25 万权重、128 条 | LIM-09 | 保留。核淘汰、超重跳过与活动视图隔离 |
| 56 | [日志](../../src/app/processLog.js) · 默认 500 条、最多 5000 条 | LIM-03 | 不扩容量。预算原因汇总、脱敏与 JSONL 对照 |
| 57 | [文本预览](../../src/ui/bulk_text_input.js) · 262144、8192 字符、80 行 | LIM-09 | 保留。验证提交和完整复制不取预览 |

### 服务与工具

| 编号 | 对象与原值 | 工作包 | 处置及检查点 |
|---|---|---|---|
| 58 | [ELK 与 Graphviz](../../src/platform/elk_runtime.js) · 30 s、20 s | LIM-09 | 保留。分开检查 ELK 加载和 Graphviz 执行 |
| 59 | [Provider RPC](../../src/platform/provider_client.js) · 15 s、取消 1 s、可到 300 s | LIM-09 | 保留。按客户端、代理、取消分别验证生效截止 |
| 60 | [Provider 数据](../../src/contracts/data_provider.js) · 32 MiB、100 万值、10 万对象、深 64、20 万数组元素 | LIM-09 | 保留。核对传输大小、结构限制与懒加载 |
| 61 | [普通整文本](../guide/08-remote-workbench-and-eda.md) · 16 MiB / 文件、24 MiB / 批 | LIM-09 | 保留。核单文件、合计和大库专用通道 |
| 62 | [工作台 CLI](../../tools/workbench_terminal.mjs) · 默认 90 s | LIM-09 | 保留。等待超时后按原 requestId 查询 |
| 63 | [EDA Python 与 Tcl](../../tools/eda/ngb_shell.py) · 启动 10 s、快速请求 5 s、等待任务 60 s | LIM-09 | 保留。区分启动清理、快速请求和任务回执 |
| 64 | [工作台 Broker](../../tools/workbench_broker.mjs) · 心跳有效 45 s、已完成任务保留 600 s、长轮询 8 s | LIM-09 | 保留。验证心跳、已完成任务清理和排队上限 |
| 65 | [Yosys Python 示例](../../examples/yosys_adapter/yosys_session.py) · 命令 30 s、输出 32 MiB | LIM-09 | 保留。命令超时、超量输出与进程恢复分开 |
| 66 | [Yosys C++ 示例](../../examples/yosys_adapter/cpp_plugin/LoopbackHttpServer.cpp) · 读写各 5 s、1 MiB 请求、32 MiB 响应 | LIM-09 | 保留。满载时仍能取消，核 32 − 8 − 1 = 23 |
| 67 | [延迟导航](../../src/contracts/workbench_commands.json) · 120 s、65536 B | LIM-09 | 保留。测过期导航、旧文档和参数拒绝 |

### 补充案例

| 编号 | 对象与原值 | 工作包 | 处置及检查点 |
|---|---|---|---|
| A | [Auto 渲染后端](../../src/render/render_backend_policy.js) · > 1000 个节点或 > 8000 条线段 | LIM-09 | 维持已验证选择，按最终图复核等于、超过和显式覆盖 |
