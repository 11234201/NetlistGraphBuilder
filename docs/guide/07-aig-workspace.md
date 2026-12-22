# 7. AIG 工作区完整指南

> 返回 [完整使用教程目录](../USER_GUIDE.md) · 上一章：[6. Show Path 路径追踪与逻辑级数](06-show-path.md)

本章全面覆盖独立 **AIG（And-Inverter Graph）工作区** 的导入与同页多图管理、`.level` 层级与裕量报告、BLIF 名称映射、视图与高亮、Focused 局部逻辑抽取、结构重收敛与逻辑块（XOR / XNOR / MUX）识别、点相关查询、容量边界及可复现练习。

> AIG 工作区采用本地离线 **Graphviz（Viz.js / WASM）** 曲线布局，与门级网表的 `AnchorLayered → ELK` 正交布局流水线相互独立。“重收敛”和“重汇聚”在本教程中指同一结构，界面名称为 `Reconvergence`。

---

## 7.1 导入、同页多份 AIG 与 Search-first 筛选

### 打开、粘贴与追加多份 AIG

第一次使用可选 `File → AIG + Level → Try the AIG example…`，按提示打开离线示例，跟随 [练习 1](#78-动手练习与最小示例) 查找一条信号。已有 AIG 时，确认后会追加示例并切过去。

- **打开主图**：通过 `File → Open design…`、`File → AIG + Level → Open AIG…`、拖放或全局粘贴导入 **ABC `write_dot` 生成的 AIG `.dot`** 或 **平坦两输入组合 `.blif`**；也可使用 `File → AIG + Level → Paste AIG…` 粘贴文本并直接选择 `Logic View`、`Search-first` 或 `Standard` 视图提交（失败时保留输入与上一张图）。
- **同页多份 AIG**：通过 `File → AIG + Level → Add AIG file(s)…`、`Append pasted AIG…`、一次拖入多份 AIG 或远程命令 `aig add` 可在同一浏览器页面保留多份独立的 AIG（上限 **64 张图、总计 32 Mi 个 UTF-16 码元，包含图与 Level 附件，服务器来源同样计入**）。
  - 通过全局栏的图选择器（`Active AIG graph`）或远程命令 `module open <gN>` 即时切换。
  - `Append pasted AIG…` 中的视图选择只作用于本次追加的图。选 `Search-first` 后，首次切到该图可直接搜索，打开 `Whole` 后才执行整图布局。已有图保持原来的显示方式。
  - 每张图各自独立保存其 **Level 附件、视图模式、Focused roots、选中对象与视口**。
  - 文件追加时会记住此次的 `Open AIG in Search-first` 选项。切换图时，每张图有独立的后退和前进记录。刷新恢复最后保存的画面，历史只在当前页面内保留。
  - 点击 `Graphs` 可核对每个 `gN` 编号、文件名、画法、路径、Level 与剩余容量。选择 `Remove → Confirm removal` 可关闭一张图，其他图的编号不变。保留最后一张图。
  - 当前有多张图、尚未保存，或向已有集合拖入多份设计时，先选择 `Append graphs` 追加、`Replace collection` 替换或 `Cancel` 取消。含 Verilog 网表的批次只能替换或取消。想保留当前集合时，请单独拖入 AIG 和配套的 Level。拖放按文件报告结果，部分失败时已成功打开的文件仍然有效。需要整批一起成功时用 `Add AIG file(s)…`。
- **取消导入**：导入或布局进行期间可点击 `File → AIG + Level → Cancel AIG import` 安全中止并保留原视图。
- **不支持的格式**　遇到 AIGER（包括 `.aig` 和 `.aag`）时，请先转换为支持的 DOT 或 BLIF。此类输入会被拒绝，已有 Timing 保持不变。

### 刷新前与恢复失败时

看到 `No AIG graphs are saved` 时请先别刷新。存储空间不足时，旧集合存档会清除，当前图仍在本页内存中。`Graphs` 中的 `Download AIG` 和 `Download Level` 仅对相应的本地输入提供，不含选区、镜头或历史。服务器文件请在服务器保留原件。释放空间后点击 `Retry save` 重试。

看到 `Unverified levels` 时，先在 `Graphs` 核对图号，按需下载可用的本地文件。点击 `Open without levels` 后，可用 `Keep levels` 取消，或用 `Discard levels and open in Search-first` 明确舍弃该图的附件。成功打开后可再导入正确的 Level。

在当前页面切图会复用已校验的服务器图模型。刷新后，原服务会逐一核验服务器文件的授权和身份。恢复中遇到布局失败，可重试、先以 `Search-first` 打开，或换另一张图。个别来源记录缺失时，可继续使用完好的图。请按缺失的编号重新导入相应原文件。

### 在布局前筛选大型 AIG（Search-first）

对于节点较多、预计全图 Graphviz 布局会超时的 AIG：

1. 在 `File → AIG + Level` 中勾选 **`Open AIG in Search-first`**（或在 `Paste AIG…` 的 View 下拉框选 `Search-first`），再打开或拖入文件。
2. 导入完成后立即建立搜索索引，此时 Graphviz 调用次数为零。
3. 通过顶部 `Search`（按原始 ID 或 BLIF 设计名）点选结果进入 **`Focused`**，或在 **`Show Path`** 中指定起终点并 `Apply`，Graphviz 仅布局筛选后的子图。
4. 清空 roots 或关闭最后一个路径筛选会回到索引视图；如需布局完整源图，清除 Show Path 后点击 `Whole`。

---

## 7.2 AIG `.level` 层级与裕量报告

完整规范见 [`docs/design/aig_level_format_spec.md`](../design/aig_level_format_spec.md)。可在 `Open design…`、拖放或服务器文件选择器中同时选中 AIG 与 `.level` 文件，也可在 AIG 打开后通过 `File → AIG + Level → Open levels…` / `Paste levels…`（远程命令 `level open` / `text open level`）补载或替换。

BLIF 还接受 CI 多列表格。首列 `ci` 填完整原始输入名，后续唯一的 `newCiLv` 列设初始层级。源名 `node_30` 在画布上缩短为 `30` 时，表中仍填 `node_30`。[配套示例](../../examples/aig_ci_inputs.csv)可与[示例 BLIF](../../examples/aig_ci_inputs.blif)一同导入。

在 `Inspector → Analysis → CI input data` 核对来源和解析后的初始层级。例如 `newCiLv` 原文为 `005` 时，初始层级为 `5`。超过 100 列时点 `Show original fields` 展开。可按字段名或原始值筛选，用 `Go to` 跳到原始列号。字段旁的 `Copy` 保留原文和空格。

### 两种输入形式

1. **两列主输入初始层级简写（无表头）**：每行填写“主输入名 非负整数”，例如 `a 3`。未列出的主输入默认从 `0` 起算；系统从各主输入 `at_level` 向下游传播所有 AND 与 PO 的 **拓扑层级（`Topology level`）**（每经过一个 AND 取两输入最大值 `+ 1`，反相边与 PO `+ 0`），并同步更新逻辑关键路径。
2. **带表头的 AT / RT / Slack 报告**：首行含 `point` 以及 `at_level`、`rt_level`、`slack_level` 中至少一项（可选 `kind` 列指定 `pi` / `po` / `and` / `constant`）。同时给出 AT 与 RT 且省略 Slack 时，自动推导 `slack_level = rt_level - at_level`。
   - **语义约定**：**仅主输入（PI）的 `at_level` 参与下游拓扑层级传播**；内部节点与输出上的 `at_level`、`rt_level`、`slack_level` 作为外部报告值原样保留并展示。

### 面板与视图联动

- `Navigator → Design`：展示 `Maximum output level`、`Level file` 与 `Reported points`。
- `Navigator → Objects`：展示并支持按 `Topology level` 排序。
- `Inspector → Analysis`：并列展示 `Topology level` 与 `Reported AT level`、`Reported RT level`、`Reported Slack level`（或 `Slack level (RT − AT)`）。
- `Standard` 视图按已占用拓扑层级的先后顺序分层排布（含带非零初始层级的独立支路）；`Logic View` 允许端口靠近相连逻辑。
- 再次加载新 Level 会校验通过后替换旧 Level；每张 AIG 的 Level 附件随图独立保存，在多图切换与刷新时复用已核验的来源。
- 在 `Navigator → Design` 点击 `Remove levels` 可卸下当前附件，恢复默认输入层级并重算关键路径。其他图的附件不变。

---

## 7.3 图元约定、对象浏览与 BLIF 名称映射

- **图元与极性**：信号自下向上流动——**正三角形**为主输入（PI），**倒三角形**为主输出（PO），**椭圆**为二输入 AND 节点；**虚线边**表示逻辑反相（含输出端反相），实线边表示正相传输。BLIF 的 PI/AND/PO 使用源名称生成标签：单字母前缀加尾部数字保留全名（`n42`、`x42`），其他前缀只显示尾部数字（`node_42` → `42`）；前导零保留，没有尾部数字则保留全名。完整源名称在 Source 查看，内部稳定 ID 独立于标签；ABC DOT 保持既有标签。
- **`Navigator` 面板**：
  - `Design`：规模统计、最大逻辑深度/最大输出拓扑层级、Level 信息与分析摘要。
  - `Objects` 默认列出输入和输出。可按类型、名称或来源 ID、关键路径和扇出筛选，也可按名称、深度、拓扑层级或扇出排序。筛选只改变列表内容，画布保留原范围。
  - 有 BLIF 名称映射时可打开 `Names`。使用独立注释行 `# <BLIF信号ID> <设计名称>` 定义映射，保留层次分隔符和方括号。画布与导出 SVG 显示原始信号名。顶部 `Search` 与 `Names` 可按设计名、原始 ID 或画布节点 ID 检索。同名或一对多映射在 `Names` 中逐条列出，冲突和未声明信号汇总在 `Log` 中。
  - 两个列表都可连续滚动。点 `Show selection` 找回选中对象或当前映射，核对行号后可用 `Go to` 再次定位。
  - 点击映射行后，Inspector 会标明该行的源信号、映射名、用途和极性。同一节点可有多个别名，点另一行即可切换核对。
  - 打开 `examples/aig_mapped_names.blif`，在 `Objects` 选 AND，搜索 `demo/neither`，点击 `n3 → n5`。Inspector 应显示 `Driver`、正相。此时用 `Add as end` 加入路径，再从报告定位回来，仍应看到同一条映射。另一个反相名称 `demo/either` 也指向 n5。
- **`Inspector` 三页签**：
  - 选中节点后，在 `Connections` 中选 `All` 会先列输入边，再列输出边。用 `Fanin` 或 `Fanout` 限定方向，再按端点名、ID 或输入槽筛选。点节点名选中相邻节点，点 `Slot` 选中对应的边。即使两条边的端点相同，也可按输入槽和极性区分。
  - `Analysis`：逻辑深度/拓扑层级、Reported AT/RT/Slack、扇出引用统计，以及当前对象的相关逻辑块/重收敛列表。
  - `Source` 列出原始来源 ID、归一化折叠的 BUF/NOT 别名链、极性、映射设计名与源文件行列位置。来源与设计名同时存在时，点 `Sources` 或 `Mapped names` 直达对应分区。两区可分别筛选、复制和回看。

选中有唯一原始定义的节点，点 Inspector 标题旁的复制按钮会得到完整定义名。填写 CI 表时请先确认选中的是 PI。边、常量和没有唯一原始定义的辅助节点复制内部 ID。脚本可在 `inspect copy` 的 JSON 对象中指定 `"field":"definition"`，没有定义时返回 `FIELD_NOT_FOUND`。要读取来源列表中的某一行，使用 `"field":"source","index":0` 等从零开始的索引。

画布在 Tab 顺序中只占一站。按 ↑ 沿信号向下游、↓ 向上游，经过边时用 ← / → 轮换槽位或分支。青绿色标出键盘焦点，紫色标出已选对象。按 Enter 或空格选中焦点对象，按 F 定位已选对象，按 Tab 离开画布。连续移动时镜头跟随焦点，停稳后保存。

BLIF 的输入和门按原始信号名的尾号大小分配内部编号。例如 `x2` 排在 `x10` 前，`n123` 排在 `x124` 前。同号的 `n12`、`x12`、`x012` 仍能分别定位。尾号决定顺序，软件另外分配内部 ID。仅调换声明顺序不会改变编号，重命名后请用原始信号名核对对象。

若连接两端都缩写为相同的数字，`Connections` 会显示完整来源、类型与节点 ID。查出处时，DOT 输出端口和输入它的边分别定位到声明与连线，BLIF 续行按信号所在的物理行列定位。结构公式使用完整定义名，纯数字信号加引号，内部编号与同名源信号分开标明。

脚本可用 `aig objects --compact` 或 `search find demo/neither --compact` 获取精简结果。按 `--page-number` 从第 1 页开始读取。要核对某个节点的全部来源，用 `inspect connections n5 --group sources --page-number 1`，将 `sources` 换成 `mappings` 查看映射。用 `search open` 激活命中项可保留相位，直接用 `selection set n5` 则采用节点默认映射。

---

## 7.4 视图模式与高亮叠加层

新导入的 AIG 默认使用 **`Logic View`**（刷新已有会话沿用原画法）。上下文栏 `View` 可切换：

- **`Standard`**：按逻辑深度（或加载 Level 后的已占用拓扑层级）严格分层。
- **`Logic View`**（原 ABC 视图）：允许输入与输出靠近各自相连的逻辑，输出不强制统一排在顶层。

切换视图会重新布局，但复用同一文档已有的结构分析结果。

| 控件 | 位置与用途 |
| --- | --- |
| `Highlight connections` | 上下文栏，默认 `All`。选 PI 时绿色向下游追踪；选 PO 时蓝色向上游追踪；选 AND 时上游蓝色、下游绿色各自计算级数；选边时标记两端点。可选 `Off`、`1 level`、`2 levels`… 或 `Custom…` 输入正整数实时预览（`Enter` / 失焦保存，`Esc` 或非法值恢复），范围外灰显。 |
| `Block labels` | `Settings → AIG overlays`；在已识别逻辑块正相根附近显示类型标签，保留原始 AND 节点。 |
| `Dim outside selected result` | `Settings → AIG overlays`；在 Analysis 中选中逻辑块或重收敛对时淡化外围逻辑。 |
| `Logical critical path` | `Settings → AIG overlays`，默认关闭；红色高亮最长逻辑深度/拓扑层级路径（整数级数，非物理 STA 延时）。 |
| `High fanout` / `≥` | `Settings → AIG overlays`，默认关闭；橙色外框标记扇出引用数达到阈值（默认 `≥ 2`）的节点。 |

上述高亮与标签开关均即时更新，**不触发重新布局**，且随独立 SVG 导出。选中结构分析结果时以结构高亮为主并暂停连接高亮；点击普通节点或 `Clear highlight` 即可恢复。

---

## 7.5 AIG Focused 局部逻辑

BLIF 与 ABC DOT 均支持从 PI、PO、AND 或常量抽取局部逻辑：

- 选中节点后点击 `Focused` 或 Inspector 的 `Replace roots`；在搜索结果或 Inspector 点击 `Add to Focused` 追加根（最多 **32 个 roots**），`Whole` 清除 Focused 裁剪。
- `Fanin` / `Fanout` 控制沿输入/输出扩展的步数（均设为 `0` 时仅保留 roots 及其直接连线）。
- 跨越当前范围的边界以带 `In` / `Out` 的半透明虚线框标出（虚线边表示反相，下游相同信号与极性会列出负载数）。单次抽取上限为 **512 个真实节点**，达上限时状态栏与 `Log` 提示截断。
- 搜索始终覆盖完整源图；直接激活标记为 `Outside Focused` 的搜索结果或 Inspector 连接会将其追加为 root 并定位。切换视图保留范围，支持视图历史撤销/重做、刷新恢复与导出当前子图 SVG。

### 与 Show Path 组合使用

全局搜索和 Path 的精确命中都优先显示原始信号名，其次是映射名和内部 ID。使用 [Show Path](06-show-path.md) 时，多个别名可以落在同一节点，面板会分别列出引用数和实际节点数。级数表通过全名、类型和内部 ID 区分同名行。

出现 `Path outside Focused roots` 时，路径存在，但当前根不在路径上。点 `Show full path` 可解除 Focused 限制并保留路径，后退可恢复原范围。出现 `No path` 时，请点 `Edit endpoints` 修改端点。没有可见图元时不能导出 SVG。路径计算期间切换画法、根或深度会取消未提交的查询，保留草稿供再次应用。

---

## 7.6 结构分析：重收敛、逻辑块识别与点相关查询

导入或切换范围后，打开 **`Navigator → Analysis`** 查看当前展示子图的后台分析结果：

### Reconvergence（重收敛）

- 列出 `Stem`（分叉点）到 `Merge`（汇合点）的结构重收敛；点击一行以蓝色 / 橙色高亮两条仅共享起点和终点的见证路径 A / B，详情显示端点、AND 深度与沿途节点（`edges` 为边数而非时间延迟）。
- 可按分叉点或汇合点的名称、ID 筛选结果。点某行后，在右侧选择 `Both paths`、`Path A` 或 `Path B`，再按节点 ID 或名称筛选。每步都标出所属路径和步号。
- `Path union` 计算完成后，可切到 `Union` 浏览并集节点。额外路径在画布上以青色显示。

### Blocks（逻辑块识别）

- 自动识别 **XOR2**、**XNOR2** 与二选一 **MUX2**，覆盖典型 AND/反相边及有界 cut 内等价变体。先按 `Root type` 限定类型，再按根节点 ID 或名称筛选。
- `Function at the positive root` 展示根节点出边取反前的函数。`Root output uses` 逐条列出接收端、输入槽、边极性与实际函数。例如 XNOR 根驱动正相边得到 XNOR，驱动反相边得到 XOR。`External uses of internal signals` 列出内部节点引出的支路。
- 当定义本身反相时，请先读根与源信号的等式。例如练习 1 的 `n13 = ¬y` 表示正相根与输出 `y` 极性相反。关联项会区分同根、内部成员和边界输入，避免把下游使用者当成同一个根。
- 两类用途同时存在时，可选 `All uses`、`Root` 或 `Internal`，再按接收端或输入槽筛选。
- `candidates` 为合法边界候选数，`distinct roots overall` 为不同根总数；同一根的正反相用途不重复计作两个物理块。

### 从节点查找相关结构（点相关查询）

选中节点或边后打开 **`Inspector → Analysis`**，在 `Related blocks` 和 `Related reconvergence` 中分别滚动或筛选。点击结果会切换左侧类别并高亮该项。若筛选或滚动后看不到当前结果，点 `Show current result` 找回。用 `Locate`、`Zoom to selection` 或 `F` 定位画布。查看完毕后，点 `Back to …` 返回原对象。

| 查询对象 | 当前关联范围 |
| --- | --- |
| 节点的逻辑块 | 节点为块内部 AND 成员或边界输入时关联（仅作块外负载不关联；查询 PO 时请先在 `Connections` 点击其驱动 AND） |
| 节点的重汇聚 | 按已保存的两条见证路径索引（含 Stem、Merge 与沿途节点；仅出现在其它路径并集中的节点可能漏关联） |
| 一条边 | 合并两端点的关联结果 |
| 节点附近 N 跳 | 结构列表尚不支持按跳数筛选；画布连接高亮请使用 `Highlight connections` |

### 分析状态、预算与重试

- Search-first 尚无可分析的可见逻辑。先打开 Whole、Focused 邻域或路径。`Waiting to analyze` 表示等待启动，`Analyzing…` 时可点 `Cancel`。`Analysis complete` 表示完成，`Partial results` 只报告预算内已证明的结果，可查看 `Reached` 原因。取消或失败后点 `Analyze again` 重试。
- 结构分析与路径详情单次超时 **15 秒**（与 Graphviz **20 秒**布局超时独立计时）。取消或失败后切换视图不会自动重启分析；路径并集失败时仍可查看两条见证路径，再次点击结果可重试并集。

---

## 7.7 格式与容量边界

- **BLIF 子集**：支持 `.model`、`.inputs`、`.outputs`、`.names`、`.end`、注释、`\` 续行及所有零/一/两输入组合函数的 ON/OFF cover（`-` 为无关项，XOR/XNOR 自动展开为 3 个 AND + 反相边）。拒绝一般多输入逻辑、`.gate` / `.subckt` / `.latch` / `.exdc`、无驱动信号、多驱动冲突或组合环路，并报告位置。
- **独立性与折叠**：独立重复的 AND 节点保留各自身份；纯 `BUF` / `NOT` 链折叠为带极性的来源别名（记录在 `Inspector → Source`）。
- **容量与超时上限**：单个 AIG 或 `.level` 文件上限 **16 MiB** 字符；AIG 对象总数上限 **100,000**；同页 AIG 集合上限 **64 图 / 32 MiB**；Graphviz 单次布局超时 **20 秒**（超时或格式错误原子保留原视图，不回退到网表布局器）。
- **离线运行**：Graphviz / Viz.js / WASM 随包分发，无需联网或本机安装 ABC / Graphviz。

---

## 7.8 动手练习与最小示例

### 练习 1：结构分析（[`examples/aig_structure_demo.blif`](../../examples/aig_structure_demo.blif)）

该示例包含 `x = a XOR b`、`q = a XNOR c`、`y = s ? x : q`：

1. `File → AIG + Level → Open AIG…` 打开 `examples/aig_structure_demo.blif`，切至 `Navigator → Analysis`，默认预算下显示 `Analysis complete`、`Reconvergence (6)` 与 `Blocks (3)`。
2. 点击一条重汇聚结果观察蓝色路径 A、橙色路径 B 与青色 `Path union`，点击 `Locate` 定位。
3. 切至 `Blocks`，用 `Root type` 依次筛选 XOR2、XNOR2、MUX2（各 1 个候选）；选中 MUX，对照正相根公式与 `Root output uses` 中 `y` 的反相虚线还原效果。
4. 选中输入 `a`，在 `Inspector → Analysis` 验证点相关跳转；切换 `Standard` / `Logic View` 并开关 `Block labels` 与 `Dim outside selected result`，最后 `File → Export SVG` 导出。

### 练习 2：BLIF 名称映射与 `.level` 报告

在 `File → Open design…` 中同时选中 [`examples/aig_mapped_names.blif`](../../examples/aig_mapped_names.blif) 与 [`examples/aig_mapped_names.level`](../../examples/aig_mapped_names.level)：

1. 顶部 `Search` 输入 `input_a` 定位 PI（画布显示原始端口名 `n0`）。
2. 在 `Navigator → Names` 输入 `n3`，点击 Canvas ID 并在 `Inspector → Source` 查看原始 ID、设计名、极性与注释行号。
3. 选中输出 `n3`，在 `Inspector → Analysis` 核对 `Topology level = 4`、`Reported AT level = 4`、`Reported RT level = 3`、`Reported Slack level = -1`；选中驱动 `n2` 的内部节点查看自动推导的 `Slack level (RT − AT) = 2`。

### 最小可运行 BLIF 示例

将以下内容保存为 `aig_demo.blif` 或直接粘贴至 `File → AIG + Level → Paste AIG…`：

```blif
.model aig_demo
.inputs a b
.outputs y yn
.names a b n
11 1
.names n y
1 1
.names n yn
0 1
.end
```

导入后可在 `Navigator → Objects` 切至 `AND` 查看内部与门（`AND depth = 1`、`Fanout references = 2`），选中 `yn` 观察 `Inverted` 虚线边，勾选 `Settings → AIG overlays → High fanout` 查看橙色高扇出外框。

---

> 下一章：[8. SSH 远程工作台、命令行启动器与 EDA/Tcl 集成](08-remote-workbench-and-eda.md)
