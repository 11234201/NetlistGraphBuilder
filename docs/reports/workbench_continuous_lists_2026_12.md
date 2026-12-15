# 工作台长列表阶段记录

[范围与验收矩阵](../plans/workbench_continuous_lists_2026_12.md) · 2026-12-15

## L0 · 基线

- 当前产品版本为 4be62805。测试在 mfs-remote 的 `/home/wzh/my_code/netlistGraphBuilder/continuous_lists_20261215_sU5dKkZ6` 下进行。用服务器已有的同版本基线复制出 baseline、main 和分项验证目录，隔离本机并行的非本任务修改。Linux x86_64，Node 24.16.0，Chrome 146.0.7680.164。各副本先执行 `. ../env.sh`。
- 运行 [continuous_list_trace.mjs](../../tests/e2e/continuous_list_trace.mjs) 生成 206 个引脚，P100 使用重复位。1366×768，SVG，默认顺序 P0 至 P204 再到 Y。初选 100 行。ui controls 的 pin-signals 初值 1/3。ui page 往返 1、2、3，均返回指定的一基页码。第 2 页从 P100 开始，P99 在上一页。输出有序名称、文本及每行的实际 target ID。脚本同时在 1600×900 记录 shared_cone.dot 与含映射、CI 的 ci_metadata.blif。
- 原始证据在 baseline/dc_runs/list_trace/ 下的 netlist.png、dot.png、blif.png、metrics.json 和 pins.json，后者 SHA256 为 `c459bf486edf9264039916b7e278c3e7a3582f62024d8d67983c4bebc42e522f`。首次选中含自动化等待 237 ms，两个预热动作后五轮往返的中位数为 116.0 ms，最大 142.7 ms。包含命令调用与两个动画帧，不能当作单帧耗时。
- 检视时发现仅按名称收集结果会掩盖顺序错误，补充逐窗口连续性检查。保留旧版 12/13 条分析结果、205 条注释、207 个 CI 字段与 201 条块用途用例作为功能对照。
- trace.log、trace2.log、netlist_analysis_display.log、inspector_attribute_paging.log、aig_ci_input.log、aig_structure.log 对应的浏览器用例均退出 0。两次行记录哈希一致。补齐远端副本遗漏的 .gitattributes、.editorconfig、.gitignore 后，文档链接检查缺失 0 项。原始时序为首轮，第二轮在 trace2.log。

## L1 · 共享窗口与双领域试点

- 基线提交 9c4e0df7。按需生成行，维护稀疏行高差值和有界滚动高度，保留重叠行及其交互元素。面板按宿主登记可用逻辑页及子项。已接入 Netlist 重收敛结果和 AIG Objects，保留各自领域排序和引用。
- 检视及反例修复了查询追加抢焦点、AIG 页签串位、组外缓冲影响变高表、选中重绘及窄屏返回偏差。1024×600 抽屉隐藏时释放按钮，返回后恢复触发行及原 scrollTop。首轮远程 CLI 需要额外的 NGB_CHROME_BINARY，已补入隔离测试环境。
- main 下 l1.unit 全套单测 4513 通过、1 跳过、0 失败。后补的窗口用例 l1.window 5/5，l1.focus 43/43。l1.arch 无依赖问题。l1.display6、l1.netlist_reconvergence、l1.aig_list_failure、l1.remote2 均退出 0。真实 ui page 第 3 页只有 1 项，回执及越界通过。aig 下 unit1.log 42/42，interactions.log、browser.log、views1.log、failure.log 退出 0，核对了原异常、去重、重试及导出 JSONL。截图在 aig/dc_runs/aig-workbench-1797345819690。
- main/l1.stress 的浏览器独立窗口为 300×370，30px 行。1,000 / 10,000 / 100,000 行的挂载峰值均为 21 行。每组首尾跳转预热后 50 次，P95 分别 16.6 / 16.7 / 16.7 ms。滚动帧间隔 P95 为 16.7 / 16.8 / 16.7 ms。此项不含真实图计算。

## L2 · 双领域结构分析

- 接续 5b39727d。Netlist 的 Related、两条路径和并集独立定位。AIG 的重收敛、块、见证、用途及关联项分别保留阅读状态。领域接口从完整集合取页，ui page 对可见结果定位。新增 [长路径及失败注入](../../tests/e2e/netlist_list_e2e.mjs)。
- 检视修复了筛选构造失败时逻辑页与旧动作不一致、抽屉返回时旧按钮已卸载、关联项返回后焦点转移到页签等问题。注入错误后保留见证和相机，重试不重复记录，原异常与 JSONL 对齐。首次集成漏同步 domain_workbench.js，验证暴露诊断分类不一致，补齐后重跑通过。
- main 下 l2.f 130/130、l2.finalaig 430/430。l2.long2、l2.nr、l2.fail2、l2.analysis、l2.finaldisp、l2.structure、l2.remote 均退出 0。覆盖真实 15 边长路径、并集、单侧与比较切换、25+25 关联、201 条用途、远程 analysis 组和失败恢复。

## L3 · Netlist Inspector

- 接续 eb100e65。Connections、Pin signals、父层、Traversal、同栏多目标和长位详情，以及 Attributes、Design 的模块注释改用同一滚动区。方向与文本取交集，命令和动作保留原始下标。补充了历史返回、失败恢复、离屏逻辑页子项的反例。
- 检视发现未挂载的第 61 行经命令打开对端再 Esc 时，恢复可能落在页脚下方。修正重建期间的恢复顺序、滚动区内边距及吸顶缝隙。筛选后 P100 应额外显示命中数 2 / 2，单独断言此提示。未筛选的完整正反向记录与 L0 的 SHA256 一致。1366×768 首次挂载 7 行、170 个元素，原来 100 行、1580 个元素。l3.trace3 首选 151.6 ms，预热后五轮命令往返中位数 52.6 ms，最大 56.1 ms。截图 main/dc_runs/list_trace/netlist.png 可同时看到 P99、P100。
- main 的 l3.f2 300/300，l3.trace3、l3.pins3、l3.pins4、l3.attrs3、l3.failure2、l3.nav2、l3.parent 退出 0。涵盖 100/101/103/206 个引脚、205 条注释、重复位、320/432 px 宽度及抽屉、Single Buses/Bits、Compare 父层、撤销、失败日志。分项复测在 inspector/l3-t3-*.log 与 l3-t4-*.log。

### L3 补充复核

- 9986b8b0 后复核重选时的展开状态，补齐 Pin mapping 的打开标志和短位表下远程对端的父键。inspector/l3-unit.log 151/151。同目录的 l3-*-final.log 覆盖连接、属性、列表失败、总线身份，全部退出 0。

## L4 · AIG 普通对象及首批联验

- 接续 200b683c。AIG Objects、Names、方向及端点、两组 Source、CI 原字段均使用真实列表。ui controls / ui page 仅读取登记的活动组，保留 Path 独立分派。登记服务覆盖未展开 CI 及独立来源组。保留 Slot 和端点两个动作，键盘定位优先聚焦对端。复核了 205 条冲突映射、206+1 与 2+205 两种来源、212 扇出、反相双槽、207 原字段、旧存档及替换 Level。
- 真实抽屉检查发现 1024×600 时固定区覆盖正文，125% CSS 缩放时测量单位混用。限制短窗口的摘要高度，统一滚动与测量坐标，修复底部漏字。新增 [连续往返用例](../../tests/e2e/continuous_list_stability.mjs)，测 760、1024、1366、1440、1600、1920，Inspector 320/336/560。均能命中 100、201、206 行，另测 125% 下的 101 行。这里用 CSS zoom 模拟缩放，不代表操作系统缩放设置。
- main/l4.stress5 在 1920×1080，560px Inspector，206 引脚加 21 个接收端。50 轮跳首尾、进入第 21 个目标、返回原行并切换两次页签。第 5、25、50 轮 GC 后均为 1 文档、14518 DOM 节点、292 监听，JS 堆约 12.33 / 12.54 / 12.12 MB。除前五轮，首行、尾行、打开、返回 P95 为 35.5 / 54.2 / 59.7 / 67.9 ms。减少重复样式写入并隔离绘制后，150 个帧间隔中位 16.7 ms、P95 33.4 ms，较初测 50 ms 改善，仍略超 33 ms 建议值，留到集成阶段复测。
- main/l4.unit 431/431，aig/aig4.log 432/432。l4.browser、l4.final、l4.views、l4.scoped、l4.analysis、l4.remote（navigation,analysis）、l4.stress5、l4.attrs、l4.pins、l4.trace5 全部退出 0。pins.json 与 L0 一致。截图 main/dc_runs/continuous_lists/aig_{workspace,objects,connections}.png 和 main/dc_runs/list_trace/。远端本阶段仍用 L0 隔离底本，工作区同期有独立 LIM 系列提交，联测时再核对合并版本。

## L5 · 搜索续取及 Show Path

- 接续 40bf7419。本地排名序列一次生成，远程命令另读。Live 默认 30 条一批，前向游标保留至多 12 批，达到预算明确提示缩小范围。Path 每批 20 条加探测项，后台读者可从指定页重新开始顺序扫描。恢复缓存外的行时，不把等待中的焦点交给别的结果。
- 检视修复了关闭 Navigator 仍保留端点读者、清空草稿可能沿用跨层候选、回读丢键盘焦点、同游标被反复重试、回到起点后逐批重复扫描前缀等问题。新增命令第 3 页 Home 后逐行定位、100 批后回读 88 批、真实 Provider 重复游标、根与模式过期等反例。未知总量的可访问行数为 -1。
- main/l5.unit2 190/190。l5.t82、l5.compare、l5.path2、l5.live、l5.real（bp_quad、netcard）和 l5.nav2 均退出 0。按服务器已有 e62b276c 加本次列表文件创建 integrated 验证副本，包含同期已提交的 LIM 系列。integrated/l5.t83、l5.arch 退出 0。验证 Netlist 25、AIG 101、Live 31、Path 21、跨侧、草稿、恢复及错误导出。
- test:large-shell 初轮有并发忙态及交互性能失败。integrated/l5.shell2 仅剩万门 Whole 画布交互帧间隔 P95 为 36.5 ms，原门槛 <20 ms。相同环境 baseline/l0.interact 为 36.8 ms，也失败。相应选中 P95 新版 90.4 ms，旧版 97.0 ms。ROI P95 327.6 / 358.4 ms。保留原门槛并在 L7 复验。远程协议初跑缺 build/native/ngb，待打包检查补齐。

## L6 · Mapping Compare

- 接续 5782cab3。Added、Removed、Replaced、Rewired、Restructured 各自持有分区和筛选，关闭抽屉释放行，重开按版本对及组 ID 恢复。检视发现第 51 组曾被底栏遮挡，按实际行高调整估计和上下滚动留白。以 elementFromPoint 验证第 50、51 组真实命中。
- integrated/l6.unit 58/58。l6.orig 为原 test:mapping-compare，l6.mock 为增加 --continuous-lists 的双版本 Provider 用例，均退出 0。五类各 51 组，切栏不重建其他列，保留双侧相机。验证第 50 组超预算的失败归属与 JSONL，第 51 组在两侧分别定位 2 和 3 个根。截图 integrated/dc_runs/phase5_mapping_compare/mapping-node-ttwutT/mapping-list-tail.png。

## L7 · 集成检视与交付

L0 至 L6 的提交依次为 `9c4e0df7`、`5b39727d`、`eb100e65`、`9986b8b0`、`200b683c`（L3 补充）、`40bf7419`、`5782cab3`、`da1d59df`。L7 的代码、测试及本节随同一提交交付。以下日志相对 L0 目录的 `integrated/`，除单列的失败项外均退出 0。该副本以服务器已有的 `e62b276c` 为底本，保留同期 LIM 变更。逐文件核对本任务的集成输入。

### 检视及修复

- 清掉静态详情中的旧翻页按钮及样式，保留快照范围和远程页码语义。慢滚动复用缓冲行，窗口内只滚动时省去逐行测量。容器大小、换行或展开变化仍触发测量。补测见 [窗口单测](../../tests/unit/continuous_list.test.js)和[工作台轨迹](../../tests/e2e/continuous_list_stability.mjs)。
- 文本或方向筛选外的目标构造失败时，保留原行、筛选和错误提示。重试成功后聚焦 P100。之前会把失败提示覆盖为清空筛选成功，并可能跳到首项。用[故障注入](../../tests/e2e/inspector_list_failure_e2e.mjs)核对 5 次故障、4 条独立告警、原异常及 cause、对象与区间、Log 详情和 JSONL 导出。导出在用例内逐条比对，保留运行结果 l7.finalretry。
- Linux 原生启动器遗漏了 src 内分模块的 CSS。补齐内嵌资源、变更触发重构建和 HTTP MIME、内容比对测试。同步更新用户指南、设计、架构、远程命令与排障文档。

### 集成验证

| 范围 | 结果与证据 |
|---|---|
| 单测与依赖 | `npm run test:brief` 与 npm test 共用套件。l7.finalunits 共 4624 项，4623 通过，1 跳过，0 失败。l7.finalarch 有 662 个模块、1958 条依赖，解析缺失、越界和环均为 0。l7.finaldocs 记录本次文档链接检查 |
| 工作台与 Netlist | l7.ui、l7.display、l7.log 通过。l7.finalpins、l7.finalattrs、l7.finalretry、l7.bus、l7.mb、l7.focus、l7.disp2 覆盖连接、注释、错误恢复、总线身份、多位、局部逻辑与分析。l7.trace 在 1366×768 首次挂载 10 行，基线 100 行。初选 225.6 ms，预热后命令耗时中位 45.2 ms，最大 57.0 ms。206 行的文本和动作目标有序记录与 L0 哈希相同 |
| AIG | l7.agen 432/432，l7.aig、l7.agview、l7.aigs、l7.t52 通过。覆盖 DOT 和 BLIF、映射与冲突、连接双槽、来源、CI 和结构分析。截图在 dc_runs/continuous_lists/ 与 dc_runs/list_trace/ |
| 搜索、比较和远程控制 | l7.finalquery 通过 Netlist 25、AIG 101、Path 21 和回读重试。l7.live、l7.mapping、l7.finalcompare 通过，五类各 51 组。l7.full 的 host、design、navigation、analysis、limits 无缺失，最后复跑 l7.finalnav。l7.finalprotocol 的 npm、ELF、Python 共 63/63 |
| 大图与构建 | l7.real 用服务器的 port_directions/manifest.json 跑过 bp_quad 及 netcard。l7.configure、l7.build、l7.ctest 为 Linux Release 构建及 CTest 10/10。最后重构建 l7.rebuild 与 l7.finalnative 集成复测 1/1。合成万门画布未达标，详见下节 |

### 连续列表和画布性能

[实测脚本](../../tests/e2e/continuous_list_stability.mjs)在六种视口、125% CSS 缩放和不同栏宽检查实际命中。缩放未覆盖操作系统级设置。1920×1080，Inspector 560 px，206 引脚及 21 个接收端。50 轮跳首尾、打开第 21 个接收端、返回 Y 并切换页签。去掉前五轮，耗时单位为 ms，每格依次为中位数、P95、最大值。

| 轨迹 | l7.stability3 集成期间 | l7.quiet 其他本任务测试结束后 |
|---|---|---|
| 首行 | 15.5 / 23.2 / 28.8 | 15.4 / 17.8 / 22.4 |
| 尾行 | 26.5 / 42.1 / 50.0 | 26.8 / 34.6 / 40.8 |
| 尾行同步脚本 | 9.8 / 15.7 / 18.4 | 10.3 / 11.9 / 13.4 |
| 打开明细 | 30.4 / 50.9 / 58.6 | 29.7 / 37.8 / 39.6 |
| 返回原行 | 36.3 / 63.8 / 66.2 | 35.1 / 43.4 / 48.6 |
| 滚动帧间隔 | 16.7 / 33.3 / 50.0 | 16.7 / 16.7 / 16.8 |

- 两轮均在 150 帧内更新行窗口 23 次。第 5、25、50 轮主动 GC 后均为 1 个文档、14518 个节点、292 个监听器，JS 堆约 12.36、12.57、12.15 MB。跳转及返回 P95 均小于 100 ms。滚动 P95 在集成期间超过 33 ms 建议值 0.3 ms，单独复测达标。共享服务器负载不同，保留两次结果。
- `benchmark:frontend` 五种场景各五轮，`benchmark:aig-browser` 八组样本通过，证据分别在 dc_runs/interaction-1797348452880 和 dc_runs/aig-performance-1797349035253。AIG 1024 Standard 的画布选中仍慢，五轮选中 P95 的中位数新版为 1315.8 ms，回退副本 1261.1 ms。两次同机使用不同的六核子集。这项包含画布选择，不能当作列表滚动延迟。
- **未通过**。`npm run test:large-shell` 在 l7.shell 退出 1。万门 Whole 手势帧间隔 P95 为 36.1 ms，要求 <20 ms。单独复测 l7.quietCanvas 仍为 36.4 ms，退出 1。原版 baseline/l0.interact 为 36.8 ms。复测时最长阻塞 17 ms、选中 P95 97.8 ms、提交最大 7.5 ms、局部图绘制 P95 318.5 ms，均符合各自上限。原始报告在 dc_runs/large_shell/ 下的 interaction-mock-K7eNkp 和 interaction-mock-6Cp3nh。保留原画布门槛，此项仍待优化。

### 打包与回退

- Windows 本机执行 `npm run release:windows -- -PackageSuffix continuous-lists-20261215 -SkipTests`，使用实际启动器执行 [离线冒烟](../../tests/e2e/offline_worker_smoke.mjs)。10 个 Worker、652 个本地请求、0 个外部请求，ELK、Golden 和 AIG 通过。核验 5 份模块样式与 ELKJS-LICENSE.md 的字节。预览包 `NetlistGraphBuilder-v1.10.2-win-x64-continuous-lists-20261215.zip` 的 SHA256 为 `9d535d4bf2d4bc7f3d8955c90db25180e352b9768ed7edba4d587ef12cf565d1`。未运行完整 test:release，未发布。此次长列表工作未改动影响综合设计的解析、推断、布局、路由或图形渲染算法，未单独启动 mapped 矩阵。
- 在独立的 rollback 副本恢复分页实现并保留同期其他工作。rollback/l7.revert、l7.ci、l7.remote 均通过。原来的 100 行首屏、分页按钮、CI 页和对象命令可用。baseline、integrated、rollback 三份 dc_runs/list_trace/pins.json 的 SHA256 完全相同。未改动用户 Session 或工作区历史。
