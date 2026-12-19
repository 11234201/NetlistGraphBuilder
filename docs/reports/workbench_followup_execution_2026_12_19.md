# 工作台第二轮优化实施与验证

对应[复查清单 27–54](workbench_usability_followup_2026_12_19.md)，复现基线为 `e81be5b3`。以下路径相对 `mfs-remote:/home/wzh/my_code/netlistGraphBuilder/`。集成目录为 `ux_run_jp5YxEBD`，使用 Node 24 与无头 Chrome。基线复用上次检视的远端副本，按文件同步这一轮的修改。未改写工作区原有两份专项计划。

**六批 28 项已实施。** 2026-12-20 完成集成复核。单测零失败，浏览器工作流 20/20，严格映射 47/47，完整矩阵 282/282。第 54 项采用显式续接已应用配对，保留默认启动行为。文末列出运行范围和验证包。

专项日志分放在 `ux_arch_20261219_2KdM9Tm8`（时序、状态栏与架构）、`ux_nav_hkPp2k0i/dc_runs`（导航、搜索）与 `ux_golden_oGeJneJ2`（存档、会话）。下列测试统计有重叠，不能相加。计时以各场景同机观测为准。

## A　错误归属与误操作

| 项 | 改前证据 | 实施与复测 |
| --- | --- | --- |
| 27 | `ux_arch_20261219_2KdM9Tm8/red53.log`，u:Leaf 得到 −1.000 ns | 先匹配完整规范路径，兼容历史路径。实例、Inspector、SVG 与 Golden 分别核对 −9.000 及 −1.000 ns |
| 28 | `body-before.log`，Compare 双击只改到隐藏的 Single | 本体与引脚共用分侧钻取。SVG、Canvas 均核对 A/B 的标题、画布、另一侧挂载、一次返回及退出对比后的原 Single。失败和取消不提前报成功 |
| 29 | `before_fifth.log` 中 Help 保持打开却导入 trusted。单测在旧版失败 | 全局粘贴和拖放共查打开的对话框，文件拖放阻止浏览器跳转。真实 Ctrl+V、编辑框、关闭后导入和原请求保护通过 |
| 30 | `before_a.log` 中读取失败的 BLIF 后仍加载附件 | 本地和远程共用批次归属规则。读取、解析、未知文件、Timing/Golden 顺序互换、单独导入、同目标重试与跨侧拒绝通过。失败保留原始异常，跳过不重复记错 |

在实际远程工作台向已有设计提交缺失的 BLIF 和新 Timing，两个回执依次为 `failed`、`skipped`。原 SVG 与 −1 ns 的旧报告均保留。覆盖见 `compare_body_navigation_e2e.mjs` 与 `remote_30b.log`。

## B　搜索与存档

| 项 | 改前证据 | 实施与复测 |
| --- | --- | --- |
| 31 | 搜 probe_out 时首条 PORT 无法打开，NET 可以 | 通过规范端口节点取邻域并保留 PORT 选区。已有位置只定位，Show Path 仍检查范围。输入输出、孤立端口、总线、转义名、Single、Compare 和远程命令均有回归 |
| 32 | `before_searchFirst.log`，保存成功却因没有几何被拒 | v5 明确标记 Search-first 的空几何可回到可搜索占位视图。损坏的 Whole 仍拒绝，合法空路径另行处理 |
| 33 | `baseline.log`，可下载不含节点和连线的 SVG | 占位视图禁用 SVG 并说明先 Focus，命令提供可操作的反馈。下载 Focused SVG 后核对实际对象，AIG 不显示无关提示 |
| 34 | `before_beyondTree.log`，u1999 因 2,000 行展示上限被拒 | 按根和规范路径逐段解析，同源优先。u1998、u1999 可回读，u2000、路径缺段及错指纹拒绝。另由 `before_malformed.log` 复现 v4/v5 错类型路径降为定义，现明确报 `INVALID_GOLDEN_OCCURRENCE` |
| 35 | `before_definition.log`，恢复定义后再存多出 u1 | 候选与提交都清除残留路径。定义和实例往返核对标题、−9 ns、选区引用、父端口消歧及撤销重做。取消保留原实例 |

`golden_unit.log` 71/71。`golden_extra.log` 核对三种下载原件回读重存后的 JSON 深比较、原错误栈、Log 详情及 JSONL。`golden_cancel.log` 覆盖 v1、v3、v4、v5 取消候选。远程 Compare 尚无激活侧时，唯一命中可沿用命中侧。两侧同 ID 仍需明确对象或激活侧。

## C　实例与恢复

| 项 | 改前证据 | 实施与复测 |
| --- | --- | --- |
| 36 | 截断树只显示 first，另有 last，原实现擅自选择 first | 只有完整树中的唯一候选可自动选。截断后零个或一个都提示范围，远程返回 `OCCURRENCE_REQUIRED`。明确指定路径仍可进入，远程 hierarchy enter 沿用退出对比的协议 |
| 37 | topA/u 换到 topB/u 后仍应用旧 Show Path | 根模块与路径共同判定归属。跨根清草稿和报告，Alt+Left 恢复原报告。见 `across-after.log` 与 `cross_hierarchy_path_e2e.mjs` |
| 38 | search open 可把旧命中应用到新实例 | 选中前检查已应用配对、侧、实例及搜索版本。真实命令核对旧命中拒绝与当前命中通过，包含 ID、对象、同名和未应用草稿 |
| 39 | `before_sampleTiming.log`，−8.120 ns 刷新后变成示例 −0.040 ns | 用户覆盖时记录示例时序禁用状态，刷新提示重载，纯示例仍可用。包含同名文件、清除、追加和 Compare 单侧替换 |
| 40 | `before_firstFailure.log`，首次保存失败且只有标记时无提示 | 没有可用副本时说明要重开文件。保留旧副本的选择和成功重试，验证禁写、匿名标记、显式启动与 Live 隔离 |

导航及搜索专项 394 项通过，另补同 ID 测试。存档、会话与配对最终专项 `focused.log` 301/301，`session_e2e.log` 覆盖存储配额故障和连续刷新，`compare_side.log` 覆盖 A 侧报告替换再恢复配对。

## D　日常操作

41、44 在旧版分别出现首行左侧点击被 File 截走、Esc 未归还 Show Path。现在搜索快捷键统一收起工具栏菜单，保留真实键盘入口及隐藏时的回退。`after_keyboard_import_e2e.mjs.log` 和 `after_drawer_keyboard_e2e.mjs.log` 均通过，含左中右命中检查及焦点异常的 Log、JSONL。

| 项 | 改前证据 | 实施与复测 |
| --- | --- | --- |
| 42 | `before_50.log`，零命中丢掉查询范围 | 本地截断提示只查已列实例，Live 未加载提示只查已读目录。可沿用关键字转全局搜索。完整目录无此提示 |
| 43 | 键盘进入 u19 后失去焦点、筛选与列表位置 | 本地同一目录复用行，导航后保留焦点和关键字。检查 Enter、Tab 到 u190、IME、重复点击、抽屉 Esc 重开和替换设计。Live 重绘按根和路径找回焦点 |
| 45 | `red45.log`，800 像素宽时无法核对长来源和完整结果 | 状态栏打开 Status & sources，保留文件尾部、同名序号、A/B 来源、复制与焦点返回。760、800、1024、1366、1600 宽度实测，覆盖特殊字符和复制失败日志，见 `status45.log` |
| 46 | `red27.log`，pin 与 port 兼容命中未说明种类变化 | 保留无歧义的双向兼容，汇总声明、实际种类和受限样本。显式 net 独立处理。更新 Timing 规范和指南，核对换序、转义、歧义、未命中和 JSONL |

`keyboard_extra.log` 包含真实 Ctrl+V、四个额外模态框的文件粘贴与拖放、可编辑区域、Settings、Compare 菜单及 File 下路径入口。`extra_red.log` 复现旧文档异步导航失败串入新文档、聚焦失败改写搜索词，补修后 `extra_tree.log` 161/161，`extra_browse.log` 验证实际错误详情和 JSONL。时序专项 159/159，状态栏专项 60/60。

## E　流畅度

47 在一次构树内复用按定义解析的子模块引用，保留原顺序、循环和展示预算。10,000 个普通门的定义复用 1,000 次，预热 2 轮后取 7 轮中位数，从 398.4 ms 降至 1.0 ms。类型读取回归覆盖 1、100、2,000 次引用。见 `before_rates.log`、`after_rates.log`。29、30、47 的首轮聚焦测试合计 97/97。

**47 的独立浏览器对照**。Chrome 146，1650×900。每轮重导后 GC，预热 2 次，实测 7 次。从点击控件到检查界面就绪后再等两帧，取中位数。大设计含 1,003 行，回退用独立小模块 B 到 A，未强制渲染大叶模块。核对行数、末路径、当前模块、画布节点、前进可用和零错误。中间列只替换 `module_hierarchy.js`，用于区分定义复用与最终 UI 优化。详见时序和架构专项目录的 `summary47.log`。

| 1,000 × 10,000 门 | 基线 | 仅改建树 | 集成版 |
| --- | ---: | ---: | ---: |
| 初开 Navigator 与 Hierarchy，ms | 704.9 | 114.6 | 53.3 |
| 重开 Navigator，ms | 662.6 | 94.7 | 33.3 |
| 回退，ms | 1,033.2 | 83.2 | 50.0 |
| 上述三项页面 JS 堆峰值，MiB | 59.3 / 84.0 / 104.8 | 32.0 / 33.6 / 34.2 | 33.1 / 31.9 / 32.7 |

2 × 4 的小设计耗时从 47.0 / 33.3 / 50.0 变为 44.6 / 33.3 / 50.0 ms。三项 JS 堆峰值从 14.6 / 14.7 / 15.4 变为 14.7 / 14.7 / 15.5 MiB。小样没有明显差异。堆数据取点击前、同步返回和随后逐帧的最高采样，未计入 Worker 和进程其他内存。

**48 的筛选对照**。对 2,000 行目录，6 轮各 11 次输入，观察至下一帧并读取首条可见行的高度。用 MutationObserver 统计重新插入的行，用 PerformanceObserver 统计长任务。筛选同步更新，没有排队回写。只对宽而等高的本地叶子列表每 32 行分组，浏览器可跳过屏幕外的绘制，父项、Tab 顺序和 Provider 控件保留。记录见 `before_perf.log`、`after_perf.log`、`after_groups.log`。

| 指标 | 基线 | 原位筛选 | 原位筛选和分组 |
| --- | ---: | ---: | ---: |
| 输入至下一帧 p95，ms | 74.3 | 65.9 | 25.1 |
| 放宽条件 p95，ms | 96.7 | 66.6 | 26.4 |
| 同步处理 p95，ms | 30.2 | 5.1 | 6.6 |
| 新增行数 | 68,742 | 0 | 0 |
| 长任务数 | 25 | 11 | 0 |
| 页面 JS 堆峰值采样，字节 | 27,077,944 | 20,196,192 | 21,186,895 |

49 在 `ux_nav_hkPp2k0i/dc_runs/command-bound.log` 对 30,010 行交替预热 2 轮、取 9 轮中位数。零命中 16.7 → 1.4 ms，foo 39.6 → 11.4 ms，a 20.5 → 5.9 ms。各轮结果深比较一致，投影 0 或 24 条。此计时不含网络和绘制。

**50 的全局 JSON 粘贴**。旧版在页面完整解析一次。首次改用 Blob 的中间版重新编码文本，10 MiB 同步耗时反增到 59.3 ms。最终直接传已解码字符串。采用与原版相同的方法，1 / 10 MiB Timing 同步处理从 7.6 / 33.7 降至 3.1 / 8.6 ms，首帧从 7.8 / 34.0 降至 3.2 / 10.8 ms。两档端到端耗时从 220.5 / 252.9 变为 243.9 / 213.3 ms，较小样本总耗时有所上升。识别期间保留原导入，取消或新请求取代后不得提交旧候选。普通输入框和模态窗口由 29 的回归覆盖。

下表为另一轮完整行为检查。每类各用新页，派发 10 MiB 的 ClipboardEvent，记录到首个 rAF 和异步处理完成的耗时。页面 JS 堆每 5 ms 及关键步骤采样，包含已构造的输入。四种样本的主线程大 JSON.parse 均为 0 次，Worker 均为 1 次。无 Worker 的环境保留兼容处理。见导航专项的 `p50verified.log`。

| 样本 | 同步派发，ms | 首帧，ms | 完成，ms | 堆采样峰值，MiB |
| --- | ---: | ---: | ---: | ---: |
| Timing | 12.0 | 16.0 | 813.0 | 34.2 |
| Golden | 12.9 | 15.6 | 652.2 | 35.1 |
| 无关 JSON | 12.1 | 15.8 | 290.0 | 34.3 |
| 损坏业务 JSON | 13.2 | 15.6 | 555.3 | 35.3 |

另注入挂起 Worker，Esc 的 keydown 到 terminate 为 1.4 ms，终止一次，原 SVG 完整保留。损坏 JSON 只记录一次错误，Log 展开后视口重新居中，原 SVG 引用、节点和边的几何不变。该组为单轮，完成时间受共享服务器负载影响，不设为性能门槛。

## F　工程质量与续接 Compare

| 项 | 改前证据 | 实施与复测 |
| --- | --- | --- |
| 51 | `red51_52.log`，静态模块图漏掉条件表达式中的 Worker 别名 | 递归识别条件和嵌套别名。测试静态路径、混用普通类、遮蔽、不透明、缺失、越层与环。未发现生产环境缺失 Worker |
| 52 | 公共结构分析任务包含 Netlist 和 AIG 专用文案和统计 | 两个领域提供任务文案和有界的部分结果摘要。公共层管理进度、取消和日志，沿用原操作标识。第三个内存领域、Netlist 和 AIG 展示通过，51–52 专项 106/106 |
| 53 | 原 10 组未核实实例读数、可见侧钻取、下载原件及真实键盘命中 | [执行器](../../tools/run_ux_tests.mjs)扩至 20 组，更新[按场景复跑说明](../DEBUGGING.md)。保留独立日志、超时、清理和失败报告。首轮 `dc_runs/ux-QSEjiy` 20/20 |
| 54 | `before_compare.log`，四模块样本从刷新到恢复 A/B 需 4 步，再选 B、替换根和缩放共 7 步 | 仅增加 File → Resume Compare。重新配对 2 步，完整样例 5 步。单测验证版本、指纹、文档和两侧规范路径，浏览器核对实际配对及用户报告重载提示 |

54 的范围按上述操作次数确定。默认刷新仍进入 Single，用户可以忽略入口。只续接普通本地文档中最后已应用的模块和实例配对。未应用的草稿、两侧选区、根集合、相机、Debug 权限、Timing 和 Liberty 不随配对恢复。旧档或失效配对继续使用 Single。Live、固定快照、Show Path 保持各自原有流程。

## 集成验证

| 项目 | 结果 | 集成目录内的证据 |
| --- | --- | --- |
| `npm test` | 4,870 项。4,869 通过，0 失败，1 跳过。跳过的是只在 macOS 运行的 lsof 监听器检查 | `unit4.log` |
| `test:ux` | 最终 20/20，无超时。场景可独立复跑。执行器、浏览器清理与时序诊断专项 33/33 | `dc_runs/ux-J6xEBu/report.json`、`runner3.log` |
| `test:architecture`、`test:docs` | 690 个模块，2,063 条依赖，缺失、越层、环均为零。检查 3,138 个相对链接，缺失 0，另跳过 8 个绝对产物路径。外部网址与锚点不在检查范围 | `final-architecture.log`、`docs3.log` |
| `test:remote-full` | Node 启动器的 host、design、navigation、analysis、limits 五组。185 条命令正常回执和 185 条参数边界全部覆盖 | `dc_runs/full2.json` |
| 工作台与显示 | UI 工作台 10 项、前端可读性与 Timing、Netlist 和 AIG 结构分析、Debug 编辑隔离、启动生命周期通过 | `final-ui-workbench.log`、`final-frontend-display.log`、`final-analysis-display.log`、`final-debug-editing-browser.log`、`final-lifecycle.log` |
| 导航与互操作 | 层次、总线身份、跨层路径、Show Path、Process Log、Live Provider 和 Mapping Compare 通过 | `final-hierarchy-browser.log`、`final-bus-identity-browser.log`、`cross-final.log`、`paths.log`、`process-log.log`、`final-live-provider.log`、`final-mapping-compare.log` |
| `test:mapped-cases` | 默认 native-layered，全图，45,000 ms 限制。严格 47/47，硬违规 0。47 个设计 × proc/coarse/mapped × Bus/Bits 共 141 份输入、282/282，每阶段 94、每模式 141，保留无回退断言 | `gate_netlist/mapped.log` |
| `benchmark` | native-layered，全图，每档 3 次取中位数。1,024 / 4,096 / 8,192 单元的流水线为 501.1 / 2,058.5 / 6,021.6 ms，均完成布线，硬违规 0 | `benchmark1.log` |

映射与基准在隔离版本上并行启动。收尾时按入口递归检查其静态导入、重导出与字面量动态导入，264 个文件与最终实现相同，无不透明请求，见 `compare_mapped_inputs.log`。后续调整在工作台 UI、会话、Golden 导入校验及测试等边界。

### 回归期间发现并处理的测试问题

- 首轮发现旧测试把全图里存在、当前视图未绘制的端口当成不可用对象。保留真正不存在的端口作拒绝用例，另测有效端口聚焦、失败和取消。
- 在未改的 `e81be5b3` 上复现启动测试偶发误报。AIG 旧清单仍在等待时，当前画布后台标签从 0 增至 2。改为先等夹具标签就绪，再保留完整 SVG 比较。基线和实现各复跑两次，每次 4/4。见架构专项目录的 `startup_head_j8nvSMdc/probe45d.log` 与两处 `startup_fixed*.log`。
- 将 TMPDIR 置于工作区内的 `dc_runs/tmp`，复现扫描测试误判绝对路径和浏览根测试把内部目录当作外部。扫描断言改用相对路径并拒绝越界，浏览根断言用隔离的父子目录验证。两种 TMPDIR 下扫描专项 28/28，组合专项 51/51，保留原产品权限行为。见 `unit2.log`、`test_paths.log`、`unit4.log`。
- 集成目录最初缺少根目录下的 `.gitattributes` 和 `.editorconfig`，文档检查提示 3 个链接找不到文件。同步原有文件后通过，未修改历史计划。

### Windows 离线验证包

Windows 本机使用 .NET Framework 编译器与私有 Windows 运行时，执行 `npm run release:windows -- -PackageSuffix ux-followup-20261219 -SkipTests`。单测放在 Linux 完整执行。本机启动 EXE 检查主页、模块、Graphviz Worker 和脚本资源，核对 ZIP 的 SHA-256 及 ELK 许可。将包内 app 和 ELK 许可放入服务器隔离目录，运行 `node tests/e2e/offline_worker_smoke.mjs packaged`。10 个 Worker、ELK、Golden、AIG 正常，681 个本地请求、外部请求 0，见 `offline2.log`。

验证包为 `dist/NetlistGraphBuilder-v1.10.3-win-x64-ux-followup-20261219.zip`，SHA-256 为 `f471886fae33f41bd3b1997b02f670420e6f2c114743c64c27a70c51b0920318`。验证基于提交前的工作区快照。未执行面向正式发布提交的 `test:release`，验证包未正式发布。
