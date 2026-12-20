# AIG 使用体验改进与验证记录

2026-12-20 · [原复现与验收要求](aig_usability_review_2026_12_20.md) · [使用指南](../guide/07-aig-workspace.md)

按原六批处理 91–132 共 42 项。基线为 `ffe015e6`，验证使用同一工作树的快照，包括并行会话的现有改动。共用入口按段合并，未暂存或提交。各批先跑专项，再合并做回归。

## A　读图结论 · 6 项

| 编号 | 行为与核验 |
| --- | --- |
| 91、121 | Inspector 默认复制唯一定义。真实剪贴板回填 CI 后，`node_30` 与 `30` 分别命中。拒绝剪贴板时可查 Log 和 JSONL。命令新增 `field=definition`，保留 `source` 的逐行索引。 |
| 92、93 | 正相根、定义的反相与负载极性分别展示。用真值和结构示例核对公式，区分同根、内部成员和边界输入。 |
| 94 | Names 与搜索将具体映射行交给 Inspector，核对同一节点下不同别名的来源、极性和用途。 |
| 95 | AIGER 由扩展名或内容识别并明确拒绝。拖放、粘贴和改后缀回归确认不会触发 Timing 导入。 |

专项覆盖 `aig_inspection_identity.test.js`、`blif_names`、`aig_structure`、`aig_quick_input` 与配对页命令。

## B　路径可读性 · 9 项

| 编号 | 行为与核验 |
| --- | --- |
| 96、98 | 用完整源名、映射和内部 ID 找到同尾号的根与结构记录。测试定向移除、撤销、重收敛筛选和定位。 |
| 97、101 | 级数表、复制和 SVG 带可核对的对象身份。四个同为 42 的标签可区分。两个引用指向同一节点时分别报告两个计数。 |
| 99、100 | Path 仅检索可读字段，内部编码的布尔值不参与。全局和路径精确搜索均优先源名，其次映射名、内部 ID，并标注命中方式。 |
| 102–104 | 区分路径补充输入、深度和预算限制。无连接可重选端点，路径在根外可显示完整路径并后退。没有图元时阻止界面和命令导出，验证原目标文件未被替换。 |

专项覆盖 `aig_path_identity.test.js`、`aig_path_identity`、`aig_focused`、`aig_search_first`。额外运行跨 Netlist、Compare 和 AIG 的 `show_path_e2e.mjs`，读取实际 SVG 和剪贴板。

## C　提交与回执 · 8 项

| 编号 | 行为与核验 |
| --- | --- |
| 105、108 | 路径未完成时切换画法、根或深度会取消候选，保留草稿。延迟注入核对画布、历史和刷新记录。空闲取消不改状态栏。 |
| 116、117 | 命令按显式字段精确匹配源 ID、映射名和内部 ID。打开回执可直接复用，变更 Level 后拒绝旧修订。 |
| 118–120、132 | 页面和命令通过同一导航用例核对图、可见性和提交结果。配对页验证 follow、zoom、search open 及 Focused 失败，区分范围外、取消、被取代和真实错误。 |

专项覆盖 `aig_navigation.test.js`、`aig_navigation`、`aig_views` 和 `NGB_TEST_GROUPS=navigation npm run test:remote-full`。命令验收使用 Node 宿主与真实配对页面。

## D　存储与恢复 · 8 项

| 编号 | 行为与核验 |
| --- | --- |
| 106、107 | 追加时记录每图的初始模式，首次打开 Search-first 不发起布局。每张图独立保留有界历史，刷新恢复最后保存状态。 |
| 112、113 | 注入布局失败及来源记录缺失。可重试、改用 Search-first 或选择完好图。成功激活后清理失效成员。无法还原的来源须从原文件重新导入。 |
| 114、115 | 单图与多图统一分离来源和视图。配额不足或拒绝存储时持续提示，支持重试，避免每次点击都重写来源。覆盖旧档迁移与恢复。 |
| 122、130 | 文件追加先查剩余图数，已有 1 图再加 64 图时文件读取为 0。按实际提交文本检查 LF、CRLF、前后空白、尾换行和错误位置，经公共解码器复查。 |

专项覆盖 `aig_input_recovery.test.js`、`aig_storage`、`aig_import_batch`、`aig_quick_input`、`aig_paste_dialog` 和 `aig_collection_manager`。

## E　大图 · 6 项

| 编号 | 行为与核验 |
| --- | --- |
| 123、124 | Objects 和 Names 复用检索数据、顺序和位置，按可视窗口生成行详情。输入进一步收窄时复用上一轮候选。保留影响排序的别名语义。 |
| 125 | 大图端点表及检索可分片、取消、续读。快速换词、空结果、跨图和保存恢复由单测与浏览器验证。 |
| 126、127 | 几何按图身份和完整投影校验，最多 4 项、合计 20000 节点。未缓存整份解析文档。切回已缓存图、两种画法仅改 CI 备注时不重复布局。修订和展示字段仍更新，投影变化及淘汰后重新布局。 |
| 128 | 扇出门槛只更新跨阈值节点。3 → 4 无图元写入，240 → 241 正确移除两个高扇出标识。 |

专项覆盖 `aig_navigator_work.test.js`、`aig_path_identity.test.js`、`aig_canvas_usage.test.js`、`aig_canvas_usage` 与大图基准。结构分析照常按预算报告部分结果。

## F　体验与维护 · 5 项

| 编号 | 行为与核验 |
| --- | --- |
| 109、111 | Design 可移除当前 Level。核对层级、选区、关键路径、其他图、取消、失败与刷新。Graphs 显示同名图的编号、画法、路径、附件和容量。移图需确认，保留最后一张，编号不重用。 |
| 110、129 | 内置离线 BLIF 与随包示例一致。已有图时追加并切换。画布保留一个 Tab 入口，方向键沿连接和槽位移动，保留 Enter、空格、F 和鼠标交互。 |
| 131 | 保留原命令，新增 `npm run test:aig-ux`。可指定 `-- import paths analysis graphs export` 中任意分组。注入单项失败后继续运行，汇总退出码、JSONL 和脚本日志。 |

专项覆盖 `aig_ux_runner.test.js`、`aig_level`、`aig_collection_manager` 和 `aig_canvas_usage`。

## 验证环境

Linux 计算、基准和日志保留在 `mfs-remote:/home/wzh/my_code/netlistGraphBuilder/aig_delivery_FQ4cQSmH`。浏览器使用无头 Chrome。Windows 私有运行时、.NET 启动器及其离线验收依赖 Windows，在本机使用独立后缀 `aig-use-20261220-fq4c` 制作验证包。单测在 Linux 执行，打包时以 `-SkipTests` 跳过重复运行。正式发布需要独立的干净提交验收。

## 合并验证

| 检查 | 结果 | 证据 |
| --- | --- | --- |
| `npm run test:brief` | 4953 项，4952 通过，0 失败，1 项仅 macOS 适用 | `unit_final.log` |
| `npm run test:aig` | 464/464 | `aig_final.log` |
| `npm run test:architecture` | 705 模块、2113 条依赖边，未解析、越层、循环均为 0 | `arch_final.log` |
| `npm run test:aig-ux` | 21/21，0 超时。补充首次从默认页面打开示例后复跑 export 组 4/4 | `browser_final.log`、`dc_runs/ux-936GhV/report.json`、`export_final.log` |
| `npm run test:remote-full` | Node 宿主五组通过，命令清单 185 项，缺失 0。追加模式测试覆盖先追加、再改偏好、再切图，复跑 navigation 通过 | `remote_combined.log`、`paired_add.log` |
| `npm run test:mapped-cases` | 严格 47/47，完整 47 设计 × 3 阶段 × Bus/Bits 共 282/282。默认 native-layered，全图，45 秒上限，硬违规 0 | `mapped.log` |
| `npm run benchmark`、`benchmark:aig`、`benchmark:aig-browser`、`benchmark:aig-structure` | 完成，浏览器 8 个样本。结构基准覆盖至 99000 节点，达到预算时返回 partial | `benchmark.log`、`benchmark_aig.log`、`benchmark_browser.log`、`structure_final.log` |
| 文档与代码检查 | `npm run test:docs` 无缺失本地链接，`git diff --check` 通过。本轮核对的 88 个源码、入口与测试文件和远端快照内容一致 | `docs_final.log` 与本地复查 |
| Windows 离线包 | `release:windows` 及 `windows-aig-release-smoke.mjs` 完成。23 项检查，页面错误和外部请求均为 0。核对 ZIP 的示例、模块、ELK 许可证、Graphviz、指南及 SHA-256 | 本机 `dc_runs/aig-use-20261220-fq4c/smoke/report.json` |

首次全量检查看到领域工作台超出行数上限，抽离多图入口后又查出依赖层级问题。最终由 `aig_collection_bindings.js` 装配已有集合和界面服务，未增加控制器层依赖或调整门禁。配对页脚本使用 `NGB_CHROME_BINARY` 指向已安装的 Chrome。Windows 首次启动受沙箱命名管道限制，授权后用本轮专用目录重新构建并验收。

## 使用成本前后对照

| 固定样例和观察量 | 原观察 | 本轮观察 |
| --- | ---: | ---: |
| 单图 3 MiB，三次选中、Fit、切到 Objects 的存储字符总数 | 15,734,371 | 4,676，原文重写 0 次 |
| 30000 PI，Objects 输入 data 的同步处理时间，中位数 | 84.1 ms | 22.8 ms |
| 同图 Names 同步处理时间，中位数 | 43.7 ms | 16.9 ms |
| 同图 Path 首次输入的同步处理时间 | 134.4 ms | 1.5 ms |
| 482 节点、720 边，扇出阈值 3 → 4 的画布属性写入 | 4,329 | 0 |
| 同图的画布 Tab 入口数 | 1,202 | 1 |
| 两图均有可用几何时连续切换三次的 Graphviz 请求数 | 3 | 0 |

计时来自合成样例，主线程同步耗时不含分片后的等待与全部绘制。Objects 全命中且别名改变顺序时仍扫描 30001 条、排序 30000 条，生成 17 行详情。Names 在首次查找时建立规范化文本，后续复用。大图操作仍有按输入规模增长的工作。几何缓存命中时仍解析来源，受容量和投影一致性限制。

基线探针见[原记录](aig_usability_review_2026_12_20.md)。本轮计数分别在 `dc_runs/ux-936GhV/aig_collection_manager.log`、`scaling_final.log` 和 `dc_runs/ux-2nr1DU/aig_canvas_usage.log` 对应的断言中。面板样本在同一服务器的 `/home/wzh/my_code/netlistGraphBuilder/aig_panel_20261220_Rc3iMulG/scaling_e.log` 及 `work_e.json`。并行输入和导航专项目录为 `aig_inputs_foEYoDVF` 与 `aig_nav_20261220_CDrB8dnj`，均位于 `/home/wzh/my_code/netlistGraphBuilder/`。
