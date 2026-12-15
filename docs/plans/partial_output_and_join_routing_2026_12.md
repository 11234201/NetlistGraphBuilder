# 部分连接的输出总线与 Join 绕线修复计划

2026-12-15 · 已实施 · 初始复现基线 `bac61772` · 布线复测基线 `0a3d2346`

## 1. 目标与边界

一个 16 位子模块输出只有 8 位接到 16 位顶层输出。希望工程师能从图上直接读出哪几位相连，同时能查清另外几位为什么没有驱动。**先解决 Join 移动后的绕线，再精简 Whole 画面**。两项分别验收，即使保留所有缺驱动占位，也要能画出干净的连线。

本文记录复现、独立实验、实施方案和验收结果。原始网表尚不可用，以下三种接法都纳入验收。此前 `d61f227c` 修复的条件分支选择与本现象相互独立。本计划保留端口方向、位宽转换、Verilog 语义及缺驱动诊断。

### 最小样例

```verilog
module top(input [15:0] x, output [15:0] y);
  wire [15:0] w;
  child a(.x(x), .y(w));
  assign y[7:0] = w[7:0];
endmodule

module child(input [15:0] x, output [15:0] y);
  assign y = x;
endmodule
```

| 实际写法 | 子模块端口与信号 | 预期 Whole / Buses |
|---|---|---|
| A　`.y(y[7:0])` | 形式端口 16 位，实际接线 8 位。输出从 16 截到 8 | 沿用实际 8 位端子和直连。Inspector 明示 `output · truncate · 16 → 8`，不得虚构高 8 位连线 |
| B　`wire [7:0] unused;`，`.y({unused, y[7:0]})` | 实际接线 16 位，高 8 位接到无负载的线 | 保留 16 位端子、Split、空抽头 `[15:8]` 与有效分支 `[7:0]` |
| C　上方完整样例 | 实际接线 16 位，低 8 位通过赋值到达顶层 | 隐藏别名时与 B 相同。显示别名时保留真实赋值和可追踪的位序 |

三例的子模块端口方向均是 output。Icarus 仿真中，`x=16'hA536` 得到 `a.y=16'hA536`、`top.y=16'hzz36`。A 有端口宽度告警。B、C 的 **源端未使用** 与 **顶层未驱动** 分属两根信号。内部的 `implicit` 表示没有找到驱动，不应转成常量、补零或自动补线。用 `.y(y[15:8])` 做方向对照时应得到 `16'h36zz`，用 `.y({y[7:0], unused})` 则应得到 `16'hzzA5`。不能按两端相同下标猜位序。

### 已确认的两条因果链

1. [建图](../../src/netlist/graph.js)把每个顶层输出位登记成负载，找不到源时建立 `implicit → output` 并记录 `net-unresolved-driver`。[总线投影](../../src/domains/netlist/netlist_bus_projection.js)把 8 个占位源和一条真实总线汇入 Join。聚焦 `a` 后未连接位不在锥内，因此不出现这些分支。直接删除逻辑端点会使对 `y[11]` 的路径查询由 `partial / missing-driver` 变成端点不可用。
2. [自动布局](../../src/app/layoutWorkspace.js)取得 provider 结果后，[Join 放置](../../src/domains/netlist/netlist_bus_adapter_placement.js)为靠近目标端口将 Join 向右平移 62 个布局单位，主干间距从 80 缩至 18。[局部重布线](../../src/layout/positionedRouting.js)逐条预留线段，后处理的线受到已占通道限制。[评分](../../src/layout/routeScoring.js)默认每次交叉代价 100000，每单位长度代价 1。C 中处理 `y[15]` 时，较短的合法候选线长 406、与已预留线段交叉 6 次，外围候选长 1878、交叉 5 次，因而选择后者。随后还有其他线加入。当前 Join 放置接受合法的 `routed` 结果，未比较整组线移动前后的质量。

### 复现实测

样例 C，默认 AnchorLayered、Whole、Buses、隐藏别名、无人工覆盖。长度按折线曼哈顿距离统计，全图交叉按物理线统计。三个结果均保留 8 个占位节点。

| 阶段 | `y[15]` 线长 | 全图线长 | 全图折点 | 物理交叉 | 硬违规 |
|---|---:|---:|---:|---:|---:|
| 初排完成，尚未移动 Join | 344 | 2349 | 16 | 0 | 0 |
| 修复前移动 Join 并重新寻路 | 1878 | 4593 | 20 | 13 | 0 |
| 隔离实验，Join 仍靠近输出，保留原折点并调整端段 | 406 | 2845 | 16 | 0 | 0 |

第三行只在内存中更新端点、重建物理线和边界并调用 `validateLayoutGraph`。A、B 也由 13 处交叉降至 0。该实验尚未验证标签、拖动、缓存或旧档。仅比较总线长会误拒绝第三行，因为 9 条输入各延长 62，主干只缩短 62。验收应区分端点移动的必要增量与额外绕行。另用 8 个真实标量输入经赋值驱动高半段作对照，本次该对照在移动前后均为 0 交叉，不能据此推断所有 Join 都存在该问题。

## 2. 实施顺序与退出条件

### P0　固定对照样例和测量方法

- 在 `tests/fixtures/multibit/` 补 A、B、C，另备高低位互换、8 位子模块、全驱动、带真实缺驱动负载与多输入 Join。用现有 [child_output_slice](../../tests/unit/child_output_slice.test.js) 做反例，继续覆盖子模块确为输入时仍需看见的占位。
- 经 `buildModuleWorkspace` 采集原始连接、显示投影、provider 初排、Join 处理后、覆盖后五个结果。用同一图、同一 provider 和策略对照，计入端点、线长、折点、物理交叉、外围走线、边界及隐藏标签数。分开记录展示节点减少和同一拓扑的走线改善。
- 退出条件为在旧版独立重现两种症状，保存可重复执行的断言。不要把样例坐标、实例名或当前节点顺序写进算法。实测数值作为基线，通用断言使用几何关系与相对质量。

### P1　优先修复真实 Join 绕线

1. 保留当前 Join 靠近目标的策略和用户指定位置优先级。先只优化自动移动的 Join。由领域层提出位置，由共享 [positionedRouting](../../src/layout/positionedRouting.js) 处理失效边和几何校验。禁止在 SVG、Canvas 或拖动预览里修线。
2. 对纯平移且端口顺序、接入侧和末段方向兼容的 Join，按组尝试复用原折点，只延伸或缩短入线末段、出线首段。直线需保持共轴，拒绝零长度折返、穿过本体、改变分叉归属或脱离真实引脚的候选。垂直接入、双端同时移动、共享树及非关联线被新位置遮挡时，证据不足即走已有受限重布线。
3. 按稳定拓扑键处理受影响的物理网络，检查组内以及与未受影响线段之间的冲突。沿用空间索引、正交约束、节点避障、异网重叠和端点保护。候选成功后经共享流程更新标签、物理树、结点、世界边界和命中区。不能只改 `edge.points`。
4. 对自动候选和未移动基线用相同范围比较。先过硬校验，再比较交叉、外围绕行、额外线长和折点。额外线长按各条路径线长减端点曼哈顿距离计算，端口距离作为质量相当时的偏好。不得为缩短 Join 主干接受新增大回环。若复用不合法，评估现有局部路由；仍劣于基线则放弃本轮自动靠近，保留明确的人工覆盖。取消、预算拒绝和真实异常分别处理。
5. 维持现有 64 条边预算，同时约束实际失效边集合。多 Join 共享物理线时整组提交或退回，不逐 Join 反复重跑整张图。复用共享评分与校验器，新增偏好放在具名策略。全图 `analyzeLayoutQuality` 用于离线验证。首轮不全局调低交叉代价，不改 AnchorLayered 分层算法或 ELK 回退规则。

**验收**　开启全部占位的 A、B、C 先通过，无新增外围回环，样例达到 0 物理交叉、0 硬违规，保留贴近目标的短主干。再验证真实输入、常量、重复分支、障碍物、无法复用、多个 Join 及超预算回退。原有合法的紧凑 Join、固定位置、负坐标、拖动、Reset 和旧相机语义都要保留。

### P2　判断哪些输出位真的悬空

判定依据取自[连接解析](../../src/netlist/connection_resolver.js)、[原始图](../../src/netlist/graph.js)和[信号查询](../../src/netlist/signal_connection_query.js)。在别名折叠与可见性裁剪前提取最小证据，按稳定信号身份、实例路径和真实位号记录。只给派生显示提供信息，不改变 IR、驱动表、逻辑节点、边和原始诊断。

| 情形 | Whole 处理 |
|---|---|
| 已知向量 output，同一根有真实驱动位，候选位准确可定位，只有本端口一个负载，无源、无其他引用 | 只省去候选位的占位源、占位边和对应显示端子 |
| 输出同时被子模块输入、表达式、内部读端或赋值右侧使用 | 保留缺驱动占位和所有真实负载，保留已有 `moduleInput` 来源 |
| `assign y[15:8] = missing;`、别名链、环或显式悬空连接 | 保留。折叠后看似只有一条占位边也不能删除 |
| 常量、显式 Z/X、多驱动、双向口、标量、整根未驱动端口 | 沿用原有显示与诊断；已驱动空闲源端继续走 Split 的 Unused 规则 |
| 未解析参数、非法输出、未支持的赋值、压缩或预算截断、局部 Provider 图 | 证据不足的区间保留。无法限定影响区间时保留相关总线，必要时跳过整个模块的精简 |

不能仅凭可见边数、同名字符串或 `implicit` 类型推断。特别检查 `invalidOutputs`、`unsupportedAssigns` 和未解析端点，这些引用可能未生成边。按已有端点或有界区间建索引，不为判断空闲而展开超宽向量，不在每个位上重扫全图。

**验收**　仅部分悬空向量产生精简候选。反转语句、节点和边顺序后，候选位及原因一致。源图保持不可变，信号查询、层次映射、驱动数、冲突范围和诊断不变。

### P3　共享 Whole 投影与端口信息同步交付

- 在 [queryNetlistView](../../src/domains/netlist/netlist_view_query.js) 的普通 Whole 分支使用一个纯派生步骤，先于 Route net 过滤、fanout hub、Bus/Bits 合并和 Join。只在无 Show Path、非旧版投影、连接证据完整时启用。无候选时直接返回原图。Focused、Search-first、Hierarchy Overview、跨层路径和 Provider 局部追踪保持各自原有范围。
- 共享 [Module Workspace](../../src/app/moduleWorkspace.js) 与 [DomainFeature](../../src/domains/netlist/netlist_feature.js) 的查询结果。核对 [Provider 查询](../../src/app/provider_workspace_query.js) 的独立入口，禁止在通用 transforms 内无条件删点。Single、Compare 两侧、同步与 Worker 走同一规则。AIG、Timing 自身数据及其他领域不得受到影响。
- Buses 仅按剩余真实成员生成端口和必要的 Split/Join。示例显示 `y [7:0]`，高半段、单一位、非连续区间、升序声明及非零下标按原位序标注。Bits 只显示保留的位。多源、重复位和冲突仍需真实 Join。保留源端引脚宽度证据，禁止将 8 位接线画成 16 位等宽传输。
- 复核 `logicalNodeIds`、`logicalPorts`、`busProjection` 和边映射。禁止把已隐藏的 `y[11]` 映射成可见的 `y[7:0]`。同一显示 ID 的成员变更必须更新映射、几何和选中状态。
- [Inspector](../../src/analysis/graphInspector.js) 以完整声明给出位宽，以显示成员给出当前范围，以连接事实给出驱动和缺驱动范围。示例应显示“声明 16 位，当前显示 [7:0]，未驱动 [15:8]”。有其他负载时可见位数不等于已驱动位数。画布端口提供可发现的未驱动提示，详情列出范围并支持定位；标签避免拥挤。Attributes、Connections、引脚提示、位明细和远程 inspect 对同一事实使用同一口径。

**验收**　A、B、C 中消失的是顶层 8 个纯占位和不再需要的 Join。保留顶层 16 位声明、8 条逐位缺驱动证据和已接的真实路径。B、C 的无负载源端高 8 位仍有空抽头。点选端口、分支、引脚及切换 Bus/Bits 后展示一致。

### P4　导航、分析与兼容性

| 联动位置 | 实施与验收 |
|---|---|
| 搜索、定位和历史 | [对象引用](../../src/domains/netlist/graph_object_refs.js) 和搜索索引保留全图。搜索隐藏的 `y[11]` 时能以该位进入 Focused，返回 Whole 不残留无效高亮。整根 `y`、有效切片和单个位分别测试。删除失效的显示选区，保留可精确解析的逻辑目标，不误选同名位。 |
| 层次、路径、重收敛 | [Show Path](../../src/domains/netlist/show_path.js) 和 [重收敛](../../src/domains/netlist/reconvergence_scope.js) 保留 `missing-driver`。以 `a`、`y`、`y[11]` 为根的结果分别验证。双击进子模块、回到父层、按位跳转按真实连接定位。A 的不等宽映射无法证明时沿用未解析边界，禁止猜测。 |
| Compare、时序和别名 | 两侧同名输出接不同半段时，联动按规范身份和位区间解析。结构差异、路径覆盖和时序仍依据逻辑事实。别名切换、Route net、扇出分组不能把“视图外”误判为“未连接”。仍有必须显示的选中证据或约束时优先保留相关位。 |
| 布局、渲染、导出 | AnchorLayered 和显式 ELK 均验收。核对 SVG、Canvas、渐进绘制、导出、命中区、标签、结点、世界边界和 Fit。Debug 下移动、缩放节点与重置只改覆盖层，正常页面继续禁用编辑。 |
| 缓存和后台作业 | 投影拓扑改变时将 [投影版本](../../src/domains/netlist/netlist_bus_projection.js) 从当前 13 递增，核对工作区、自动几何、Scene 缓存键及 Worker 传输。重用缓存与冷启动结果一致。切侧、撤销、取消和新任务取代旧任务时不发布过期图。 |
| Session、Golden 和旧布局 | [Golden 恢复](../../src/app/golden_controller.js) 与 [Session 解码](../../src/persistence/session_codec.js) 分别验证版本判断和实际重建。保留兼容坐标及用户显式覆盖。旧 Join、消失位、相同 ID 但不同成员的端口应重新核对尺寸与路由，不能仅按 ID 复用旧几何。保留旧投影回放和 Reset 行为。迁移只影响新加载的派生状态，不改原文件。 |
| 工具链及性能 | [单映射用例入口](../../tools/test-one-mapped-case.mjs) 直接调用 transforms，[三阶段入口](../../tools/test_netlist_stages.mjs) 走工作区。对齐产品显示路径，另计完整逻辑图覆盖，禁止借少画节点缩小验收规模。核对 [布局工具](../../tools/layout_product_graph.mjs) 与 [百万门统计插桩](../../tools/anchor_1m_details.mjs) 的 Join 计数及指纹变化来源。 |

### P5　诊断、回归和发布检查

- 延用 [Process Log](../../src/app/cell_recognition_log.js) 的 `netlist.connections-partial` 和 `net-unresolved-driver`。精简不消除告警，也不把每位重新写一条日志。保留原始数量、位置、有界样本和导出 JSONL。预期无候选、合法放弃自动移动、取消和过期作业不记为错误。
- 证据不全时保留对应图元并复用已有诊断。若新增降级原因，在当前工作区提交时按文档版本、模块、实例路径和侧别去重。异常由操作边界记录 `details.error`、operation、code、请求及 Worker 上下文、stack 和 cause。用失败注入验证恢复原图、保留有效选区、日志写入失败不掩盖原错误，核对 Log 详情与 JSONL。
- 每批分别检查完整图不变、候选顺序稳定、默认 provider、隐式回退及取消语义。对同一份输入比较耗时、峰值内存、物理交叉、额外线长和硬违规。若改动影响百万门指纹，单列投影变化与几何变化，不能直接改写预期值消除失败。

## 3. 验证矩阵与交付

| 批次 | 重点用例与验收 |
|---|---|
| P0–P1 布线 | 新增三种接法的 Join 前后对照和全真实驱动的多分支对照。覆盖 `multibit_bus_adapter_workspace`、`positioned-routing`、`local-route-candidates`、`route-scoring`、`legacy_join_placement`、`legacy_join_lifetime`、`anchor_1m_join`、`layout-determinism`、`layout-fixtures`。 |
| P2–P3 位关系 | 新增 `partial_output_projection.test.js`，覆盖上述排除表、上下半段、中间段、非连续、升序、转义名、参数、常量、多驱动、别名、极宽和空图。配合 `child_output_slice`、`multibit_bus_projection`、`multibit_bus_focused_projection`、`signal_connection_summaries`、`connection_inspection`。 |
| P4 交互和恢复 | 覆盖 `multibit_bus_navigation`、`hierarchy-connectivity`、`show_path_alias_coverage`、`provider_workspace`、`workspace_compute_worker`、`workspace-artifact-cache`、`session-codec`、`layout-golden-import`。浏览器实测 Single、Compare、Worker、隐藏位搜索、旧档回放、取消与导出。 |
| P5 产品门禁 | 以下命令用于实施后验证。远端 `mfs-remote` 运行通用测试和基准，Windows 本机单独验证离线包、启动及 ELK 许可证。 |

```sh
npm run test:architecture
npm run test:docs
npm test
npm run test:multibit-fixtures
npm run test:multibit-browser
npm run test:show-path-browser
npm run test:hierarchy-browser
npm run test:analysis-display
npm run test:process-log
npm run test:debug-editing-browser
npm run test:mapped-cases
npm run benchmark
```

映射验收使用 `DEFAULT_LAYOUT_PROVIDER_ID`，保留完整图、45,000 ms 原始单配置限时和禁止回退要求。47/47 严格用例与 47 个设计 × proc/coarse/mapped × Bus/Bits 的 282/282 配置都须通过，硬违规为 0。发布输入变动时执行 `npm run release:windows`，正式发布再按[发布验收](../release_acceptance.md)运行 `npm run test:release`。实施后同步[多位网表设计](../design/multibit_netlist_design.md)、[设计规范](../DESIGN_SPEC.md)、[排障入口](../DEBUGGING.md)及受影响的用户指南。

**交付与回退**　先单独交付 Join 质量保护及回归，再交付输出位证据、显示和 Inspector，最后核对导航、版本迁移与全量验收。P2–P4 联动通过后再默认启用精简。若精简有误，恢复原 Whole 成员集合并重建派生缓存，保留布线改进。若自动靠近恶化质量，退回合法初排，显式用户位置仍然生效。已写出的新版本存档继续可读，回退不能倒退版本号或覆盖用户文件。

## 4. 实施与验收记录

各阶段先检视差异和依赖，再在上一阶段的源码上运行对应测试。下表中的测试有交集，不能相加作为全量套件结果。

| 阶段 | 主要改动与复查结果 | 聚焦测试 |
|---|---|---:|
| P0 `d1629e53` | 固定三种接法。原逻辑图均保留 16 个输出位、8 个真实连接及 8 个缺驱动诊断 | 6 |
| P1 `bc9b6b3c` | 复用独立端段，比较受影响网络的整体质量。整棵物理树完成查询后再加入索引，避免同网主干重复检查 | 74 |
| P2 `7d59fb63` | 记录折叠前的真实负载。截断的赋值读、未知引脚及其下游别名均保守处理 | 37 |
| P3 `153e4d7f` | 投影版本 14。按真实位号精简 Whole，Inspector、画布提示及远程查询分别列出显示范围和驱动范围 | 90 |
| P4 `8cc1cd4e` | 修正仅接高半段时的选区、转义信号重名、Compare 跳转和旧档尺寸，保留原逻辑路径与失败日志 | 132 |
| P5 | 单映射入口和工作区共用 Whole 查询。两类工具都报告原图规模。浏览器测试等待按需加载的推断详情，按当前内建规则检查 AOI21 的 `aoi` 类型 | 15 |

### 相同拓扑的独立布线对照

使用默认 AnchorLayered，禁用输出精简，保留全部 8 个占位。每种接法在基线与最终代码各测 5 个进程，进程内预热 6 次，测量 31 次 Join 放置。时间取各进程中位数的中位数，内存取各进程峰值 RSS 的中位数。每组 5 次几何指纹一致。所有样例在两版均为 0 硬违规。

| 接法 | 物理交叉 | 外围线 | 总线长 | 额外线长 | 折点 | 避让隐藏标签 | 放置耗时 ms | 峰值 RSS MiB |
|---|---|---|---|---|---|---|---|---|
| A | 13 → 0 | 3 → 0 | 4982 → 2718 | 2264 → 0 | 22 → 16 | 3 → 7 | 3.14 → 1.77 | 91.75 → 100.70 |
| B | 13 → 0 | 2 → 0 | 4593 → 2845 | 1748 → 0 | 20 → 16 | 2 → 7 | 3.45 → 1.86 | 94.68 → 101.49 |
| C | 13 → 0 | 2 → 0 | 4593 → 2845 | 1748 → 0 | 20 → 16 | 2 → 7 | 3.37 → 1.82 | 95.88 → 100.49 |

短分支可放置的文字更少，沿用标签避让规则。峰值 RSS 包含进程启动和图构建，不能据此推算单次布线分配或百万门容量。百万门工具仅验证 Join 计数、预算和插桩前后的几何一致性。

开启 Whole 精简后，A 显示输出截断，B、C 保留源端 16 位和空抽头，三者都不再画顶层 8 个孤立占位和多余 Join。C 在 Buses 下原图 26 节点、17 边，显示 4 节点、3 边。在 Bits 下原图 41 节点、32 边，显示 25 节点、24 边。现有位级测试验证原图、端点和诊断，避免用显示规模替代完整性检查。

### 最终验证

- `npm test` 通过 4,441 项，失败 0 项。Linux 跳过 1 项限定 Darwin 的 Apple lsof 检查。架构检查覆盖 645 个模块，未发现缺失依赖、越层或循环。文档链接检查无缺失。
- 40/40 组多位夹具通过。多位显示、Show Path、层次、Analysis、Process Log 和 Debug 编辑六组浏览器测试全部通过。Show Path 的旧测试在基线复现门类型断言失败。更新断言并等待延迟挂载的输入行后，基线和当前代码均通过。
- 严格映射 47/47，三阶段 141 个输入共 282/282 个配置。逐条核对 `native-layered`、完整逻辑图计数、无回退、无硬违规。最慢配置 14,932 ms，原限时 45,000 ms。中间一轮 `dp_009/proc bits` 遇到 Node 24.16 的 V8 内部断言 `maybe_code.has_value()`，单独复测和后续两次完整运行均通过，原因未确定。
- `npm run benchmark` 的 1,024、4,096、8,192 个单元均完成布线，硬违规为 0。Windows 使用后缀 `partial-join-20261215` 构建独立验证包，通用单测在远端完成。启动、离线资源、653 个源码文件、ELK 许可证及 ZIP 的 SHA-256 校验通过。此次未执行正式发布。

远端验收目录为 `mfs-remote:/home/wzh/my_code/netlistGraphBuilder/partial_join_20261215_eC0qWfzX/acceptance`。相邻的 `baseline` 保存复测基线，`stages` 保存分阶段测试，`final` 保存中间运行。项目目录下的 `join_test_20261215_z3ZfEnDo`、`partial_projection_20261215_py0gG5H4` 和 `partial_inspect_20261215_ILTvpoMY` 用于独立验证。原始日志和测量输出留在远端。
