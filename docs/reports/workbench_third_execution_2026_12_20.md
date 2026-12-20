# 工作台第三轮实施与验证（55–90）

基线 `ffe015e6`，按[第三轮检视报告](workbench_usability_third_review_2026_12_20.md#直接开始下一轮)的长轮执行。各批按依赖推进，独立文件并行修改。主验证目录为 `mfs-remote:/home/wzh/my_code/netlistGraphBuilder/ux_round3_8NI5NtI3`。两份专项计划保留原状，本轮不提交、不推送。

**55–90 已完成，共 36 项。** 批次表的“下一项”记录当时的交接顺序。所有批次均已完成后续集成，范围内没有待续编号。完整门禁见[集成结果](#集成结果)，性能取舍见第六批。

| 批次 | 编号 | 验证重点 | 状态 |
| --- | --- | --- | --- |
| 1 | 65–70 | 配置冲突取消、Golden/SVG 下载与回读、无效会话恢复 | 聚焦通过，下一项 55 |
| 2 | 55–59 | 驱动、时序歧义与层次定位 | 聚焦通过，下一项 61 |
| 3 | 61、62、60、63、64 | 命令身份、画布、双侧事务 | 聚焦通过，下一项 71 |
| 4 | 71–73 | 识别与草稿的取消、过期和条件回执 | 聚焦通过，下一项 74 |
| 5 | 74–82 | 焦点、隐藏日志、筛选、部分结果与恢复 | 聚焦通过，下一项 83 |
| 6 | 83–89 | 重复工作量、结果一致性、Worker 门禁 | 对照完成，下一项 90 |
| 7 | 90 | 无 DOM 的草稿状态管理、命令与面板回归 | 与 72、73 合并验收，全量核对通过 |

失败由导入、工作区、命令或相应 UI 操作的拥有者保留原异常和可用的版本、侧别、操作编号。部分结果保留成功项并标明范围。取消、被取代和真正的空结果不产生错误。检查 Log 详情和 JSONL，不输出完整源码。

下文相对目录均位于 `mfs-remote:/home/wzh/my_code/netlistGraphBuilder/`。省略目录时使用主验证目录。三份独立副本分别为 `ux_archive_thgtsUG0`（存档）、`ux_data3_1aSIirt6`（网表数据）、`ux_nav3_3wXfic7Z`（导航）。基线观测保留在 `ux_audit3_dub0Enmf`。不将临时样本、用户设计、测试日志或生成数据加入源码目录。

## 第一批　配置与存档

| 编号 | 复现与处理 | 验证 |
| --- | --- | --- |
| 65、66 | 仅有算子映射时显示 0，后导入项静默覆盖。现在按精确类型确认整组替换，取消不落盘，常量和命名空间分开合并。摘要、导出与重置识别算子 | 数据目录 `config_red.log` 和 `config_browser_red.log` 复现，`config.log` 90/90，`config_browser.log` 检查取消、保存失败、刷新及 JSONL |
| 67、68 | 从总览导出的 Golden 回读为全图，独立 SVG 丢失胶合线型。保留总览模式并内嵌所需虚线样式 | 存档目录 `before67_68.log`、`green67_68.log` 18/18，`browser67_68.log`、`browser68_compare.log` 核对小图 SVG、大图 Canvas 发起的下载、独立页面计算样式和二次存档 |
| 69 | 空模块可生成不可回读存档或空白图。统一按钮与命令的资格和解释。保留 Search-first Golden、路径报告和有线条的 SVG | 存档目录 `before69.log`、`green69.log` 61/61、`browser69.log`。全量回归发现旧故障夹具用空图模拟有图元的场景，已分别验证空态、导出前读取失败及非空图序列化失败 |
| 70 | 保存源有效但模块名失效时，示例写回覆盖源。启动提供重选模块，取消或恢复失败保留原副本，重选不重放旧布局和选区 | 存档目录 `before70.log`、`green70.log` 90/90、`browser70.log` 覆盖连续刷新、粘贴源、损坏源、拒绝、配额、重试和显式新设计。内存与持久化开销见 83 |

## 第二批　连线和时序

| 编号 | 复现与处理 | 验证 |
| --- | --- | --- |
| 55 | 同一驱动实例的 P、Q 在高扇出合并时丢一脚。按端子判断阈值并生成可恢复身份。反序实测还暴露物理树合并丢失第二条引线，只对这组多端子驱动分配独立的投影布线身份，保留逻辑网与源图 | 数据目录 `hub_red.log`、`hub.log` 24/24，3、4、8 负载、置换、Bus/Bits、布局与检查器。失败回退见 `hub_index.log`。开关 Hub 与反转连接见 `reversed.log`、`reversed_final.log`、`fanout_final.log` |
| 56、57 | 根与路径段拼接碰撞，合法 `__default__` 与无范围混用。改用结构化键和独立的空作用域，读取旧桶时根据记录拆分 | 数据目录 `timing_red.log` 4 项修前失败，`timing_unit.log` 167/167，含合并、Worker 和转义名称 |
| 58 | 子模块不存在的引脚抢占最差 slack。完整本地接口证明名称不存在或静态位号越界时保留原记录、单列诊断并排除出最差值。未知接口、黑盒和不能确定的动态范围保留兼容匹配 | 数据目录 `data_unit.log` 995/995，`data_browser.log` 还覆盖 55–58 与 65、66。核对两棵树、选区、Compare、Inspector、SVG、Canvas、两根分别 −1/−9 ns、GHOST −8 不计入、Log 和 JSONL |
| 59 | 定义态双击引脚绕过父实例消歧。和本体共用候选与取消逻辑 | 导航目录 `before59.log`、`red59.log`、`after59.log` 28/28，`pin59.log`、`pinCompare59.log` 核对真实路径、−9 ns、Golden、回退与对侧位置 |

## 第三批　搜索及 Compare

61、62、60 的基线有冒号 ID 重复、前缀名称被当作内部 ID 和命令只修改选区的问题。命令按唯一身份解析，保留无歧义旧引用并拒绝歧义，定位不可见对象时走共享 Focused 流程。导航目录 `before60.log`、`red61.log`、`red60.log`、`after60.log` 424/424，`command60.log` 覆盖 SVG、Canvas、Inspector、取消、过期、诊断与 JSONL。

63、64 复现同一模块不同实例不能追加、对侧 32 个根已满仍单侧生效。现在按根与完整路径确认 Compare 两侧身份，追加保留位置和时序，完全相同的目标继续拒绝。同步时先验两侧，容量不足整次拒绝，报告 `FOCUS_LIMIT` 与侧别。导航目录 `command63.log`、`red64.log`、`after64.log` 285/285、`command64.log` 核对 File、远程同名文件、失败保留原画布、批量命令、Inspector 和 JSONL。

## 第四批　异步归属与路径条件

71 的识别原先在前景结束后无法取消。现在识别保留原 Worker 信号并接管空闲前景，重新检查文档和视图。见 `red71.log`、`focus71.log` 70/70、`dc_runs/ux-GhH2cs/json_attachment.log` 的连续两次 Escape、无 Worker 和失败日志。

72、73、90 一起验收。[应用层草稿](../../src/application/path_draft_session.js)管理版本、侧别、修改、取消、过期检查和查询条件。面板通过装配入口获得该能力。保留原命令语义，明确切换范围后返回被清除的有序条件。[命令说明](../plans/remote_workbench_commands.md#L286)已同步。见 `before-race.log`、`red72.log` 的迟到写入，`race72.log` 实测返回 CANCELLED，`focus72.log` 125/125，`checkpath.log`、`pathbrowser.log` 核对实际报告、源条件、清空与 JSONL。首次集成的 UI 直接依赖由架构门禁拦截，改为注入后 `arch2.log` 为 0 越层。

## 第五批　日常交互

74 通过焦点移出关闭菜单，反向 Tab 离开首个菜单单独处理。75、76 在旧筛选隐藏新错误时提供定位与返回，复制状态使用原 JSONL 快照。80 分开显示设计解析告警与当前模块 Diagnostics，点击按序号打开原日志。见 `red75.log`、`focus2.log` 147/147、`dc_runs/ux-GhH2cs/` 3/3，覆盖 800×600 首行三点、筛选、淘汰、清空、延迟剪贴板和不完整第二模块。

77、78 定义态不再把所有实例标为当前，截断时只声称列出可见范围。树与内嵌实例区同步筛选，对话框可独立过滤，超过 32 行复用连续列表，不自动选中过滤后的唯一项。导航目录 `after78.log` 203/203，`hierarchy78.log`、`pin78.log` 验证真实键盘、取消与层次。2 / 100 / 1,000 项各 7 次，打开中位数从 3.4 / 6.5 / 35.4 ms 到 3.2 / 3.6 / 3.6 ms。筛选为 0.5 / 0.8 / 1.2 ms。旧对话框无搜索，`before78.log` 中逐行隐藏的模拟只供参考，改后见 `perf78.log`。

79、88 按实际报告、侧、单位加载 STA 行。每行包含目标、ID、可用来源和换算后的 slack，按钮有完整辅助名称。编辑端点不重建列表。`integration/path_plus.log` 33/33 及真实命令和浏览器，覆盖 ps/ns 合并、无 slack、长转义名、换报告及点击同标签两行后分别核对 top/y 与 top/z。实测见第六批。

81 保留多文件来源校验，在提示和指南中说明单文件只改名可用，多文件须保持名称、内容和顺序。存档目录 `before81.log`、`green81.log` 44/44、`browser81.log`，含重名模块和 JSONL。

82 单侧异常或表达式索引不完整时保留另一侧命中，并在面板标出缺失范围、原因与重试入口。导航目录 `before82.log`、`after82.log` 139/139、`command82.log` 覆盖 B 侧故障、真零结果、部分零结果、重试、日志去重、cause 与 JSONL。20,001 条表达式用单测验证，重试仍受原上限约束。

## 第六批　工作量对照

83 原先只切换选区也要重写整个设计。对 65,536 个 UTF-16 码元起的源，保留可独立读回的完整 v2 基础快照，视图键只与同一代快照配对。换源先一次性写入新快照。过期视图被忽略，损坏视图退回基础快照并记告警。旧版程序只能看到该版本的基础视图。确定超额后暂停同一文档版本的重复自动保存，保留 Retry save、换源与离页保存。超额时仍须保留原文件，重试之前的新改动可能丢失。

1、6、20 MiB 是人为选择的三档测试负载。基线探针 `ux_audit3_dub0Enmf/interaction.mjs` 第 29 行给同一个单 BUF 小样加上指定大小的 ASCII 注释，用来单独观察源文本体积的影响。20 MiB 只代表最大测试样本。原来测得的 42–74 ms 指该档每次重复序列化及尝试写入的同步耗时。运行时根据浏览器实际抛出的 `QuotaExceededError` 暂停重复保存，不按某个文件大小预判配额。65,536 个码元只决定何时单独写视图。

存档目录 `before83.log` 5 项失败、`green83.log` 114/114、`browser83.log`、`profile83.log`。每种大小 3 轮，每轮 8 次真实选择，间隔 265 ms，不计初次保存与离页。长任务是观察窗口内的次数。JS 堆采样含导入后尚未回收的对象。

| 源 | 序列化总字节 | 存档写入次数 | 同步序列化和写入合计 ms | 长任务 | 点击至下一帧 p95 ms | 采样 JS 堆峰值 MiB |
| --- | --- | --- | --- | --- | --- | --- |
| 1 MiB | 25,201,212 → 34,740 | 24 → 24，仅写视图 | 654.2 → 3.3 | 1 → 0 | 5.7 → 6.1 | 29.66 → 25.00 |
| 6 MiB | 151,031,220 → 0 | 24 → 0 | 489.2 → 0 | 0 → 0 | 6.6 → 6.8 | 74.82 → 75.14 |
| 20 MiB | 503,352,780 → 0 | 24 → 0 | 1,348.8 → 0 | 20 → 0 | 6.6 → 4.7 | 459.17 → 460.99 |

6 和 20 MiB 在该环境首次保存即超额。两组额外的失败标记写入也分别从 24 降至 0。仍会在需要时读取基础键来确认归属，结果不能说明所有点击或内存占用都改善。

84–88 使用相同合成输入，先看结果、操作次数，再看延迟。Linux 共享服务器的时间包含其他任务影响。浏览器用 Chrome 交替执行新旧各 6 轮。早期观测见 `perf84.log`，下表使用 `profile_final.mjs` 和 `accept/perf_final.log` 的最终版本。数据目录的 `perf_compare.mjs` 与 `data_perf_final.log` 在同一 Node 进程预热 3 轮，交替执行 21 轮。以下时间为中位数 / p95，单位 ms。

| 编号 | 输入与工作量 | 原版 | 修改后 |
| --- | --- | --- | --- |
| 84 | 每批 10 个独立 Verilog，实际解析 55 → 10，索引重建仍为 10，逐项发布。计时含 CLI 往返 | 3012 / 3157 | 895.5 / 932 |
| 85 | 2,000 个普通门，定义复用 500 次。门类型访问 2,002,000 → 2,000 | 235.12 / 313.50 | 3.31 / 5.80 |
| 86 | 512 表达式脚，平面构图字段读取 1,447,177 → 5,646 | 276.57 / 363.76 | 47.25 / 52.43 |
| 86 | 同一输入，层次模板字段读取 1,318,927 → 8,212 | 275.04 / 324.42 | 49.58 / 58.67 |
| 87 | 10 万条边，连续 20 次已有索引的查询，单次目标读取 100,000 → 1 | 98.00 / 124.85 | 0.040 / 0.059 |
| 87 | 10 万条边，首次查询含建索引 | 6.42 / 8.95 | 58.82 / 72.32 |
| 88 | 512 条路径，60 次增删。每轮十次共重挂 10,240 → 0 行，计时从触发到第二个动画帧 | 49.65 / 86.5 | 33.3 / 33.5 |

84 每批独立复用已解析前缀，逐项发布和回执，完成、失败或取消后释放。每轮 10 份文件均成功。页面主线程 JS 堆每 50 ms 采样，最高 13.03 → 12.69 MiB。88 编辑阶段每 32 ms 采样，最高 13.86 → 13.27 MiB。两者均不含 Worker 和浏览器进程。单独点击一次 Start + 的 1,536 → 0 见原始检视记录和 `checkpath.log`。

85、86 复用已解析子引用与当前实例的端口、方向证据。数据目录 `perf_red.log`、`perf_unit.log` 823/823，含跨层模板、失效和降级。`compare_expression.log` 核对未知、参数、缺脚、位置连接等 9 组平面和模板结果及失败诊断。85 的时序命中仍为 1 条，构图、模板数据做深比较。最大采样堆增量 85 为 53.92 → 1.82 MiB，86 平面为 26.20 → 25.49 MiB，模板为 30.83 → 29.03 MiB。

87 按图惰性建立邻接索引，按需建立总线适配器索引，保留顺序、平行边与自环语义。1 千、1 万、10 万条边首次查询中位数为 0.294、4.147、58.822 ms。10 万边最大采样堆增量从 0.037 增至 16.872 MiB，单次查找会变慢。收益集中在重复检查同一张图的不同端子。采样堆增量不等同进程瞬时峰值。

89 在静态工具中用固定大小的可达值集合处理短路分支、遮蔽、逻辑赋值、普通类和全局对象别名。缺失和不透明 Worker 入口继续沿用原诊断，越层与循环见 `tests/unit/module-graph.test.js` 及 `focus2.log`。补测见存档目录 `red89_extra.log`、`green89_extra.log` 23/23、`green89_combined.log` 39/39。检查范围是可静态识别的表达式，无法推导任意运行时工厂的返回值。

## 第七批　草稿与集成

90 和 72、73 共享一个应用层状态边界。无 DOM 回归见 [path_draft_session.test.js](../../tests/unit/path_draft_session.test.js)，面板和远程命令读取同一份快照。跨层端点仍由原有领域查询解析，AIG 与网表保留各自能力。未改动 `main.js` 或预算。

### 回归中发现的问题

- 首次混合版本的单测发现 UI 直接依赖应用层、验证器循环路径断言过于具体、Inspector 在降级时提前读取不可用的边，以及空图拦截了旧导出故障夹具。已按职责注入、保留具体环路断言、拆开节点查找与邻接索引、分开验证禁用和异常。修复后 `regression.log` 68/68、`focus2.log` 147/147。
- `verified/unit.log` 定位到 Compare 控制器超过 450 行。把整个配对赋值操作归入 `createCompareViewActions`，控制器按换行计 446 行，未提高预算。`accept/gate.log` 中架构边界与实例追加 9/9。
- `integration/extra.log` 的 Process Log 脚本在损坏会话后仍等待默认示例。改为确认保留副本，从空白页主动导入，注入失败后检查旧值、标记、Retry save 和恢复日志。`verified/process_log.log` 共 60 条，两个预期注入异常，清理通过。
- `integration/path_bus.log` 的 Show Path、宽列表及跨层测试通过，后续多位总线脚本等待 Compare 超时。原始提交也遗漏了追加第三个模块后选择 B 侧的操作。补选 peer 并核对双侧位节点。导航目录 `bus_pristine/before_bus.log`、`bus_pristine/fixed_bus.log`、`bus_now/fixed_bus.log` 为改前和两版改后对照。
- 74 让 Tab 离开 Settings 时收起菜单，AIG 原脚本继续点击已隐藏的选项。`accept/aig.log` 复现，补测菜单关闭和重新打开后阈值仍为 3，保留原高亮、布局次数及导出断言。

### 验证环境

主目录下 `integration` 运行最终网表计算代码的完整矩阵、确定性、夹具与基准。`accept` 还包含随后完成的层次、搜索提示、Compare 视图入口与检查工具修改，运行整套单测、浏览器及工程检查。环境为 Linux、Node v24.16.0、Chrome 146.0.7680.164。保留原有的每配置 45 秒上限。仅 Windows 离线打包和 .NET 启动器冒烟需要本机平台，产物限忽略目录 `dist/` 的独立后缀 `ux-third-20261220-r1`。使用 `-SkipTests` 避免在本机重复 Linux 全套单测。验证包取自工作树，无正式发布提交。

验收时本机和 `accept` 中 1,571 个文件按相对路径排序，以路径和规范化 LF 的正文分别加 NUL 分隔，SHA-256 均为 `4c52eef6900c080c9bf5046b94997aa0136fec48faa215bba9bec5c3df50dc35`。范围包括 `src`、`tests/e2e`、`tests/unit` 的 JS、MJS、Python 文件（排除生成的内置单元目录数据），两个本次修改的工具、入口 HTML、样式及 package.json。

验收后工作区另有并行写入的 `tests/e2e/aig_archive.mjs` 和 `tests/e2e/aig-quick-input-e2e.mjs`。未改动或验收这两处新内容。排除这两条路径复核其余 1,570 个文件，两端摘要一致。

### 集成结果

| 项目 | 结果 | 远端证据 |
| --- | --- | --- |
| `npm test` | 共 4,924，通过 4,923，失败 0。跳过 1 个仅 Darwin 上用 Apple lsof 读取本机监听端口的用例 | `accept/unit.log` |
| `npm run test:architecture` | 694 模块、2,083 条边，未解析、越层、循环均为 0 | `accept/gate.log` |
| `npm run test:docs` | 本地文档链接无缺失，不检查外部 URL 及锚点 | `accept/docs_final.log` |
| `npm run test:ux` | 22/22，失败和超时均为 0。新增网表数据完整性、日志反馈两个入口，原有脚本扩展恢复、消歧、命令与并发断言 | `accept/ux.log`、`accept/dc_runs/ux-Rcrkmx/report.json` |
| `npm run test:aig-browser` | 工作台 12 个场景及 Level、CI 导入通过 | `accept/aig2.log` |
| 严格 mapped | 47/47，native-layered 全图，零硬违规。最大布局 12,821 ms，最大堆 507 MiB | `integration/mapped.log` |
| `npm run test:mapped-cases` 完整阶段矩阵 | 47 个设计，141 份输入，282/282。proc、coarse、mapped 各 94，Bus、Bits 各 141。逐条复核唯一性及执行状态，全部 native-layered、全图、routed，零硬违规、回退和超时。最慢 dp_020 为 19,187 ms | `integration/dc_runs/netlist_stages_report.json`、`accept/stage_assertions.log` |
| `layout-determinism`、`layout-fixtures` | 5/5，置换、反馈环、阶段观测、硬规则及可读性 | `integration/fixtures.log` |
| `npm run benchmark` | native-layered 全图，1,024 / 4,096 / 8,192 单元各 3 次，中位整链路耗时 477.1 / 1,693.7 / 4,404.2 ms，全部 routed，零违规 | `integration/benchmark.log` |
| `npm run test:multibit-browser` | 12 个脚本全部通过，含总线位模式、映射、MUX、故障后保留视图、路径报告和 JSONL | `accept/multibit.log` |
| `test:frontend-display`、`test:bus-identity-browser` | 可读性、时序展示、信号范围身份与导航通过 | `accept/frontend.log`、`accept/bus_identity.log` |
| Windows 启动与 `offline_worker_smoke.mjs` | 生成验证包，.NET 启动器本机冒烟通过。Linux 使用原包 app 和许可运行离线浏览器检查，10 个 Worker，685 个本地请求，0 外站请求，ELK、Golden、AIG 通过 | `accept/offline.log` |

Windows 本机执行 `npm run release:windows -- -PackageSuffix ux-third-20261220-r1 -SkipTests`。文件 `NetlistGraphBuilder-v1.10.3-win-x64-ux-third-20261220-r1.zip`，SHA-256 为 `d2effdc760d25fa45d200a0e199953cd2ffb09ba60d3bc978060719169ac8542`。重新计算与校验文件一致。ZIP 中 app 和 ELK 许可共 729 个文件与生成目录逐一比对，源码、入口、样式和 ELK 许可也与工作区一致。

### 适用范围

浏览器数据来自合成输入、仓库夹具和可控故障。未在用户真实工程、现场 EDA 或 Windows GPU 上进行性能测量。73 保留显式切换范围的语义，81 保留多来源身份约束。层次与表达式预算仍然有效。83 与 87 的兼容性和首次开销见第六批。未执行正式发布，也未暂存、提交或推送。
