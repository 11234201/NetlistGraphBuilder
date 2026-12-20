# AIG 第二轮检视 · 45 项候选任务（133–177）

2026-12-20 · 复查提交 `e73e357d`，已包含 [91–132 的实现](aig_usability_execution_2026_12_20.md) 和工作台 55–90。本文保留实施前的复现与验收条件。修复结果、复测数据和兼容性约定见 [133–177 实施与验证](aig_usability_followup_execution_2026_12_20.md)。相同症状只在出现新的触发路径、错误归属或独立性能瓶颈时继续列项。

**建议先复查 13 项 P1，另有 29 项 P2、3 项 P3。** 最直观的复现是从 Objects 选中 `demo/neither` 的正相 Driver，将它加为路径终点，再从报告定位回去。三个动作都能落在正确的 n5 上，Inspector 和报告却可以悄悄换成反相的 `demo/either`。只断言节点 ID 的用例发现不了这类问题。

| 使用场景 | 优先编号 | 为什么要先做 |
| --- | --- | --- |
| 导入和切图 | 133、156、157 | AIGER 可覆盖已有时序。提交异常后旧图看得见，Fit 和切图却不能用了 |
| 读逻辑与看层级 | 140–143 | 公式会出现 `n4 = ¬n4`，块重复计数，Standard 把不同深度的根放在同一排 |
| 搜索、选中与查路径 | 144–148 | 同一节点上的正反相可能被换掉，按报告 ID 甚至能跳到另一个 PI |
| 脚本批量出数 | 172、173 | CLI 退出码为 0，管道收到的 JSON 仍可能缺尾 |
| Search-first 与大图 | 139、164–168 | 分清导入、查词、应用、快照、分析和绘制各自的成本 |

P1 表示可能误读结果、丢失当前工作能力或明显阻塞。P2 是稳定可见的摩擦、扩展性或恢复问题，P3 是便利性和维护成本。S/M/L 为相对工作量。**注入**依赖人为损坏数据或制造异常，**建议**包含产品或接口决策，**采样**给出测试条件，不能直接外推生产速度。各项末尾的短文件名对应文末的复查目录。

## A　输入、来源与规范化

### 133　改成时序后缀或走专用 Timing 入口，AIGER 仍会覆盖标注 · P1 / M / 浏览器

在默认网表拖入 [AAG 夹具](../../tests/fixtures/aig/shared_cone_reference.aag)，原名和 `.txt` 都正确拒绝。改成 `.log`、`.rpt`、`.sta`、`.timing`，四次均导入 9 条，日志有 `timing.parsed`。Open timing 选同文 `timing.txt` 和 Paste timing 也得到 9 条。

[快速入口](../../src/ui/quick_input_controller.js#L132)可先用空文本按后缀定类，[显式种类](../../src/app/quickInput.js#L28)又先于内容判断。读到正文后、提交 Timing 前复用 [AIGER 判定](../../src/contracts/aig_import_limits.js)。上述六条路径都要保留原 Timing，合法同名时序点 `aig` 仍能加载。核对一次拒绝日志和 JSONL。`persist_inputs`、`persist_manual`。

### 134　Open design 把必超限的 BLIF 整份送进 Worker · P2 / M / 浏览器

给示例加长注释至 51,380,594 字节。Open AIG 全文读取和解析请求均为 0，Open design 却发送了 51,380,594 个字符才报 16 Mi 限制。[通用读取](../../src/ui/quick_input_controller.js#L221)对已知 AIG 文件复用[有界读取](../../src/app/aig_level_input.js#L8)，未知类型先看头部。覆盖多字节、BOM、边界值、中途取消和批次后续文件，不把字节上限直接当字符上限。`persist_batch_compare`。

### 135　DOT 输出边的 Source 指向端口声明 · P2 / S / 模型

依次写 `digraph {`、`p [shape=triangle];`、`o [shape=invtriangle];`、`o -> p [dir=back,style=dotted];` 和 `}`，每项一行。选 `po0:0` 的 Source 指向第 3 行，反相线在第 4 行。[输出适配](../../src/domains/aig/aig_semantics.js#L37)覆盖了扇入位置，[规范化](../../src/domains/aig/aig_normalize.js#L84)让点线共用位置。节点应留在第 3 行，边指第 4 行。核对实线、虚线和命令读取。`sem_positions`。

### 136　BLIF 续行后找不到具体输入的位置 · P2 / M / 模型

第 2 行 `.inputs a \`，第 3 行四个空格后接 `b`，b 在 Inspector 指向 2:1。[拼行](../../src/domains/aig/blif_parser.js#L26)后所有[端口](../../src/domains/aig/aig_semantics.js#L68)沿用指令起点。为 token 保留物理行列，声明位置继续供整条指令诊断使用。b 应定位到 3:5，核对 CRLF、注释、重复声明和多段续行。`sem_positions`。

### 137　第一次批量 Add，两份文件跑三次解析 · P2 / M / 浏览器计数

默认页 Add AIG file(s) 选 first 和 second。依次收到 first 校验、second 校验、first 全解析。[集合](../../src/app/aig_collection.js#L94)先逐项验证，[校验结果](../../src/domains/aig/parse_request.js#L15)仅保留格式。空集合可为首图准备可采纳的候选，其余只校验。验收两份文件各解析一次，第二份失败时整批不提交，取消释放首图候选，已有图追加无需常驻全部模型。`persist_batch_compare`。

### 138　两节点文件也能保留 15 万个 cover 行对象 · P2 / M / 采样

单输入缓冲 `.names a y` 后重复 `1 1` 共 150,000 次。600,049 个字符，模型 2 点，解析请求仍保留 150,000 行，本次约 1,095 ms。[解析器](../../src/domains/aig/blif_parser.js#L13)先拆整文再存每行。先减少临时行数组与重复字段分配，保留原文、每行位置和错误顺序。若新增累计工作上限，应明确兼容范围、错误位置和取消行为。`sem_rows`。

### 139　66 个节点的对称树耗尽规范化预算 · P2 / L / 采样

输入 a、b，输出 p1。对 N 个叶子，`pN…p(2N−1)` 各自等于 `a ∧ b`，其余 `pi = p(2i) ∧ p(2i+1)`。N 为 8、16、32 时，18 点约 11 ms，34 点约 841 ms，66 点约 5,991 ms 后报 `canonical identity work budget exceeded`。Search-first 也要先过规范化。

[候选分支](../../src/domains/aig/aig_normalize.js#L154)逐个复制完整颜色表。对可证明等价的分支减少重复枚举，保留预算、独立 AND、输入槽和 BLIF v2 的确定性。验收记录工作量、声明置换、来源绑定与旧档迁移。`sem_fullsym`、`sem_fullsym32`。

## B　公式、结构和命中对象

### 140　反相定义与内部编号重名，界面声称 n4 等于自己的反相 · P1 / S / 浏览器

```blif
.model cutoff
.inputs a b c
.outputs out
.names a b n4
11 0
.names n4 c out
10 1
01 1
.end
```

Blocks 选 XNOR2，主式为 `out = ¬(c ⊕ n4)`，下方却写 `Source polarity · n4 = ¬n4`。[公式消歧](../../src/ui/aig_structure_panels.js#L145)只看主式内的名称。显式区分“内部 n4”和“源信号 n4”，贯穿主式、引脚和输出用途。八组输入核对 `out = c ⊕ 源信号 n4`，保留正相根分类。`own_phases`、`sem_formula`。

### 141　名称尾数 1 被写成常量 1 · P1 / S / 浏览器

沿用 140，将 n4 改名 part1，第一张真值表改为 `11 1`。得到 `out = c ⊕ 1`。a、b、c 全为 0 时实际输出 0，照界面求值为 1。另一个样例得到 `9 = c ⊕ "42"`。[公式命名](../../src/ui/aig_structure_panels.js#L19)使用了画布短标签。公式优先完整定义名，纯数字信号加引号，常量、生成点和内部引用独立表示。画布标签策略不变。`own_phases`。

### 142　同一个 XOR 被计成两个块，额外关联了一个输入 · P1 / M / 模型

```blif
.model cut
.inputs a b
.outputs y
.names a b p
11 1
.names p a y
10 1
01 1
.end
```

结果 `complete`，同根 n6 的两条 XOR 有相同的 n4、n5、n6 成员、6 条边、两个引脚，却分别报告 `{a,p}` 与 `{a,b,p}` 边界。选 b 也查到一个相关块。[合并叶集](../../src/domains/aig/structure_blocks.js#L10)直接生成结果键，[实际遍历](../../src/domains/aig/structure_index.js#L10)已经在 p 停止。以成员边实际到达的非恒定外部节点规范边界，再生成键、计数和关联。此例只应有一个候选，b 无直接关联，真正同根不同边界的候选仍保留。不要用化简后的布尔输入集替代物理边界。`sem_cut`。

### 143　Standard 多根裁剪后，1 级与 4 级落在同一行 · P1 / M / Graphviz

`p=a∧b，q=p∧b，r=q∧b，y=r∧c`，输出 y。选 AND p、y 为根，两向深度设 0。随包 Viz 的两根纵坐标均为 101，层级 0 和 3 的两个输入边界也都在 18。[Standard 投影](../../src/domains/aig/aig_projection.js#L35)仅对有输入偏移的图显式约束各层顺序。裁剪会断开原来的依赖链。

按[视图约定](../guide/07-aig-workspace.md#L92)约束已占用层级的相对顺序。验收两根分别位于不同层，检查 Focused、Show Path、Level、置换、SVG 和 Logic View 对照。辅助约束不能变成逻辑边。`sem_rank`。

### 144　首条标着 Source ID，实际选中同节点的反相别名 · P1 / M / 浏览器

```blif
.model m
# a b
.inputs b
.outputs y
.names b a
0 1
.names a y
1 1
.end
```

全局搜 b 按 Enter，Inspector 显示 BLIF signal a，Mapping polarity Inverted。命中行自身标为 Source ID。[节点排名](../../src/domains/aig/aig_query.js#L145)与[绑定顺序](../../src/domains/aig/aig_query.js#L161)用了不同优先级。节点内也按真实命中字段排序，保留其他同名引用可选。没有正相映射时仍应选源 b。加上 `# b input_b`、交换两行顺序后也核对。`own_focus`、`sem_alias2`。

以下三项共用[映射示例](../../examples/aig_mapped_names.blif)。检查的目标是 **n5 上的 n3 / demo/neither / Driver / Positive**，与 n2 / demo/either / Inverted 共用同一 AND。还要区分 n3 的输出端口 po0。

### 145　Objects 搜到正相，点下去 Inspector 和 Names 标记反相 · P1 / S / 浏览器

Objects 类型选 AND，筛 `demo/neither`，唯一一行 `n3 → n5`。点击后右栏为 n2，Names 也标记 n2。直接从 Names 选 n3 并切换 Standard 正常。[列表行](../../src/ui/aig_panels.js#L141)至[面板事件](../../src/app/aig_panel_actions.js#L38)只传 ID。沿用命中绑定，覆盖虚拟滚动、排序、回退与刷新。`own_alias`。

### 146　脚本的 search open 丢掉 find 已返回的映射 · P1 / S / 命令

`search find demo/neither` 的 n5 携带正确 bindings，`search open n5` 后却展示 n2 反相。[远程入口](../../src/app/remote_navigation_commands.js#L118)只转发 hit.id。让搜索激活沿用经当前文档验证的绑定，保留直接 `selection set n5` 的规范 ID 语义。检查页面、回执、过期命中和同名多解。`path_five`。

### 147　从选区加到 Path，再从报告返回，两个方向都会丢相位 · P1 / M / 浏览器＋命令

从 Names 选 n3 的 Driver，点 Add as end。草稿只剩 `n5`，Apply 后报告和复制变成 `demo/either`。反向用 `path find` 返回的正相 Driver 键添加终点，报告显示 n3，按完整键 Locate 却回到 n2。

[选中键](../../src/app/show_path_context.js#L106)和[报告定位](../../src/ui/show_path_controller.js#L84)都退化成了单一节点 ID。双向传递可验证的端点引用，旧档缺证据时按规范对象显示。覆盖正反相、PI、Driver、PO、Apply、复制和恢复，连接与级数不变。`path_two`、`path_three`。

## C　路径命令与 Focused 操作

### 148　报告按 n2 定位、复制和计算距离，命中了 n1 · P1 / M / 命令

```blif
.model x
.inputs n2 n3
.outputs y
.names n2 n3 y
11 1
.end
```

`path apply --to po0` 返回 `id=n1, name=n2` 和 `id=n2, name=n3`。依次执行 `path distances n2`、`path report starts`、`path copy n2`、`path locate n2`、`selection get`。距离从 n1 算，复制 n2，选区 n1。在 levels 中定位 y 也直接选了 n3，跳过同名 po0。

[三条命令](../../src/ui/show_path_controller.js#L580)在键、ID、名字的并集中取第一行。明确精确键、规范 ID、文本名称的优先级。真歧义返回带类型的候选，不依赖排序。验收倒序、翻页、同节点多个引用和端点原键，兼顾 Netlist 的报告命令。`path_one`。

### 149　只有一个正相输入 a，按名加起点却报歧义 · P2 / M / 命令

把 148 改为输入 a、b。`path find a` 的两条记录都显示 `a · pi · n1 · Source ID`。`path add start a` 和 `path apply --from a` 拒绝，两键为 `n1` 和 `["n1","a","a",false,"pi"]`。[端点枚举](../../src/domains/aig/path_endpoints.js#L32)与[单值解析](../../src/search/path_endpoint_search.js#L82)应区分等价引用和不同对象。建议只在对象、信号、用途、相位均等价时提供唯一默认项。显式键继续可用，y 的 AND 与 PO 仍需消歧。`path_three`、`sem_resolve`。

### 150　同一个复合键能传给 add，却难以直接传给 apply · P3 / S / 接口建议

`path add end <key>` 可接受 `["n5","n3","demo/neither",false,"driver"]` 这整个字符串。直接作为 `path apply --to` 的一个参数返回 `Expected up to 32 non-empty identifiers`。现有[列表解析](../../src/contracts/remote_navigation.js#L9)要求外层为字符串数组。先在命令帮助给出 `JSON.stringify([key])` 例子，让错误指出缺少外层列表。若支持单键，再校验多端点、逗号和原有 JSON 列表。`path_three`。

### 151　报告回执是 complete 和空数组，脚本看不到生效的筛选 · P2 / S / 接口建议

在 148 的 Object levels 筛 `missing_name`，关闭弹窗，`path report levels` 返回 `complete`、`partial=false`、空 entries，定位 po0 失败。切到 ends 再切回，四行又出现。[指南](../guide/06-show-path.md#L91)明确命令跟随 UI。[回执](../../src/ui/show_path_controller.js#L464)可补筛选词、排序、筛前总量、命中数，并提供清除筛选的操作。验收分清空报告、被筛空和页码越界。`path_one`。

### 152　边界 Locate 成功后，脚本看不出只移动了镜头 · P2 / S / 接口建议

映射示例执行 `path apply --from n1 --to po0`，先选 n1。`path report boundaries` 后 `path locate cut:in:n5:1` 返回 committed，镜头定位，`selection get` 仍为 n1。[边界处理](../../src/app/domain_workbench.js#L115)有意不创建源选区。为回执补充定位方式和选区是否变化，界面说明“定位显示边界”。验收可见、不可见与过期边界，不把辅助点写入存档。`path_two`。

### 153　无路径时点 Edit endpoints 又打开报告 · P2 / S / 浏览器

映射示例执行 `path apply --from po1 --to po0`，关闭报告，点击空画布的 Edit endpoints，焦点回到 Filter reported objects，仍需点 Edit query。[空态](../../src/ui/aig_empty_view.js#L21)经[装配层](../../src/app/domain_workbench.js#L173)点击通用按钮，[已有报告时优先打开报告](../../src/ui/show_path_controller.js#L76)。直接走编辑入口，保留原端点，焦点到 `#pathFind`。原 Show Path 按钮仍能看报告。`path_seven`。

### 154　页面能筛出的根，focus list 找不到 · P2 / S / 命令

映射示例 `focus replace n1 n2` 后依次用 `n0`、`demo/input_b`、`pi`、`n1` 筛根。[页面](../../src/ui/aig_focused_controller.js#L60)命中 1、1、2、2 项，[命令](../../src/app/remote_aig_navigation.js#L86)只查内部 ID，得到 0、0、0、1。共用纯匹配函数。命令仍返回规范 ID，精准操作保留原 ID 规则。`path_five`。

### 155　过滤暂时隐藏活动根，工具栏让人重新加根 · P2 / S / 浏览器

同上，活动根为 n2。筛 `n0` 或 `qqqq` 后按 Esc，预览仍为 `Choose a cell and add a root`。[上下文栏](../../src/ui/workbench_context_controller.js#L41)依赖过滤后的 `.is-active` 元素。改从活动视图读取根身份，并提示当前筛选隐藏了它。验收根数、激活项、历史和清空筛选均不变。`path_six`。

## D　多图、存档与手势历史

### 156　提交现场只抛错一次，旧画布就持续引用已关闭会话 · P1 / L / 注入

g1 为 8 点映射示例，g2 为 4 点 AND。让下一次 `schematicMount.replaceChildren` 仅抛一次异常，切到 g2。选择器、画布和清单看起来仍是 g1，窗口却累计 37 次错误。再点 Fit 和重试，分别增至 54、94，出现 `Unknown view session`。这些数字反映该次观察时段，关键是后续操作持续失败。

[装配层](../../src/app/domain_workbench.js#L201)先切换 workspace 并清空 source，挂载失败后[应用层](../../src/application/domain_workspace.js#L102)关闭候选。将候选准备、可逆提交、释放旧资源分开。分别在替换画布、索引对象和侧栏渲染注入一次故障，旧图应能 Fit、选中、保存、切图和重试。只记录一次原始失败，不能放宽会话检查。`persist_commit`。

### 157　损坏一个筛选字段，完好的来源也无法正常打开 · P2 / M / 注入

把存档 g2 的 `view.panels.navigator` 设为 `{"tab":"objects","query":{"toString":1}}` 并刷新。[面板恢复](../../src/app/aig_panel_state.js#L37)直接展开输入，[Objects](../../src/ui/aig_panels.js#L123)转字符串失败，也可触发 156。按字段验证页签、筛选、排序、页号和映射引用，异常字段恢复默认值，保留其他合法偏好。测试新旧档、部分损坏和有界警告，不能在日志中输出整份存档。`persist_manual`。

### 158　Level 与主图的恢复校验不对等 · P2 / M / 注入

映射示例加载 Level，将 `ngb.aig-source.g3` 中附件的 n0 从 3 改为 9，刷新后最高输出级数变成 11，无来源变化提示。改为 `point at_level` 加 `missing 6`，Retry 和 Search-first 均重复报错，主图无法单独恢复。

[清单](../../src/persistence/aig_collection_storage.js#L54)只核对主源码，[两种恢复](../../src/app/aig_collection.js#L75)均带原附件。给 Level 单独记录身份和版本，失配时允许明确选择仅打开主图或更换附件。验证旧档、同名不同内容、其他图、取消以及确认前不覆盖原记录。`persist_inputs`。

### 159　移除 g1 时 g2 布局失败，日志却把错误记在 g1 · P2 / M / 注入

移除活动图 first.blif 时令接替图 second.blif 的 Graphviz 失败。两图保留正确，但消息、JSONL 只指向 g1 和旧文档，缺少候选 jobId，g2 没有 Search-first 入口。[接替激活](../../src/app/aig_collection.js#L59)的失败上下文在[绑定处](../../src/app/aig_collection_bindings.js#L14)被丢弃。分别标明移除目标、激活目标与保留图，g2 可切换恢复模式，日志保留原异常且只记一次。`persist_batch_compare`。

### 160　g3 写入超额，结构化字段却只有 g1 · P2 / S / 浏览器＋JSONL

已有 g1、g2，活动图 g1，追加带约 6 Mi 字符注释的 g3。Chrome 原始异常指出 `ngb.aig-source.g3`，JSONL 的 graphId 为 g1。[写入点](../../src/persistence/aig_collection_storage.js#L50)带上来源记录或清单阶段，[诊断](../../src/app/domain_workspace_diagnostics.js#L23)区分活动图与失败记录。验证清单单独失败、重复写抑制和成功后再失败。不能依赖浏览器错误文案提取 ID。`persist_quota`。

### 161　配额不足时提供可操作的保全方式 · P2 / M / 产品建议

沿 160，原有三个存储键都清空，内存有三张图和 Retry save 警告。刷新回到内置示例。清除旧档符合[现有策略](aig_integration_acceptance.md#L165)，可防止旧状态冒充最近保存结果。建议提供剩余空间不足时的明确操作，例如展示各图占用、选图另存或显式缩小待恢复集合。验证刷新前可确认哪些图能恢复，失败保留内存，不能自动打开过期旧档。`persist_quota`。

### 162　已有多图时拖入新批次，会整组替换 · P2 / M / 产品建议

已有 g1、g2，拖入 batchA.blif 和 batchB.blif。页面报 Imported 2/2，集合只剩 g3、g4。[批次导入](../../src/ui/quick_input_controller.js#L233)从首个成功项后才追加，[首图提交](../../src/app/aig_collection.js#L37)替换集合。已有多图、尤其未保存时，在拖放前景提示“替换当前集合”并提供追加选项。覆盖取消、部分失败、配对附件和容量，不改变显式 Add 的含义。`persist_inputs`。

### 163　滚轮刚放大就切 Focused，后退丢失镜头 · P2 / M / 浏览器对照

映射示例选首点，Fit，滚轮 -100，等两帧可见倍率 1.12，立即 Focused → Back，回到 1。Focused 中滚轮后立即 Back → Forward 也回到 1。同样两组操作多等 280 ms 都恢复到 1.12 且平移正确。

[历史条目](../../src/ui/aig_focused_controller.js#L25)读取已提交 viewport，[当前图保存](../../src/app/domain_workbench.js#L87)读取 canvas.viewport()。历史检查点应取得同一次已绘制的变换，核对平移接管、撤销重做、切图与取消，不在滚轮每帧写存储。`persist_history_compare`。

## E　大图与连续交互

这些测量分别覆盖查词、Apply、提交、分析和图元更新。各探针输入不同，同一次 CPU 采样中父调用包含子调用时间，不能将它们相加。

### 164　3 万个别名压成两个节点，端点查找走回同步路径 · P2 / M / 采样

`a → x1 → … → x30000` 每步为一输入 BUF，末项作 PO。归一化后 2 点 1 边、30,004 个端点。[调度](../../src/app/aig_path_lookup.js#L13)只看点边数，返回空 lookup。五次新文档首搜 x30000，不含导入，Node 同步 46.1–67.1 ms，中位 56.9 ms。决策时带上来源与映射条数，避免为了估算再扫全图。大表的查询和单值解析均需可中止，验证连续换词、翻页和切图。`sem_folded5`。

### 165　Search-first 已找好终点，Apply 仍同步建立全图距离索引 · P2 / L / 浏览器采样

构造 N 个 PI，只有前两个进入一个 AND，输出 y。Search-first 从候选添加 po0 并 Apply，始终只画 4 点、3 条线。60,000 PI 时，点击后约 194 ms 才发 Graphviz，之前已有 184 ms 主线程长任务。另一次 30,000 PI 的 CPU 采样中，[查询视图](../../src/domains/aig/aig_view_query.js#L33)栈约 40.5 ms，其中 [aigPathIndex](../../src/domains/aig/show_path.js#L5)约 30.9 ms。选择器能分片，距离索引仍一次性建完。

按文档复用完整索引，在可取消的计算边界完成首次构建。核对首查与复查、命令和面板、取消时机、单端自动展开、AND 成本和旧报告保留。`path_six`、`path_seven`。

### 166　只显示 4 个点，提交产物仍有上百毫秒长任务 · P1 / L / 浏览器采样

沿用 165。30,000 PI 三次点击到报告为 235.6、232.9、261.2 ms，Graphviz 发出后的最长任务分别为 149、165、127 ms。60,000 PI 时总计 521 ms，其中后段长任务 300 ms。另一次 30,000 PI 有 175 ms 长任务，CPU 采样中 [ArtifactStore.prepare](../../src/application/artifact_store.js#L14) → [immutableSnapshot](../../src/foundation/immutable_snapshot.js#L81)栈约 158 ms。

[工作区描述](../../src/domains/aig/aig_feature.js#L81)包含全图 query、检索数据和展示投影。先按字段记录访问量，再让文档级只读数据在同文档内复用，局部提交只保护新产物。保留 Map、Set、共享引用与 Scene 读取函数的保护，不能凭外层冻结跳过校验。验收大图小视图、历史、换样式、Level 新版本及旧任务隔离。`path_six`、`path_seven`。

### 167　单个 CI 备注让结构 Worker 的初始化消息多出 1 Mi 字符 · P2 / M / 注入计数

同一 4 点 3 边 BLIF，CI note 从空变成 1,048,576 个字符。拦截初始化消息并执行 structuredClone，JSON 长度从 1,526 增到 1,050,102。只保留节点 ID、类型、层级与边 ID、两端和极性的试验投影为 368 字符，该例分析结果一致。字符数仅用于比较数据量。

在 [AIG 分析适配器](../../src/domains/aig/structure_runtime.js#L4)提供最小拓扑输入，避免[共享 Worker](../../src/analysis/structure_worker_runtime.js#L26)复制附件和来源。用真实 Worker 核对多槽、反相、块、重收敛、详情、预算和取消，Inspector 仍能读原字段。`sem_payload`。

### 168　多扇出、多别名同时出现时，边描述开销按乘积增长 · P2 / S / 计数＋采样

一个 PI 经 N 条 `.names a outI`、`1 1` 直接接 N 个 PO。每条边生成无障碍描述，都会从头查同一个 PI 的[定义来源](../../src/contracts/aig_identity.js#L7)。

| PO 数 | PI 上的来源数 | 单次 readEdges 读取 alias 次数 | 未插桩计时中位数 |
| ---: | ---: | ---: | ---: |
| 1,000 | 1,001 | 1,001,000 | 24.0 ms |
| 2,000 | 2,001 | 4,002,000 | 75.2 ms |
| 4,000 | 4,001 | 16,004,000 | 283.5 ms |

计时为五次 Node 读取，省略曲线与箭头。另用真实 Viz 几何在 128、256、512 个输出复核相同次数关系。[Scene](../../src/domains/aig/aig_scene.js#L20)按不可变节点惰性复用无障碍名称。验收来源读取随 N 线性增长，保留长名、相位、输入槽、SVG 与首帧惰性。`own_edge_work`、`sem_aria`。

### 169　切换两个高扇出 PI，选区更新占用数帧 · P2 / M / 浏览器采样

沿用[画布用例](../../tests/e2e/aig_canvas_usage_e2e.mjs)的 240 输出图，482 节点、720 边。开启 critical 和 fanout，派发 pointerdown 并计时。首个 PI 同步 69.8 ms、2,883 次属性记录，换另一 PI 为 41.1 ms、1,204 次，重复同一 PI 仅 0.6 ms。含 MutationObserver 与面板操作，不能直接归因于单一 DOM 调用。

分段测量[遍历](../../src/domains/aig/selection_highlights.js#L14)、[差量样式](../../src/ui/aig_selection_highlights.js#L1)和面板提交。尝试复用角色与样式，超大选区分帧更新并可被后续选择取代。验收快速切换时最终角色、灰显、反相、Inspector、SVG 一致，不能每次重画图。`own_cost`。

### 170　连续按方向键，同一帧发生 15 次会话写入 · P2 / M / 浏览器注入

同图对聚焦的 PI 在一个 JS 任务内派发一次 Up 和 14 次 Right，观察到 15 次清单写入，约 53.4 ms。这是突发事件压力样例。[按键](../../src/ui/aig_canvas_focus.js#L38)每次调用 center，经 [canvas.focus](../../src/ui/domain_canvas_controller.js#L55)立刻保存。逐键保留槽位移动，按帧合并镜头变换，稳定后再保存。Enter、离开、撤销与切图前正确结算，旧帧不能写到另一图。`own_cost`。

### 171　矮窗口里唯一一个 XOR 结果被列表控件遮完 · P2 / S / 浏览器

映射示例进入 Analysis → Blocks，筛 XOR2。选中结果后缩小视口，打开 Navigator。在行内固定横坐标逐像素检查纵向命中，并按 3 px 步长扫过可滚动距离。1366×768 最多有 52 px，1024×540 只剩 9 px，853×480 滚动区总高 33 px，最佳命中 0 px，真实点击也超时。

检查[列表容器](../../src/ui/aig_lists.css#L1)与固定的分页、筛选区。空间不足时让说明区可收起或一起滚动，优先保留完整可点击行。验收 853×480、1024×540、1366×768，覆盖空结果、当前项、键盘与鼠标。`own_zoom`。

## F　脚本交付、交互辨识与代码边界

### 172　Node CLI 以 0 退出，管道读到的 JSON 却是半截 · P1 / M / 配对页命令

一个 PI a、一个输出 y，另有 4,000 行组 `.names a BUFi`、`1 1`。用 Search-first 打开。对相同命令依次以子进程管道、普通文件、管道接收 stdout，等待 close 后再解析。样例为 ASCII，文件长度包含换行。

| 命令 | 第一次管道 | 文件 | 第二次管道 |
| --- | ---: | ---: | ---: |
| `aig objects --type pi` | 146,176，解析失败 | 458,363，完整 | 146,176，解析失败 |
| `search find a` | 146,176，解析失败 | 458,505，完整 | 146,176，解析失败 |

六次退出码均为 0。该长度受环境影响，不能作为固定阈值。[CLI](../../tools/workbench_terminal.mjs#L376)打印完直接返回，[启动器](../../tools/serve.mjs#L39)立即退出。让命令分支等待输出完成并处理写入异常。验收慢读管道、重定向、连续多条、提前关闭读端及 JSON/Tcl，逐份解析并核对尾部，不能只看退出码。`tests/e2e/own_pipe.mjs`、`own_pipe.log`。

### 173　只查一个 PI，命令默认带回整份检索文本和来源表 · P2 / M / 接口建议

172 的 `aig objects` 只返回一行，包含 `text`、`sourceIds`、`sourceRefs` 等重复内容。500 别名时 result 已有 54,689 字符。即使 172 修好，按行分页也约束不了单条结果大小。[对象页](../../src/ui/aig_panels.js#L172)和[搜索](../../src/app/remote_navigation_commands.js#L98)应提供明确的命令返回字段，保留规范 ID、命中证据、作用域和总数，来源可按需分页。先核查既有脚本兼容性，必要时新增显式精简模式。验收无静默截断、可查全部来源，146 的精确激活仍可用。`own_commands` 的 500 条记录与 `own_pipe` 的文件对照。

### 174　焦点和选区都画成相同的紫色，按 F 会离开键盘焦点 · P2 / S / 体验建议

映射示例聚焦第一个 PI，按 Enter 再按 ↑。焦点在 n3:0，Inspector 仍为 n1。两者的光环同时可见且都是 `rgb(124,58,237)`。按 F 后镜头转回 n1，键盘仍在 n3:0。[焦点样式](../../styles.css#L2559)复用了选中光环。保留 Enter/空格确认、F 定位已选项，用不同轮廓及辅助说明区分待选焦点和已选对象。验证鼠标接管、单 Tab 入口、样式切换及导出不带临时焦点。`own_focus`。

### 175　Connections 三行都是 42 → 42 · P2 / S / 浏览器

输入 data42、ctrl42 经 AND 驱动 out42。选 AND 后两条 Fanin 和一条 Fanout 均为 `42 → 42`。输入悬停能看到来源，但输出一行两端的 title 也同为 `Source: out42`。六个端点按钮无独立 aria-label。[连接行](../../src/ui/aig_panels.js#L237)在发生标签冲突时补充全名、角色与内部 ID。保留 Slot 按钮指向边，分别核对两输入、AND 与 PO 的操作和可访问名称。`own_focus`。

### 176　把命令分页从生成 HTML 的模块中拆出 · P3 / M / 结构建议

[命令](../../src/app/aig_inspection_commands.js#L1)导入 [aig_panels.js](../../src/ui/aig_panels.js#L172)取得页面数据，过滤、排序、页码和展示缓存由模板文件间接拥有。现有架构检查允许这种依赖。结合 145、173，把纯行查询、排序、稳定键和窗口读取放在可独立测试的查询模块。页面只负责渲染和滚动，命令单独投影回执。保留同一文档的索引复用，禁止两份排序逻辑，核对同词同序、翻页、选中和 30,000 行工作量。

### 177　为跨入口相位建立一条贯穿式回归 · P3 / M / 测试建议

[现有名称用例](../../tests/e2e/blif_names_e2e.mjs#L140)对 `demo/neither` 区分 Driver 与输出，沿输出行继续验证。各组独立通过时，145–147 的跨入口错误依然存在。给[浏览器套件](../../tools/aig_browser_suites.mjs)补正负相共用节点的往返用例，另在配对页复用同一组期望。每步断言文档、内部 ID、来源、用途、相位、实际复制内容，覆盖过滤后重绘、切图、撤销和刷新。注入一次过期命中，确认不会串图或多记失败。

## 分批实施与复查

建议第一步在六批中先各取高风险反例固化测试，让 133、140–148、156 和 172 的修复可以独立推进。其余按下表处理。涉及同一文件时先确认共享接口再分别改动，尤其是 `domain_workbench.js`、`aig_panels.js` 和 Show Path 公共控制器。

| 批次 | 建议拆分 | 核心验收 |
| --- | --- | --- |
| A · 7 项 | 133–134 与 135–136 可并行，137–139 分开度量 | Timing 保留、来源定位、解析次数、工作预算及置换 |
| B · 8 项 | 140–141 共用公式命名。142、143 独立。144 确定命中顺序后分头接入 145–147 | 真值表、物理边界、层级单调、正反相往返 |
| C · 8 项 | 148–152 共享报告解析约定，153 与 154–155 分开 | 跨域报告、命令回执与实际选区、焦点 |
| D · 8 项 | 156 先建立失败回滚用例。157–161 在隔离存储中跑。162、163 可独立处理 | 失败现场继续可操作，日志归属正确，存档可解释 |
| E · 8 项 | 164–166 分阶段采样。167–168 与 169–171 分开 | 固定可见规模、逐步增加源图或别名，检查长任务、读取次数、存储写入和可点击区域 |
| F · 6 项 | 172 先独立修复。173 与 176 共用数据契约。174–175 分别验证键盘和详情，177 贯穿 B、C、F | 管道和文件均完整，命令与页面同序、同相，辅助操作可区分 |

另有一个兼容性边界。ABC DOT 中令 `pA=pB=a∧b`、`qA=pA∧a`、`qB=pB∧a`、`y=qA∧qB`。只反转五项声明，投影完全相同，n3 的来源从 pA 变成 pB，n5 从 qA 变成 qB。`sem_dotorder` 验证了 [DOT v1 策略](../ARCHITECTURE.md#L477)的限制。脚本跨文件追踪优先使用 sourceId。若今后升级编号，需要单独设计存档迁移，此处不计入 45 项。

正常改动按 [AGENTS](../../AGENTS.md)、[排障路由](../DEBUGGING.md)和[日志要求](../SKILLS_AND_RULES.md#L77)验证。每批加所属边界单测、真实失败路径、Log 详情与 JSONL，检查原始异常、图和 job 归属、取消与去重。运行全量单测和对应的 AIG 浏览器分组，命令改动补配对页。布局改动补确定性、fixture 和 SVG。复杂度改动补 benchmark。触及通用综合设计路径时跑完整 mapped 47＋282，发布输入变更另验 Windows 离线包。保留[自研布局研究冻结](../plans/aig_fast_layout_freeze.md)，不引入折叠、放宽工作预算或提高超时。

## 基线与证据

复查在 `mfs-remote:/home/wzh/my_code/netlistGraphBuilder/aig_followup_e73e_cNRntJyP`，Linux、Node 24.16.0、无头 Chrome 146.0.7680.164。`baseline/` 是按 `e73e357d` 独立导出的完整代码。根目录的探针使用同一提交的源码与随包依赖。没有引入本机两份在改的大图计划。未在 Windows、原生宿主、真实生产电路或用户的浏览器会话验证。

| 基线检查 | 结果 | 目录内日志 |
| --- | --- | --- |
| `npm run test:brief` | 4,953 项，4,952 通过，0 失败，1 跳过 | `baseline/unit.log` |
| `npm run test:aig` | 464/464 通过 | `baseline/aig.log` |
| `npm run test:architecture` | 705 模块、2,113 条边，缺失、越层、循环均 0 | `baseline/arch.log` |
| `npm run test:aig-ux` | 21/21 通过，0 超时 | `baseline/ux.log`、`baseline/dc_runs/ux-w3vwmc` |

本报告的相对链接缺失 0。在干净提交加本报告的副本中，`npm run test:docs` 有一处既有缺失。[工作台第三轮报告](workbench_usability_third_review_2026_12_20.md#L3)引用的 `whole_canvas_10k_interaction_2026_12.md` 只在本机工作区存在，尚未纳入该提交。为避免传输并行编辑的草稿，在本机只复查文档路径，工作区缺失 0。

按[浏览器环境说明](../DEBUGGING.md#L33)设置 `NGB_PLAYWRIGHT_MODULE` 与 `NGB_CHROME`，在复查目录运行 `node 相对路径.mjs`。日志都在复查目录根部。探针是观测工具，退出成功只表示已采集数据。报告中的修复验收均为下一步目标。

| 探针 | 脚本位置 | 日志命名 |
| --- | --- | --- |
| `sem_*`、`persist_*` | 根目录，分别覆盖模型与导入恢复 | `名称.log` |
| `own_alias`、`own_phases`、`own_edge_work`、`own_cost`、`own_focus`、`own_zoom` | 根目录，分别覆盖命中、公式、边描述、交互成本、焦点与小窗口 | `名称.mjs.log` |
| `path_one`、`path_two`、`path_three`、`path_five`、`path_six`、`path_seven` | `tests/e2e/`，配对页和性能采样 | `名称.log` |
| `own_commands`、`own_pipe` | `tests/e2e/`，首次遇到截断即停止，后者完整复测 | `名称.log` |
