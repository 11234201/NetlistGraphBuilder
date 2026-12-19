# 百万门 Shell 协作实测记录

2026-12-12。S0 至 S3 已完成专项验证，S4 仍有性能指标超限。代码留在独立工作树 `codex/large-shell-1m-1212`，未合入原分支。基线为 `e9315415`。集成时已快进至另一项 Yosys 在线测试工作的 `89099262`，保留了双方的协议校验、按方法缓存和用例，原有依赖画布完成的 QA 调用显式等待。合并后的在线大图连续会话通过。

## 如何复测

- 语料准备、SHA-256、综合脚本与环境变量见[准备指南](../../tools/prepare_1m_benchmarks.md)。旧版耗时见[基线](../experiments/baseline.md)。日常运行 `npm run test:large-shell`。真实 Yosys 另跑 `npm run test:large-shell-yosys`，外部芯片依次跑 `npm run test:large-corpus` 与 `npm run test:large-shell-real`。
- 远端根目录为 mfs-remote 的 `/home/wzh/my_code/netlistGraphBuilder/large_shell_1m_1212`。集成副本在 `integrated/`，设置 `NGB_LARGE_LAUNCHER=$PWD/build/native/ngb` 和 `NGB_LARGE_CORPUS_MANIFEST=$PWD/../dc_runs/benchmarks_1m/port_directions/manifest.json` 可使用实测的 Native 程序和修订了模块端口方向的索引。两份原网表与数据库保留在服务器上。
- 下文的日志名均相对 `integrated/dc_runs/check/`。Linux 报告在 `integrated/dc_runs/large_shell/<场景>-<设计>-<后缀>/report.json`，Windows 报告在 `windows/dc_runs/large_shell/`。每次测试新建目录。用日志中的后缀匹配报告，不按目录时间挑选最快一次。
- 时间单位均为毫秒。提交从 Node 向 Tcl 写入命令计至拿到请求号，首帧计至渲染回调后第二个动画帧的通知到达 Node，含进程通信开销。配对计时从浏览器发送 join 起，浏览器打开前的两秒延迟单独验证。JS 堆峰值为动画帧采样，不含原生进程内存。默认布局为 AnchorLayered。

## 交付与边界

| 工作包 | 已验证的行为 |
| --- | --- |
| LS-01、02 | 两个真实网表的哈希和展开计数、按需生成的 1,024,000 门代理、10K 热点、220 个黑盒和改造前合成及 Yosys 基线 |
| LS-03 至 05 | 主动同步上下文，正常任务后立即长轮询。原子聚焦和路径、按页面和侧别取代旧任务、延迟意图、page 和 job 事件在 Node、Python、Native 同测 |
| LS-06、07 | 可选能力、顶层目录、最多 16 个模块的有界 LRU、服务端分页、规范引用直达局部图、忙态和显式刷新。旧 Provider 无新能力时保留兼容流程，声明层次且已知模块数大于 64 时也可按需读取 |
| LS-08 | 托管会话回环提交、默认异步、事件回放、选区缓存、异常回执与回调错误。批处理可用 Tcl `-wait` 或 Python `async_mode=False`。仅连接状态文件的 Tcl 客户端保留命令管道 |
| LS-09、10 | 四组专项浏览器测试、真实 Yosys 持锁场景、两份外部网表的只读索引和实际浏览器回放。保留失败退出码和诊断 |

协议与使用方法见 [Live Provider](../design/live_data_provider_contract_v1.md)、[工作台命令](../plans/remote_workbench_commands.md)和 [Shell 指南](../guide/11-shell-bidirectional-workflow.md)。写锁期间不要同步等待 GUI。跨层端口位选仍使用 net 引用，未载入的子模块无法展示完整画外连接。

## 动态回归结果

Windows 使用独立离线包、真实 Tcl 和 Chrome。Linux 使用 mfs-remote。复测时 96 个逻辑核在 3 秒采样内整体空闲约 0.1%，负载约 102。因服务器持续饱和，另以 Windows 复验，两个平台的结果分开保留。下表来自 `windows/dc_runs/win_check/suite3.log` 和 `large_final.log`。

| 代理场景 | Windows | Linux | 原门槛 |
| --- | ---: | ---: | ---: |
| 配对至局部锥 | 91.93 | 644.10 | < 1,000 |
| 配对至跨层路径 | 173.39 | 1,203.26 | < 1,000 |
| 五次快速投递 | 14.72 | 51.44 | < 500 |
| 忙态帧间隔 P95 | 6.20 | 25.60 | < 20 |
| 交互提交最大值 | 3.50 | 19.66 | < 30 |
| 局部图首帧 P95 | 275.22 | 1,162.04 | < 400 |
| 手势帧间隔 P95 | 6.40 | 61.00 | < 20 |
| 总阻塞时间 | 0 | 204 | < 50 |
| 点选回传 P95 | 89.22 | 290.99 | < 100 |

Windows 四组场景通过。Whole 显示 10,006 个节点，随后五次聚焦和五次 200 门路径的命令管道启动次数为零。两端都验证前四项取消、第五项独占画布。为核对 Provider 取消号，另一次逐个等到请求在途再提交，Windows 用时 110.24，Linux 用时 622.01。Worker 投影与 RPC 串行，另用在途路径验证 Worker 被终止。收尾先关闭页面再停服务，关闭后复查错误。不存在的目标按预期留下唯一一条 `OBJECT_NOT_FOUND`，Process Log 和 JSONL 均核对请求号和脱敏。

Linux 真实 Yosys 测试 `large_yosys_final.log` 在 2 秒持锁期间只记一次 `provider.busy`，旧画布可用，显式刷新从 rev 6 切到 7。手势帧间隔 P95 为 98.50，超过 20。代理另外验证时序过期和只刷新当前局部图。Yosys 参考适配器使用 v1.0，未宣称具备代理的时序或懒加载能力。

## 两份真实芯片

本次 bp_quad 用服务器现有的 ORFS 衍生目录与 Yosys 0.53 显式综合，耗时 39 分 32 秒。保留了 495 个可达模块定义和 1,037,494 个展开叶单元。未执行完整上游 make 流程。netcard 提取自官方归档的完整 Verilog 成员，共 982,258 个单元，两个不同长度的归档前缀得到相同文件。未验证整个压缩包。两者的具体来源、哈希和缺失连接计数见[准备指南](../../tools/prepare_1m_benchmarks.md)。

最终回放使用 `real_cache_1.log` 至 `real_cache_3.log` 对应的三轮连续测试。提交取每轮延迟聚焦与局部路径两次返回的较大值。表中堆为 MiB。跨轮出现超限即保留为未稳定达标。

| 设计与报告后缀 | 配对至局部锥 | 提交 | 路径绘制 | 搜索 | 堆 | 结果 |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| bp_quad V1WDkb | 633.73 | 13.56 | 292.71 | 240.69 | 19.01 | 通过 |
| netcard APTcck | 984.40 | 17.14 | 323.87 | 985.46 | 16.95 | 通过 |
| bp_quad qUY3q7 | 642.63 | 31.17 | 293.32 | 262.93 | 19.51 | 提交超出 30 |
| netcard U79LG9 | 967.65 | 14.80 | 297.20 | 979.73 | 17.93 | 通过 |
| bp_quad 5YbgSn | 782.16 | 13.20 | 327.15 | 313.20 | 19.01 | 通过 |
| netcard 6ffJFM | 897.30 | 16.24 | 327.71 | 985.94 | 18.67 | 通过 |

六次均无 `includeLeafCells:true`、预算超限或意外错误。bp_quad 通过四层实例路径定位，顶层 Overview 为 18 个节点和 8 条边。netcard 通过真实局部路径、搜索点击复用同版本锥和两页各 30 条互不重复的结果。较早的 netcard 记录有配对超过 1 秒或提交超过 30 毫秒的情况。早期探针先停服务，部分报告在断开时多出两条 `PAGE_UNAVAILABLE`。最终三轮均在收尾后复查日志。早期 `real_paging_*.log` 的测试错误假定同一局部图必然重复查询，现已校验缓存命中与重绘一致。

只读 SQLite 验证器仅能追踪同一实例内有方向的标量引脚。它忽略 assign、常量和复合信号，不提供跨层追踪、完整 STA 或动态版本。两份芯片尚未验证真实跨核路径、动态优化或真实时序刷新。代理和 Yosys 分别提供其他场景的证据。

## 仓库门禁

- `npm test` 为 3,835 通过、0 失败，跳过 1 项仅适用 Darwin 的 lsof 检查。架构扫描 607 个模块、1,729 条依赖，未解析、越层和环均为零。结果见 `test_final.log`、`combined.log`。
- `final_hosts.log` 中三端协议 63/63、三端事件、Live Provider、Provider 安全及浏览器检查通过。三端验证使用重编译后的 Native 程序。Linux Python 客户端 5/5，Windows 跳过 Linux 专用启动用例。Tcl 事件、选区、Process Log 和 JSONL 已实测。
- `npm run benchmark` 的 1,024、4,096、8,192 门用例无硬违规。`npm run benchmark:frontend` 通过，报告在 `integrated/dc_runs/interaction-1797088567585/`。专项大图时延另外判断。
- Windows `npm run test:mapped-cases` 使用哈希核对后的同批输入，严格 47/47、完整 141 份 × Bus/Bits 282/282 通过。保持全图、45 秒上限、无回退和零硬违规。见 `windows/mapped.log`、`windows/netlist_stages_report.json`。Linux 严格用例 6 项超时，另跑的完整矩阵 268/282，14 个超时均在 mapped 阶段。dp_003、sop_011 仅 Bus 超时，dp_018、dp_019、dp_020、sop_004、sop_014 和 sop_015 两种模式都超时。见 `mapped.log` 和 `matrix.log`。
- Native 其余 9 项通过。`ngb-cmake` 在 CTest 120 秒限制内未完成，同一脚本以 Clang 14 和 Unix Makefiles 单独运行通过。单独执行的记录在远端根目录的 `broker/dc_runs/sweep-make.log`。
- 本次 `release:windows` 使用 `-SkipTests -PackageSuffix large-shell-check` 生成离线验证包，检查了 ELK 许可证，测试单独执行。ZIP 的 SHA-256 为 `241caf6a41fbbb460605a979a7c1b226a94b14a9d7b12dd693709f419c325e8e`。未执行整套 `test:release`，未发布。

后续在空闲 Linux 节点保留原始时间限制，串行复测动态场景、完整 mapped 矩阵和 CTest。若高负载与空闲时均超限，按浏览器和 Provider 计时进一步定位。正式合入前仍需完成 S4 验收。

## 2026-12-13 两轮代码检视

本节记录在同一独立工作树上继续修复后的结果。前文保留 12 月 12 日的原始测量。新增 Linux 日志相对 `integrated/dc_runs/check/review/`，Windows 日志见 `integrated/dc_runs/check/windows/dc_runs/win_check/review_suite.log` 和 `review_release.log`。

### 第一轮

- 三端 Broker 在确认页面、任务和授权状态后才更新上下文。修正延迟意图在执行时报告的版本、取消回执与过期连接处理。Tcl 和 Python 校验失败回执中的请求号和 SSE 帧身份，错误回执不能污染选区和重放游标。
- 保留路径端点的转义名与位段，拒绝跨设计引用和失效来源的缓存命中。同一版本刷新会把目录首页之外的当前模块重新绑定到有效连接。翻页只使用发出游标的原查询和来源。
- `search_before.log` 的深层刷新、跨来源游标两项失败在 `search_after.log` 修复后通过。首轮集成 `combined1.log` 中 113 项定向单测、Python 5 项、Tcl 4 项、三端协议 63 项全部通过。

### 第二轮

- 模块同名时按当前顶层搜索，切换顶层后拒绝旧游标，关闭搜索即取消在途请求。页面连接过期会同时停掉工作和取消通道，注销订阅，保留一次原始错误。修复过期订阅确认覆盖较新的手动时序刷新、CR 分隔事件、游标循环与目录启动失败后的状态恢复。
- 真实网表适配器对直连目标优先检查端点，分批遍历兄弟实例，方向不明时保留边界信息。索引完整写入后才发布，失败可重试。现有 SQLite 格式不变，浏览器复测使用已登记的两份索引，索引器改动另用小型夹具验证。
- 收紧浏览器探针，检查版本号完整匹配、短暂提交的旧画布、丢失或重复诊断、隐式全图读取和选区缓存启动进程。新增的三个失败用例见 `r2_before.log`，修复后 `r2_after.log` 的 126 项通过。首遍全量测试发现旧 SVG 用例把空闲取消通道模拟成页面过期。改为等候长轮询取消，保留重发两次相同回执、仅执行一次和零下载断言，补查断连及原始错误。复验 `retry.log` 为 33/33。

### 修复后复测

- Windows 独立验证包 SHA-256 为 `d0bb1d4150f8074919fa833d4f738fc4c99bfc8ff53be8a03eb512d2983aab52`，包含 ELK 许可证。四组动态测试通过。10,006 节点画布提交最慢 6.10 毫秒，局部首帧 P95 为 186.22 毫秒，帧间隔 P95 为 6.40 毫秒，选区回传 P95 为 90.27 毫秒，总阻塞 0 毫秒，未启动额外命令管道。
- Linux 原生程序重新嵌入浏览器资源后，两份真实输入在 `real2.log` 与追加检查的 `real_refresh.log` 均通过。后一批 bp_quad（tOkKoZ）和 netcard（mQg99V）配对至局部锥为 665.56 和 971.95 毫秒。bp_quad 在第四层刷新同一版本后再次聚焦，使用新请求，206.74 毫秒内恢复同样的根、节点和边数。netcard 仍复用同版本锥缓存且翻页无重复。
- `special2.log` 和 `native2.log` 包含探针、索引、Live Provider、三端安全和事件检查及 Tcl 浏览器验证。两轮修复集中在实时来源、工作台、Shell 与外部验证工具，未修改静态网表的布局和路由算法。前文的完整 mapped 矩阵属于修复前的实测记录。
- 本轮真实 Yosys 的 3,547 节点并发测试在 `yosys2.log` 留有失败记录。忙态与 JSONL 检查、rev 6 至 7 更新通过，手势帧间隔 P95 为 111.2 毫秒，超过 20 毫秒上限，五次长任务累计阻塞 370 毫秒。同机同版本 Chrome 空白页、不输入手势时的三段 1.6 秒采样 P95 为 17.1 至 17.3 毫秒（`idle_frames.json`）。空白页不包含画布、交互和 EDA 工作负载，无法据此分离各自开销。此项仍待定位，不归因于单一因素。
- 为定位帧延迟，在独立进程中用 Chrome CPU Profiler 仅采样真实 Yosys 测试的手势区间。2,208 毫秒内观察到 12 次平移、7 次缩放。按样本间隔累计，Canvas 绘制回调约 278 毫秒，包含视口查询约 114 毫秒、概览布线约 107 毫秒。记录只保留按函数聚合的采样结果，见 `yosys_profile.log`。此次带采样开销的运行帧间隔 P95 为 66 毫秒，仍未达标。采样无法区分浏览器内部、合成和操作系统调度开销，不能直接把每帧耗时归给其中一个函数。
- 发布检查要求 Python 投影套件至少通过 16 项，补测缺少两秒持锁边界检查的旧报告会被拒绝。`release_counts.log` 记录了 16/16 项 Python 实测和 9/9 项发布检查单测。
- `npm test` 在 `unit_final.log` 中仅有时序标注计时失败（1,000 单元、5,000 时序点，518 毫秒，要求低于 500 毫秒）。按原门槛全量重跑，`unit_confirm.log` 中 3,851 通过、0 失败，仅跳过 1 项 Darwin 专用的 lsof 检查。两次记录均保留。

## 2026-12-13 对 3e1197ce 的两轮复检

本节只记录该提交之后的改动。下文日志位于 mfs-remote 的 `/home/wzh/my_code/netlistGraphBuilder/large_shell_1m_1212/integrated/dc_runs/check/review_3e1197ce/`。浏览器测试仍使用原门槛。

### 首轮复现与修复

- 目录查询在渲染前即可由对应的远程活动取消。查询返回时重新核对活动文档、版本、模块与实例路径，保留转义名，拒绝来源冲突的引用。新增四例在 `nav_before.log` 全部失败，修复后 `nav_after.log` 的 78 项全部通过。
- 实时来源按握手约定限制响应字节数。安装同版本快照失败时保留旧连接。搜索返回其他种类或实例路径时记录作用域错误，并区分超出预算的情况。
- Node、Python 和 Native 在原命令完成后清理尚未批准的内部取消命令。Native 断连回执保留命令执行版本。修复 Python 超时误分类、异常选区回执和重复等待，以及 Tcl 相对路径误用命令行的问题。

### 第二轮竞态与错误处理

- 浏览器等待执行授权期间即可收到取代请求。延迟回包和丢包重试都只执行最新导航。两例在 `grant_before.log` 均失败，修复后 `grant_after.log` 记录 157 项单测、11 项客户端测试通过。
- 关闭搜索或翻页时清空旧键盘目标。保护原始搜索异常，避免排队中的视图通知取消同范围的显式时序刷新。Compare 一侧标记时序过期失败时仍处理另一侧。Tcl 和 Python 的旧事件订阅回调不能干扰新连接。
- 三端在修改页面或回执前拒绝无效消息并记录一次原始错误，事件摘要过滤不合法的错误码。`integrated_audit.log` 的 63 项断言通过，但 `counts.log` 多出一次 Native 断连警告。测试收尾现等到两个订阅均收到页面离开事件才关闭，并逐条核对重放与实时事件。保留断连诊断，未放宽计数。

### 集成结果

- `release_live.log` 和 `client_browser.log` 覆盖 Live Provider 的 10 个浏览器阶段、日志详情与 JSONL、客户端核心 API 和工作台回归。`build_protocol.log` 中 Tcl 事件 4/4、三端选区 3/3 及 Tcl 浏览器流程通过。另在同级独立副本 `broker/dc_runs/round4_ctest.log` 验证 Native 两项测试。
- Windows 离线验证包使用 `-SkipTests -PackageSuffix shell-review4-final` 单独打包，含 ELK 许可证，SHA-256 为 `5b4d0cf2f6bf02280c6d7785e37ee63f6635fec70f2237351272fa7eb3aba431`。四组动态场景通过。10,006 节点画布提交最慢 4.17 毫秒，局部首帧 P95 为 159.77 毫秒，手势帧间隔 P95 为 6.30 毫秒，阻塞 0 毫秒，选区回传 P95 为 89.95 毫秒。记录见 `windows/dc_runs/win_check/review4-final_suite.log`。
- `final_rebuilt.log` 确认重新编译了 Native 入口，6 项索引测试与两份真实网表均通过。bp_quad（57KSTn）和 netcard（IJT3eh）配对至局部锥为 643.23 和 923.10 毫秒，最慢提交为 27.78 和 15.28 毫秒。
- Linux 真实 Yosys 测试 `yosys.log`（jbzTG0）仍未通过。3,547 节点画布保留，忙态只报告一次，版本 6 可刷新到 7。手势帧间隔 P95 为 91 毫秒，超过 20 毫秒，总阻塞 286 毫秒。S4 尚未验收。本次未调整静态图布局和路由，未重跑 mapped 矩阵或整套发布验收。
- 收尾修复后，`replay_audit_1.log` 和 `replay_audit_2.log` 连续两轮三端协议 63/63，分别用发布检查的 `collectDiagnostics` 和 `diagnosticMismatch` 复查，两个 `_counts.log` 各 56 项完全匹配。架构扫描 607 个模块、1,729 条依赖，无未解析引用、越层或循环。
- 首遍 `npm test` 仅时序标注计时超限，1,000 单元和 5,000 时序点耗时 514 毫秒，目标低于 500 毫秒（`unit.log`）。原门槛全量重跑 3,864 通过、0 失败，跳过 1 项 Darwin 专用检查（`unit_confirm.log`）。

## 2026-12-16 层次浏览、同定义实例与局部时序

基于 `2e26659c` 加本次测试改动，在 mfs-remote 的 `/home/wzh/my_code/netlistGraphBuilder/hierarchy_1m_2e26659c_tVIvJkCZ` 实测。Native Release、Node 24.16.0、Tcl 8.6.12、Yosys 0.53、Chrome 146、默认 AnchorLayered。复测环境变量见[准备指南](../../tools/prepare_1m_benchmarks.md#层次浏览与时序专项)。本轮只查看层次、局部图和选中模块，未展开或绘制百万节点 Whole。

### 三轮验收

同一份代码另外用默认调度运行 `npm run test:large-shell-hierarchy`，报告为 `dc_runs/large_shell/hierarchy-suite-FzyLr8/acceptance.json`，日志为 `default-final.log`。结果 4/6。后台平移和缩放的帧间隔 P95 依次为 20.1、19.6、20.3 ms，总阻塞均为 0。第一、三轮达到或超过 20 ms，均按失败处理。离散操作均通过。默认调度下手势延迟尚未稳定达标。

`taskset -c 24-31 npm run test:large-shell-real` 在同一 NUMA 节点的八个物理核上运行。六项索引测试、原 bp_quad 和 netcard 回放、两条新增流程各三轮均通过。终端日志为 `real6.log`，报告为 `dc_runs/large_shell/hierarchy-suite-MYS1jJ/acceptance.json`。下表为三轮中各项最慢结果，单位为 ms，时间含 Shell 通信或 Playwright 操作等待。

| 阶段 | 真实 bp_quad | Yosys 层次用例 | 上限 |
| --- | ---: | ---: | ---: |
| Tcl 启动到首图 | 1945.5 | 2943.4 | 5000 |
| 其中配对到目标可见 | 193.3 | 545.5 | 1000 |
| 后台从原始 Verilog 重建索引 | 9220.0 | — | 60000 |
| 异步投递 / 再聚焦 | 9.7 / 75.2 | — | 30 / 400 |
| 打开目录 / 展开下一级 | 162.8 / 92.0 | — | 500 / 500 |
| 打开顶层 / 单独打开子模块定义并聚焦门 | 107.6 / 358.0 | — | 1000 / 1000 |
| 点选实例或进入子实例 | 295.0 | 251.1 | 1000 |
| 进入 Compare / 应用两侧选择 | — | 909.4 / 153.5 | 2000 / 1000 |
| 查看时序 | 306.9，含选门与聚焦 | 124.0 选门，99.8 切页签 | 每步 500 |
| 导入外部报告 | 365.3 | 376.8 | 1000 |
| 刷新 / 忙态保留旧值 / 恢复 | 212.1 / 116.0 / 173.6 | — | 500 / 1000 / 1000 |

- 真实输入含 495 个可达定义、1,037,274 个标准单元、220 个 SRAM 宏。用已校验索引打开 `dram_link/cord_fifo/unhardened_fifo/ft`，同时由测试进程重建索引。手势与 Tcl 再聚焦必须早于重建完成。核对新旧输入身份后切换索引。首图时间不含测试资产登记和初次建库。
- 目录逐次点选 `btc_bp` 与 `btc_host`，核对同名 `_06_/ZN`。换库后在 `repeater_0__next_bypass_repeater` 下进入 `A_to_B` 与 `B_to_A`，核对 `_13_/ZN`。两对均执行 A→B→A，只有四个实例和一个单独打开的定义读取完整叶图。检查六次已知缺失驱动告警及一次注入的忙态，无额外告警与错误。
- Yosys 实测最后版本有 1,048,580 个展开 NAND2_X1。左右手选父模块后进入同定义的 `bank_east/u_lane` 与 `bank_west/u_lane`，交换后仍分别读到 −0.375、+0.125 ns。回到父图时两侧各出现一次预期的深层引脚未匹配告警。重新进入后图、面板和 Tcl 一致。时序由预制报告和测试 Provider 提供，未进行 STA 求解。

### 开发中发现的限制与失败证据

- 先导入再重开模块定义的试验见 `checkdef.log`、`dc_runs/large_shell/hierarchy-bp_quad-5pP50y/report.json`。从实例切换到定义后，原局部标注没有保留。正式用例覆盖先打开定义、确认没有串入实例值、再导入模块报告，显示 −0.125 ns。Yosys 用例定义数较少，按需模式下的祖先报告投影仍需单独验证。
- 在快速切换后直接写入时序曾出现 `STALE_DOCUMENT`，现先经 Tcl 查询实际提交的两侧路径和版本。用例保留了这一步的时间和断言。未修改产品同步逻辑。
- 初期将切图也作为连续手势计时，`real2.log` 对应的报告出现 33.3 ms 的帧间隔 P95 和 Compare 长任务。现对切图同时限制操作完成时间、帧间隔和阻塞占比，另在解析期间执行真实平移与缩放。早期 1.6 秒探测见 `real3.log`。改成 3 秒后，`real4.log` 在 CPU 0–23 上三轮 P95 为 20.1、20.4、20.1 ms，均超过原标准。固定 CPU 24–31 后，`real6.log` 记录 19.4、19.8、19.3 ms，最长帧 31.7 ms，总阻塞均为 0。阈值仍为 P95 小于 20 ms，结果对执行环境敏感。

## LS-11 原始输入和真实实例时序验收（2026-12-16）

同日第二阶段在上面的 Linux 工作目录基于 `2e26659c` 加工作区改动重新构建 Native。`npm run test:large-shell-real` 使用默认调度，未固定核心。`prod-hier2.log` 中真实微型电路、六项索引检查、原 bp_quad 和 netcard 回放均通过，`dc_runs/large_shell/hierarchy-suite-VU0VUo/acceptance.json` 为 **9/9 通过**。保留三份 OpenSTA 原始报告 `ejHz29`、`go0Lkz`、`LDpxvW`。各轮都是新 Tcl、浏览器、索引目录和 STA 进程，文件系统页缓存未强制清空。

### 从打开到查看

Tcl 的 `gui_start -hierarchy` 只接受已保留层次的命名引脚结构网表。这组从 `bp_quad.v` 直接建立目录和新索引，使用同一份原始 Verilog、Nangate45 标准单元库、22 份 SRAM 库及 `bsg_chip.sdc` 交给 OpenSTA 2.6.2。未向服务提供已有 SQLite 或预制时序。核对 495 个可达定义、1,037,274 个标准单元、220 个宏及输入 SHA-256。GUI 首图为 18 个节点的层次概览。索引准备后即可查看具体模块、选择实例，STA 仍在后台运行。

下表为三轮最大值，单位 ms。首个目录与首图从创建 Tcl 进程计时，配对地址耗时从调用 `gui_start` 计时，结构和 STA 从后台服务开始计时。自动标注从 Shell 观察到就绪至当前实例图上标注可见计时。两个后台任务并行，不能累加。各项按未取整值严格检查。

| 原始输入场景 | 三轮中最慢 | 上限 |
| --- | ---: | ---: |
| Tcl 启动 / 返回配对地址 | 20.45 / 1418.96 | 1000 / 5000 |
| 首个目录 / 首个层次图 | 3457.25 / 3694.51 | 5000 / 5000 |
| 配对请求到目录可用 | 303.07 | 1000 |
| 完整结构索引 / 全设计 STA 就绪 | 6236.28 / 59998.47 | 60000 / 60000 |
| 打开模块并看到内部单元 / 切换实例 | 292.64 / 245.32 | 1000 / 1000 |
| 打开目录 / 展开一级 / 选择一侧 | 163.34 / 95.50 / 116.70 | 各 500 |
| 就绪后自动显示 / 显式刷新 | 835.82 / 180.79 | 1000 / 500 |
| 异步提交 / 聚焦 / 本地 Tcl 时钟 | 6.80 / 126.37 / 0.60 | 30 / 400 / 100 |
| 进入 Compare 并看到两侧时序 / 退出 | 1749.78 / 200.08 | 2000 / 1000 |
| 选门并查看 Timing / Shell 读取引脚 | 224.17 / 127.25 | 500 / 1000 |

三次 STA 就绪分别为 53,538.59、56,997.43、59,998.47 ms。第三轮距上限仅约 1.53 ms。首次 Compare 最慢 1,749.78 ms，之后互换与比较深层实例均在 367 ms 以内。解析期间连续平移缩放 3 秒，三轮帧间隔 P95 为 19.8、19.6、19.8 ms，最长 26.9 ms，累计阻塞均为 0。离散切换 P95 最大 33.3 ms，最长 83.4 ms，阻塞占比低于 1%。浏览器 JS 堆采样峰值 37.57 MiB，未统计 OpenSTA 和索引进程的内存。

### 同一定义在不同实例下的数值

独立执行 [OpenSTA 参考脚本](../../tests/e2e/opensta_reference.tcl)，使用单线程原生报告核对后台双线程查询。8 个时钟，全设计最差 setup slack 为 −143.368084 ns。此设计存在时序违例。表中是选定引脚各自最差受约束 setup 路径的数值，单位 ns。每轮在单图、双图、左右互换及第二对实例中共核对八次，AT、RT、Slack 与独立参考的偏差均小于 0.00001 ns。

| 实例与引脚 | AT | RT | Slack |
| --- | ---: | ---: | ---: |
| `btc_bp/_14_/Q` | 0.082664 | 2.111471 | 2.028807 |
| `btc_host/_14_/Q` | 0.082664 | 2.278888 | 2.196224 |
| `repeater_0__next_bypass_repeater/A_to_B/_18_/ZN` | 1.115305 | 1.727395 | 0.612089 |
| `repeater_0__next_bypass_repeater/B_to_A/_18_/ZN` | 0.124150 | 1.727406 | 1.603256 |

无实例绑定的子模块只显示定义并提示选实例。未约束引脚不补零。每轮仅放行已核对的八条结构边界警告和三条局部锥部分匹配警告，每次锥内 16 个、图外 21 个引脚。三次后台 STA 均未报告警告。结构投影局限、可查看的引脚和规模上限见 [Tcl 入口](../../tools/eda/README.md#从原始层次网表启动)和[手选实例步骤](../guide/11-shell-bidirectional-workflow.md#从层次网表查看实例的真实时序)。

### 修复与重复验证

- 旧索引回放现在还检查先导入再重开定义得到 −0.625 ns，父报告在裸定义无值，两个后代分别为 −0.5 和 0.75 ns。仅接受已验证的规范路径前缀。保留用户手动导入的数据，自动结果按文档、版本、侧别和路径检查。真实 Yosys 流程三轮均通过，使用原可控报告核验作用域。
- `sta1.log` 在两个同定义实例快速切换后暴露 `STALE_DOCUMENT`。改为提交后下一任务发布作用域并等目标实例实际可见。保持过期命令校验。`sta2.log` 暴露窄屏导航抽屉遮挡，现确认 A/B 时自动收起。`sta3.log` 与 mapped 并行时后台用时 63.25 s。
- 改动前 `prod-hier1.log` 的 `hierarchy-suite-a4tq34` 通过 5/9。预建索引的手势 P95 为 21.3、20.2、21.8 ms，第三轮真实 STA 用时 61.10 s。`prod-gesture3.log` 在同一局部图交替试验浏览器合成层，普通绘制约 20.1–20.3 ms，独立 SVG 层约 17.8–18.2 ms。产品对已挂载的 SVG 启用独立合成提示，保持每帧变换、实际输入和计时方法。`prod-hier2.log` 中旧索引组的手势 P95 降至 18.1、18.4、18.5 ms。未调整任何延迟门限。
- `prod-confirm.log` 记录 4,658 项通过、0 失败、1 项平台跳过。`prod-arch2.log` 中 662 个模块、1,960 条依赖，解析、边界及循环错误均为零。`prod-remote-protocol.log` 为 63/63，`prod-live-provider.log` 通过。`prod-mapped.log` 严格 47/47、完整 282/282，`prod-benchmark.log` 为默认 AnchorLayered。交接工作区 122/122，新增层次服务、启动错误和实例对比 9/9。Windows 以 `-SkipTests -PackageSuffix hierarchy-sta-20261216` 验证离线启动和打包，包含 ELK 许可证，SHA-256 为 `641a58f480123fd408e714ce57ec96d1c8457dcb87c63d72ff49e7ad2b32da9e`。该包未捆绑 Linux 的 STA 工具链，未执行完整正式发布流程。

另在 Yosys 0.53 的 Tcl 解释器中执行两条 lane 的小电路，使用 `yosys write_verilog -noattr -noexpr` 生成网表后直接调用 `gui_start -hierarchy`。结果见 `dc_runs/embedded_tcl/result.log`。检查两门、一个虚拟时钟、最差 setup Slack 1.291805 ns，`gui_stop` 后临时索引已删除。百万门端到端组由 Tcl Shell 读入文件，未在浏览过程中修改 Yosys 内存数据库。

### 独立前端基准

`npm run benchmark:frontend` 的 `prod-front.log` 和 `dc_runs/interaction-1797427552304/report.json` 覆盖五个场景各五轮，共 25 组，错误 0。该基准验证每次选中与详情、手势期间无额外布局、SVG 替换或保存，以及几何保持。其通过条件不包含本专项的 20 ms 硬上限。独立打开 1,024 门整图时，五轮中最慢的缩放、平移 P95 均为 16.8 ms。4,096 门整图为 50.0、33.4 ms，和同机同版本 Chrome 的 `frontend_fix_20261212_82yEPb/dc_runs/interaction-1797051531709/report.json` 中这两项相近。4,096 门选中反馈 P95 最大为 113.5 ms，历史记录为 89.8 ms，未在同一进程做受控对照。独立整图和更早的持锁大图性能仍须单列，不能据本轮层次专项结果宣称全部大图均达标。

### 不依赖语料清单的补充实测

`prod-direct.log` 与 `dc_runs/large_shell/hierarchy-suite-pY5jjA/acceptance.json` 记录三次独立启动，**3/3 通过**。保留上文的库、SDC、OpenSTA 和启动器环境变量，清除 `NGB_LARGE_CORPUS_MANIFEST`，用 `NGB_LARGE_NETLIST` 指向原始 `bp_quad.v`。执行 `taskset -c 24-31 npm run test:large-shell-opensta`，在该服务器同一 NUMA 节点使用八个物理核。此设置只作用于这一组测试进程，其他机器按实际拓扑选择。

| 轮次 | 首个层次图 ms | 全设计 STA 就绪 ms | 自动标注 ms | 最慢进入 Compare ms | 手势帧间隔 P95 ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1 | 3621 | 50622.36 | 352.44 | 1717.11 | 17.4 |
| 2 | 3631 | 50848.02 | 355.59 | 1716.58 | 19.7 |
| 3 | 3598 | 51126.65 | 328.18 | 1716.60 | 17.3 |

三轮中后台结构索引最慢 6,228.33 ms，打开目标模块 252.51 ms，选实例 245.24 ms，聚焦 118.36 ms，查看 Timing 220.95 ms，刷新 180.34 ms。两对引脚读数与默认调度组一致。默认调度通过但接近上限，若希望在此机复测时给 60 s 的后台目标多留余量，建议给分析与浏览器分配同一 NUMA 节点的空闲核心。

## 2026-12-19　Shell 等待期间的加载框

实测目录为 `mfs-remote` 上的 `/home/wzh/my_code/netlistGraphBuilder/hierarchy_1m_2e26659c_tVIvJkCZ`。加载框沿用工作区的 180 ms 延迟，短请求不闪动。前景任务显示取消按钮。索引与自动 STA 在后台进行，浮条允许点击穿透。后台等待约 2 秒后改用时钟和已用秒数，前景任务或导出可优先使用浮条。

- 桌面首次启动使用可控的 `xdg-open` 和真实 Native、Tcl、Chrome，给索引器额外延迟 12 秒。目录确认前已显示 `Opening live design · Waiting for provider data`。第 10 秒收到一次 busy 后继续等待，随后先显示索引，再显示时序准备。截图复查时发现内置演示图会提前出现。修正后首次配对无已恢复设计时显示 `No design`，示例节点为零。截图保存在 `dc_runs/progress-screen-tZXRwK/`。此故障注入不参与正常启动耗时统计。
- `test:live-provider` 的 Native、Node 和 Python 三种启动器均通过。慢速 `design.getInfo`、`design.getHierarchy` 和手动 `timing.getOverlay` 在回包前可见进度。取消后保留画布、视口和时序，重试成功。按活动 ID 对照 Log 详情和 JSONL，只有一条取消记录。四项原生 Tcl 生命周期测试包括首次目录失败回收、无界面启动和无效替换保护。
- 初版后台持续动画的 `hierarchy-suite-bJS940` 第一轮手势 P95 达 20.5 ms。第一次完整回放误用了旧索引，`hierarchy-suite-yb6G1S` 记录了拒绝该索引的断言。原始输入 SHA-256 相同，但旧索引缺失端口方向。切回上文的 `port_directions/manifest.json`，预建索引与本次重建的数据库 SHA-256 一致。单独隔离加载框显示层后，`hierarchy-suite-s1WVtW` 仍有两次手势 P95 达 21.1 和 20.3 ms。未提高门槛。改用后台计时显示后，`hierarchy-suite-4vllfJ` 三轮九项全部通过，原始输入手势 P95 分别为 19.8、19.1 和 19.9 ms。此时首次配对仍有示例图。

### 最终复测

跳过首次配对的示例图后，使用 `build_progress/native/ngb` 执行 `taskset -c 32-39 npm run test:large-shell-real`。`empty-real.log` 记录了微型 STA、六项索引检查、两份预建索引回放及 `dc_runs/large_shell/hierarchy-suite-f1alQ3/acceptance.json` 中的 **9/9 通过**。同机其他核心有验证任务，首轮与上一版最后一轮有时间重叠。以下为本轮实际延迟，未按独占机器做对照。所有时间单位为 ms。

| 原始输入 | 首个层次图 | 索引完成 | STA 就绪 | 当前实例自动标注 | 最慢进入 Compare | 平移缩放帧间隔 P95 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 第 1 轮 | 3422.09 | 6135.96 | 49616.54 | 829.81 | 1700.17 | 19.7 |
| 第 2 轮 | 3240.71 | 5914.07 | 48445.15 | 332.17 | 1749.91 | 19.4 |
| 第 3 轮 | 3223.55 | 5953.93 | 48307.49 | 311.38 | 1716.47 | 19.8 |

三轮原始输入均从 1,037,274 个标准单元的层次网表启动。每轮核对 `progress` 中索引和时序阶段的可见文案、指针穿透、无取消按钮、无虚假百分比、耗时及收起。手势期间累计阻塞均为零，最慢一轮 P95 距 20 ms 上限仅 0.2 ms。模块、实例、检查引脚和手动刷新分别最慢 283.81、261.88、225.51 和 197.95 ms。每轮 8 组实际引脚时序通过同一独立报告校验。此结果仅覆盖层次专项。

`npm run test:brief` 通过 4,663 项，Linux 跳过一项 Darwin 专用检查。架构检查 662 个模块无违规，远程协议 63 项全部通过。Windows 验证包完成离线启动与 ELK 许可证检查，原始层次输入及 OpenSTA 仍在 Linux 验证。
