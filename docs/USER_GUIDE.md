# Netlist Graph Builder 完整使用教程

本教程按主题分成 **11 份分册**，介绍如何使用 **Netlist Graph Builder** 阅读结构化 Verilog 网表、受限 RTL 过程、多比特连接与表达式算子，以及离线浏览和分析 AIG 图。从 `v1.10.3` 起，搜索结果、引脚、位映射和 AIG 对象等长列表支持连续滚动浏览。

- **网表默认布局与降级**：默认使用 `AnchorLayered`，失败时自动尝试一次 `ELK`。降级仅作用于本次操作。
- **v1.10 入门**　按[第 1 章](guide/01-getting-started.md)启动工作台、查看任务进度并练习取消。用[第 3 章](guide/03-netlist-navigation-and-views.md)的示例浏览层次，再按[第 6 章](guide/06-show-path.md)追踪跨层路径。渲染后端、旧档恢复与 Debug 编辑见[第 4 章](guide/04-layout-routing-and-adjust.md)。
- **接入综合工具**　[第 8 章](guide/08-remote-workbench-and-eda.md)说明如何远程配对及连接只读数据源，[第 10 章](guide/10-live-snapshot-adapter.md)介绍快照对比，[第 11 章](guide/11-shell-bidirectional-workflow.md)演示将画布选区回传到 Shell。已有批处理应注意模块、聚焦和路径导航默认异步返回。
- **总线与算子跟做练习**：在 `Settings → Display → Connections` 切换 `Buses` / `Bits`，按 [第 3 章](guide/03-netlist-navigation-and-views.md) 的可粘贴示例核对 Split/Join 位序、表达式宽度和 GTECH 来源；Timing 区间核对见 [第 5 章](guide/05-timing-and-compare.md)。
- **受限 RTL**：支持 `reg` / `logic` / `supply0` / `supply1` 声明、时序 `always/always_ff` 与组合 `always @*/always_comb` 原理图。向量 DFF 显示有证据的 `EN`、`ARST/SRST` 和复位值；声明初始化仅告警。可粘贴例子、符号与诊断核对步骤、循环/存储器等不支持范围见 [第 2 章受限 RTL 过程](guide/02-import-and-libraries.md#受限-rtl-过程)。
- **升级与下载**　[v1.11.0 Release](https://github.com/11234201/NetlistGraphBuilder/releases/tag/v1.11.0) 提供 Windows ZIP、Linux 单文件版、Linux 离线源码包及各自的 SHA-256 校验文件，解压与升级步骤见 [第 1 章](guide/01-getting-started.md)。旧 Simple 首选项会迁移。需要保留手工几何时请先导出 Golden，恢复规则见 [第 4 章](guide/04-layout-routing-and-adjust.md)。
- **独立 AIG 工作区**：使用本地离线 Graphviz（Viz.js / WASM）曲线布局，支持 ABC AIG DOT 与平坦两输入组合 BLIF、同页多份 AIG 切换、`.level` 层级与裕量报告、结构重汇聚与 XOR / XNOR / MUX 识别。
- **通用源码单入口**：在仓库根目录直接执行 `./ngb`（Linux/macOS）或 `.\ngb.cmd`（Windows），无需 npm 自动探测 Node.js 18+ 或 Python 3.6+ 并原样透传参数，详见 [通用源码启动入口](UNIVERSAL_LAUNCHER.md)。
- **Linux 单文件与构建**：关于 Linux 单文件二进制 `ngb`、CMake 嵌入构建与详细 Tcl 脚本说明，另见 [Linux 单文件启动器指南](LINUX_SINGLE_FILE_LAUNCHER.md)。
- **大库导入**：`.lib` / `.lib.gz` 文件及解压后各限 16 GiB，接口限 64 MiB；加载、取消与实测耗时见 [2.5 Liberty](guide/02-import-and-libraries.md#25-liberty-标准单元库lib)，命令行异步查询见 [8.3](guide/08-remote-workbench-and-eda.md#83-独立进程-cmd-子命令与异步任务)。

---

## 教程分册目录

| 分册 | 主题与涵盖功能 |
| --- | --- |
| [1. 安装、运行与界面总览](guide/01-getting-started.md) | 软件定位与能力边界、通用单入口 `./ngb` / `.\ngb.cmd` 与四端运行方式、工作台界面分区、左右面板隐藏/恢复与调宽、窗口宽度偏好、快捷键一览 |
| [2. 导入设计、多文件合并、Liberty 库与 Cell Config](guide/02-import-and-libraries.md) | `File` 菜单、多文件追加与 `[filename]` 消歧、拖放与粘贴、批量失败保护、Verilog 语法与注释属性、受限 RTL 示例与诊断、Liberty（`.lib` / `.lib.gz`）大库加载/容量/耗时、Cell Config |
| [3. 网表浏览、搜索、层次导航、Focused 与重收敛分析](guide/03-netlist-navigation-and-views.md) | `Buses` / `Bits`、Split/Join 位序与算子宽度练习、Inspector 来源检查、`Overview` 与引脚跨层跟做、搜索、视图历史、画布操作、`Whole` / `Focused` / `Search-first`、重收敛路径 |
| [4. 布局引擎、显示选项、不布线 Net、Adjust 与导出恢复](guide/04-layout-routing-and-adjust.md) | `AnchorLayered` / `ELK` 布局与降级、Cell 间距、`Auto` / `SVG` / `Canvas 2D`、别名/符号/渐进渲染、`Route net`、Debug 专用 `Adjust` 与四象限、SVG 导出、Golden v5、旧档迁移与会话恢复 |
| [5. Timing 时序标注与 Compare 双模块对比](guide/05-timing-and-compare.md) | NGB Timing Format v1.0、总线/切片 Timing 练习、最差记录汇总及冲突诊断、全局显示策略、层级隔离、Compare 配对与同步、连接模式的作用范围和差异高亮 |
| [6. Show Path 路径追踪与逻辑级数](guide/06-show-path.md) | Netlist（Single/Compare）与 AIG 多端点路径抽取、`Across hierarchy` 跨层跟做与边界、最短/最长逻辑级数报告、与 `Focused` 联动、Golden v5 保存、带摘要与 Compare 单侧导出 SVG |
| [7. AIG 工作区完整指南](guide/07-aig-workspace.md) | DOT/BLIF 导入与同页多份 AIG 切换、Search-first 预筛选、`.level` 层级与裕量报告、图元与 BLIF 名称映射（`Names`）、`Logic View` / `Standard` 与连接/叠加层高亮、AIG `Focused`、重收敛与 XOR/XNOR/MUX 逻辑块识别、点相关查询、容量边界与动手练习 |
| [8. SSH 远程工作台、命令行启动器与 EDA/Tcl 集成](guide/08-remote-workbench-and-eda.md) | SSH 配对与服务器文件、终端 REPL、185 条命令与 5 个简写、总线区间与跨层路径练习、跨进程 `cmd` 与异步任务、启动/停止、`ready` 协议及 `ngb.tcl` 快捷接口 |
| [9. Process Log、终端日志、推荐工作流与常见问题](guide/09-logging-workflows-and-faq.md) | 浏览器 `Process Log` 与 `Diagnostics`（11 Phase、脱敏、JSONL 导出）、终端磁盘日志（轮转与 14 天清理）、六套典型工程推荐工作流、网表/Timing/Compare/Golden/界面/AIG 完整常见问题排查 |
| [10. Live Snapshot Compare 与公开 Adapter 接入](guide/10-live-snapshot-adapter.md) | 历史 revision 选择、五类结构映射、双侧 Focused 与 Slack、可选 JSON 映射、Yosys 参考实现及虚构 EDA 接入示例 |
| [11. Tcl / Python Shell ↔ NGB 双向联动完整指南](guide/11-shell-bidirectional-workflow.md) | `ngb.tcl` / `ngb_shell.py` 一键启动、SSH 自动无头模式、7 条 DC 风格快捷命令、`gui_get_selection` 主动拉取、`::ngb::OnSelection` SSE 实时选区推送与 Live Provider 端到端闭环 |

---

## 新版入口速查

| 要找的功能 | 界面入口 | 详细章节 |
| --- | --- | --- |
| 打开设计或配对导入附件 | 全局栏 `File → Open design…`（配对服务器时含 `Open from server…`） | [2.1](guide/02-import-and-libraries.md#21-从-file-菜单打开与追加文件) · [8.1](guide/08-remote-workbench-and-eda.md#81-ssh-端口转发与服务器文件选择器) |
| 追加合并网表、时序或多份 AIG | `File → Netlist + Timing → Add design/timing file(s)…`；`File → AIG + Level → Add AIG file(s)…` | [2.1](guide/02-import-and-libraries.md#21-从-file-菜单打开与追加文件) · [7.1](guide/07-aig-workspace.md#71-导入同页多份-aig-与-search-first-筛选) |
| 打开/取消 AIG 及导入 `.level` | `File → AIG + Level → Open AIG…` / `Cancel AIG import` / `Open levels…` / `Paste levels…` | [7.1](guide/07-aig-workspace.md#71-导入同页多份-aig-与-search-first-筛选) · [7.2](guide/07-aig-workspace.md#72-aig-level-层级与裕量报告) |
| 导出 SVG、保存/加载 Golden | `File → Export & snapshots`（Compare 单侧导出见 `Show Path → Path information`） | [4.6](guide/04-layout-routing-and-adjust.md#46-导出-svglayout-golden-与状态恢复) · [6.3](guide/06-show-path.md#63-与-focused-联动状态栏控制保存与导出) |
| 隐藏/恢复左右面板 | 面板标题 `‹ Hide` / `Hide ›`、上下文栏 `Navigator` / `Inspector` | [1.4](guide/01-getting-started.md#14-隐藏恢复与调整左右面板) |
| 在长列表中找一行 | 在列表内滚动或筛选，用 `Go to` 跳到行号。用 `Show selection` 或 `Show current result` 找回选中项 | [通用操作](guide/01-getting-started.md#在长列表中查找和定位) · [连接与对端](guide/03-netlist-navigation-and-views.md#沿连接追踪多个目标) · [终端定位](guide/08-remote-workbench-and-eda.md#在终端定位列表行) |
| 模块层次、统计、重收敛与路径 | 左侧 `Navigator` → `Hierarchy` / `Design` / `Analysis` / `Path`（AIG 含 `Objects` / `Names`） | [3.1](guide/03-netlist-navigation-and-views.md#31-模块选择与层次树导航) · [3.6](guide/03-netlist-navigation-and-views.md#36-分析当前子图的重收敛路径) · [6.1](guide/06-show-path.md#61-打开入口与指定端点) |
| 对象连接、属性、分析、时序与调整 | 右侧 `Inspector` → `Connections` / `Attributes` / `Analysis` / `Timing`（Debug Adjust 开启后追加 `Adjust`；AIG 为 `Connections` / `Analysis` / `Source`） | [3.4](guide/03-netlist-navigation-and-views.md#34-inspector-页签与跨层连接追踪) · [7.3](guide/07-aig-workspace.md#73-图元约定对象浏览与-blif-名称映射) |
| 总线/逐位视图与算子符号 | `Settings → Display → Connections` 的 `Buses` / `Bits`；`Gate symbols` 的 `Rectangles` / `Conventional` | [第 3 章跟做练习](guide/03-netlist-navigation-and-views.md) · [4.3](guide/04-layout-routing-and-adjust.md#43-显示选项与大图渲染策略) |
| 渲染后端与层次概览 | `Settings → Display → Renderer` 的 `Auto` / `SVG` / `Canvas 2D`；上下文栏 `Overview` | [第 4 章](guide/04-layout-routing-and-adjust.md) · [第 3 章](guide/03-netlist-navigation-and-views.md) |
| 指定某条 net 不布线 | 选中线网后 `Inspector → Connections → Net routing` 取消勾选 `Route net` | [4.4](guide/04-layout-routing-and-adjust.md#44-指定-net-不布线net-routing) |
| 显示、布局、时序、Liberty 与 Cell Config | 全局栏 `Settings` → `Display` / `Layout` / `Timing` / `Liberty` / `Cell Config`（AIG 为 `AIG overlays`） | [2.5](guide/02-import-and-libraries.md#25-liberty-标准单元库lib) · [2.6](guide/02-import-and-libraries.md#26-cell-config自定义单元类型配置) · [4.1](guide/04-layout-routing-and-adjust.md#41-布局引擎选择与自动降级) · [5.2](guide/05-timing-and-compare.md#52-全局时序显示策略) |
| 聚焦根与扇入/扇出深度 | Focused 画布上方 `Roots`、`Fanin`、`Fanout` | [3.5](guide/03-netlist-navigation-and-views.md#35-wholefocused-与大图-search-first-视图) · [7.5](guide/07-aig-workspace.md#75-aig-focused-局部逻辑) |
| Compare 配对、独立文件与同步 | Compare 画布上方 A/B 选择器、`A files` / `B files`、`Apply`、`Split`、`Sync & cone` | [5.4](guide/05-timing-and-compare.md#54-compare-双模块对比) |
| 诊断与过程日志 | 底部状态栏 `Diagnostics` / `Log` | [9.1](guide/09-logging-workflows-and-faq.md#91-浏览器-process-log-与-diagnostics) |
| Live 数据源与历史快照对比 | `--provider`、底部 Live 状态栏 `Snapshots`、Compare mapping 面板 | [第 10 章](guide/10-live-snapshot-adapter.md) |
| Tcl / Python Shell 双向联动 | `tools/eda/ngb.tcl`（`gui_start` / `OnSelection`）、`tools/eda/ngb_shell.py` | [第 11 章](guide/11-shell-bidirectional-workflow.md) |

---

## 随包示例文件导览

仓库及 Windows 离线包的 `examples/` 目录内置以下可直接打开的示例：

- [`examples/two_equivalent_style_modules.v`](../examples/two_equivalent_style_modules.v)：独立编写的 NAND 与 AND + INV 等价双模块对比示例。
- [`examples/hierarchical_escaped_compare.v`](../examples/hierarchical_escaped_compare.v) 与 [`examples/hierarchical_escaped_timing.txt`](../examples/hierarchical_escaped_timing.txt)：含转义层次化标识符的对比网表及配套标准多模块时序报告。
- [`examples/module_hierarchy_demo.v`](../examples/module_hierarchy_demo.v)：多级子模块例化与跨层次父/子边界追踪示例。
- [`examples/large_buffer_chain_1024.v`](../examples/large_buffer_chain_1024.v)：1024 级缓冲器长链大图与有界锥体示例（可通过 `node tools/generate-large-example.mjs` 确定性生成）。
- [`examples/aig_structure_demo.blif`](../examples/aig_structure_demo.blif)：组合 XOR / XNOR / MUX 结构，默认分析得到 6 对重汇聚、3 个逻辑块候选，练习步骤见 [7.8 动手练习](guide/07-aig-workspace.md#78-动手练习与最小示例)。
- [`examples/aig_mapped_names.blif`](../examples/aig_mapped_names.blif) 与 [`examples/aig_mapped_names.level`](../examples/aig_mapped_names.level)：带 `# <ID> <设计名>` 注释映射的两输入组合 BLIF 及配套 AIG Level 报告示例。

---

## 相关规范文档

- [NGB Timing Format v1.0 规范](design/timing_format_spec.md)
- [AIG Level 格式规范](design/aig_level_format_spec.md)
- [Live Data Provider Contract v1](design/live_data_provider_contract_v1.md) · [Snapshot 扩展 v1](design/provider_snapshot_extension_v1.md) · [只读 AI 语义工具层 v1](design/semantic_tool_layer_v1.md)
- [通用源码启动入口（`./ngb` / `.\ngb.cmd`）](UNIVERSAL_LAUNCHER.md)
- [Linux 单文件启动器与 Tcl 指南](LINUX_SINGLE_FILE_LAUNCHER.md)
- [Yosys Python 适配器](../examples/yosys_adapter/README.md) · [Yosys C++17 进程内插件](../examples/yosys_adapter/cpp_plugin/README.md)
