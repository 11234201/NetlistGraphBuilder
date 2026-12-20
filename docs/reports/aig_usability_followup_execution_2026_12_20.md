# AIG 第二轮实施与验证 · 133–177

2026-12-20 · 基于 `e73e357d` 完成[第二轮检视的 45 项](aig_usability_followup_2026_12_20.md)。六批并行处理互不依赖的工作，在隔离目录验证各批合并结果。提交范围与验证快照均排除其他会话的大图协作计划和 Whole Canvas 草稿。

## 可直接复查的操作

- 打开 `examples/aig_mapped_names.blif`，在 Objects 选择 AND，搜 `demo/neither`。选中后加入路径终点，Apply、Copy、Locate，再刷新。正相 Driver 应一直是 n3 对应的 n5。切到同一 n5 的反相 n2 后，定位回 n3 会报告选区变化。
- 有多张图时拖入新的 BLIF，取消后原图和附件保留。选择追加时保留原有图号。若存储失败，请在刷新前用 Graphs 逐图下载 AIG 与 Level，再重试保存。
- 脚本可用 `search find demo/neither --compact` 获取精简命中，用 `inspect connections n5 --group sources --page-number 1` 分页读取来源。旧脚本省略精简选项时保留完整结果。

操作细节见 [AIG 指南](../guide/07-aig-workspace.md)、[Show Path 指南](../guide/06-show-path.md)和[命令参考](../plans/remote_workbench_commands.md)。

## 六批交付

### A · 输入、来源与规范化

| 编号 | 结果与验证 |
| --- | --- |
| 133 | Timing 在读入正文后再次识别 AIGER。四种时序后缀、Open timing 和 Paste timing 均拒绝，保留原图与时序。逐条核对 Log 和 JSONL，合法的 aig 点名可用。 |
| 134 | Open design 与专用入口共用有界读取。按字符判断上限，验证 BOM、跨块 UTF-8、取消和继续批次。超限样本在整文读取及 Worker 请求前拒绝。 |
| 135 | DOT 输出端口指向声明，边指向连线。核对实线、反相边和 inspect 的源位置。 |
| 136 | BLIF 续行逐 token 记录物理行列，指令仍有独立诊断起点。含注释和 CRLF 的续行样本中 b 位于 3:5。 |
| 137 | 首次 Add 先校验非活动项，首图只在激活时解析。两个文件各解析一次，失败或取消整批不发布。 |
| 138 | 连续重复 cover 紧凑保存，仍可遍历每个物理行，冲突报告首个出错位置。 |
| 139 | 只跳过可证明可交换的单用途 AND 子树。保留独立节点、输入槽和 BLIF v2 来源决胜规则。对称树、声明置换、旧档迁移及 1,000 个随机小图对照通过。 |

[输入边界](../../tests/unit/aig_input_bounds.test.js) · [来源与规范化](../../tests/unit/aig_source_fidelity.test.js) · [真实导入与恢复](../../tests/e2e/aig_archive_checks.mjs)

### B · 公式、结构和命中对象

| 编号 | 结果与验证 |
| --- | --- |
| 140 | 公式、引脚与输出用途区分同名内部编号和源信号，消除 n4 等于自身反相的误读。 |
| 141 | 公式优先使用完整定义名，保留 part1，纯数字信号加引号。验证正反相真值，画布沿用短标签。 |
| 142 | 按物理成员边真正到达的外部节点计算边界。重复 XOR 只计一次，未到达的 b 不参与关联，物理存在的冗余输入保留。 |
| 143 | Standard 为裁剪后不连通的已占用层级添加不可见排序约束。核对 Graphviz 几何和 SVG，逻辑边及 Logic View 保持原语义。 |
| 144 | 命中字段和实际激活的绑定沿用相同排序。直接来源可胜过同一节点的反相别名，无正相映射时保留物理来源。 |
| 145 | Objects 行同时传递规范 ID 与准确来源或映射。筛选、排序、键盘激活、Inspector 与 Names 对齐。 |
| 146 | search open 核验当前文档、图和命中证据。直接 selection set 仍按规范对象选择。过期命中不会影响新图。 |
| 147 | 选区、端点、报告与反向定位保留信号、用途和相位。核对 PI、Driver、PO、复制、撤销与恢复。 |

[公式、边界与布局](../../tests/unit/aig_structure_fidelity.test.js) · [对象查询](../../tests/unit/aig_command_rows.test.js) · [映射往返](../../tests/e2e/aig_phase_e2e.mjs)

### C · 路径与 Focused

| 编号 | 结果与验证 |
| --- | --- |
| 148 | 距离、复制、定位按精确键、规范 ID、名称依次解析。真歧义返回候选。验证 n2 与 n1 同名、倒序、分页和网表报告。 |
| 149 | 同一 PI 的等价定义引用允许唯一默认值，保留显式键。映射样例的 n0 和 demo/input_a 均能指向 n1，AND 与 PO 仍需区分。 |
| 150 | path apply 支持单个复合键或字符串数组，保留名称内逗号。帮助补充 `JSON.stringify([key])`。 |
| 151 | 报告返回 filter、sort、reported、matching。支持 --clear-filter，区分空表、筛空与越界。 |
| 152 | AIG 定位回执区分对象和显示边界。边界只移动镜头。相同节点切换正反相时 selectionChanged 为真，重复定位同一绑定为假。 |
| 153 | 空路径的 Edit endpoints 直接聚焦输入框，保留端点。普通 Show Path 仍能重开报告。 |
| 154 | focus list 和页面共用根筛选，支持来源、映射名、类型和内部 ID，操作仍用精确 ID。 |
| 155 | 活动根来自已提交视图，筛选隐藏它时工具栏明确标明 hidden by filter。 |

[端点和取消](../../tests/unit/aig_path_references.test.js) · [配对页命令](../../tests/e2e/aig_path_commands.mjs)

### D · 多图、提交和存档

| 编号 | 结果与验证 |
| --- | --- |
| 156 | 画布挂载、对象索引或侧栏渲染抛错后恢复旧会话、原 DOM、已绘制高亮和镜头。验证 Fit、选择、保存与再次切图。已提交后的图选择器异常单独告警并重绘，避免误报打开失败。 |
| 157 | 逐字段恢复面板，损坏项回默认值。其余排序、视图与来源完好，告警不携带损坏原值。 |
| 158 | v3 清单补充 Level 名称、长度和指纹。旧记录下次成功保存时补写。异常附件隔离，确认舍弃并成功打开前保留可读取的原件。 |
| 159 | 移除 g1 时若 g2 激活失败，记录 g2、请求移除的 g1、保留的 g1 以及候选文档、会话、任务和原异常。 |
| 160 | 区分来源写入、清单提交等失败阶段。g3 写入失败可直接查到 g3，重复错误去重，保存成功后重置。 |
| 161 | 配额不足仍清除过期集合存档，内存保留。显示各图占用，提供逐图下载与 Retry save。验证下载失败、重试和刷新。 |
| 162 | 已有多图、未保存或拖入多份设计时确认追加、替换或取消。混有网表时仅可替换或取消。覆盖坏网表与有效 BLIF 混拖、配套 Level、部分失败与 64 张上限。 |
| 163 | 导航和历史提交前读取已显示的缩放位置。滚轮后立即切 Focused，再前进和后退，镜头保持一致。 |

[恢复与日志](../../tests/unit/aig_archive_resilience.test.js) · [多图失败注入](../../tests/e2e/aig_archive_checks.mjs) · [提交边界](../../src/app/aig_view_commit.js)

### E · 大图与交互

| 编号 | 结果与验证 |
| --- | --- |
| 164 | 调度同时考虑来源和映射数量，折叠后只有两个节点的大别名表仍分片查找。换词、翻页、取消和切图不会发布旧结果。 |
| 165 | 端点搜索与距离索引分离。首次 Apply 可取消分片构建，完成后按文档复用，未完成索引不进入缓存。 |
| 166 | Worker 只读保护完成后才复用内部记录。全图查询按文档复用，显示投影单独保护。批量记录和视图设置分开登记，验证共享引用、失败环、Map、Set 和 Scene。 |
| 167 | 结构 Worker 仅接收分析所需拓扑。CI 长备注留在文档与 Inspector，核对结构、详情、预算和取消。 |
| 168 | 可访问名称复用定义来源，重复边无需反复扫描同一别名表。 |
| 169 | 连接高亮只更新差异，大批次每帧最多 192 项。新选择可覆盖进行中的绘制，长连接列表推迟首屏渲染。 |
| 170 | 方向键即时移动键盘焦点，镜头每帧合并，停稳或离开后保存。连续 15 次按键最终写入一次。 |
| 171 | 矮窗口的分析摘要和列表控件释放滚动空间。1366×768、1024×576、1024×540、853×480、800×450 均能显示并点击完整的 52 像素结果行。 |

[工作区快照](../../tests/unit/aig-workspace.test.js) · [结构传输](../../tests/unit/aig_structure_transfer.test.js) · [分帧绘制](../../tests/unit/aig_selection_highlights.test.js) · [画布操作](../../tests/e2e/aig_canvas_usage_e2e.mjs)

### F · 脚本、可访问性和跨入口回归

| 编号 | 结果与验证 |
| --- | --- |
| 172 | Node 命令等待标准输出完成再退出。慢读管道与文件结果一致，提前关闭读端返回 1，错误日志保留原栈且只记一次。 |
| 173 | 显式 --compact 返回命中证据、文档和计数。来源与映射可每页 100 项读取。验证 214 个来源、107 条命中分成 100 和 7 两页、最后一行激活和默认兼容。 |
| 174 | 青绿色焦点和紫色选区分别显示，Enter 或空格确认，F 定位选区。检查单 Tab 入口、实际颜色及切换视图。 |
| 175 | 同名缩写连接显示完整来源、节点类型和规范 ID。无障碍名称补足端点角色和输入槽，Slot 仍指向边。 |
| 176 | 从 HTML 模板拆出纯行查询、排序、缓存与窗口读取。命令单独投影精简字段，和页面共用顺序及分页规则。 |
| 177 | 页面与配对命令复用相位断言。贯穿 Objects、Names、Inspector、Path、实际剪贴板、历史、切图、刷新和过期命中日志。 |

[命令输出](../../tests/e2e/aig_command_output_e2e.mjs) · [行查询](../../src/ui/aig_navigator_rows.js) · [共用相位断言](../../tests/e2e/aig_phase_checks.mjs)

## 采样与界限

使用 Linux、Node 24.16.0、无头 Chrome 146 和仓库自带的 Viz。基线与各样本构造见[原检视记录](aig_usability_followup_2026_12_20.md)。计时包含环境波动，以下结果仅对应列出的样本。

| 操作 | 原样本 | 本轮复测 |
| --- | --- | --- |
| 15 万行重复 BLIF cover | 15 万行对象，约 1,095 ms | 1 段重复记录，约 22.8 ms，仍可逐行读取 |
| 66 节点对称树 | 约 5,991 ms 后超出预算 | 约 9.7 ms，消耗 10,429 个工作单位，预算仍为 800 万 |
| 30,004 端点的两节点图，首搜同步部分中位数 | 56.9 ms | 0.113 ms，后续分片工作另计 |
| 30,000 PI，点击 Apply 到报告，三次中位数 | 235.6 ms | 118.9 ms，三次分别为 218.3、118.4、118.9 ms |
| 60,000 PI，同样只绘制 4 点 3 边 | 总计 521 ms，194 ms 后派发 Graphviz | 总计 127.2 ms，84 ms 后派发 Graphviz |
| 1 Mi 字符 CI 备注，结构初始化 JSON 字符数 | 1,050,102 | 368，与空备注相同 |
| 4,000 个 PO 共用 PI 的边描述 | 16,004,000 次来源读取，283.5 ms | 4,001 次，13.3 ms。1,000、2,000 个 PO 分别读 1,001、2,001 次 |
| 240 个输出，先后选择两个 PI | 同步 69.8、41.1 ms，属性记录 2,883、1,204 条 | 同步 22.1、16.3 ms，属性记录 2、4 条。随后还有分帧绘制，最终角色另行断言 |

临近合测时，同页反复导入第三份 30,000 PI 样本曾出现 207 ms 主线程长任务，较重并发下曾达 742 ms。CPU 采样在创建视图时的 `normalizeRecord → immutableSnapshot` 观察到约 240 ms 自耗时。将 Worker 批量记录与普通会话快照分表后，两轮对照和最终复测共 15 次 Apply 均未记录到 50 ms 以上的长任务。此观察仅覆盖 Apply 到报告的区间，不含导入、首次搜索和任意规模的整图布局。

结构基准保留既有预算，接近 99,000 节点的样本仍可能返回带原因的 `partial`。未提高布局超时或识别上限。ABC DOT 继续沿用 v1，跨文件追踪对称节点请使用来源 ID。该兼容边界在原检视中单独记录，未改变 DOT 历史档编号。

## 分批验证与日志

服务器根目录为 `mfs-remote:/home/wzh/my_code/netlistGraphBuilder/aig_133_177_fkf5oESP`。各批使用独立快照，已完成的并行工作可能提前进入下一批测试。A–E 用 `npm run test:brief`，F 和最终组合用 `npm test`，运行同一套单测。下表各行均无失败、取消或待办，Linux 下各有一项仅在 macOS 运行的 Apple lsof 检查跳过。

| 批次 | 单测通过 / 总数 | 重点复核 | 日志 |
| --- | --- | --- | --- |
| A | 4,959 / 4,960 | 导入和多图 9/9 | `A/unit.log`、`A/browser.log` |
| B | 4,974 / 4,975 | 分析和路径 8/8 | `B/recheck.log`、`B/browser.log` |
| C | 4,981 / 4,982 | 配对页 navigation、Show Path 跨域与宽报告、完整 mapped | `C/unit.log`、`C/remote.log`、`C/path.log`、`C/mapped.log` |
| D | 4,985 / 4,986 | 导入和多图 9/9，三个提交异常、恢复与缩放 | `D/unit.log`、`D/browser.log`、`D/zoom.log` |
| E | 4,987 / 4,988 | 路径、分析和导出 14/14，交互计数与基准 | `E/unit.log`、`E/browser.log`、`E/cost.log` |
| F | 4,987 / 4,988 | AIG 23/23，通用工作台 22/22，配对导航 | `F/unit.log`、`F/browser.log`、`F/workbench.log`、`F/remote.log` |
| 合并复查 | 4,989 / 4,990 | AIG 单测 499/499，AIG 浏览器 23/23 | `verify/unit.log`、`verify/aig.log`、`verify/browser.log` |

B 首次单测暴露旧单图恢复缺少 entries，以及模拟来源缺少 nodeId。已兼容旧记录并修正模拟输入。交叉检查补上混合拖放、图选择器重绘、等价 PI 和同节点相位切换。最终验证的 94 个代码、测试、工具与契约文件逐一核对 SHA-256，和本地工作区一致。

切片、快照与长任务采样保存在 `C/perf.log`、`guard/reperf.log`、`final/leaf.log`、`probe/perf1.log`、`probe/perf2.log`、`verify/apply.log`。同级独立目录 `../aig_sem_impl_ZmcQ5Exb/` 的 `sem_validate.log`、`sem_perf.log` 记录规范化与传输对照，`../path_147_165_ldLSucmK/path_alias_sliced.log` 记录折叠别名首搜和中止。

## 组合验收

- 架构检查覆盖 708 个模块与 2,131 条依赖。缺失、越层、循环均为 0。检查日志见 `verify/arch.log`。
- 通用工作台浏览器 22/22，AIG 23/23，无超时。Show Path 跨域与宽报告两组通过。布局确定性、仓库夹具硬约束、AIG 身份和结构专项 16/16。对应 `verify/workbench.log`、`verify/browser.log`、`verify/path.log`、`verify/determinism.log`。
- `npm run test:remote-full` 在 Node 宿主执行 host、design、navigation、analysis、limits 五组。185 条命令的成功路径和边界路径均覆盖，缺失 0。详见 `verify/remote.log`。
- C 批运行 `npm run test:mapped-cases`。默认 `native-layered`，全图，单配置上限 45,000 ms。严格映射 47/47，硬违规 0，最大布局耗时 14,513 ms。141 份输入的 proc、coarse、mapped 各 94 项，Bus 和 Bits 各 141 项，合计 282/282。后续调整集中于界面、命令、存档与只读快照复用。
- `npm run benchmark` 覆盖 1,024、4,096、8,192 单元，`benchmark:aig-browser` 通过 8 个样本。默认 Graphviz 和结构分析基准另行运行。详见 `verify/benchmark*.log`。
- Node 配对命令的慢读管道和文件结果一致。额外使用 Tcl 8.6.12 读取真实命令输出，逐项与 785,107 字节 JSON 中的 214 个来源 ID 对照，全部相同。错误输出和持久日志的内容由浏览器套件独立校验。
- 本地工作区运行文档链接检查，缺失 0。已有文档引用其他会话未跟踪的计划草稿，仅在本机验证该链接。远端快照没有复制这份草稿。外部网址与页内锚点不在此项检查范围内。
- Windows .NET 启动器和私有运行时只能在本机验收。用 `npm run release:windows -- -PackageSuffix aig-133-177-fkf5o-r2 -SkipTests` 生成单独验证包，跳过已在 Linux 执行的单测。包内 202 个指南链接检查通过，23 项 Windows 冒烟检查通过，外部请求和页面错误均为 0。核对 811 个 ZIP 条目中的新增模块、示例、指南、Graphviz、ELK 许可证及校验文件。记录在 `dc_runs/aig-133-177-fkf5o-r2/smoke/report.json`。验证包 SHA-256 为 `3dec9b7011adee5df63e5e9c9ad901631b93c35ceed9c65ff9f845551bd94d7c`，未正式发布。
