# AIG 使用体验与代码检视 · 42 项候选任务（91–132）

2026-12-20 · 基线 `ffe015e6` · 接续工作台第三轮的 55–90 号任务。本轮只交付候选任务与复现证据，尚未修改产品。编号方便逐项开工，优先级与编号独立。

**先做 91、92、93、95、104、105。** 这六项分别会让人填错输入、读反公式、认错根、换掉时序、交付空图，或误以为路径查询已取消。若日常主要靠命令操作，把 116–120 一起提前。大图先测 115、123、125，分开记录存储写入、对象筛选和端点检索。

| 每次想完成什么 | 建议任务 | 完成时看什么 |
| --- | --- | --- |
| 用一轮先解决小而明确的故障 | 91、93、102、108、130 | 剪贴板、关系说明、边界文案、空闲取消、粘贴原文 |
| 可信地读 BLIF | 92、94、96–98、121 | 一条信号的真实源名、反相、别名与用途可追到底 |
| 从搜索进入局部图，再交付 SVG | 99–101、103–105 | 同名目标、路径与可见范围、提交与导出一致 |
| 导入、切图和恢复 | 95、106–107、109–114、122 | 原图与附件不串，失败后可继续 |
| 跑 EDA 脚本 | 116–120 | 请求对象、实际画面与回执能相互核对 |
| 大图连续操作 | 115、123–129 | 同步耗时、存储字符数、Worker 次数、DOM 写入和 Tab 顺序 |
| 防止回归 | 131–132 | 一条命令复查，后续改动有明确归属 |

P1 优先处理误判、状态丢失、假成功和明显阻塞。P2 处理高频摩擦与性能。P3 为体验与维护建议。S 通常只动一个边界及回归，M 需要联调，L 涉及异步生命周期、存储或计算策略。这是相对工作量，无法据此精确估计剩余额度。**浏览器**与**命令**表示已经复现。**注入**说明需要人工制造延迟或失效。**建议**表示可选的产品决策。末节给出全部探针、环境与复查方法。

## 一　先让用户读对信号、相位和结构

### 91　复制“全名”后，CI 表把层级加给了另一个输入 · P1 / S / 浏览器

打开 [ci_metadata.blif](../../tests/fixtures/aig/ci_metadata.blif)，搜 `node_30`，点 Inspector 顶部 Copy。状态称已复制全名或来源 ID，剪贴板实际是 `30`。将它填入下表导入，得到成功提示。

```csv
ci,newCiLv
30,5
```

| CI 第一列 | `30` 对应 n1 | `node_30` 对应 n7 | 最大输出层级 |
| --- | ---: | ---: | ---: |
| 剪贴板的 `30` | 5 | 0 | 2 |
| 完整名 `node_30` | 0 | 5 | 6 |

[标题和复制](../../src/ui/aig_panels.js#L34)直接用短标签。[CI 规范](../design/aig_level_format_spec.md)要求完整的输入名。默认复制明确的定义名，排除别名和生成引用。边、常量与辅助节点说明所复制的内容。验收从真实剪贴板回填，覆盖纯数字、前导零及拒绝剪贴板权限。不要放宽 CI 匹配。

### 92　正相根公式把反相定义当作同相信号 · P1 / M / 浏览器

粘贴以下 BLIF，打开 Analysis → Blocks → XNOR2。Inspector 的正相根及输出用途都写成 `¬(c ⊕ p)`，但按文件原名读，`p = ¬(a ∧ b)`、`out = c ⊕ p`。当 a、b、c 都为 0 时，源文件给 1，照抄界面公式得 0。

```blif
.model pol
.inputs a b c
.outputs out
.names a b p
11 0
.names p c out
10 1
01 1
.end
```

[公式名称](../../src/ui/aig_structure_panels.js#L15)省略了定义相位。内部正相节点 n4 实际代表 `¬p`，[正相根分类](../../src/domains/aig/structure_query.js#L62)仍成立。建议显示 `n4 = ¬p` 和 `out = ¬(c ⊕ n4)`，或把相位完整换算到源名。逐一核对八组输入、反相输出、MUX 数据引脚和常量。保留原 AIG 拓扑、块分类及计数。

### 93　下游 MUX 被标成与上游 XOR 同根 · P1 / S / 浏览器

打开[结构示例](../../examples/aig_structure_demo.blif)，在 Blocks 选 `XOR2 · x`。右侧显示 `Related blocks (1) → Same root → MUX2 · y`。x 的根为 n9，y 的根为 n13，n9 是 MUX 的边界输入。q 也有同类关系。

[关联查询](../../src/domains/aig/structure_query.js#L42)查的是成员与边界的并集，[呈现](../../src/ui/aig_structure_panels.js#L223)写死 Same root。保留下游跳转，按同根、边界输入、内部成员区分。验收再加一个真正同根的多候选样例，核对页面和 `analysis related` 对应的关联结果。

### 94　从 Names 选正相映射，Inspector 却只展示反相映射 · P1 / M / 浏览器

在[名称示例](../../examples/aig_mapped_names.blif)的 Names 点 `n3 → n5` 那条 Driver，行上是 `demo/neither`。右侧只显示 `n2 / demo/either / Inverted`。再从全局搜索打开 `demo/either`，回 Names 仍标记 n3。选中 n3 后刷新，标记又移回 n2。

[行选择](../../src/ui/aig_workbench_shell.js#L49)、[标题](../../src/ui/aig_panels.js#L36)和[搜索激活](../../src/app/domain_view_commands.js#L84)掌握的信息不同。给选区附上本次命中的来源与用途，同时展示对应的规范节点。只在文档、映射和极性都可证明时恢复具体行，不能用另一条别名冒充。验收覆盖一节点多映射、同名 Driver/Output、搜索、逐行点击、切图及刷新。

### 95　拖入不支持的 AIGER，现有 Timing 被替换 · P1 / M / 浏览器＋JSONL

保留内置示例，拖入 [shared_cone_reference.aag](../../tests/fixtures/aig/shared_cone_reference.aag)，再试全局粘贴其文本。两次均按 Timing 成功导入 9 条记录。Log 里 `compare_demo` 的标注从 2/2 变成 0/2。改走 Open AIG 会报第 25 行的 DOT 字符错误。在已打开 AIG 时把文件改名为 .txt，又提示先打开网表。

在[通用识别](../../src/app/quickInput.js#L26)和[领域入口](../../src/domains/aig/aig_import.js#L11)明确识别不支持的格式，提示导出 ABC AIG DOT 或两输入 BLIF。保留原图、时序与粘贴内容。覆盖标准头、改后缀、原后缀、拖放、粘贴和服务器输入，保留合法名为 `aig` 的时序点。遵循[现有范围](../PLAN.md#L73)，本项不增加生产 AIGER 解析器。

## 二　追踪路径时，分清对象、端点与当前画布

96、97 共用以下最小样例。PI、AND 和 PO 都能合法显示为 `42`。

```blif
.model m
.inputs data42 ctrl42
.outputs out42
.names data42 ctrl42 out42
11 1
.end
```

### 96　两个 Focused 根连移除按钮都同名 · P2 / S / 浏览器

从全局搜索分别将 data42 和 ctrl42 加入 Focused。两枚标签都是 `42`，两个移除按钮的可访问名称都是 `Remove 42 from Focused roots`，根筛选输入 `ctrl42` 显示 No matching roots。[根列表](../../src/ui/aig_focused_controller.js#L61)只拼 ID 和 label。重名时显示完整源名和必要的类型，筛选支持源名与映射名。验收只删 ctrl42，撤销后恢复两根，另一根保持同一身份。

### 97　路径级数表的四行全叫 42 · P1 / M / 浏览器

只指定 out42 的 PO 为 End。两个 Auto starts 都显示 42，Object levels 四行也都是 42，筛 `ctrl42` 是 0/4。[端点与顶点标签](../../src/domains/aig/show_path.js#L8)到[报告过滤](../../src/ui/show_path_report_model.js#L55)之间缺少可区分身份。让报告、复制列表与 SVG 摘要带明确的来源、角色与规范 ID。验收能区分 out42 的 AND 和 PO，逐行 Locate 命中正确对象，级数保持 0、0、1、1。

### 98　两条重收敛记录完全一样，完整源名还查不到 · P2 / M / 浏览器

```blif
.model phases
.inputs alpha7 beta7
.outputs out9
.names alpha7 beta7 p
10 1
.names alpha7 beta7 q
01 1
.names p q root9
00 1
.names root9 out9
1 1
.end
```

Analysis → Reconvergence 出现两条 `7 → 9`，两行的 A、B 也都是 2 edges。筛 `alpha7` 得 No matches。[结果标题](../../src/ui/aig_structure_panels.js#L22)和[筛选文本](../../src/ui/aig_structure_panels.js#L58)应共用信号身份。验收 alpha7 命中一条，root9 命中两条重收敛及一个块。同步检查见证、并集、用途和相关列表，保留虚拟滚动。

### 99　Path 搜索命中了内部 JSON 的 true 和 false · P2 / S / 浏览器

在名称示例中，Path 输入 `false` 返回 14 行，`true` 返回 2 行。数据里没有这些信号名。[端点键](../../src/domains/aig/show_path.js#L16)含极性布尔值，[搜索器](../../src/search/path_endpoint_search.js#L14)直接搜整个键。由领域提供可搜索字段，保留原键用于保存、精确引用和迁移。验收该例两次为零，实际名为 true 的信号仍可查，按反相用途检索有明确文案。

### 100　同样输入 n1，两个搜索框第一条指向不同 PI · P1 / M / 浏览器

名称示例全局搜 `n1`，第一条是 `demo/input_b`，来源 n1、内部 n2。Path 第一条却是 `demo/input_a`，来源 n0、内部 n1。两项都能成立，仅看首条很容易跟错。[全局排序](../../src/domains/aig/aig_query.js#L71)和[路径扫描](../../src/search/path_endpoint_search.js#L3)的语义不同。显式标记匹配的是源 ID、映射名还是内部 ID，精确源名命中采用一致的优先级。验收键盘首选、鼠标、大小写与同名多解，已有命令的规范 ID 语义不变。

### 101　两个起点实际是同一个节点 · P2 / S / 浏览器，体验建议

Path 先用 `input_a` 选 PI，再用 `n0` 选带来源的 PI，End 选 neither 的 PO。报告显示 Starts (2)，两行都指向 n1，距离均为 1。当前按[独立端点键](../../src/domains/aig/show_path.js#L10)保留来源有价值。建议显示“2 个端点引用，1 个规范节点”，添加第二个等价引用时能看出关系。反相别名、分开的输入槽和不同用途仍须可查，不能按标签粗暴去重。

### 102　Whole 下的路径补充输入被解释成 Focused 裁剪 · P2 / S / 浏览器

Whole 下查 `demo/input_a → demo/neither`，终点选 PO。打开 Display boundaries，表头称边界来自 Focused，行里实际是 `In · demo/input_b · Show Path input boundary`。[领域投影](../../src/domains/aig/aig_view_query.js#L70)已知原因，[报告](../../src/ui/show_path_report.js#L139)只有统一解释。按路径外输入、深度、节点预算区分原因。验收单一原因和混合边界，说明、复制和导出一致。

### 103　报告查到 3 个点，关掉报告只剩白板 · P1 / M / 浏览器

名称示例中选 `n4` 标签的 AND（内部 n6）进入 Focused，再查上项的 PI 到 PO。报告为 Complete、3 nodes、2 wires，备注 Roots outside Show Path: n6。当前可见节点数为 0，关掉报告后没有画布提示。点 Whole 保留路径，出现 3 个真实点加 1 个边界。

[范围交集](../../src/domains/aig/aig_view_query.js#L27)是合理的。让[空态呈现](../../src/app/domain_workbench.js#L156)说明“路径存在，当前根没有覆盖”，提供显示路径全貌和改根的操作。验收区分无路径、尚未布局、交集为空和预算不足，撤销能找回原根，避免无意请求源图全量布局。

### 104　界面和脚本都能交付空 SVG · P1 / M / 浏览器＋命令

沿 103 从 File 导出，基线得到 6,187 个字符、零个 `data-aig-node` 的 SVG。另用 `aig open … --view search-first`，页面已禁用导出，`svg export` 却返回 committed，写出 5,688 字节且无节点的文件。

在[导出用例](../../src/app/domain_view_commands.js#L86)统一检查可导出的图元，File、报告和命令采用相同判定。空态给恢复提示，命令返回明确的不可用原因且不创建或覆盖文件。正例覆盖单个孤立点、非空 Focused、路径边界、反相与高亮。第三轮 69 的 Netlist 策略无法单独覆盖 AIG。

### 105　Path 显示 Cancelled，查询实际已经保存 · P1 / L / 浏览器，延迟注入

Search-first 打开名称示例，准备 102 的查询。仅挂起第一次 Graphviz 发送，点 Apply 后在等待期间切到 Standard，让后一次正常完成。页面显示 4 个图元，存档里 `showPath.enabled=true`，面板同时写 Cancelled 和 The applied query has a report，报告没自动打开，JSONL 是 `show-path.apply.cancelled`。

[样式切换](../../src/ui/aig_focused_controller.js#L139)继承待应用的查询，[视图替换](../../src/app/domain_workbench.js#L322)又创建新请求。明确由哪个操作负责最终提交。若复合操作成功，报告、历史和状态只确认一次。若被取消，已取消的查询不得被后继样式发布。覆盖连续换样式、Esc、重新 Apply、换图、Worker 失败与旧请求晚到。与第三轮 72 的清空草稿竞争分别验收。

## 三　切换、保存和找回多张图

### 106　追加文件时勾了 Search-first，首次切过去仍跑了全图 · P1 / M / 浏览器＋命令

勾选 Open AIG in Search-first，打开 A，Add AIG file(s) 加入 B。B 尚未激活时刷新，再切 B。A 仍是索引，B 却绘制 8 点，Graphviz 从 0 次变为 1 次。清单中 B 的 focus 未赋值。命令先 `aig import-mode search-first`、`aig add`，再改 normal 后首次打开也进入 Whole。

[文件追加](../../src/app/aig_source_actions.js#L39)没有像显式粘贴那样保存初始模式，[首次打开](../../src/app/domain_workbench.js#L251)再看全局开关。让每个条目在提交时记录意图。验收正反两种偏好、刷新、通用多选、显式追加、粘贴和命令，未激活的图不预先布局，Search-first 首次打开新增 Graphviz 调用为 0。

### 107　切回 A 的 Focused 仍在，“后退”却消失了 · P2 / M / 浏览器，体验建议

A 从 Whole 进入 Focused，Back 可用。切 B 再切 A，根、选区正确，Back 变为禁用。[每次跨文档都重置历史](../../src/app/domain_workbench.js#L190)。建议在同页每张图保留有界的轻量历史，暂不要求刷新恢复整条时间线。验收 A/B 各有独立 roots、Path、深度和视口，切换与失败不移动游标，同名文件不串，替换集合时释放历史。

### 108　空闲时命令说没有取消，页面却显示已取消 · P3 / S / 命令

正常打开后执行 `aig cancel-import`，回执 `cancelled:false`，状态栏却提示 `Import cancelled`。[取消入口](../../src/app/domain_workbench.js#L397)无条件改文案。空闲时保留上一条结果，或明确当前没有任务。验收空闲、导入中、布局中和连续取消，确认作用于当前请求且不制造 error。

### 109　补载 Level 后，很难临时回到零初始层级 · P2 / M / 建议

在[配套样例](../../examples/aig_mapped_names.level)上比较有无输入层级的关键路径。[现有菜单](../../index.html#L31)支持加载和替换，缺少直接移除当前附件的操作。重新 Open 主图会重建集合。建议在 Design 的附件条目提供移除，只影响活动图。验收原始深度、关键路径、CI 字段、报告和 Standard 排布同步恢复，节点、其他图、选区和查询保持。取消、失败保留有效附件。

### 110　第一次打开时给一条能走通的 AIG 练习 · P3 / S / 建议

目前[帮助](../../index.html#L277)主要讲模块、Compare 和网表快捷键。[教程](../guide/07-aig-workspace.md)已有可用例子。建议在 AIG 菜单或帮助中直接打开一个离线结构示例，标明自下而上、虚线反相、F 定位、按 AND 计级，给出“选 x → 看用途 → 定位 y”的练习。验收全程离线、键盘可达，活动集合中明确指示示例去向，不静默替换用户图。发布资源变化时核对自包含包。

### 111　多轮 ECO 文件都叫 top.blif，缺少辨认与单图释放入口 · P2 / M / 浏览器＋建议

当前[选择器](../../src/app/domain_workbench.js#L42)已有文件名、gN 和 title。两份同名文件仍需记住编号。实测 1,024 px 窗口内选择器约 163 px，独立文件名徽标已隐藏。更长的同前缀文件也难辨认。达到 64 张后无法只腾出一个位置。

建议在现有选择器旁提供图清单，给出图 ID、可辨认的文件名尾部、Level、初始或当前模式与已用容量，支持移除一张图。沿用[已确认的 Open 和 Add 行为](../plans/remote_workbench_commands.md#L342)。验收同名两图、移除非活动图、移除当前图、取消移除和刷新，ID 不复用，不误删其他附件。若先做小步，只交付可辨认的列表。

### 112　恢复时一次布局失败，整组图都暂时进不去 · P1 / M / 浏览器，故障注入

保存 A、B，B 活动。在刷新启动时仅让第一条 Graphviz 请求失败。落到内置网表示例，图选择器为空。两个源记录和清单仍在，解除故障再刷新能恢复 B。[初始化](../../src/app/aig_source_actions.js#L59)只尝试恢复活动图再交给 fallback。

建议保留可见的恢复入口，允许重试 B、用 Search-first 打开 B 或先选 A。避免静默更换用户指定样式或反复自动重试。验收故障持续、恢复成功、取消和用户主动打开新图，原有存档不被示例覆盖，失败日志指向 B。

### 113　一张非活动图记录缺失，完好的活动图也无法恢复 · P2 / M / 浏览器，故障注入

同样保存 A/B，在应用读取前只移除非活动 A 对应的 `ngb.aig-source.gN`。B 源完整，当前仍进入示例，Log 是 `aig.workspace.load.failed`。[集合解码](../../src/persistence/aig_collection_storage.js#L75)一项不匹配就整体抛错。建议清单本身可信时逐项校验，明确列出不可用项，提供恢复完好图的操作。重复 ID、非法版本、错指纹不得带入选区，损坏内容不能自动套到同名图。

### 114　可打开却无法在刷新后恢复，用户需要提前知道 · P1 / M / 浏览器

在名称示例前加一行 `#` 加 6 Mi 个 ASCII 字符，仍在导入上限内。该浏览器能显示 8 点，状态为 Loaded，存储中已没有 AIG 存档，刷新进入内置示例。[现有配额回归](../../tests/e2e/aig-storage-e2e.mjs#L40)已验证警告去重和旧档清理，但日常无需打开 Log 的用户很难知道风险。

建议用持续可见的“仅本页可用，刷新无法恢复”提示覆盖单图、多图和 Level，说明受影响范围。内存浏览仍可用，成功保存较小集合后解除。验收原生配额失败、被拒绝存储、连续选择、恢复成功与刷新。不要把本机观察到的配额写成固定产品上限。

### 115　看五次视图状态，重复提交约 1,573 万个字符 · P1 / M / 浏览器计数

在同一 8 点 BLIF 前加 3 Mi 个字符的注释。导入后重置计数，通过键盘依次选 n0、n1、n0，点 Fit 和 Objects。记录 `Storage.setItem` 接收的 `ngb.*` 字符串长度，均为五次调用。

| 状态 | 五次合计字符数 | 含整份源码的提交次数 |
| --- | ---: | ---: |
| 小图，无 Level | 5,731 | 5 |
| 大注释，无 Level | 15,734,371 | 5 |
| 同一大注释，挂一条 Level | 3,955 | 0 |
| 6 Mi 字符注释，配额已失败 | 31,463,011 | 5 次尝试，未保存 |

[单图分支](../../src/persistence/aig_collection_storage.js#L33)调用[完整编码](../../src/persistence/domain_workspace_storage.js#L7)。有 Level 或多图已经拆分来源与视图。建议复用拆分方案，保留旧 v1/v2 存档读取和身份迁移。验收连续选择、筛选、Path 和缩放的源码写入增量为 0，立即刷新仍恢复最新状态。配额失败后相同来源不在每次点击重复序列化，提供可控的重试。以上是调用参数长度，不能当作物理磁盘字节数。

## 四　让脚本知道操作到底有没有完成

以下使用 Node 工作台宿主、配对的独立 Chrome 页面及真实 `cmd` 回执。默认打开名称示例。涉及表达式的命令片段表示传给工作台的参数，JSON 作为一个参数传入。

### 116　显式指定 sourceId 和 mappedName，仍混查两个命名空间 · P1 / M / 命令

`selection set {"sourceId":"demo/input_a"}` 和 `selection set {"mappedName":"n0"}` 都成功选 n1。把示例里的 `# n0 demo/input_a` 改成 `# n0 n1`，再分别用 sourceId 和 mappedName 查 n1，两个请求都报 AMBIGUOUS_OBJECT，候选都为 n1、n2。

[解析](../../src/app/remote_aig_navigation.js#L11)把引用压成字符串，再从[前 100 项模糊命中](../../src/app/domain_workbench.js#L416)反查。建议以来源、映射、内部 ID 各自的精确索引解析显式引用，保留旧字符串语义。验收改造样例分别命中 n2、n1，同一命名空间多解仍报歧义，大量同尾号也不能因截断漏掉精确项。

### 117　刚打开文件就被自己返回的修订号判过期 · P1 / S / 命令

`aig open` 回执中 `sourceRevision=1`。同页立即 `selection set {"localId":"n1","sourceRevision":1}` 得 STALE_REFERENCE，去掉修订号则成功。[导航快照](../../src/app/domain_workbench.js#L413)缺这个字段，[作用域校验](../../src/app/remote_object_queries.js#L20)会比较它。补齐读写双方的修订信息，保留严格校验。验收携带有效图、文档与修订的引用成功，替换 Level 后旧引用及跨图同 ID 仍拒绝。

### 118　inspect follow 返回 committed，选区还是上一个点 · P1 / S / 命令

```text
path add start n1
path add end po0
path apply
selection set n1
inspect follow po1
selection get
```

po1 在路径外。follow 返回 committed 和 n1，最后查询也为 n1。[路径外保护](../../src/ui/aig_focused_controller.js#L122)阻止了定位，[命令](../../src/app/remote_aig_navigation.js#L86)仍把旧选区当作结果。验收路径外明确失败，原选区和视口保持。可见节点、边和有效槽位都精确返回目标。

### 119　预先选中路径外对象后，Zoom 与 Search open 也会误报成功 · P1 / M / 命令

沿 118 的路径，执行 `selection set po1` 仅查看源对象，再执行 `selection zoom`、`search find demo/parity`、`search open po1`。均返回 committed，po1 仍在当前路径外。[Zoom](../../src/app/remote_aig_navigation.js#L36)没等待[异步展开](../../src/app/domain_workbench.js#L116)，搜索只比较了选区 ID。

明确区分“允许查看源对象”和“已在画布定位”。等待展开提交，校验可见性和原图身份。验收 Search-first 延迟定位、Focused 追加根、路径外拒绝、同 ID 预选、取消和跨图抢占。

### 120　Focused 布局抛异常，命令却成功返回 Whole · P1 / M / 命令，故障注入

选 n1，令下一次 Graphviz 发送抛错，运行 `view focused`。页面报错，回执却为 `committed, mode=whole, roots=[]`。[替换视图](../../src/app/domain_workbench.js#L349)仅对部分请求转抛异常，[导航命令](../../src/app/remote_aig_navigation.js#L51)继续读取旧状态。保留旧画面是正确行为，回执要反映本次失败。验收 view、focus、history 各自覆盖成功、失败和取消，旧历史不动，原异常只记录一次。

### 121　脚本复制来源时，默认给出了反相别名 · P2 / S / 命令，接口建议

在 91 的夹具中选择 node_30，`inspect copy` 指定 `field=source` 不给 index，返回 `alias30`。`field=name` 得 `mapped_ci`，`field=id` 得 n7。[现有实现](../../src/app/remote_aig_navigation.js#L93)的 source 默认取第 0 引用，按索引读取本身可用。建议增加明确的定义名字段或在 inspect show 返回可直接复制的定义引用，兼容旧的逐项读取。验收 PI 返回 node_30，可直接回填 CI，辅助节点和边没有可用定义时明确说明。

## 五　让大图操作少做重复工作

### 122　明知超出图数上限，仍先读取了全部文件 · P2 / S / 浏览器计数

已有 1 张图，Add AIG file(s) 再选 64 张小图。记录 File.text，64 份都已读取，随后才报超限。[文件入口](../../src/app/aig_source_actions.js#L39)使用 Promise.all，[集合限制](../../src/app/aig_collection.js#L50)在其后。复用同一容量策略先按剩余张数预检，再有界读取与累计真实字符数。验收 1+64 读取 0 份，1+63 可成功，读到中途取消后不发起下一批。保留显式 Add 整批原子提交和通用导入逐项提交的差异。

### 123　Objects 只挂了 17 个按钮，输入一次仍可能占用主线程 84 ms · P1 / L / 浏览器采样

用下表样例，输入 `data` 命中全部 PI。3 万输入时，Objects 在同一 input 事件里扫描、构建命中描述、过滤、排序并建位置索引。[对象列表](../../src/ui/aig_panels.js#L111)取了全部命中，[搜索窗口](../../src/domains/aig/aig_query.js#L63)的按需读取优势没有延续下来。即使挂 Level 把存储量降下来，广泛命中仍然昂贵。

优先复用排序结果和稳定位置，延迟构造行详情。命中别名改变排序时保留原语义。必要时可取消分片。验收不依赖固定机器时限，至少统计扫描、排序、结果物化数量及同步耗时，覆盖逐字输入、退格、空结果、IME、Go to、滚动和切图。筛选不启动 Graphviz。

### 124　Names 每次从头拼接全部映射，找回选区还要遍历 · P2 / M / 浏览器采样＋源码

[Names](../../src/ui/aig_panels.js#L185)为每行重新拼接源 ID、映射、节点 ID 并转小写，未指定精确映射时还通过 findIndex 找首行。3 万输入的宽匹配中位数 43.7 ms，原文拆存的对照约 23.9 ms。建议复用归一化搜索字段及节点到映射行索引，按文档释放。验收多词、大小写、同节点多映射、冲突、未声明对象和 Show selection。记录额外内存，避免重复持有多份完整字符串。

| PI 数量 | Objects 搜 data | Names 搜 data | Path 首次搜 data_00001 | 顶部 Search 首次搜同词 |
| ---: | ---: | ---: | ---: | ---: |
| 1,000 | 17.3 ms | 12.2 ms | 19.8 ms | 13.1 ms |
| 10,000 | 34.0 ms | 22.7 ms | 73.3 ms | 7.1 ms |
| 30,000 | 84.1 ms | 43.7 ms | 134.4 ms | 10.9 ms |

采样使用 Search-first，每个 PI 为 `data_00000` 等，并带一条 `top/path/data[0]` 形式的映射。前两个 PI 驱动一个 AND 接 PO。耗时取浏览器派发 input 事件至同步返回，包含界面同步工作，不含后续帧。前两列预热一轮，取五轮中位数。后两列是首个样本，两种搜索提供的信息不同。3 万输入的 Objects 切换四种查询共 24 次，无 Level 提交 32,874,258 字符，带一条 Level 提交 19,386 字符。带 Level 时 Objects 搜 data 的中位数仍达 108.4 ms。时序会随共享机器负载波动，用工作量计数和重复测量验收。

### 125　Search-first 首次在 Path 查一个点，同步处理约 134 ms · P1 / L / 浏览器采样

上表 3 万输入时 Path 首次 134.4 ms，后六次约 42–54 ms，没检测到新 Worker 请求。[AIG 路径上下文](../../src/app/show_path_context.js#L96)提供本地索引，[端点查询](../../src/ui/show_path_search.js#L104)走同步扫描。把身份稳定的端点检索交给可取消的读取器，复用已有 Worker 或按预算分片。先做 99–100 明确匹配语义。验收首批、续取、无命中、快速换词、切图和取消，返回的端点仍可保存及恢复。不要为每次按键复制整张图。

### 126　两张图来回看，三次切换触发三次解析和三次布局 · P2 / L / 浏览器计数

两张同源但文件名不同的小图，加入完成后把计数归零，依次 B、A、B。每次都有 parse 和 Graphviz 请求。新建[文档](../../src/application/domain_workspace.js#L32)会换 ID，[几何缓存](../../src/domains/aig/aig_feature.js#L53)以该 ID 开头。缓存本来就有隔离作用，不能直接删掉文档键。

建议先做已激活条目的有界几何复用，按图、来源修订、范围、样式与完整投影验证，保留既有缓存总预算。解析缓存单独按收益评估。验收 B 第二次打开可命中，换内容同名文件、Level 变化和淘汰后均正确，旧任务不能提交到新活动图。

### 127　只改 CI 备注，两种画法都重新布局 · P2 / M / 浏览器计数

对 91 的图导入带 `ci,newCiLv,note` 表头的 CSV，让 node_30 的层级始终为 5，仅从 note1 改为 note2。Logic View 新发 1 次 Graphviz，Standard 下再次只改备注也新发 1 次。两次最大输出层级均为 6。[Level 更新](../../src/domains/aig/parse_request.js#L10)与[几何复用](../../src/domains/aig/aig_feature.js#L53)可分开处理。

复用 126 的相等性判断。先证明完整 DOT、标签、布局策略与范围等价，再复用几何，仍提交新修订及新字段。验收两种样式新增布局 0 次，改 newCiLv 导致 Standard 分层变化时重新布局，失败不覆盖旧附件。

### 128　扇出门槛从 3 调到 4，4,329 次属性写入都没改变值 · P2 / M / 浏览器计数

构造 2 个 PI 同时驱动 240 个独立 AND，各接 1 个 PO，共 482 点、720 边。开启 High fanout 后阈值 3 → 4，没有节点跨过阈值。MutationObserver 记录画布子树 4,329 条属性修改，旧值全部等于最终值。关闭高扇出再改门槛也存在相同现象，Graphviz 增量为 0。

[策略刷新](../../src/app/domain_workbench.js#L145)触发[全图样式写入](../../src/ui/aig_workbench_shell.js#L129)。先避免无变化写入，再按跨过阈值的节点更新。验收 3 → 4 没有无效图形属性写入，240 → 241 两个 PI 正确变化，关键边、反相虚线、选区、分析覆盖及导出保持一致。

### 129　482 个点的图有 1,202 个可 Tab 聚焦的图元 · P2 / M / 浏览器计数，体验建议

128 的样例中全部节点和边均为 `tabindex=0`。[场景生成](../../src/domains/aig/aig_scene.js#L22)把每个图元放入 Tab 顺序。小图也先遍历边再到节点，相同短标签的可访问名称会重复。

建议画布保留一个活动焦点，提供按拓扑走到上游、下游、槽位的键盘操作和直接离开画布的路径。保留搜索、Enter、空格、F 和鼠标命中能力。验收 Tab 到面板的步数不随图规模增长，反相与重名对象有完整可访问名称，布局切换后焦点不丢。

## 六　让真实使用路径进回归

### 130　保留粘贴尾换行，旧浏览器断言仍假定会被裁掉 · P2 / S / 现有用例失败

直接运行 `node tests/e2e/aig-quick-input-e2e.mjs`，在[第 34 行](../../tests/e2e/aig-quick-input-e2e.mjs#L34)失败。实际保存的是 `}↵`，期望为 `}`。输入夹具本身是 LF。[提交入口](../../src/ui/quick_input_controller.js#L364)用 trim 判断是否为空，提交保留输入。远端临时副本仅把三处 `dot.trim()` 期望换成 `dot` 后，后续错误保留、拖放和竞态全部通过。原用例仍为失败。

建议以文本框实际提交内容为准，明确 LF、CRLF、前导空白、末尾换行与行列位置的约定。不要在断言两边随手 trim。与 115 联调后仍通过公共解码结果验证真实保存内容，避免绑定某一个存储键。

### 131　一次运行 AIG 日常场景并列出每个失败 · P2 / M / 测试覆盖建议

[现有 AIG 浏览器命令](../../package.json#L41)连续执行三个脚本，[UX 清单](../../tools/run_ux_tests.mjs#L8)也未集中覆盖本轮 17 个专项。建议复用现有超时、独立日志和清理逻辑，显式登记脚本路径，支持 `-` 与 `_` 两套旧命名。保留旧命令兼容性。

验收可按组执行导入、路径、分析、多图和导出。故意让一个用例失败，后续仍运行，总退出码非零，可查场景和原始错误。130 的失败不会被其他 16 项遮住。大图计时和平台发布验收继续单列。

### 132　让页面和命令共享一次“是否真的定位成功”的判定 · P3 / M / 结构建议

[领域装配](../../src/app/domain_workbench.js#L92)、[Focused 控制器](../../src/ui/aig_focused_controller.js#L120)与[命令适配](../../src/app/remote_aig_navigation.js#L27)分别用返回值、选中 ID 或现状猜测完成结果。随 105、118–120 抽出一个完整的导航用例，明确记录目标、所属图、是否需要展开、已提交视图和实际可见性。应用层管理请求与完成状态，AIG 领域提供判断，UI 和命令各自呈现。若前述修复已完成抽取，本项合并验收。

用无 DOM 的顺序测试验证同步命中、异步展开、被取代、失败与取消，再用配对页核对真实回执。保持 main.js 的装配职责与依赖方向，不为重排目录改动无关模块。

## 可直接复制的开工指令

**短轮。** 先做有真实反例且改动集中的项目。

> 按 docs/reports/aig_usability_review_2026_12_20.md 完成 91、93、102、108、130。先用样例复现并补回归，再改拥有行为的边界。逐项给出前后对照、失败路径和剩余风险。保护当前其他工作，按仓库规则在远端验证，不扩展产品范围。

**连续多轮。** 从最易造成错误结论的用例开始，按每批完成情况继续。编号是任务范围，并行时避开同一文件的共同写入。

> 执行 docs/reports/aig_usability_review_2026_12_20.md 的 AIG 优化。先排除当前工作树已解决项，再按下面的批次连续推进。每批先复现、补测试、修复、验证，记录编号、结果、日志位置和下一项。单项遇阻先继续独立项。小批完成后继续下一批。为恢复工作保留简短进度，不用为凑数量重复重构。

| 批次 | 编号 | 本批建议起点 |
| --- | --- | --- |
| A　读图结论 | 91–95、121 | `npm run test:aig`，CI、结构、名称、拖放浏览器用例 |
| B　路径可读性 | 96–104 | `aig_focused_e2e`、`aig_search_first_e2e`、`blif_names_e2e`，核对下载文件 |
| C　提交与回执 | 105、108、116–120、132 | `aig_views_e2e`、[远程导航验收](../../tests/e2e/remote_navigation_acceptance.mjs#L302)，用配对页注入故障 |
| D　存储与恢复 | 106–107、112–115、122、130 | `aig-storage-e2e`、`aig-import-batch-e2e`、`aig-quick-input-e2e` |
| E　大图 | 123–128 | 先建立工作量计数，复测 `npm run benchmark:aig-browser` 和受影响的专项基准 |
| F　体验和维护 | 109–111、129、131 | 浏览器验证示例、键盘、离线与整组执行，确认可选产品范围 |

各批遵守 [AGENTS](../../AGENTS.md)、[排障路由](../DEBUGGING.md)和[日志契约](../SKILLS_AND_RULES.md#L77)。正常代码改动运行 `npm run test:brief` 或 `npm test`，需要时追加架构、确定性、fixtures、benchmark、完整 mapped 47＋282 和 Windows 离线包验收。失败在拥有操作的边界记录一次，核对 Log 详情与 JSONL 的 operation、code、图和请求归属、原异常与恢复结果。取消、被取代和正常空结果不报错。不要让旧请求覆盖新图。延续 Graphviz 的现有预算及[研究冻结](../plans/aig_fast_layout_freeze.md)，不自动恢复自研布局、引入折叠或提高超时。[AIG Compare 与 Netlist → AIG](../plans/aig_followup_roadmap.md)已有独立路线，未混入这 42 项。

## 复查证据

远端为 `mfs-remote:/home/wzh/my_code/netlistGraphBuilder/aig_usage_ffe015e6_TgdSXYoo`，Linux，Node 24.16.0，Chrome 146.0.7680.164，无头、独立浏览器上下文。初始副本的 src、tests/e2e、tests/unit、index.html、styles.css 和 package.json 与 `ffe015e6` 对照，排除 CRLF/LF 差异后内容一致。检视期间工作区另有并行开发，`current/` 是 01:43 的第二次取样。已复测 AIGER、路径空图、视图竞争、导航命令和粘贴尾换行，现象仍在。后续改动需以实际工作树复查。

| 基线检查 | 结果 | 日志 |
| --- | --- | --- |
| `npm run test:aig` | 435 通过，0 失败 | `unit_aig.log` |
| `npm run test:brief` | 4,870 项，4,869 通过，1 跳过，0 失败 | `baseline_unit.log` |
| `npm run test:architecture` | 690 模块，2,063 条边，缺失、越层、循环均 0 | `baseline_arch.log` |
| 逐个执行现有浏览器脚本 | 17 个，16 通过，130 的原用例失败 | `checks.log` 及各脚本同名 .log |
| 第二次取样的粘贴对照 | 原用例失败，临时修改预期的副本通过 | `current/quick.log`、`current/preserve.log` |

复查探针可在该目录按[浏览器环境说明](../DEBUGGING.md#L33)设置 `NGB_PLAYWRIGHT_MODULE` 与 `NGB_CHROME`，执行 `node 名称.mjs`。通用观测辅助文件为 `harness.mjs`。脚本输出是基线观察，退出码 0 仅说明采样完成。命令探针启动独立 Node 宿主，未在生产 EDA、原生宿主或 Windows GPU 上验证。合成样例用于隔离问题，不能推断用户实际设计的帧率。

| 证据文件名，省略 .mjs 和 .log | 主要编号与用途 |
| --- | --- |
| `copy_ci`、`polarity`、`analysis`、`aliases` | 91–94、96–98、127。剪贴板回填、相位、结构关系和映射行 |
| `formats`、`pathcase`、`workflow`、`race` | 95、99–105。含实际日志、下载文件、重复引用和延迟发送 |
| `collection`、`flow`、`cancel`、`restore`、`storage` | 106–108、111–115、122、126。恢复部分有故障注入，配额为实际浏览器限制 |
| `commands`、`report_commands` | 104、106、116–121。命令返回、工作台状态与文件交叉核对 |
| `scaling`、`scaling_level`、`pathperf`、`fan` | 123–125、128–129。使用次数、同步耗时和图元属性观测 |

材料仅记录问题与建议。既有自动化通过的项目只能说明其原有断言成立。后续修复应把这里的反例加入可持续执行的回归。
