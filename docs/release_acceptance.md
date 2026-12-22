# 标准发布验收

正式发布每个候选提交前，在 Linux 的干净检出中运行 `npm run test:release`。通过后，用同一提交制作各平台发行包。提交或版本变化后重新验收。日常开发、单测、CMake 构建和带后缀的本地验证包均可独立进行。

| 用途 | 命令 | 能否用于正式打包 |
| --- | --- | --- |
| 日常单测 | `npm test` 或 `npm run test:brief` | 否，无需 Yosys 和浏览器 |
| 综合网表常规验证 | `npm run test:mapped-cases` | 否；自动串行执行47严格mapped及完整282三阶段profiles |
| 单独复现完整双向场景 | `npm run test:yosys-release` | 否，允许在有修改的工作区排障 |
| 正式发布验收 | `npm run test:release` | 是，要求报告全部通过且提交和版本一致 |

单测执行器与发布统计递归扫描 `tests/unit/` 的 `*.test.js`。每个文件都需要至少一个通过的 `node:test` 用例。发布统计按仓库相对路径逐项核验，同名文件在不同目录分别计数。空文件、目录链接、文件链接和缺失结果都会阻止通过。报告的 `checks.unit.testFiles` 保存核验通过的文件数。

## Linux 验收机

使用 Git 检出源码，保留 `ngb` 和 `examples/yosys_adapter/start_provider_gui.sh` 的执行权限。准备 Node.js 24、npm、Python 3.10+、Tcl、CMake、支持 C++17 的编译器、gzip、带 ABC 的 Yosys、Playwright 和可启动的 Chrome 或 Chromium。确保 `python3`、`tclsh`、`cmake`、`ctest`、`gzip`、`which` 在 PATH 中。可复用机上已有的测试工具，无需给离线运行时安装依赖。

准备 C 编译器和两份本地 Git 检出，保持干净并固定到 [解析器构建脚本](../tools/build_file_ir_runtime.mjs) 指定的提交。QuickJS-NG 使用 `db870fd4619bf8c659cf85dd092101ea2a1a8a07`，zlib 使用 `da607da739fa6047df13e66a2af6b8bec7c2a498`。两个验收入口均在并发测试前从候选源码编译私有 Python 解析器，校验 `ngb-file-ir/2`，并用相同依赖构建嵌入解析器的 ELF。验收器忽略外部 `NGB_FILE_IR_RUNTIME`，构建记录在 `parser-build.log`。

在仓库根目录按实际安装位置设置路径。若 Yosys 在 PATH 中、Playwright 可直接导入且已安装配套 Chromium，则可省略对应变量。

```bash
export NGB_YOSYS_BINARY=/opt/yosys/bin/yosys
export NGB_PLAYWRIGHT_MODULE=/opt/playwright/node_modules/playwright/index.mjs
export NGB_CHROME=/usr/bin/google-chrome
export NGB_QUICKJS_DIR=/opt/src/quickjs-ng-db870fd4
export NGB_ZLIB_DIR=/opt/src/zlib-v1.3.2
git status --short
git rev-parse HEAD
npm run test:release
```

验收器在开始和结束时核对仓库根目录、提交号与工作区。请使用完整检出，避免在父仓库的忽略目录中直接运行源码副本，或用 `assume-unchanged`、`skip-worktree` 隐藏改动。正式入口包含完整单测、架构检查、原47个mapped严格用例、47设计×三阶段×Bus/Bits的完整282项、大图基准及下表的双向测试。两套网表门禁均保持全图、默认布局引擎、每项45秒与零硬违规；三阶段禁止fallback。矩阵在其它验收组结束后独立执行，沿用每check 30分钟外层deadline。既有各平台的启动、离线资源、许可证和 ABI 检查仍需执行。

## 三阶段数据一次配置

重用已生成的141份阶段输入及同阶段JSON，不按对话重新综合或联网下载。manifest固定RTL、Verilog、JSON、Liberty与Yosys的SHA；输入变化、文件缺失或hash不符均失败。生成方法见[三阶段报告](reports/netlist_stage_regression.md)。

manifest按以下顺序定位：显式 `--manifest=`、`NGB_NETLIST_STAGE_MANIFEST`、当前检出的ignored `dc_runs/netlist_stages/manifest.json`、用户项目资产池 `$HOME/my_code/netlistGraphBuilder/dc_runs/netlist_stages/manifest.json`。明确指定的路径错误时直接失败，不回退至另一份旧数据，也不自动搜索“最新成功”报告。

在Linux验收机为已有manifest注册一次资产池链接，后续对话及该用户的隔离检出都会自动复用：

```bash
mkdir -p "$HOME/my_code/netlistGraphBuilder/dc_runs/netlist_stages"
ln -s /absolute/path/to/generated/manifest.json "$HOME/my_code/netlistGraphBuilder/dc_runs/netlist_stages/manifest.json"
npm run test:mapped-cases
```

也可在当前检出的默认位置放manifest，或设置 `NGB_NETLIST_STAGE_MANIFEST`。manifest中的大输入保持原位，不提交生成产物。`mfs-remote` 的资产池已链接到既有2026-12-08数据；其manifest SHA为 `0b80059254ccd2db2aa21e49e57eb3c4d16cbebe952bcbf345e4f79ed3ba2e86`。

`--full`固定47设计、141输入、282唯一profile和45000ms，拒绝 `--cases`、缩减设计数或改变时限。普通对照可保留显式provider覆盖，正式release强制默认provider并清除继承的覆盖。正式入口在预检时固定manifest小文件的私有快照；runner的所有workers消费同一快照，并继续核对每份输入身份，避免并行生成混批。

缺数据是失败，不能skip或以47/47签收。`test:netlist-stages`的子集排障不产生正式完整门禁；`npm test`和`test:brief`继续不依赖外部网表数据。

## 动态覆盖

按[原始场景和 14 项核查表](plans/yosys_ngb_bidirectional_qa_scenario_2026_12.md)分组运行。缺陷编号、适用范围和历史结论见[修复记录](plans/yosys_ngb_bidirectional_bugfix_plan_2026_12.md)中的 B01–B08、Q01–Q10、D01/D02 与 G01–G08。

| 场景 | 验收内容 | 核查表编号 |
| --- | --- | --- |
| Stage 0–2 | 真实 Tcl 和 Yosys 读入、层次特化、参数化实例、黑盒、引脚穿越、转义名、proc、GUI 与 Shell 双向选区和派生对象拒绝 | 1、2、7 |
| Stage 3 | opt 前后 Compare、双侧联动、旧版本选区拒绝、回到 Single、Refresh 与历史 | 3、4、8 |
| Stage 4、D6 | rev4→6 的 1:N 组合逻辑映射、abc 后大图的 Tcl 与 Canvas 实测、三级细节、SVG 切换与导出、长名称、Buses/Bits 切换后的聚焦根与预算、搜索追加三根聚焦 | 5、9、10 |
| [大图在线交互](plans/yosys_ngb_large_graph_interaction_plan_2026_12.md) | 同一个页面和 Yosys 进程从 rev 1 到 rev 7，三次点选回传、Shell 聚焦和路径、两轮视图切换、并行综合、按需刷新、快照比较及清理 | 2、3、4、5、6、9、10 |
| Stage 5 | 写锁恢复、追踪取消、快照淘汰、过期请求保留现场、Tcl 断线重连、事件去重和退出清理 | 6 |
| D1–D3、D7 | 本地与跨层路径、时序叠加、WNS 定位、双侧独立时序和过期状态 | 11、12、13 |
| D4、D5、D8、D9 | 隐藏时钟与撤销、重收敛、Golden 恢复与拒绝、SVG、双页命令与 SSE 隔离 | 14 |

发布入口要求 `regressions`、`timing`、`analysis-compare`、`navigation`、`search` 五组共 16 个步骤按标识逐项通过。独立的 `npm run test:yosys-workflows` 保持原来的前三组，开发时可用 `NGB_YOSYS_WORKFLOW_LANE=navigation` 或 `search` 单选新增组。

另运行适配器、原始 QA 助手、大图、历史双页、读入选区、Python 投影与快照测试及原生事件测试。Node、Linux ELF、Python 三个宿主都验证远程协议、浏览器实际点击、SSE 回放、悬停静默和 Compare 侧别。Node 宿主额外注入传输失败并核对 Log 详情和 JSONL。Tcl 套件覆盖断线续传、回调失败和原生托管会话。

大图在线场景要求单个模块原始单元和 Whole 可见节点均超过 2,000。两次切回 Whole 都要在任务提交前从同一个 Tcl 解释器拿到本地命令结果。综合期间和至少一轮回切期间，旧画布必须各自响应平移和缩放，刷新期间也要观测到旧图响应。Compare 中故意点选 A 侧历史版本，后端必须且只能出现一次对应的 `STALE_REVISION` 警告，B 侧与返回的 Single 均须保持新版。

查看 `report.json` 的 `checks.yosys_qa_online_large`。六步证据分别为 `start`、`synthesis`、`clicks`、`path`、`switches`、`refresh`。逐版核对 Yosys 实际执行的 pass。每次点选都用测试专用的只读 `select -list` 核对运行中 Yosys 实际选中的模块和门。刷新前等待本次选区回执，刷新后核对 Shell 与画布都已清空旧选区，随后只允许转发一次用于验证拒绝的 A 侧历史选区。

`metrics` 记录 Shell 命令、点选到 Yosys 回执、画面切换和帧间隔的最大毫秒数。另列异步 Whole、综合票据与本地命令的 `wholeTicketMs`、`passTicketMs`、`localClockMs`。切换耗时不计入手势采样等待、路径查询或综合时间。首轮不设机器相关的性能红线，缺测、超时、回执错配、无交互重叠或未清理仍会失败。同目录 `yosys_qa_online_large/run-*/samples.json` 可按操作区分异步票据、显式等待、RPC、Worker 和主线程长任务，`acceptance.json` 保存本次成功场景的断言结果。

时序数据来自[测试夹具](../examples/yosys_adapter/qa_scenario/README.md)，比较优化前 −0.42 ns 与优化后 +0.08 ns。Yosys 负责真实综合，WNS 使用预制报告。`live_provider` 另用可控的 Provider 验证旧时序失效和显式刷新。

[百万标准单元层次动态专项](../tools/prepare_1m_benchmarks.md#层次浏览与时序专项)使用外部网表，独立于下文的 24 组发布检查。`npm run test:large-shell-real` 保留两份真实索引回放，增加 OpenSTA 失败路径检查，并执行三轮层次导航与报告匹配、Yosys 手动 Compare、原始网表后台解析与真实 STA 对比。`npm run test:large-shell-hierarchy` 单独复测这九次场景。要求本次 `acceptance.json` 九项全部通过，保留原始报告。`npm run test:large-shell-opensta` 只检查其中三个从原始输入开始的会话。常规发布与单组通过不能代替完整专项。

## 服务器文件 IR 验收

正式入口在完成原生构建和协议测试后执行 `server_file_ir`。三个 Linux 宿主 `node`、`python`、`elf` 分别运行以下四个真实浏览器场景。排障时可以单独运行 `node tests/e2e/workbench_page_isolation.mjs`，用 `NGB_ADAPTERS=node,python,elf` 选择宿主，用 `NGB_NATIVE_BINARY` 和 `NGB_FILE_IR_RUNTIME` 指定本次构建产物。

| 场景 | 排障选择器 | 核对内容 |
| --- | --- | --- |
| `standard` | 不设置以下选择器 | 普通双页本地文件、配对双页、同名网表与时序、65 MiB 共享 Liberty、取消、排队、替换、关闭、日志和 JSONL |
| `netlist` | `NGB_TEST_NETLIST_IR=1` | 多文件、Compare、刷新重取与文件变化拒绝 |
| `attachment` | `NGB_TEST_ATTACHMENT_IR=1` | 启动授权和重载、Timing、Golden、Cell Config、混合导入的部分失败 |
| `aig` | `NGB_TEST_AIG_IR=1` | 图与 Level 配对、会话恢复、附件更改及失败隔离 |

`checks.server_file_ir.fileIr` 必须与报告提交相同，执行 12 项，失败和缺失均为零。`runs` 每行标明宿主、场景、断言组数、场景结果和传输统计。`ir.frames` 和 `ir.completed` 按服务端描述类型计数，`ir.channels` 按命令、恢复和启动三种读帧操作计数，`ir.bytes` 统计这些成功帧的 HTTP 响应正文总字节，进度和错误回执不计入。取消前可能收到一个完整 Liberty 结果，单列 `cancelledFrames` 并核对该页未提交。旧原文请求、本地输入上传、原文标记泄漏和不可读取的结果响应都必须为零。日志和原始结果留在本次 `server_file_ir/<场景>/<宿主>/` 目录。

这组数据仅证明 Linux 本机回环环境下的实际结果。VS Code SSH 转发、1.3 GiB 目标库、glibc 2.17 兼容构建和 Windows 正式离线包仍需按[服务器文件验收清单](plans/server_file_ir_acceptance_2026_12.md)独立留证。

## 动态测试的日志门槛

`npm run test:yosys-release` 和 `npm run test:release` 都要求 **零非预期 Warning、零非预期 Error**。功能断言、时限、数量和日志检查必须同时通过。普通操作三个渠道都应为零。故障注入和明确验证边界行为的步骤，必须逐项匹配[预期诊断表](../tools/release_diagnostic_policy.mjs)中的来源、场景、级别、代码和次数。多一条、少一条、级别变化、错场景或重复出现都会失败。不能为消除失败而过滤异常文本或放宽整组日志。

- **Process Log** 在写入时采集级别和代码。筛选、清空、容量淘汰和页面切换不会抹去已观测的诊断。独立 SVG 没有 Process Log。
- **浏览器 Console** 在打开页面前开始监听 warning、error、未捕获异常和页面崩溃，覆盖到页面关闭。
- **后端** 读取 Tcl 和适配器的标准错误、测试进程输出及启动器的 `*.run.jsonl` 和轮换段。启动器的错误文件与标准错误镜像不重复计数。没有页面的测试仍检查适用的后端渠道。

例如，Live Provider 的 JSON 损坏、写锁占用和旧版时序各要触发一次对应诊断。注入 503 的 Node 选区测试应有一次 Console 资源失败、一次 Process Log 断连警告，并验证日志详情及 JSONL。历史版本拒绝、黑盒穿越、反馈环和有意截断等边界场景仍要验证原始业务结果。其余正常操作中出现这些诊断同样失败。

报告的 `checks.<组名>.diagnostics` 保存分类计数，含监听开始、结束、日志初始化及后端读取证据，缺失证据也会失败。各组旁的 `<组名>.diagnostics.jsonl` 记录浏览器及子进程事件，原始后端记录留在本次运行目录。验收计数不复制日志正文、网表、令牌或请求内容。单独运行某个开发脚本可排障，完整门禁由上述两个入口执行。

## 判定与交接

以命令退出码为零且末行输出 `PASSED` 和本次报告路径为通过条件。每次独立写入 `dc_runs/release_acceptance/release-*/` 或 `yosys-*/`。查看 `report.json` 中的模式、提交、工具版本、各组计数和耗时。失败时先看 `failures.jsonl` 的阶段和原始异常，再查同目录的 `<阶段>.log` 和浏览器子目录中的 `acceptance.json`。

正式验收报告使用 `schema: 4`，包含 18 组原有动态测试、1 组服务器文件 IR 测试及 5 组基础检查。打包机逐组复核诊断计数、工具版本及服务器文件 IR 证据。缺少新组的旧报告不能用于发布。必需的 `netlist_stages` 记录47设计/141输入/282profiles、阶段与模式计数、manifest SHA及完整profile身份摘要，不能只凭 `passed:282` 或进程退出0签收。旧报告缺少此项时同样阻断发布。缺失工具版本或起止时间、未知组、遗漏或重复步骤、失败、取消和证据不全都会阻断发布。单测按实际注册用例的文件检查覆盖，并对照 Linux 通过数基线。仅允许跳过 macOS 专属的 Apple lsof 用例。两个动态入口都强制浏览器执行，清除单组过滤、只测标题、外部启动器及 Python 优化等开发选项。排障可单独复跑，修正后必须重新完整验收。保留原始失败记录和后续复测结果。

只从可信验收机取回本次 `report.json`，大型日志和截图留在验收机。报告是内部构建记录，未做数字签名。打包机可以先独立运行 `node tools/release_acceptance.mjs verify ./report.json`，成功时仅输出核准的提交号。

### Windows 离线包

在安装了 Git、Node、x64 CPython 和 .NET Framework 编译器的 Windows 构建机上检出同一提交。正式包无后缀，报告路径也可通过 `NGB_RELEASE_REPORT` 指定。

先在 Linux 的同一干净提交下设置上面的依赖路径，指定 Zig 0.13.0，在空目录构建对应的 Windows 解析器。将输出中的 `ngb-file-ir.exe`、`ngb-file-ir.build.json`、`QUICKJS-NG-LICENSE.txt`、`ZLIB-LICENSE.txt` 放入 Windows 独立目录。打包前从提交快照重建传递模块清单，核对平台、协议、嵌入模块、构建输入、程序和许可摘要。更换输入后必须重建。这项检查用于发现构建错配，构建机与产物传递仍须可信。

```bash
NGB_ZIG=/opt/zig/zig NGB_IR_TARGET=x86_64-windows-gnu node tools/build_file_ir_runtime.mjs dc_runs/windows_ir
```

```powershell
$env:NGB_FILE_IR_DIRECTORY = (Resolve-Path .\dc_runs\windows_ir).Path
$env:NGB_RELEASE_COMMIT = git rev-parse HEAD
npm run release:windows -- -AcceptanceReport .\report.json
if ($LASTEXITCODE -ne 0) { throw "Windows packaging failed" }
# 将 NGB_TCLSH 和 NGB_WINDOWS_ZIP 指向测试机的 Tcl 及本次生成的 ZIP
node tests/e2e/windows_remote_workbench.mjs "$env:NGB_WINDOWS_ZIP"
```

脚本在清理旧产物前检查报告、版本、HEAD 和发布脚本，随后从已验收提交的 Git 快照构建，包内 `RELEASE-COMMIT` 记录提交号。未提交的并行改动不会进入正式包。`-SkipTests` 只跳过 Windows 本地重复单测，仍要求验收通过并执行启动冒烟。

- 仅验证当前工作区时运行 `npm run release:windows -- -PackageSuffix local`，不读取环境中的报告。
- 演练正式流程时同时传入 `-PackageSuffix rehearsal -AcceptanceReport .\report.json`，在独立名称下验证同一份快照。
- Linux 单文件的源码构建与兼容检查见 [Linux 启动器](LINUX_SINGLE_FILE_LAUNCHER.md)。发布前同样核对验收提交。
