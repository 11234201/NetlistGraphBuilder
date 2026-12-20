# 工作台第三轮检视与可执行清单（55–90）

基线为 `ffe015e6`，2026-12-20。共 **36 项**，其中 P1 有 18 项、P2 有 15 项、P3 有 3 项。55–89 有可复查的观测，90 是结构调整建议。已对照[第一轮 01–26](workbench_usability_review_2026_12_19.md)、[第二轮 27–54](workbench_usability_followup_2026_12_19.md)和[第二轮验收](workbench_followup_execution_2026_12_19.md)。这里记录还可以触发的场景和后续建议。[万节点 Whole 交互](../plans/whole_canvas_10k_interaction_2026_12.md)和[百万门 Shell](../plans/large_scale_shell_collaboration_and_1m_benchmark_plan_2026_12.md)保持独立。

**先做 65、66、68、74、75、76。** 这批处理配置丢失、导出误读、键盘遮挡和日志误导。可并行做 55、56、59、60，保证工程师看到正确的连接、读数和目标。想先解决卡顿就从 83、84、85 开始，三项都有可直接比较的工作量计数。

| 批次 | 编号 | 交付结果 | 建议配合 |
| --- | --- | --- | --- |
| A 读图与时序 | 55–59 | 物理驱动不丢失，时序和下钻指向正确实例 | 56、57 共用作用域逻辑，做完再做 85 |
| B 搜索与对比 | 60–64 | 命令回执、实际画布、Inspector、两侧根一致 | 61、62 固定身份后统一 60 的入口，再做 64 |
| C 配置和存档 | 65–70 | 导入冲突可取消，图件可读回，恢复失败保住源文本 | 65–66 一起，67–69 共用下载测试 |
| D 异步操作与取消 | 71–73 | 迟到请求不覆盖新意图，路径条件可核对 | 先 72 后 73，最后评估 90 |
| E 日常体验 | 74–82 | 减少找不到、点错、看不懂和误以为没有结果的情况 | 日志 75–76、层次 77–78 各自成组 |
| F 流畅度 | 83–88 | 减少主线程写入、重复解析、全图扫描和 DOM 替换 | 先测工作量再测时间，独立对比 |
| G 工程维护 | 89–90 | 补静态检查，分离路径草稿和命令处理 | 不按目录或行数做全库搬迁 |

P1 优先处理错误结果、数据风险或流程卡住。P2 改善常用操作、性能及诊断。P3 适合与相邻改动合并。S 约一个局部修改及回归，M 涉及一个完整用例的多个入口，L 涉及模型、存储或跨层兼容性。规模不包含排队等待大型验收的时间，无法据此预测实际额度。**浏览器、命令、Node** 标明复现层次。注入场景显式列出前提。**建议**标出需决定的产品行为或工程取舍。每项的验收均是后续目标。文末有按编号复查的证据索引和可复制的开工指令。

## A　先保证读图和时序结论

### 55　同一实例的两根驱动脚只画出一根 · P1 / M / Node

`D d(.P(n),.Q(n))` 的 P、Q 均声明为输出，同一网挂 4 个 `L.A` 输入。完整图有 P、Q 各 4 条边。默认变换后只剩 P 进入 FANOUT，交换两段具名连接就只剩 Q。3 个负载时没有这个现象，8 个负载时仍丢失。这里只确认了显示图的变化，原始网表仍在。

[Hub 分组](../../src/analysis/fanoutHub.js#L6)按节点与布线网归组，入口沿用首条边。区分驱动端子或显式保留多个入口，稳定身份也要能区分它们。验收时打乱连接、节点和边，核查 3/4/8 个负载、Bus/Bits、Single/Compare 的可见端点、Inspector、选区恢复和多驱动诊断。不得更改原图或放宽布线校验。

### 56　来自两个顶层的读数拼成一个实例 · P1 / M / Node

定义 K 内有 BUF b。根 `T.X` 下的实例名为 `x::u`，另一个根 `T.X::x` 下为 `u`，Verilog 中均按需转义。报告给 `T.X/x::u/b/A` 和 `T.X::x/u/b/Z` 分别写 −1、−9 ns。打开 K 定义时两行都命中，显示路径是前者，最差值却取后者，歧义计数为 0。

[作用域](../../src/timing/timing_scopes.js#L263)与[实例路径索引](../../src/timing/timing_occurrence_index.js#L95)拼出的键相同。统一用根与路径段组成的结构化身份，审查同源模块索引。定义级应提示歧义，选定后各得其值。倒序、转义斜线、同名不同文件、Compare、Inspector 和导出都要核对数值。上一轮 27 修的是单冒号路径匹配。

### 57　合法模块名 `__default__` 吞掉显式时序 · P1 / M / Node

两个模块 `__default__`、`other` 均有 `b/A`。用 `@module __default__` 指向第一份，两个模块都匹配 0 行，原因是 `module-prefix-mismatch`。改成 `@module other` 则正确命中 1 行。

[解析分组](../../src/timing/timingParser.js#L475)和[作用域读取](../../src/timing/timing_scopes.js#L136)应区分缺省与真实名称。覆盖表格、JSON、全局和显式混用、合并、跨 Worker 传输、摘要计数。不可简单换一个合法字符串作保留名。

### 58　能证明不存在的引脚也参与最差 slack · P1 / M / Node，兼容策略建议

`parent` 例化 `child b`，子模块完整接口只有 A、Z。给 `b/A` 写 −1，给 `b/GHOST` 写 −8。结果 2/2 命中，`worstPin=GHOST`。现有[格式说明](../design/timing_format_spec.md#L262)允许按实例归类，尤其要照顾库信息不足的旧报告。

[匹配器](../../src/timing/timing_matches.js#L148)增加接口证据层次。建议已知完整接口且确认冲突时单列告警、保留原记录并排除出已核验最差值。接口未知、黑盒、总线位、未连接但已声明的引脚，以及带斜线的真实端口分别验证。先固定兼容策略，再改统计、徽标及指南。

### 59　双击实例本体和引脚进入不同层次 · P1 / M / 浏览器

打开 mid 定义，它在 top 下有 first、last 两处，内部有 leaf 实例 g。双击 g 本体会让用户选父实例。取消后双击 g.a，直接到 `leaf @ g`，Session 的根是 mid，路径只有 g，跳过了 top 下的两个选择。

[导航分支](../../src/app/pin_hierarchy_navigation.js#L35)共用父实例解析后再映射端口。用[现有夹具](../../tests/e2e/pin_hierarchy_jump_e2e.mjs#L145)测不截断、截断、唯一父和真正根。选 last 后应得到 `top/last/g`，核对时序、向上跳转、Golden、一次回退和取消。两种画布及 Compare 对侧均要验证。

## B　搜索命中之后，检查真正打开了什么

### 60　Compare 命令报成功，目标侧仍是空画布 · P1 / M / 命令＋浏览器

用[大模块样例](../../tests/e2e/compare_body_navigation_e2e.mjs)创建 A 侧 Search-first，B 侧 Whole。分别搜实例 first 和网 probe_out，把唯一命中的 ID 传给 `search open`。两次都返回 `committed` 和选区，状态栏却说目标在当前视图不可用，A 有 0 个节点、0 个根。复现时 `search open` 不加 `--side`，它不接受该参数。

[命令分流](../../src/app/remote_navigation_commands.js#L109)应复用[顶栏激活](../../src/app/compare_search_navigation.js#L111)的候选与提交。验收看可见节点/网、高亮、视口、Inspector、根和一次撤销。分别覆盖已绘制、未绘制、无连接、Show Path 之外、取消和旧引用，不能提前返回成功。

### 61　两个搜索结果拿到同一个 ID · P1 / M / 命令

模块 A 中实例 `B:u` 和模块 `A:B` 中实例 u 都返回 `cell:A:B:u`。`search find u` 能看到两条，用 ID 打开只取排在前面的 `A:B`。脚本无法靠第二条的 ID 表达选择。

[索引](../../src/search/designSearch.js#L44)使用无碰撞编码，[旧 ID 解析](../../src/app/remote_navigation_commands.js#L93)仅在唯一时接受，多匹配时给出消歧办法。测试模块、端口、网、实例的冒号和转义名，反转顺序，核对完整结果对象可分别打开，普通旧 ID 继续工作。

### 62　名称长得像内部 ID 时选错单元 · P1 / M / 命令＋浏览器

在 Compare A 里放 u 和转义实例 `\cell:u `。`search find cell:u` 唯一命中后者，`search open cell:T:cell:u` 返回的名称却是 u，画布也选中 u。此例只有一条搜索结果，修复 61 后仍需单测。

[对象解析](../../src/app/remote_object_queries.js#L36)区分规范名、明确 ID 和兼容字符串。具名查找应得到 `cell:cell:u`，并测带 `net:` 的实际名字、同名不同类型、selection set/get、inspect 及引用过期。避免对用户名称统一剥前缀。

### 63　能恢复的 Compare 配对却不能追加新文件 · P1 / M / 浏览器

A 为 top、B 为 mid，双击 A 的 left 进入 mid。现有配对为 `top/left` 与 mid 定义。用 File → Add design file(s)… 追加无关的 extra.v，报 `Choose two different modules to compare`。对照实验中等待启动完成后 Resume Compare 能正确恢复这一对。

[追加校验](../../src/app/input_controller.js#L375)与[恢复校验](../../src/app/session_compare_pair.js#L40)统一到根和规范路径。继续拒绝两个完全相同的目标。覆盖同定义两个实例、追加重名文件、A/B 专用时序、远程追加、失败和取消，检查两侧上下文与相机。

### 64　同步 Focused 时只有一侧加了根 · P1 / M / 命令＋浏览器

关闭 Sync Focus roots，给 B 放满 32 个根，不含两侧都有的 x。重新开启同步，在 A 选 x，点 Inspector 的 Add to Focused。A 从 0 变 1，B 保持原 32 个且不含 x，最后提示 Compare ready。

[Inspector 根操作](../../src/app/focused_roots_controller.js#L58)与[搜索预检](../../src/app/compare_search_candidate.js#L23)应共用双侧结果判定。建议 B 无空位时整次拒绝并提示侧别，不改任何一侧与历史。已有 x、无同名、反向、关闭同步和批量命令分别验收。

## C　配置、下载和刷新

### 65　连续导入两份算子规则，第一份无提示消失 · P1 / M / 浏览器

在空配置里依次导入 [MUX](../../tests/fixtures/multibit/01_vector_mux_cell_config.json) 与 [SELECTOR](../../tests/fixtures/multibit/p8_selector_cell_config.json)。浏览器保存的 `operatorProfiles.definitions` 先有 OP_MUX，第二次变为只有 DEMO_VECTOR_SELECTOR，没有冲突确认。两份的 `cells` 均为空。

[合并代码](../../src/infer/cellConfig.js#L79)只对 cells 判冲突。按已有配置规范逐类型合并，明确集合、别名、开关及命名空间的冲突策略。验证正反序、同名冲突拒绝/覆盖、取消、合并后预算、持久化失败回滚与[命令导入](../../src/app/remote_cell_config.js)。刷新后用实际实例核对两种算子都可识别。

### 66　规则已写入浏览器，界面仍显示 0，导出与重置不可用 · P1 / S / 浏览器

只导入 65 的第一份，状态显示 `0 definition(s)`，localStorage 已含 OP_MUX，Export 和 Reset 同时禁用。[计数和重置](../../src/app/cell_config_controller.js#L137)及[按钮状态](../../src/app/cell_config_controller.js#L229)只看 cells。

建立共用配置摘要，分别展示单元、算子及有效设置。验证仅有算子、仅有有效开关、删除最后一个普通单元、真正空配置。导出文件能原样回读，重置先确认，刷新后不再应用已清掉的规则。65 和 66 共用一个测试输入，但分别检查保存内容和界面。

### 67　保存 4 个节点的层次总览，读回变成 516 个节点的 Whole · P1 / M / 浏览器

用[层次总览夹具](../../tests/e2e/hierarchy_overview_e2e.mjs#L7)，打开 Overview → Save Golden → 原件 Load Golden。JSON 写着 `hierarchy-overview`、4 个节点，读回提示跳过坐标并恢复自动布局，模式变 Whole，516 个节点。去掉 510 个补充门的小样也从 4 变为 5，胶合连线消失。

[模式白名单](../../src/domains/netlist/layout_golden.js#L327)和[无根恢复逻辑](../../src/app/layoutGoldenImport.js#L51)一起修。验证总览投影、胶合边、位置、同一原件再存对照和取消。大图需证明后台也未启动整图布局。继续覆盖旧版、Focused、Search-first 与合法空路径。

### 68　SVG 把“经过胶合逻辑”导成“直接连线” · P1 / S / 浏览器

同一小样的胶合线在页面 `strokeDasharray` 为 `6px, 4px`。单独打开下载的 SVG，胶合线和两条直连线全为 `none`。这会改变读图结论，见[总览图例](../guide/03-netlist-navigation-and-views.md#L219)。

对齐[页面样式](../../styles.css#L1579)和[导出内嵌样式](../../src/render/svgExport.js#L5)。回归应独立打开下载文件、读取最终样式，同时核对直连与胶合两类。覆盖 SVG/Canvas 发起、普通线、选中高亮、报告导出。保留导出自包含，避免引入整套工作台 CSS。

### 69　空模块可以下载无法回读的 Golden 和空白 SVG · P2 / S / 浏览器

`module empty(); endmodule` 成功进入 Whole，两个下载按钮均可用。Golden 的 `nodes=[]` 被原应用拒绝。SVG 下载成功，大小 5,715 字节，节点和边均为 0。

[导出资格](../../src/app/golden_controller.js#L311)和[读取校验](../../src/domains/netlist/layout_golden.js#L84)需有一致约定。最小方案是对没有图元的普通空模块禁用无意义导出并解释原因，命令给出同样反馈。若需保存空模块设置，单独标记并由源验证。继续拒绝被清空的非空 Whole，保留合法 Search-first Golden 与空路径。

### 70　会话只有模块名失效时，自动示例会覆盖原源文本 · P1 / M / 浏览器，故障注入

先载入可恢复的小设计。在新页面初始化、应用读存储前仅将会话的 `moduleName` 改为不存在的值，保留正确源文本。第一次刷新后进入 compare_demo，原会话键已不含用户实例名，后两次刷新仍是示例。测试只触及临时浏览器会话，磁盘源文件不受影响。正常刷新不需要这个前提。

[启动恢复](../../src/app/input_controller.js#L190)报错后要隔离示例与失败副本的[延迟保存](../../src/app/session_persistence_controller.js#L27)及[离页保存](../../src/app/workbench_storage.js#L22)。建议提供“从保存的源码重新选模块”，不重放失效的选区、路径或覆盖。测试两次刷新、纯粘贴源、损坏源、配额不足、拒绝恢复、明确打开新设计和成功重试。

## D　谁能改动当前工作区

### 71　连续按两次 Esc，挂起的粘贴仍会装入 Timing · P1 / M / 浏览器＋Node，延迟注入

先挂起一次 Verilog 打开，再粘贴 Timing JSON，暂停其 Worker 消息。第一次 Esc 取消打开，第二次 Esc 时活动栏为空。放行 JSON 后状态变成 `Loaded timing pasted timing`，报告挂到了旧示例上。单独测试前景正常结束与取消，识别请求都仍存活，`cancelChannel()` 均为 false。

[探测请求](../../src/application/import_requests.js#L9)在前景忙时只持有独立信号。[粘贴入口](../../src/ui/quick_input_controller.js#L473)需同时验证目标文档及请求归属。建议前景结束后让剩余请求可见且可取消，目标变化或用户取消后拒绝迟到结果。普通无关 JSON 不应中断正在打开的设计。复测新请求、弹窗、无 Worker 及失败日志。

### 72　刚清空 Show Path，旧请求又添回终点 · P1 / M / 命令＋浏览器，延迟注入

执行 `path add start top/a`，发出 `path add end top/y` 后暂停 resolve 消息。点击页面 Clear，已看到 Starts (0)、Ends (0)。恢复消息后命令回报 committed，页面和 `path draft` 重新出现 top/y。

[增删草稿](../../src/ui/show_path_controller.js#L518)等待查询后只校验报告归属。[查询运行时](../../src/app/show_path_lookup.js#L16)已有取消能力。传递信号，提交前校验草稿代次及报告身份。覆盖 add、remove、清空、同侧改词、换侧、换图、明确取消与新请求。用户刚做的更改不能被旧回执覆盖。

### 73　跨层复用草稿时，让途经点变化可见 · P2 / M / 命令，产品建议

从 top/a 到 top/y，中间强制经过另一分支 top/right/foo/A。第一次 `path apply --from top/a --to top/y --through top/right/foo/A --cross-hierarchy` 得到 no-path。直接 `path apply` 仍是 no-path。仅加 `--cross-hierarchy` 变为 complete。`path draft` 没有列出途经点。

[协议说明](../plans/remote_workbench_commands.md#L286)已有两种行为的区分。建议先补[草稿回执](../../src/ui/show_path_controller.js#L505)的根、途经点和实际范围，明确提示[显式切范围](../../src/ui/show_path_controller.js#L244)会丢掉哪些约束。保持现有脚本兼容，若调整默认行为另定迁移。用顺序与逆序途经点、STA 草稿、Compare 两侧核对报告。

## E　日常使用中最容易遇到的摩擦

### 74　用 Tab 离开 File 后，菜单挡住搜索结果 · P2 / S / 浏览器

800×600，打开 File，一路 Tab 到搜索框，键入 `u_j`。菜单仍开着。首行宽度 10%、50% 位置命中 Open design，90% 才命中搜索结果。上一轮 41 已修好 `/` 快捷键，这条路径不经过它。

在[菜单控制器](../../src/ui/toolbar_popover_controller.js#L47)处理焦点移出或搜索获得焦点。不要抢走 Tab 的目标。验收正反 Tab、鼠标、快捷键、File/Settings/Compare 菜单、子菜单和模态返回。用真实坐标验证首行三点。

### 75　出错时 Log 自动打开，错误却被旧筛选藏住 · P2 / S / 浏览器

Log → Phase 选 Layout → 关闭 → 打开不含模块的 invalid.v。抽屉自动打开，看到 0 条错误，取消筛选才看到 1 条。[自动展示逻辑](../../src/ui/process_log_controller.js#L146)保留了筛选。

建议在筛选栏提示“新错误被筛选隐藏”，提供一次点击定位和返回原筛选。复用 `revealFailures` 的序号定位，避免自动改筛选或抢走输入焦点。测试级别、阶段、重复错误、清空及旧条目淘汰。

### 76　复制了 7 条日志，状态却报 0 条 · P3 / S / 浏览器，延迟注入

[Copy](../../src/ui/process_log_controller.js#L89)调用剪贴板前已生成 JSONL，等待期间切到 Error。模拟剪贴板收到 7 行，完成提示 `Copied 0 log entry(s)`。让数量与文本来自同一次快照，避免为计数再复制整批详情。验证复制期间新增、清空、切筛选、拒绝授权，核对 JSONL 的序号及错误归属。

### 77　模块定义被标成上千个“当前实例” · P2 / S / 浏览器

mid 有两个父实例时，两行都是 `aria-current="page"`。top 中实例化 2,100 次 mid，每个 mid 再含一个 child，2,000 行上限内显示 1,000 个 mid。搜索定义后 1,000 行都标为当前，状态栏说 mid 有 1,000 个实例，缺少截断说明。

[高亮判定](../../src/ui/module_hierarchy_panel.js#L158)区分定义命中和当前实例。[导航提示](../../src/app/module_navigation_controller.js#L75)保留树的 truncated。定义态不宣称已有唯一实例，进入后仅一行 current。截断时用“已列出”或“至少”，测刷新、回退与重名路径。

### 78　层次筛选只过滤上半区，下面仍有 1,000 个候选 · P2 / M / 浏览器

沿用 77，筛 `u1997` 时树正确提示查找范围并给出零命中，下面的实例选择区仍显示 1,000 个按钮。双击 child 打开的父实例对话框有 1,001 个按钮（含取消），没有搜索框。

[选择面板](../../src/ui/occurrence_choice_panel.js#L4)复用相同候选来源和筛选规则。给对话框加独立过滤，保留路径、截断提示和取消焦点。先测 2/100/1,000 项的打开和筛选耗时，再决定是否接入连续列表。可用键盘定位最后一条，不能把当前唯一可见项当全局唯一。

### 79　两条关键路径同名同值，打开前无法辨认 · P2 / S / 浏览器

导入单位 ps、两个 ID、相同标签和 slack、分别到 top/y 与 top/z 的路径。两行均显示 `Critical path · Slack -30`，按钮同名，无单位。[工作区](../../src/app/workbench_navigation_assembly.js#L108)传递有效单位，[路径行](../../src/ui/show_path_controller.js#L211)显示目标端点、单位和必要的 ID/来源。测试 ps/ns 合并换算、同名跨根、无 slack、长名称与辅助读屏名称。选择前即能区分，选择后逐项核对实际终点。

### 80　第二个模块解析不完整，打开首模块看不到提醒 · P2 / S / 浏览器，体验建议

在完整 good 模块后追加 `module broken(`。状态显示已载入 2 个模块，当前 Diagnostics 为 0。Log 中已有 `unterminated-module`，切换到 broken 后 Diagnostics 才变成 1。解析器已有容错和证据。

建议借用[全设计诊断汇总](../../src/app/design_diagnostics.js#L1)在导入结果中标明解析警告，提供直达受影响模块或日志的操作。保留当前模块 Diagnostics 的含义。测试多文件、纯信息、部分失败、Compare、重复告警和大批量样本上限。

### 81　Golden 的重命名承诺需要区分单文件和多文件 · P3 / S / 浏览器

[指南](../guide/04-layout-routing-and-adjust.md#L127)说只重命名可以继续使用。实际 a.v + b.v 保存后，只把 b.v 改名 c.v，保持内容与顺序，再载入就报 `Golden belongs to another source`。[多文件身份](../../src/app/design_source_identity.js#L10)确实包含名称。

先修指南和失败提示，说明多来源应保持名称、内容和顺序。测单文件改名、多文件改名、顺序变化、同名模块。保留来源校验。若需要跨文件迁移，应另行证明模块对应关系。

### 82　搜索只查了部分范围时仍可能提示“没有结果” · P2 / M / 浏览器，故障注入

[表达式索引](../../src/domains/netlist/expression_objects.js#L3)有 20,000 条上限。[搜索作用域](../../src/app/workbench_search_scope.js#L115)遇到单侧索引失败会记日志后返回空分区，表达式分支也只把 entries 往下传。[空结果文案](../../src/ui/searchControls.js#L15)未区分缺失范围。

浏览器临时注入 B 侧索引异常。A 仍能查到 u_left，原本能查到的 u_right 变成 “No matches in the current search scope”，Log 已有错误，解除注入后重新命中。建议直接在搜索面板显示侧别、未完成原因和重试入口，保留另一侧已有命中。覆盖真正零命中、部分命中、恢复、旧请求、日志去重和 Live 现有提示。表达式预算分支还需单测，未实测其发生频率。

## F　用工作量和响应时间一起验收

Node 样本以普通对象预热两轮、实测五轮取中位数。计数另跑一轮，通过字段 getter 观察读取次数。浏览器测试用临时页面插桩。共享服务器上的毫秒值用于定位，后续复测应交替跑新旧版本。下表的计时范围彼此不同。

| 编号 | 输入从小到大 | 观察到的工作量 | 同机时间或用户影响 |
| --- | --- | --- | --- |
| 83 | 1 / 6 / 20 MiB，8 次选择 | 各 8 次整份序列化及 8 次存储尝试 | 20 MiB 一轮每次两段同步耗时合计约 42–74 ms，超额后仍重复 |
| 84 | 10 份独立 Verilog | 本地发 10 份，远程发 55 份 | 每次追加都重发旧源，未把发送份数当解析耗时 |
| 85 | 2,000 门定义复用 1 / 100 / 500 次 | 门类型读取 6,000 / 402,000 / 2,002,000 次 | 构图含 Timing 1.99 / 44.17 / 249.84 ms |
| 86 | 32 / 128 / 512 个表达式输入脚 | pin 字段读取 5,977 / 91,465 / 1,447,177 次 | 构图 4.26 / 22.88 / 267.61 ms |
| 87 | 1 千 / 1 万 / 10 万条边 | 单次读取全部边的 target，只返回 1 条 | 连续 20 次查询 0.96 / 6.51 / 86.97 ms |
| 88 | 512 条 STA 路径，点一次 Start + | 观察到重新插入 1,536 个路径行 | 400 ms 观察窗内重建三批，未测整页帧率 |

### 83　选区变了，整份源文本又写一遍 · P1 / L / 浏览器

用大注释和单个 BUF 隔离源码体积。交替点单元和输入端口，间隔 265 ms，超过 [150 ms 防抖](../../src/application/debounced_persistence.js#L6)。6、20 MiB 均已出现超额提示。20 MiB 在 `interaction.log` 中序列化与写入尝试合计最小 41.5 ms、最大 73.7 ms。计时含浏览器调用开销，不等于点击延迟。

分两步做。先按文档版本记住确定的超额失败，保留 Retry save、切换文档与真正恢复的机会。再评估[会话存储](../../src/persistence/session_storage.js#L36)按源版本复用正文，只更新小视图状态。验收旧 v2、写一半失败、刷新、旧副本选择、连续手势和离页，不能混用两版数据。记录序列化字节、写次数、长任务、点击到下一帧 p95、峰值内存。与 70 串行。

### 84　服务器批量导入没有复用已解析前缀 · P2 / M / 命令＋浏览器

对相同十份文件，拦截真实 Worker 的 Verilog 请求，远程 `files import` 的 sources 长度依次为 1 到 10。本地 File 多选每次均为 1。两边都成功。上一轮 16 的[批次解析器](../../src/domains/netlist/parse_runtime.js#L65)可供[远程导入](../../src/app/remote_file_import.js#L174)复用。

每个批次单独持有解析器，完成、失败、取消均释放。十份全成功时目标只传十份新源，另测真实解析次数、索引重建、总耗时和峰值。保持逐文件回执、已提交前缀、同名文件、附件配对、重试及 A/B 归属。

### 85　Navigator 建树已经优化，Timing 找实例仍反复扫描普通门 · P2 / M / Node

Top 复用 Wrapper，每个 Wrapper 定义含 2,000 个普通门和一个 Leaf。打开 Leaf 定义，单条 `@module Top` 时序指向 `u0/sub/b/A`，三档均命中 1 行。[同文件已建立子模块索引](../../src/timing/timing_occurrence_index.js#L54)，[路径枚举](../../src/timing/timing_occurrence_index.js#L177)却再次遍历每个实例的全部门。

优先复用已解析子引用，保留原顺序与无定义时的匹配语义。普通门类型读取次数不应随复用次数线性增长。测同源重名、真实多实例歧义、转义、环、深度和访问预算。核对 56 和 57 的结果、告警与最差值。

### 86　宽单元每处理一个表达式就重推一遍接口 · P2 / L / Node

构造一个有完整模块定义的实例，每个输入脚接 `a & b`。从 128 增到 512 个输入脚，读取量约增至 15.8 倍。[表达式降级](../../src/netlist/expression_graph.js#L136)逐引脚调用[语义推断和形参查找](../../src/netlist/graph.js#L96)。[跨层模板](../../src/domains/netlist/hierarchy_template_builder.js#L39)有相似入口，需分别测量。

在单次构图的相同实例、参数环境和解析器下复用方向证据及按名端口表。对未知单元、位置连接、参数化位宽、缺脚、同名、覆盖、常量和失败降级逐一比较图、警告和顺序。先验证字段访问增长趋近线性，再看时间和堆。

### 87　点一个只有一条连接的引脚，也会遍历整张图 · P2 / M / Node

构造等量节点和边，反复查询末尾单元 A 脚。[引脚选择](../../src/domains/netlist/graph_object_refs.js#L89)查节点后扫描所有边。有总线适配器时还有第二遍。表中使用普通标量合成图，仅测查询函数。

优先评估[现有图索引](../../src/analysis/inspector_graph_index.js#L29)，按需补适配器反查，保留边序和精确引脚匹配。比较首次建索引、后续 20 次查询和新增内存。验收节点/边数组替换与长度改变、Bus/Bits、自环、共享引脚、Single/Compare 和真实高亮。

### 88　编辑一个起点，512 条 STA 路径整批重挂 · P2 / M / 浏览器

用 512 个唯一 ID 的路径，展开 STA critical paths，在候选 a 上点 Start +。MutationObserver 只观察 `#pathTimingPaths`。结果见表。原因是[绘制草稿](../../src/ui/show_path_controller.js#L207)也重写整段路径列表。

与 79 共用行展示。按已生效的报告、侧、单位和来源更新，普通端点编辑的路径重挂目标为 0。切换来源必须正确刷新。测焦点、滚动、展开、旧行误点、切侧、清空以及短列表开销，再决定是否引入窗口化。

## G　工程质量

### 89　Worker 用空值回退或逻辑或取别名时漏检 · P2 / S / Node

对只含 entry.js 的内存模块表执行 [buildModuleGraph](../../tools/module_graph.mjs#L304)。直接赋值或三元表达式会报告两条诊断。下面写法及将 `??` 改为 `||` 均为零诊断。

```js
const W = custom ?? Worker;
new W("/src/missing.js");
new W(path);
```

补[模块图测试](../../tests/unit/module-graph.test.js)，覆盖可达分支、可证不可达分支、局部遮蔽、普通类、SharedWorker、路径不透明、循环和越层。保持静态分析有界。这里测到的是工具检查缺口，未发现实际缺失的生产 Worker。

### 90　把 Show Path 草稿修改与异步提交从面板里分出来 · P3 / M / 工程建议

[面板](../../src/ui/show_path_controller.js#L12)同时负责焦点、DOM、双侧草稿、异步确认和远程命令。72 的增删与显式 Apply 已有不同的过期处理，73 的条件裁剪和回执也在此处。建议在 72、73 的回归稳定后只抽出一个完整职责。

应用层统一管理草稿版本、修改意图、取消和提交前置条件，领域继续解析端点，UI 只处理展示与键盘，命令适配器返回同一份状态。先做无需 DOM 的顺序测试，再复用 72 的真实浏览器与命令回归。保留协议、历史、Log 操作名及 AIG/Netlist 差异，不增加 main.js 行数预算。若修 72 已自然形成这一边界，合并验收即可。

## 直接开始下一轮

按剩余时间选一条。可以在任何一项完成验收后停下，下一轮从记录的下一个未完成任务继续。若单项验证受阻，保留证据并转向独立项。

**短轮，先让界面少出错**

> 阅读 docs/reports/workbench_usability_third_review_2026_12_20.md、AGENTS.md 和相关排障路由。依次完成 74、75、76、68，再一起做 65、66。先用当前版本复现，补旧版能失败的回归，再在行为所属层修复。用 mfs-remote 验证，记录每项改前改后证据、剩余风险和下一项。保护已有改动和专项计划，不提交、不推送。

**长轮，优先保证数据和分析结论**

> 按 docs/reports/workbench_usability_third_review_2026_12_20.md 连续实施。第一批 65、66、67、68、69、70，第二批 55、56、57、58、59，第三批 61、62、60、63、64，第四批 71、72、73，第五批 74–82，第六批 83–89，最后评估 90。先核对最新代码，已修项只补必要回归。73、81 优先改善提示和说明，保留原协议及身份校验。各批按仓库规则完成测试，补工作流失败日志和浏览器断言。可并行处理不同文件，单项受阻继续独立项。每批记录编号、复现、改动、测试、未决风险和下个编号。保留用户改动，不提交、不推送。

**性能专项**

> 依照 docs/reports/workbench_usability_third_review_2026_12_20.md 在 mfs-remote 对照测试 84、85、86、87、88，再核对 70 后处理 83。先复现相同输入和工作量，按优化前后交替运行，给出中位数、p95、峰值内存及结果一致性。先减重复工作，未证明收益的复杂缓存不落地。补聚焦回归、失败/取消用例与必要门禁，逐项记录可复查的结果，不提交、不推送。

### 每批完成标准

- 以 [AGENTS.md](../../AGENTS.md)、[排障路由](../DEBUGGING.md)和[错误日志验收](../SKILLS_AND_RULES.md#L77)为准。小样复现后把断言加入相应单测和[现有浏览器工作流](../../tools/run_ux_tests.mjs)，检查可见对象、下载原件、真实存储或回执的最终结果。
- 真正失败在拥有操作的边界一次记录，保留 `details.error`、operation、code、版本、侧别和任务上下文。核对 Log 详情与 JSONL。部分结果、合法空态、取消和取代分开处理，不记录完整设计。旧任务不能污染新工作区。
- 普通代码改动跑聚焦用例和完整单测。工程边界改动加架构与文档检查。复杂度敏感改动加 benchmark，布局/路由加确定性与夹具。涉及综合设计的解析、推断、图、布局或渲染改动跑严格 47 和完整 282，默认引擎、全图、45 秒、零硬违规、无回退。发布输入变化按[发布验收](../release_acceptance.md)核对 Windows 离线包。

## 本次证据与复查方法

远端目录为 `mfs-remote:/home/wzh/my_code/netlistGraphBuilder/ux_audit3_dub0Enmf`。Linux、Node v24.16.0、Chrome 146.0.7680.164，无头浏览器临时配置，专项探针使用 SVG 和合成输入。未在实际用户设计、Windows GPU 或现场 EDA 连接上复测。工作树同步后核对了 `ffe015e6` 的 src、index.html、styles.css、tools、tests/e2e、tests/unit 和 package.json，排除换行差异后内容一致。

下表对应远端根目录中的同名 `.mjs` 与 `.log`。脚本用于观察基线，退出成功只说明完成采样。复查时可将所需探针复制到另一个隔离副本的项目根，使用 [UX 运行环境](../DEBUGGING.md#L33)配置 Playwright 与 Chrome 后执行 `node 文件名.mjs`。含延迟或失败注入的用例只对测试页生效。计时如受负载影响，以行为、计数和再次测量为准。

| 编号 | 探针 | 注意点 |
| --- | --- | --- |
| 55–58 | `cases`、`timing` | 58 以 cases 的完整 child 声明为准 |
| 59、63、83 | `interaction`、`eighth` | 63 以 eighth 等待 Single 就绪后的恢复为对照 |
| 60–62、64、73、84 | `commands`、`broker2` | commands 只统计 Verilog 的 sources 数组。64 看 broker2 末尾双侧列表 |
| 65、66、68、75、76、80 | `fourth`、`sixth` | 68 读取独立下载页。76 延迟剪贴板回调。80 看 sixth 的完整日志 |
| 67、69、70、74 | `second`、`seventh` | 69 的 SVG 查 seventh。70 在应用启动前注入无效模块名 |
| 71、72、82 | `sixth`、`race`、`partial` | 分别延迟 Worker、制造 Clear 竞争和注入索引异常 |
| 77–79、81、88 | `seventh`、`sixth`、`fifth`、`eighth` | 81 看 fifth 的 rename 段。早期的 20 MiB 上传等待不足，83 已独立重测 |
| 85–87、89 | `counts` | 89 比较诊断数组长度。90 是结合 72 与 73 的结构建议 |

本次只新增检视报告，未改变运行时、测试和发布输入。基线 `npm run test:brief` 共 4,870 项，通过 4,869，失败 0，跳过 1 项 macOS 专属的 Apple lsof 实机检查（`unit.log`、`platform.log`）。`npm run test:architecture` 检查 690 个模块、2,063 条边，缺失、越层和环均为 0（`arch.log`）。`npm run test:ux` 20/20 通过，详见 `dc_runs/ux-OjzA3a/report.json`。以上通过情况仅覆盖原有断言，新发现尚待修复。
