# 内部 AI 实施计划 · Tcl Shell 与 NGB C++ 插件双向联动

目标是让工程师在真实 EDA Shell 打开当前设计、定位逻辑，在浏览器点击后回到同一设计的同一实例做分析，并能安全推进下一次综合。本文定义 T0–T7 的实现与签收。数据提取、快照和性能沿用 [C++ P0–P8](internal_ngb_plugin_ai_implementation.md)。命令练习见 [Tcl 教程](../design/internal_ngb_tcl_tutorial.md)和 [C++ 教程](../design/internal_ngb_plugin_tutorial.md)。

## 直接交给内部 AI 的任务

```text
你在内部 EDA 工具的 Git 仓实现 NGB 双向联动。当前仓是写入目标，NGB 交接包是只读参考。
遵守内部 AGENTS、数据权限、许可、构建和提交规则。禁止外传代码、设计、日志和凭证。
先读交接包 docs/plans/internal_ngb_plugin_ai_implementation.md 与
docs/plans/internal_ngb_tcl_ai_implementation.md，以及对应的两份 docs/design 教程。
若已有 P 节点成果，先复核提交和证据。先做 P0/T0，找到真实命令、解释器、选区和锁，
列出文件、符号、主线程安全点、构建测试命令与能力矩阵。禁止猜 API。随后实际编码和验证。
先交付文件模式练习和真实 DB 首图，再实现 Shell 导航、GUI 点击经 Tcl 回宿主、
版本更新与历史保护、取消、断连恢复、诊断、安装卸载和回退。按下方依赖实施 P 与 T 节点。
HTTP Provider 保持只读，禁止把浏览器内容当 Tcl、Shell 或宿主命令求值。
选区回传限定在授权的当前设计。缺少原生能力时记录具体阻塞，继续独立工作，
不得拿固定样本白名单、Mock、Yosys、单向命令或一次成功回执代替内部双向验收。
每节点两轮检视、修复、复测。记录原始命令、退出码、失败、哈希、指标和证据路径。
本仓允许且已获本地提交授权时，每个完成节点单独提交，只暂存本节点路径，不推送。
不放宽阈值，不跳过必测项。最后给出实际使用命令、验证报告、已知限制和可执行回退步骤。
```

## 一、先划清责任与证据

| 链路 | 可直接核对 | 仍需内部实现或验证 |
| --- | --- | --- |
| 结构与历史 | [C++ Provider](../../examples/yosys_adapter/cpp_plugin/README.md) 在宿主线程捕获不可变快照，回环代理读取快照 | 接入内部 DB、发布时机、线程、停止与卸载。Provider 的版本 SSE 告诉页面有新版 |
| Shell 控制 | [ngb.tcl](../../tools/eda/ngb.tcl) 启动工作台，经配对代理下发命令和订阅工作台 SSE。命令契约见 [workbench_commands.json](../../src/contracts/workbench_commands.json) | 在实际解释器加载、服务事件循环、隔离多页和生命周期。工作台 SSE 承载页面、作业、选区，不能用 Provider SSE 代替 |
| GUI 回宿主 | [Python Yosys QA](../../examples/yosys_adapter/qa_scenario/README.md) 通过 [选择桥](../../examples/yosys_adapter/selection_bridge.tcl) 与 [owner 管道](../../examples/yosys_adapter/owner_client.tcl) 执行受限选择。C++ 联调使用嵌入式 Tcl 和测试样本白名单 | 在真实宿主实现通用的对象解析、授权、选择事务、查询与回执。C++ 参考插件没有 Python owner 管道，也不提供远程执行命令的 RPC |

实施顺序建议为 P0/T0 → P1/T1 → P2、P3/T2 → P4/T3、T4 → P5、P6/T5、T6 → P7、P8/T7。T1 和文件模式导航可先行。C++ P6 单独提供只读服务时允许关闭选区回传，本次联合目标必须完成 P6 的选区部分。缺少授权只能交付已核实的子集。STA、精确位选、跨层穿透和 ordered through 分开声明。

## 二、开发节点

### T0 · 查明真实宿主边界

与 P0 共用一份基线。保存工作区状态、提交、工具链、解释器版本、合法 SDK、安装方式、可运行的原有测试及其结果。在内部仓按忽略规则缩小搜索范围。

```bash
git status --short --branch
git rev-parse HEAD
rg -n 'Tcl_(CreateObjCommand|Init|DoOneEvent|CreateFileHandler|CallWhenDeleted)|Tcl_Main|Tcl_RegisterChannel'
rg -n 'get_cells|get_nets|current_design|current_instance|report_timing|[Ss]election|[Ss]hutdown'
```

在获准的交互解释器检查 `info patchlevel`、`interp issafe` 和 `info commands`。逐一查 `socket`、`fileevent`、`after`、`vwait`、`exec`、`open` 是否可用。命令存在还须用短定时器及受控回环事件证明提示符空闲时谁服务事件。长 pass 中重复探测，记录是否只能在 pass 完成后消费事件。安全解释器受限时使用宿主已有授权通道或外部受管 Tcl 进程，禁止解除沙箱。

**验收**　每个接入点都有文件、符号、调用线程、锁、对象有效期和实测结果。至少追通一个现有命令从注册到卸载、一个实例查询和一次选区读取与恢复。证明错误命令不会改变设计。无法确认写锁安全点时停止真实选区应用，继续验证离线链路。

### T1 · 安装与解释器加载

- 在宿主已有安装规则中放置匹配版本的 Linux 启动器和 `ngb.tcl`。从可信安装根取绝对路径，按解释器实例只加载一次。避免在第二次 `source` 时清空会话表。功能关闭时不依赖外部工作台。
- 优先调用 `::ngb::gui_*`。确需全局快捷命令时先检查冲突，再调用 `::ngb::ExportShellCommands`。注册退出钩子，按所有权撤销本次导入。不得覆盖宿主原有 `gui_start` 等命令。
- 文件模式用带空格路径、转义名、独立输入输出和第二模块练习。启动、配对、打开另一模块、点击实例、拉取选区、停止。验证用户目录与安装目录无关。

**验收**　实际 Shell 冷启动、重复初始化、批处理和禁用功能均通过。现有同名命令触发 `NGB COMMAND_EXISTS` 并保持原实现，缺脚本或不可执行文件明确失败。首次成功导出正好 7 项。捕获 `NGB UNSAFE_ARGUMENT` 并确认拒绝管道和重定向参数。启动失败后能修正配置重试。

### T2 · 一次启动与有序停止

1. 把设计代次、服务身份、状态文件、目标页、订阅、未决任务和资源所有权放在同一会话对象中。复用前核对实际 PID、设计、Provider 和代次。重复 `gui_start` 可能复用原会话，新参数不会切换已有设计。
2. P2/P3 在安全点发布首版，检查非空设计、回环监听和当前 revision。经受保护的机制让启动器继承匹配的 `NGB_PROVIDER_TOKEN`，不得覆盖其他会话的环境。令牌与浏览器配对凭据分开。使用 `::ngb::gui_start -binary $bin -state $state -provider $url`，SSH 端可加 `-headless 1`。每会话用私有目录。配对链接只向当前受权操作者展示，屏蔽终端录制和自动化日志中的敏感行。
3. 区分启动器 ready、页面配对、目标模块首图提交三个状态。用 `pages`、浏览器实际节点、独立 DB 查询和版本共同确认可用。仅用 `::ngb::Connect` 连接既有状态文件时可发 `Cmd`，缺少托管凭据不得订阅事件。
4. 失败时仅回收本次新建的资源。正常停止先禁止新请求、失效代次、取消任务、释放订阅和回调，再关闭本次拥有的 GUI 与 Provider，等待后台退出，最后卸载插件和解释器。低层多会话用显式 state，禁止误停默认会话。

**验收**　10 秒 ready 超时保持原值。测重复启动、错误凭据、非法 URL、状态文件冲突、替换失败、父进程退出、借用会话断开、重启和两会话并存。检查旧会话保留、零凭证泄漏、无遗留监听和孤儿进程。错误凭据要在首次真实请求中验证，不能仅检查启动成功。

### T3 · 打通宿主集合和规范引用

在 P2/P4 映射表中增加两列，分别记录宿主集合如何定位画布和画布引用如何还原宿主对象。以原生只读查询建立独立真值。先把不透明集合展开成逐项值对象，结果不得跨 DB 代次持有裸指针。

| 维度 | 转换与反例 |
| --- | --- |
| 来源 | 记录会话代次、设计、文档、版本、根、模块定义和 `occurrencePath` 数组。两个兄弟实例共用定义时仍须定位唯一。不能按 `/` 分割转义名 |
| 身份 | 区分宿主对象、Provider 的 `canonicalId`、画布 `localId` 和显示名。测中文、空格、美元符、反斜线、方括号、同名异类和参数特化。禁止用替换字符还原名称 |
| 端点与位段 | 保留 kind、terminalId、signalId、左右端及方向。测非零起始位、单 bit vector、正反范围、切片、越界与别名。只能选择整线时明确返回整线与请求位段 |
| 集合 | 测空、单个、多个、重复和一项失效。按规范身份去重，明确整体拒绝或经约定的部分结果。严禁默取第一项、隐式匹配通配符或使用上次有效对象 |

**验收**　每条正例独立验证宿主 → 画布 → 宿主的身份、层级和声明范围。反例不改宿主当前选区。测试报告分别列出精确、整线、不可映射、越界和歧义结果。测试白名单和硬编码坐标不得进入生产映射。

### T4 · 从 Shell 驱动画布

- 先用 `gui_open_module` 打开明确模块，再用 `gui_focus` 一次提交根与深度。用 `gui_show_path -from $starts -to $ends` 提交两端，每类端点为 1–32 个 Tcl 列表项。多根使用工作台已有批量或追加接口，不把集合拼成单个名称。用查询结果构造端点，检查真实输入、输出与预期路径。
- 交互导航显式 `-async` 保存 requestId。依赖上一动作的批处理用 `-wait` 或 `::ngb::WaitJob $id 60000 $state`。确认 `status=committed` 并核实业务结果。单列 `partial` 的边界和原因。未配对时仅为允许的导航使用 `-deferred`，不得指定页面或侧别，只保留最新一条，最长 120 秒、参数合计至多 64 KiB。
- 多页使用 `::ngb::Cmd $state --page $page ...`，Compare 按需加 `--side A` 或 `--side B`。多会话不用默认页推断命令归属。只传独立参数，使用 `list` 和 `{*}`，禁止对来自 GUI、设计或脚本参数的字符串调用 `eval`。
- 确有 STA 时以同一版本的原始报告选负 slack 路径，将关键实例集合映射到 Focused，核对首尾和有序途经点。文件报告用 `gui_load_timing` 单独测。无版本报告无法证明 Live 时序新鲜度。跨层导航、跨层查询、时序叠加分别验证，遇黑盒须显示真实边界。

**验收**　真实浏览器核对目标页、侧别、根、层次、模式、端点和实际可见节点。错误端点应保持原画布与草稿，空路径保留空结果语义，错误层次不得静默落到顶层。多页操作中另一页的视口、选区和版本均不变。命令排队成功不能计为画面完成。

### T5 · 从 GUI 回到真实宿主

1. 在托管会话注册 `::ngb::OnPage`、`::ngb::OnJob`、`::ngb::OnSelection`。同一状态文件同一主题只保存一个回调，多消费者由内部适配层分发。用 `fileevent` 与宿主已有事件泵，批处理在安全位置有界等待。回调只校验、复制必要字段和入队，禁止同步等待 GUI 或访问正写入的 DB。
2. 区分 `gui_get_selection -raw` 的命令回执与 `gui_get_selection -cached -raw` 的最新事件。缓存空不等于已确认清空，缓存不证明当前版本。按会话、pageId、side 和文档隔离，页面切换、断线或新版本使相关队列失效。清空事件只撤销本次挂起操作，是否同步清空工具选区由内部授权决定。
3. 校验事件 `objectRef`、`documentRevision` 与 `sourceScope`。核对 designId、documentId、sourceRevision、rootModuleName、moduleName、occurrencePath 和 `reference`。显式空引用的 Join/Split 跳过。缺字段、来源冲突或位段非法时拒绝操作。用 `reference.canonicalId` 与声明事实解析对象。不得以 `localId` 或拉取的裸名称直接驱动宿主。
4. owner 在真正执行前重查 DB 代次和最新已发布版本。未发布的 DB 变动也要使旧选区失效。历史侧、过期来源和失效设计在任何改动前拒绝。保存旧选区，再原子应用允许的对象并调用原生查询，失败时恢复旧选区并验证恢复结果。恢复本身失败要停止自动回传并留下两次诊断上下文。
5. 用独立 ID 关联本次选择、原生选择集合与查询回执，避免无关 pass 或上次回执抢占。用来源和请求标识防止选区回显触发循环。一个通道只设一个 reader，按 ID 分发。若复用 Python 参考管道，保留每行含 LF 至多 16 KiB、超限丢弃至换行并报告一次、为 shutdown 留槽等约束。

**验收**　做真实鼠标点击与清空，验证事件到达 Tcl，再由宿主原生 API 读回所选对象和查询结果。测试不同页点击、Compare A/B、返回 Single、重复事件、旧回调、断连重放、当前版缺失对象、查询失败和恢复。过期先于名称匹配拒绝，同名对象也不得误选。记录选择次数与原生集合内容，收到回调或单看计数不足以证明对象正确。

### T6 · 并发、取消、刷新与恢复

沿一次会话执行下列序列。工作台 requestId、Provider 请求 ID、owner ticket 和 SSE 事件序号分栏保存。它们没有天然的相等关系。

| 操作 | 必须观察到的事实 |
| --- | --- |
| 保持显示 N，启动长 pass | 记录开始与终态，期间旧图实际能平移、缩放。持写锁不允许同步等待工作台，HTTP 线程不得回读 live DB。单线程宿主如不能中途服务 Tcl，记录延迟并在安全点重验排队事件 |
| 在忙态发读请求 | 对会返回 `PROVIDER_BUSY` 的路径只记录一次 `provider.busy` warning，旧图保留，恢复后重试成功。可读旧快照时核对其版本，禁止把旧结果标成新版 |
| 发布失败，再成功发布 N+1 | 失败不产生伪版本。收到版本事件后仍显示 N，新版仅为可用。拒绝旧点击。显式 Refresh 后核对 N+1 的节点、连接、选区及已绑定的旧 timing 过期状态 |
| 打开 N 与 N+1 的 Compare | 验证两侧各自的来源、结构映射与真实连接差异。历史侧发起选区回传不能改变当前 DB 选区。切回 Single 后侧别不残留 |
| 导航被取代或主动取消 | 排队用 `job cancel`，执行中给原页发 `activity cancel`。核对原作业回执与匹配的在途请求取消，旧响应不提交。下一次导航成功，取消不记 error |
| 事件流断开、回调抛错、关闭页面 | 观察 Last-Event-ID、去重与缓存失效。回调异常隔离后仍能接收下一次。分别调用 OffSelection、OffJob、OffPage，证明不再收到回调。退出再重启，无旧任务或旧对象串入 |

**验收**　每个操作有前后状态和匹配时间线。至少一次旧图操作发生在 pass 完成之前，至少一次发生在视图切换提交之前。时间重叠没有实测到就补测。不得把任意固定延时当作渲染、解锁或作业完成的判定。

### T7 · 联合验收、发布和回退

在同一冻结构建上跑第三节全部适用项。至少覆盖干净安装、重启、已有设计接入、两版比较、异常中断、插件卸载、功能关闭。用同一脚本对照未集成版本，核对综合结果与设计内容，确保 UI 操作没有写入网表。专门验证启动器与 Tcl 脚本版本不匹配时的拒绝或明确降级。

**回退演练**　关闭自动回传和新任务，失效会话，按 T2 逆序停止，恢复原解释器命令与启动配置，切回匹配的旧版或无插件构建。重跑 T0 基线，核实无监听、回调、临时凭据、线程及选区副作用。卸载未能安全完成时禁止强行卸载仍被调用的模块，记录阻塞和受控退出步骤。

**交付**　内部版本的安装说明、真实启动与退出命令、对象映射表、能力矩阵、测试入口、两轮证据、性能报告和已演练的回退方法。将未测项与实际失败分开列出。

## 三、验收命令与判据

### 参考验证

在 Linux 的获准临时副本中执行。按[统一交接说明](../design/internal_ngb_handoff.md)配置离线依赖和验证入口。以下拆分命令用于定位问题。使用 Bash，在同一会话运行，预先设置 Playwright 的入口模块路径和 Chrome 可执行文件路径。安装目录、Yosys 与其 SDK 必须相互匹配。测试用 Python、Node、Playwright 和 Chrome 不构成内部插件的运行依赖。

```bash
set -euo pipefail
command -v tclsh
: "${NGB_PLAYWRIGHT_MODULE:?Set the path to the Playwright entry module}"
: "${NGB_CHROME:?Set the path to Chrome}"
export NGB_PLAYWRIGHT_MODULE NGB_CHROME
test -r "$NGB_PLAYWRIGHT_MODULE"
test -x "$NGB_CHROME"
cmake -S native -B dc_runs/ngb_native -DNGB_BUILD_TESTS=ON
cmake --build dc_runs/ngb_native -j2
bin="$PWD/dc_runs/ngb_native/ngb"
export NGB_NATIVE_BINARY="$bin"
ctest --test-dir dc_runs/ngb_native -R '^ngb-(tcl|shell)$' --output-on-failure --no-tests=error
python3 -B tests/e2e/selection_events_tcl_e2e.py
node tests/e2e/ngb_tcl_shell_browser_e2e.mjs "$bin"
```

两项 CTest 都必须实际列出并通过。事件测试必须包含原生启动器分支，缺少 `NGB_NATIVE_BINARY` 会跳过该项。验证 TCP 事件流断连、畸形消息、回调错误隔离，再核实文件模式浏览器的焦点、选区、路径失败保留和 JSONL。按 [C++ 插件构建说明](../../examples/yosys_adapter/cpp_plugin/README.md)启用插件，使用带 Tcl 的 Yosys。

```bash
: "${NGB_YOSYS_BINARY:?Set the path to the matching Yosys executable}"
export NGB_YOSYS_BINARY
export NGB_YOSYS_PLUGIN="$PWD/dc_runs/yosys_cpp_build/ngb_provider.so"
test -x "$NGB_YOSYS_BINARY"
test -s "$NGB_YOSYS_PLUGIN"
node tests/e2e/yosys_cpp_tcl_e2e.mjs "$bin"
```

对照上一步结果，在联合包或完整 NGB 参考树另跑 Python Adapter 的真实 Yosys 场景。令 `NGB_YOSYS_BROWSER=1`，检查浏览器分支、真实样本与进程退出，任何必测项跳过均不能签收。工作流选择 `all` 才会包含 navigation 和 search。

```bash
export NGB_YOSYS_BROWSER=1 NGB_YOSYS_WORKFLOW_LANE=all
python3 -B tests/e2e/yosys_qa_helpers_e2e.py
npm run test:yosys-adapter
npm run test:yosys-qa-scenario
npm run test:yosys-workflows
node tests/e2e/yosys_qa_helpers_large_e2e.mjs
node tests/e2e/yosys_qa_read_selection_e2e.mjs
node tests/e2e/yosys_qa_history_pages_e2e.mjs
node tests/e2e/yosys_qa_online_large_e2e.mjs
```

### 内部验收与数值门槛

在内部仓新增实际宿主驱动。替换注册、启动、pass、读取选区与真值采集，保留真实代理、浏览器、命令、超时、预算和错误断言。固定二进制、脚本、样本、版本、机器负载、布局器与浏览器。用同一观察端的单调时钟分别记录投递返回、实图可操作、真实点击至匹配 Tcl 事件、宿主回执和最长帧间隔。保留逐项原值，不能混用时间边界或只报最快一次。

| 范围 | 必须满足的结果 |
| --- | --- |
| 真实内部小图 | T1–T6 正反例逐项通过。对照原双向 QA 的 proc 阶段，分别点击寄存器、子模块内算子、多 bit 区间与转义标量网，每次点选到 Tcl 在 200 ms 内，另报原生查询终态时间。别名无独立几何时换有真实连接的专项样本。无请求串用、错选、越权或失败后状态污染 |
| 真实大图在线场景 | 记录同一模块 raw cells 和实际 Whole 节点，两者均 >2,000，实测自动 Canvas。首版开始在线，跨 pass、通知、刷新、手势、回选和停止连续测三轮，完整记录最慢步骤和重叠证据。Search-first 不能充当 Whole 证据 |
| 大规模 Shell 专项 | 完整树使用 `npm run test:large-shell` 等原入口。百万级样本冷启动配对到局部首绘 <1,000 ms、JS Heap 峰值 <300 MiB、不拉取整图。10K Whole 与 200 门局部查询的投递最大值 <30 ms、局部首帧 p95 <400 ms、帧间隔 p95 <20 ms、TBT <50 ms、选区返回 p95 <100 ms、交互调用无额外启动器进程 |
| 取代与繁忙 | 5 次导航投递合计 <500 ms，前四项终态取消，在途 trace 按 ID 取消，最后一项唯一提交。忙态测试帧间隔 p95 <20 ms，保留原图和可恢复诊断。小图或 Mock 不能替代真实大图 |
| C++ 资源与性能 | P7 全部门槛不变。连续两批各五轮，每轮 C++ 已发布查询 p50 < 同口径 Python 的 0.5 倍，预热后与发布后两次完整进程树 RSS 都低于 Python。单报 Shell 返回速度不能签收插件性能。无同口径基线记为未验收 |
| 变更与发布 | 执行内部构建和回归。若同时修改 NGB 产品，按对应仓规则追加单测、架构、文档、协议及发布检查。涉及综合网表路径必须另跑 `npm run test:mapped-cases`，严格 47/47 及 proc/coarse/mapped × Bus/Bits 282/282，全图每项 45,000 ms，零硬违规和零回退。原有 Overview、复杂度、发布及更严的内部限制全部保留 |

各行使用自己的样本和指标，实际脚本未测到的条目补探针或标未验收。禁止把命令退出 0 当作所有场景达标。缺少工具、输入、测量或权限均列具体阻塞，保留失败轮和首轮结果。

### 诊断、两轮复核和移交

遵循[错误日志规则](../SKILLS_AND_RULES.md#7-错误日志开发与验收要求)。Tcl 用 `catch` 捕获返回值和选项，按实际存在的 `-errorcode`、`-ngbdetails`、`-ngbreceipt` 分类，保留原错误传播。测试损坏回执 `INVALID_RECEIPT`、丢失会话、回调抛错、错误端点与宿主恢复失败。超时后先按原请求号查状态，禁止无条件重复执行。

工作台失败在拥有操作的边界记录一次，含 operation、code、请求、文档、版本、页面、侧别和 `details.error` 中可用的原始栈及 cause。在实际浏览器打开 Log 详情并导出 JSONL，逐项核对同一事件的归属、恢复结果和脱敏。Tcl 本地失败检查 Shell 自身诊断，不虚构工作台日志。取消和正常空结果不记 error，日志接收端故障不能掩盖原异常。禁止保存令牌、配对链接、完整网表或未脱敏的事件。

每个节点单独执行以下两轮。若修复改变了已测路径，重跑受影响的验证，再检查最终差异。

1. **契约与所有权复核。** 从实际调用方查命令、对象来源、线程、锁、权限和错误分支，先复现一个反例，修复后复测正反例。
2. **独立复核。** 从另一个入口检查回执与实际副作用，在新会话重跑专项和对应集成。复查断连、过期、异步串用、资源回收、日志脱敏及旧流程。两轮后检查 Git 状态和暂存差异，按授权提交明确路径。

在内部执行记录为每个节点填写以下内容，接手时先复核基线和前次未通过项。

```text
P/T 节点、依赖、状态、内部 HEAD、参考版本、构建和样本哈希
真实宿主文件与符号、权限、安全点、作用域及不支持的能力
正向与失败注入步骤、期望、原生实测、画布实测、回执和脱敏证据路径
两轮各自的问题、修复、复测命令、退出码、数值与原门槛
未测项与阻塞、回退结果、本地提交、下一步
```

联合签收要求 P0–P5、P6 选区部分、P7–P8 与 T0–T7 均有真实证据。可选能力单列结果。参考示例、内部功能、资源目标和发布结果分别报告，任何未达标项不得并入“全部通过”。
