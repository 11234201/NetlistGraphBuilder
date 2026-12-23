# 服务器文件 IR 改造执行手册

[实施计划](server_file_ir_import_2026_12.md) · [验收标准](server_file_ir_acceptance_2026_12.md) · [现有导入行为](../guide/02-import-and-libraries.md)

**进度**　[P0 复查](../reports/server_file_ir_p0_review_2026_12.md)记录离线引擎与开发预算。[P4 复查](../reports/server_file_ir_p4_2026_12.md)记录原文通道退役。[P5 复验](../reports/server_file_ir_p5_2026_12.md)汇总交付包、阶段修复和逐项证据。2026-12-23 已通过 VS Code Remote-SSH 实测 5.1 节的导入及启动流程，并用正式离线包复验回退与恢复。以下保留各阶段的执行顺序和历史对照条件。

## 先验证页面隔离（AC-33）

每次改变解析、传输或提交边界都要复验。先按下节准备环境，在同一浏览器上下文打开同源页面。保留两页 ID、输入与结果摘要。任一环境出现一次串页就停止签收。

1. 在同一服务上运行[本地双页用例](../../tests/e2e/workbench_page_isolation.mjs)。未配对页使用本地文件，检查零上传、搜索、选区、缩放、历史和刷新。配对页先分别载入文件名相同、内容不同的设计、库和 Timing。
2. 两页同时读同一份库。收到首个数据响应后暂停交付，验证跨页取消无效。只取消 A，放行迟到响应。A 留旧库，B 正常提交并执行排队查询。再注入 A 的坏库，核对单条错误、Log 与 JSONL，以及 B 的状态和日志。
3. 在 A 替换、卸库、刷新、关闭后分别核对 B。B 必须能继续导入。每种宿主生成独立的 `dc_runs/page_isolation_*/<宿主>.json`，核对 `failure` 为空和全部断言。Windows 按 5.3 单独运行。
4. **另在客户端走真实 SSH**，按 5.1 对照三种远端宿主的 `page-isolation` 和 A1 至 A6。另跑下方大库用例。本机加延迟不能代替此项。对照 [AC-33 全表](server_file_ir_acceptance_2026_12.md)补测自动化尚未覆盖的组合，特别是 Compare、断线重连和旧连接。

~~~bash
NGB_ADAPTERS=node,python,elf npm run test:page-isolation
~~~

## P1 库导入复验入口

在独立源码检出使用 Node 18 或更高版本。先用浏览器的本地选择器打开网表，再在对应页面执行库命令。多个配对页请先用 `pages` 确认目标并用 `use <页面 ID>` 选中。

~~~bash
NGB_RUNTIME=node bash ngb
~~~

~~~text
liberty load /path/to/corner.lib
liberty status
files import /path/to/next.lib.gz
~~~

用网络记录核对出现 `input-ir`，其中进度回执和结果帧分别计数。禁止出现 `input-chunk`、原文、提取后的接口文本或服务端文件路径。旧行为仅能在隔离的历史检出对照。四种宿主的实际结果见 [P1 复查](../reports/server_file_ir_p1_2026_12.md)。Python 源码入口使用 0.3 节生成的绝对路径，或项目私有的 `runtime/ngb-file-ir`。构建 ELF 时默认嵌入解析器。离线解析器或协议不兼容时启动报错。

~~~bash
NGB_RUNTIME=python bash ngb
cmake -S native -B build-elf -DCMAKE_BUILD_TYPE=Release -DNGB_BUILD_TESTS=ON \
  -DNGB_QUICKJS_DIR="$NGB_QUICKJS_DIR" -DNGB_ZLIB_DIR="$NGB_ZLIB_DIR"
cmake --build build-elf --parallel 4
ctest --test-dir build-elf --output-on-failure
python3 -B tests/e2e/workbench_liberty_ir.py
NGB_ADAPTERS=node,python,elf NGB_NATIVE_BINARY="$PWD/build-elf/ngb" \
  npm run test:page-isolation
~~~

先按 5.1 配置 SSH。在客户端用 `NGB_ADAPTERS=node,python,elf` 运行 `npm run test:remote-liberty-ir`，`NGB_NATIVE_BINARY`、`NGB_FILE_IR_RUNTIME`、`NGB_LIBERTY_STREAM_SOURCE` 填远端绝对路径。Windows 使用 `npm run release:windows -- -PackageSuffix ir-dev -SkipTests -FileIrDirectory <本机解析器目录>`，目录须同时包含程序、构建清单和两份许可。按 5.3 设置可执行文件，设置 `NGB_ADAPTERS=windows` 后单独运行双页验证。

## 开始每个工作包之前

1. 读取 [排障路由](../DEBUGGING.md)、[分层规则](../skills/netlist-schematic/SKILL.md) 和 [错误日志要求](../SKILLS_AND_RULES.md)。记录当前提交、工作树差异、目标宿主与依赖的验收编号。不要覆盖未提交的用户改动。
2. Linux 计算在 `mfs-remote` 的 `/home/wzh/my_code/netlistGraphBuilder/` 下使用独立检出。旧版和候选版分开运行。Windows 仅执行 Windows 专属打包、启动和浏览器用例。测试数据和日志放在各自检出的 `dc_runs/`，发布门禁须使用完整、干净的 Git 检出。
3. 先在旧版观察原行为，再在候选版增加可失败的用例。每项完成后核对真实浏览器的成功、失败、取消、重试和持久化结果。执行下文对应命令并按文末模板留证。

### Linux 开发环境

从检出根目录启动 Bash。先按[发布环境](../release_acceptance.md)设置 Playwright、Chrome、Yosys 及三阶段 manifest。以下路径选择兼容现有工作台测试查找 `build/native/ngb` 的方式。各段共用同一 shell，切换检出时重新执行。

```bash
set -euo pipefail
git status --short --branch
git rev-parse HEAD
node --version
python3 --version
mkdir -p dc_runs/server_ir
RUN_DIR="$(mktemp -d "$PWD/dc_runs/server_ir/run_XXXXXXXX")"
export RUN_DIR
printf '%s\n' "$RUN_DIR"
if [[ -n "${NGB_CHROME:-}" ]]; then export NGB_CHROME_BINARY="$NGB_CHROME"; fi
cmake -S . -B build -DCMAKE_BUILD_TYPE=Release -DNGB_BUILD_TESTS=ON
cmake --build build -j2
ctest --test-dir build --output-on-failure
```

每次变更内嵌目录、命令表或模块后重建 ELF，检查实际运行的二进制摘要。测试进程可以使用 Node、Playwright 和 Chrome，单独限制**被测宿主**的 PATH 验证离线运行。不要破坏测试驱动的环境。

## P0　冻结比较基准和协议

~~~bash
node --test tests/unit/server_input_baseline.test.js tests/unit/file_ir_frames.test.js tests/unit/remote_liberty_ir.test.js
npm run test:launcher:universal
~~~

### 0.1 记录入口与旧版行为

- 从 [命令目录](../../src/contracts/workbench_commands.json)读取含 `inputStart` 的项，展开别名。对照验收表逐一建立正例、错类型、不可读、取消和错误目标记录。另列启动、选择器、Session 重取和编辑器草稿，禁止用命令数量推断覆盖了所有入口。
- 在同一浏览器固定语言、样例文件名、字节、顺序、目标侧及初始工作区。记录本地解析的文件 IR、诊断和提交后查询结果，保留校验所需的字段和引用关系。只在隔离目录使用可公开的合成数据。真实设计只保存统计摘要。
- 基线用 [大库生成器](../../tests/e2e/liberty_stream_fixture.mjs)创建实写数值表。只生成一次，之后按同一绝对路径、大小和摘要复用。磁盘不足不得换成稀疏文件。以下命令适用于旧版 Linux ELF。

```bash
export NGB_LIBERTY_STREAM_SOURCE="$RUN_DIR/synthetic.lib"
export NGB_LIBERTY_STREAM_OUTPUT="$RUN_DIR/performance"
export NGB_LIBERTY_HOST_BINARY="$PWD/build/native/ngb"
node --input-type=module <<'JS'
import { writeLargeLiberty } from "./tests/e2e/liberty_stream_fixture.mjs"
await writeLargeLiberty(process.env.NGB_LIBERTY_STREAM_SOURCE, 1395864372)
JS
wc -c "$NGB_LIBERTY_STREAM_SOURCE"
sha256sum "$NGB_LIBERTY_STREAM_SOURCE" "$NGB_LIBERTY_HOST_BINARY"
npm run benchmark:liberty-stream-browser
```

[性能脚本](../../tests/e2e/liberty_stream_performance.mjs)分别统计原文请求与 IR 帧。同机原型的执行方式如下。测试 ELF 时重新指向当前检出的产物。按秒记录主进程和解析子进程 RSS。Node 内部 Worker 计在主进程。记录浏览器实际收到的编码响应体，逐个请求独立计量。

~~~bash
unset NGB_LIBERTY_HOST_BINARY
NGB_LIBERTY_DATA_DELAY_MS=35 npm run benchmark:liberty-stream-browser
~~~

在有 SSH 和浏览器的客户端按 5.1 设置 `NGB_SSH_HOST` 和 `NGB_REMOTE_ROOT`，将 `NGB_LIBERTY_STREAM_SOURCE` 设为**服务器上**已生成的合成库绝对路径。使用客户端专用的 `NGB_LIBERTY_STREAM_OUTPUT` 或清除此变量。运行 `npm run test:remote-liberty-ir`，核对实际 SSH 转发、两个独立页面、末尾 cell、传输和首次回执。

### 0.2 先定义数据边界

1. [共享输入分类](../../src/contracts/file_input.js)负责格式识别，[快速输入](../../src/app/quickInput.js)保留批次排序与配对。优先使用专用命令提示，自动识别才查看内容。分离文件分类、单文件解析、领域建模、工作区绑定。纯模块依赖闭包不得引入 UI、启动器或应用全局状态。
2. 在 `src/contracts/` 定义版本化描述和错误码。在 `src/domains/` 各自定义字段白名单与还原器，通过静态注册提供给应用层。工作区协调器不依据 `domainId` 复制领域算法。以下名称为建议，正式取名时同步测试和文档。

| 对象 | 关键字段或约束 | 接收方动作 |
|---|---|---|
| `InputIntent` | 命令、非文件选项、侧别、文件序号和标签。路径、内联文本仅宿主私有 | 页面验证当前目标并授权 |
| `FileIR` | 类型、领域版本、名称、来源身份、结构化记录、诊断。与任务和工作区解耦 | 两端共用的文件级结果。本地无需线上编码 |
| `ResultDescriptor` | 请求和文件序号、结果 ID、编码版本、帧数、总长度、完整性信息 | 在预留内存前校验能力和上限 |
| `ResultFrame` | 绑定结果与帧序号、记录范围、长度、内容校验 | 允许同一帧重取，拒绝重复计入、冒名或不完整结果 |
| `SourceRef` | 标签、大小及单位、来源类型、指纹版本、非授权引用 | 支持重组和恢复。不能携带路径读取权、连接令牌或临时帧句柄 |

3. 用相同样本经过本地直接调用、浏览器 Worker、服务器编码往返三条链路。先比较文件模型，再比较绑定结果。保留空原型字典、共享记录、Map、缺省值及合法特殊值。把大记录分解为受限片段，单条超限不得绕过帧预算。禁止无条件展开整个解析对象。
4. 分别冻结原始文件、解压结果、接口、解码模型、单帧、并发窗口、排队、每任务临时空间、进程内存、资源释放期限的预算和单位。每个新增上限记录测量依据、配置位置与边界样本。预算值未确认时 P0 不签收。

### 0.3 无 Node 验证和决策

同一份小网表和跨块 `.lib.gz` 在 Node Worker 和候选离线引擎执行。验证 ES 模块闭包、读取与解压适配、UTF-8 边界、数字和排序、共享引用、取消、异常链。再以每个领域的最小样本验证可加载性。检查 Python 直接入口、源码归档、单 ELF、Windows 离线包的查找路径，阻止借用全局 Node。记录下表并选定执行方式。

| 候选与版本 | 支持系统和架构 | 模型差异 | 构建及离线依赖 | 增加包体 | 时间和进程树 RSS | 终止后残留 | 许可与结论 |
|---|---|---|---|---|---|---|---|
| 私有副本 Node v24.16.0 | 本次 Linux x86-64 | 22 项开发用例通过 | PATH 不可用时可运行，依赖 GLIBC 2.28 | 仅程序 123,438,592 B | 见首轮记录，独立宿主数据待补 | 待测 | 不能满足 GLIBC 2.17，未选用 |
| QuickJS-ng v0.12.0 与 zlib v1.3.2 | Linux x86-64、Windows x64 | 10 个模型等价，多成员 gzip 有差异 | 静态嵌入 ES 模块，Linux 独立解析器 GLIBC 2.17 | Linux 1,825,944 B，Windows 1,925,120 B | 见 P0 复查 | 终止并回收 | MIT 与 zlib 许可，选作离线执行环境 |

使用独立的、干净的上游检出。QuickJS-ng 固定 `db870fd4619bf8c659cf85dd092101ea2a1a8a07`，zlib 固定 `da607da739fa6047df13e66a2af6b8bec7c2a498`。以下为本次 Linux 构建机路径，换环境时指向同版本。Windows 产物转至 Windows 执行同一运行时测试。

~~~bash
export NGB_QUICKJS_DIR=/home/wzh/open_source/quickjs-ng-db870fd4
export NGB_ZLIB_DIR=/home/wzh/open_source/zlib-v1.3.2
export NGB_ZIG=/home/wzh/open_source/zig-linux-x86_64-0.13.0/zig
NGB_IR_TARGET=x86_64-linux-gnu.2.17 npm run build:file-ir-runtime -- "$RUN_DIR/compat"
export NGB_FILE_IR_RUNTIME="$RUN_DIR/compat/ngb-file-ir"
bash tools/build_linux_compat.sh --abi-only "$NGB_FILE_IR_RUNTIME"
npm run test:file-ir-runtime
NGB_IR_TARGET=x86_64-windows-gnu npm run build:file-ir-runtime -- "$RUN_DIR/win"

for suite in files models wire dense concurrent full max-concurrent; do
  node tests/e2e/file_ir_capacity.mjs "$suite" > "$RUN_DIR/$suite.json"
done
for suite in raw gzip retained; do
  for delta in -1 0 1; do
    node tests/e2e/file_ir_capacity.mjs "$suite" "$delta" > "$RUN_DIR/$suite$delta.json"
  done
done
~~~

运行时方案必须覆盖支持范围。若轻量引擎无法执行同一内核，记录具体失败位置，再用相同样本评估随包完整运行时。不得通过上传文件或在三种宿主各写一套语法来绕开问题。

## P1　任务传输与 Liberty

### 1.1 改造三套服务和一个浏览器入口

| 边界 | 首先检查的实现 | 修改内容 |
|---|---|---|
| Node | [代理](../../tools/workbench_broker.mjs)、[文件访问](../../tools/workbench_files.mjs) | 拆分路径授权、文件快照与解析执行，用 Worker 处理同步计算 |
| Python 和 Windows | [服务](../../tools/workbench_service.py)、[路径访问](../../tools/workbench_server_files.py)、[打包](../../tools/windows-launcher/package_runtime.py) | 解析子程序用受限管道通信，校验版本，区分业务错误、进程退出和取消 |
| Linux ELF | [任务](../../native/launcher/WorkbenchBroker.h)、[文件](../../native/launcher/WorkbenchFiles.h)、[构建](../../native/CMakeLists.txt) | 内置解析环境，解析和等待子进程不得持有代理全局锁 |
| 浏览器 | [工作台](../../src/app/remote_workbench.js)、[活动](../../src/app/remote_activity.js)、[文件导入](../../src/app/remote_file_import.js) | 保留控制、心跳和取消通道，加入 IR 接收与校验，消除对 `file.text` 和 `readChunk` 的依赖 |

按下列顺序实现。授权前对全批做权限、普通文件、大小和输入数检查，绑定已授权文件身份。`ACCESS_DENIED` 和预检 `FILE_LIMIT` 整批终止。保留允许逐项报告的普通读错。禁止在浏览器给出的路径上绕过原服务器权限。

```text
能力协商 → 受理 → 全批预检 → poll / inputs 仅描述 → grant 校验上下文
  → 注册可取消活动 → 启动解析 → 发布分类和结果描述 → 读取 IR 帧
  → 还原候选 → 复核版本与取消信号 → 按提交单元应用 → ack → 回收
```

- 首次 `grant` 才启动普通任务。`picker-files` 在父任务内复用授权和取消权。异步恢复后显式重新进入所属活动，避免误取消同页新操作。重复授权不启动第二次解析。
- 文件只在所属宿主读取，检查读前、读后及切换文件身份。解析结果按任务封存，限制临时空间，按已确认的窗口背压。取消或过期释放半包和临时文件。完成回执可复用，保留回执不要求保留 IR。
- 拉取按服务实例、页面、连接、请求、输入和结果匹配。帧到齐并校验后才可绑定。即将提交时复核原文档版本和页面活动。已提交而确认丢失时只重发回执。原始路径与正文从控制载荷、错误和日志中剔除。

### 1.2 先跑通一份库

1. 在只有 Liberty 已迁移的开发版本，用本地选择器打开测试网表，建立旧库，记录模块、选区、推断来源与文档版本。跨端测试驱动不要先调用尚未迁移的服务器 `design open`。
2. 在读取端使用 [liberty_source](../../src/domains/netlist/liberty_source.js)、[liberty_import](../../src/domains/netlist/liberty_import.js) 和 [liberty_model](../../src/infer/liberty_model.js) 完成大库提取和建模。小库直接建模。仅传库模型和投影统计，禁止传提取文本或中间语法树。
3. 页面按同一套库服务替换候选，刷新受影响的 Single 与 Compare，保持用户配置优先级。校验失败、取消、旧请求迟到时旧库可继续使用。局部视图刷新失败须如实区分已提交的数据与未完成的显示。
4. 分别走 `liberty load`、`files import`、页面选择器、命令选择器与本地入口，对比下游推断。改写 [流式浏览器测试](../../tests/e2e/liberty_stream_e2e.mjs) 和 [协议测试](../../tests/e2e/remote_workbench_protocol.mjs)，保留权限、文件变化、错误去重和取消断言。

### 1.3 超时、取消和性能对照

- 在测试驱动增加可控阶段暂停，覆盖读取、解析、编码、取帧和提交前。用短等待触发 `WAIT_TIMEOUT`，验证同 ID 继续等待和显式取消两条独立分支。取消测试不计入吞吐样本。
- 替换旧脚本中“等到两个原文块”的触发条件，改为已观测到解析活动。提供旧原文请求与新结果请求的两套计数器。对实际数据请求各施加一次相同延迟，心跳和状态查询不额外延迟。各端分别用单调时钟测量，避免相减两台机器的墙钟。
- 采集宿主及解析子进程、渲染进程和浏览器总体的资源峰值，注明采样间隔和共享页口径。核对末尾 `TAIL` 及其函数。按 AC-13 区分旧观测、同机对照与实际 SSH。保留全量样本，包括超时后才提交的轮次。

```bash
node --test tests/unit/workbench_input_stream.test.js tests/unit/remote_activity.test.js tests/unit/remote_workbench_browser.test.js
npm run test:liberty
npm run test:liberty-browser
npm run test:liberty-stream-browser
```

## P2　网表和跨来源工作区

[开发复查记录](../reports/server_file_ir_p2_2026_12.md)列出同机、Windows 包及真实 SSH 的证据。在 P1 的隔离构建与环境变量基础上增加 `NGB_TEST_NETLIST_IR=1`，同机执行 `npm run test:page-isolation`，真实转发执行 `npm run test:remote-liberty-ir`。该选项选择网表专项，清除后再跑通用隔离场景。

### 2.1 拆分单文件解析与合并

1. 将 [design_merge](../../src/domains/netlist/design_merge.js) 中按文本解析与模块消歧分开。单文件输出独立模块组。浏览器在组装阶段按原始顺序生成标签和模块键，保持单文件与多文件旧规则。改名只写候选副本。
2. 调整 [解析运行时](../../src/domains/netlist/parse_runtime.js) 与 [输入控制器](../../src/app/input_controller.js)。本地解析也返回相同记录，不走 HTTP 编码。文档统一建立诊断、来源摘要、模块索引与对象引用。新增解析结果不可冒充 Live Provider 的 `preparedDocument`。
3. 保留每个已提交文件尚未合并的 IR。追加时仅解析新来源，在候选中重组。若模块无效、构建索引失败或任务被取代，原有文档、引用和选区保持。原地改变首个模块名也算失败。

### 2.2 Compare 与混合来源

按本地→本地、服务器→服务器、本地→服务器、服务器→本地四种顺序加载同一对文件。每组先激活嵌套实例，追加后比较根模块、目标模块、实例链、搜索和导航历史。再替换 A、B 各一次。用 [来源处理](../../src/app/design_source_identity.js) 的既有重映射规则校验未替换侧。检测同 basename 冲突和同一目标误选。已提交来源不重读、不重传、不重解析。

### 2.3 身份和恢复

1. 在 [来源身份](../../src/persistence/source_identity.js) 增加有序组合身份。将标签、长度和单项指纹按明确边界编码，来源机器、任务号和临时路径不参与内容相等判断。单个远端来源也必须有记录。区分内容身份、逻辑来源和传输授权。
2. 调整 [会话编码](../../src/persistence/session_codec.js)、[视图分离](../../src/persistence/session_view_storage.js)、[Compare 对](../../src/app/session_compare_pair.js) 与 [保存控制器](../../src/app/session_persistence_controller.js)。排查 `currentSource`、`hasLoadedDesignSource`、`file.text.length` 和硬编码版本号。隔离新旧存档，成功恢复后再切换版本，写入失败保留上一份可恢复记录。
3. 老档 v1/v2 只含本地文本时仍在浏览器解析。服务器引用须由原服务登记，重新核权并验证内容。对混合档先验证全部来源再恢复视图，禁止只恢复其中一半后套用旧覆盖。无权、过期、内容变化时显示重选提示。禁止用 Session 内任意字符串拼路径去读。
4. 将 [远程设计测试](../../tests/e2e/remote_design_acceptance.mjs) 中直接读取 v2 全文的断言改为检查来源记录。同步检查[会话恢复测试](../../tests/e2e/session_recovery_e2e.mjs)中固定的存储键，保留独立的旧档迁移测试。验证大文本分离视图的 `sessionBaseId`、配额不足、刷新、跨标签和关闭页面，防止自动保存覆盖失败前的档案。

```bash
node --test tests/unit/multi-source-import.test.js tests/unit/parse_worker.test.js tests/unit/import_transition.test.js
node --test tests/unit/session-codec.test.js tests/unit/session_source_reuse.test.js tests/unit/session_compare_pair.test.js
node tests/e2e/session_compare_e2e.mjs
node tests/e2e/session_recovery_e2e.mjs
npm run test:ux -- session_selection compare_sample_import local_import_batch
```

## P3　附件、启动参数与重新授权

在 P1 的开发环境中单独设置 `NGB_TEST_ATTACHMENT_IR=1`，同机用 `npm run test:page-isolation`，真实转发用 `npm run test:remote-liberty-ir`，详见 [P3 复查记录](../reports/server_file_ir_p3_2026_12.md)。专项结束后清除该变量以恢复通常的双页用例。

### 3.1 Timing

拆开 [timing_import](../../src/domains/netlist/timing_import.js) 的单文件规范化与已有数据集合并。[时序控制器](../../src/app/timing_input_controller.js) 先取指定侧或共享的旧附件，再显式执行追加。避免 `preparedAttachment` 跳过合并。校验单位、路径、无作用域、特殊键、摘要、引用与原对象不变性。点名匹配、驱动端追溯和指标显示留在浏览器。

### 3.2 Golden 与 Cell Config

- 在 [layout_golden](../../src/domains/netlist/layout_golden.js) 分离文件版本迁移、字段校验与依赖视图的匹配。白名单输出规范化字段，剔除附带的原始 `golden` 对象。页面复制需要编辑的 Map，保留旧 Bus 几何过滤、负坐标和 Debug 门禁。
- 配置文件只在读取端解码及规范化。[配置导入](../../src/app/remote_cell_config.js) 对当前用户配置执行冲突检查与持久化，保持 `abort/replace` 选项。失败时检查内存、已存配置和视图是否一致。通用 JSON 识别不得把不明配置自动写入设置。

### 3.3 启动清单与恢复通道

1. 同步修改 [Node](../../tools/launcher-options.mjs)、[Python](../../tools/serve.py) 和 [ELF](../../native/launcher/main.cpp) 的启动预检。启动参数是独立入口，在服务 `ready` 之前构建同一份不可变 IR，能确定的格式和目标错误提早报告。Windows 包沿用 Python 服务。保留终端、Tcl 和 VS Code 的就绪识别。
2. 在 [启动清单解码](../../src/persistence/startup_codec.js) 和 [启动控制器](../../src/app/startupController.js) 引入 v2 描述。先完成能力探测与最小权限交换，不等待普通工作轮询。启动读取授权只允许访问本次清单中的目标，不能提交命令或浏览目录。刷新沿用有效授权或明确重取。不要在公开 URL 查询串、日志、存档里放凭据。
3. 分别验证普通 URL、启动授权链接与 `pairUrl`。当前 [页面装配](../../src/app/main.js) 在初始化后才接通工作台，若依赖首次工作轮询获取启动数据会互相等待。先配置目标，依次应用配置、网表、确保已有设计、时序、模块和单个或多个焦点，最后通知页面就绪。新本地导入取代启动时清理旧任务。
4. 更新 [启动 E2E](../../tests/e2e/launcher-e2e.mjs)、[原生启动测试](../../tests/e2e/native_launcher_e2e.py) 的全文断言和 [生命周期测试](../../tests/e2e/startup-lifecycle-e2e.mjs) 的旧响应夹具。延迟合法和非法结果，验证启动与主动打开竞争。核对 Tcl、无桌面与 Windows 入口。

```bash
node --test tests/unit/timing-import.test.js tests/unit/layout-golden-import.test.js tests/unit/operator_config_import.test.js
node --test tests/unit/launcher-options.test.js tests/unit/startup-controller.test.js tests/unit/startup-input-lifecycle.test.js
node tests/e2e/golden_roundtrip_e2e.mjs
node tests/e2e/startup-lifecycle-e2e.mjs
npm run test:launcher
npm run test:launcher:universal
python3 -B tests/e2e/vscode_task_startup.py
```

## P4　AIG、混合批次与退役清理

同机与真实 SSH 沿用上面的两个双页入口，分别设置 `NGB_TEST_AIG_IR=1`。用独立进程运行各场景，不要同时设置多个场景变量。

### 4.1 图模型及 Level/CI

沿 [AIG 导入](../../src/domains/aig/aig_import.js) 分出结构声明、规范化结果、来源和名称映射。将 [Level 读取](../../src/domains/aig/aig_level_text.js) 与 [CI 读取](../../src/domains/aig/aig_ci_level_text.js) 产出的结构化行交给浏览器。浏览器决定配对、绑定与层级传播。映射 ID 还原为共享记录，保留极性、来源和指向原始字段的行列号。

### 4.2 图集合

逐一改造 [集合](../../src/app/aig_collection.js)、[控件绑定](../../src/app/aig_collection_bindings.js)、[集合存储](../../src/persistence/aig_collection_storage.js) 和 [单图兼容](../../src/persistence/domain_workspace_storage.js)。显式 `aig add` 与纯 AIG 的 `design add` 会绕开一般加载入口，须接入同一文件契约。非活动图也校验，检查集合容量时计入图和配套 Level，不能把无文本记录计为零。重载、切换、恢复和移除时核对身份。仅本地来源保留原文件下载，远端不提供原文旁路。

### 4.3 批次、回执和清理

1. 分类清单按输入序号保存，留出读取失败的成员。沿用 [批次规则](../guide/02-import-and-libraries.md) 和 AIG 模式优先级，先处理全批拒绝条件和配对，再执行应用队列。按调用者顺序生成回执，与实际读取或应用顺序无关。
2. 测试整批拒绝、逐项提交、配对提交、全组追加四种边界。记录 `seenKinds`、动作、目标侧、当前版本。重试前复核，切换工作区后拒绝旧恢复信息。禁止自动重放成功项。
3. 全量迁移后删除旧 `input-chunk` 读取、正文清单及相关远端源适配。保留本地流式读取。下面的检索结果逐条判断用途，负例、旧档测试或语义文本允许保留。

```bash
rg -n 'input-chunk|readChunk|picker-files|inputTransfer|__ngb_startup__|file\.text|sourceFiles' src tools native tests/unit tests/e2e
node --test tests/unit/aig_ci_level.test.js tests/unit/aig_ci_lifecycle.test.js tests/unit/aig_level_collection.test.js tests/unit/aig_source_fidelity.test.js tests/unit/aig_input_recovery.test.js
npm run test:aig
npm run test:aig-browser
node tests/e2e/aig-import-batch-e2e.mjs
node tests/e2e/aig_collection_manager_e2e.mjs
npm run test:mapping-compare
```

## P5　全平台复验与发布

### 5.1 Linux 与 SSH

现有入口如下。先重建 ELF，完成各阶段专项测试，再在无测试过滤的环境运行。下列脚本各自的宿主名称不同。选择器脚本只接受 npm 与 python，ELF 和 Windows 的选择器覆盖要在跨宿主测试中补足。

```bash
unset NGB_TEST_GROUPS NGB_PROTOCOL_ADAPTERS NGB_CHECK_ARCHIVE NGB_TEST_ATTACHMENT_IR NGB_TEST_AIG_IR NGB_TEST_NETLIST_IR
npm test
npm run test:architecture
npm run test:docs
npm run test:remote-protocol -- "$PWD/build/native/ngb" "$(command -v python3)"
NGB_ADAPTERS=node,python,elf npm run test:page-isolation
for adapter in npm elf python
do
  NGB_FULL_REPORT="$RUN_DIR/full-$adapter.json" npm run test:remote-full -- "$adapter"
done
node tests/e2e/server_file_picker_e2e.mjs npm
node tests/e2e/server_file_picker_e2e.mjs python
for adapter in node python elf
do
  NGB_BROWSE_ADAPTER="$adapter" node tests/e2e/server_file_browsing_e2e.mjs
done
npm run test:process-log
npm run test:debug-editing-browser
npm run test:mapped-cases
npm run benchmark
```

在有 SSH 和浏览器的**客户端**运行以下命令。先把 `NGB_REMOTE_ROOT` 设为服务器上本次隔离检出的绝对路径，确认两端代码版本一致、远端已有 `build/native/ngb`。现有 SSH 回归覆盖工作台操作，1.3 GiB 传输指标须另按 AC-13 实测。

```bash
export NGB_SSH_HOST=mfs-remote
export NGB_ADAPTERS=npm,elf,python
export NGB_REMOTE_ROOT="${NGB_REMOTE_ROOT:?Set the remote checkout path first}"
npm run test:remote-workbench
```

同一环境单独设 `NGB_TEST_DENSE_IR=1 NGB_ADAPTERS=node` 后运行 `npm run test:remote-liberty-ir`。该场景在远端生成高密度库和网表，记录结果帧字节、回执及 Search-first 查询，不使用用户数据。

在相同的合成库与 SSH 环境中，使用 `NGB_TEST_LIBERTY_ROUTES=1 NGB_ADAPTERS=node npm run test:remote-liberty-ir` 补测三个入口。`liberty load` 按默认等待，`files import` 主动将首次等待设为 1 秒，确认返回 `WAIT_TIMEOUT / executing` 后沿用同一请求号。Open from server 切换到合成库所在的浏览根目录。三次都核对完整帧、首尾 cell、选区和另一页的状态。

**VS Code Remote-SSH 手动复核**。在测试检出目录使用 `./ngb` 或 `bash ngb`，通过转发端口在本机浏览器打开对应配对页面。选择测试网表并记录初始库。浏览器开发者工具保留网络记录，只在受控夹具会话查看请求，敏感内容不得导出。以下示例在 `ngb>` 逐条执行，尖括号替换为实际值。

```text
liberty load <服务器上的测试库路径> --async
job status <返回的请求ID>
job wait <同一请求ID>
liberty status
```

再走 `files import` 和 Open from server。用小型同内容样本在本地选择器重复，核对文件 IR 和推断一致，观察本地操作未上传样本。手动检查不能替代对解码后全部传输和调用计数的自动核对。

**自动复验方法**　在独立的 VS Code 桌面测试窗口启用 Remote-SSH，确认 `vscode.env.remoteName` 为 `ssh-remote`，通过 `workspace.fs` 核对远端测试标记。调用 `vscode.env.asExternalUri` 转发服务端口，记录返回地址和本机监听进程。用禁用额外转发的 SSH 伪终端驱动远端 `ngb>`，让本机 Chrome 仅通过 IDE 返回的地址访问工作台。用同一上下文的两页执行上述流程，核对请求 ID、解码后的帧、选区和对页状态。结束时再读远端标记，确认关闭测试窗口后端口释放。记录中排除配对链接、令牌和文件正文。

**启动时序回归**　启动时指定 `--focus` 并成功聚焦应收到一次 `ngb-startup-ready`。本地文件取代未完成的启动时，不发送旧任务的就绪事件。首次工作轮询须等新文档可用，预置命令应面向该文档。取消通道在等待期间仍可用。

### 5.2 补齐证据并运行正式门禁

- 改造 [发布调度](../../tools/release_acceptance.mjs)、[策略](../../tools/release_policy.mjs)、[证据校验](../../tools/release_evidence.mjs)、[诊断收集](../../tools/release_diagnostics.mjs) 和 [诊断计数](../../tools/release_diagnostic_policy.mjs)。自动报告记录按宿主和类型分组的实际运行数、缺失项、失败及传输计数。增加移除必需字段、错宿主、错提交和伪造总数的负例。
- 在 glibc 2.17 构建环境按 [Linux 兼容说明](../LINUX_SINGLE_FILE_LAUNCHER.md) 运行 `bash tools/build_linux_compat.sh --build-dir dc_runs/linux_compat/build --jobs 2`。验证无系统 Node、无额外动态引擎依赖。源码包另跑 `python3 -B tests/e2e/launcher_source_archive.py`。
- 在干净的 Linux 候选提交运行 `npm run test:release`。记录本次输出的准确报告路径，在独立验证环境执行 `node tools/release_acceptance.mjs verify ./report.json`。按[标准发布验收](../release_acceptance.md)检查提交和版本。任何候选代码变化都要重新跑正式门禁。

### 5.3 Windows 与回退演练

按 [Windows 离线包](../release_acceptance.md) 配好 `NGB_FILE_IR_DIRECTORY`，Windows 开发验证可用 `npm run release:windows -- -PackageSuffix local`。正式验证在同一候选提交、已复制可信报告并设置测试机工具路径后运行。`NGB_WINDOWS_ZIP` 与 `NGB_WINDOWS_EXE` 分别指向本次生成的包和解压的可执行文件，`NGB_TCLSH` 指向可用 Tcl 解释器。每步核对退出码，失败时停止。

```powershell
$env:NGB_RELEASE_COMMIT = git rev-parse HEAD
node tools/release_acceptance.mjs verify .\report.json
npm run release:windows -- -AcceptanceReport .\report.json
node tests/e2e/windows_remote_workbench.mjs "$env:NGB_WINDOWS_ZIP"
$env:NGB_ADAPTERS = "windows"
npm run test:page-isolation
Remove-Item Env:NGB_ADAPTERS
npm run test:remote-full -- windows
```

核对 `RELEASE-COMMIT`、ELK 与新增运行时许可。断网并移除被测进程对系统 Node 和 Python 的依赖。故意使用不兼容页面和不可用的解析子程序，验证服务器导入明确失败且本地可用。按[总计划](server_file_ir_import_2026_12.md)演练回退，记录停用、重启和恢复后各一次导入的实际结果。不得对在用环境执行故障注入。

## 工作包执行记录模板

每次运行在 `$RUN_DIR` 或对应平台隔离目录写一份记录。保存小型脱敏摘要和报告相对路径，大文件、密钥、原文、原始抓包及日志不入库。发现失败先记录，再在新的运行目录复验，保留两份证据间的关联。

| 项目 | 需填写的内容 |
|---|---|
| 本次范围 | 时间、执行者、阶段与工作包、对应 AC、基线和候选提交、是否有未提交差异 |
| 环境 | 宿主与引擎版本、平台、浏览器、二进制摘要、部署形式、网络条件 |
| 操作 | 输入别名、长度与摘要、目标页和侧别、执行顺序、命令和退出码、故障注入点 |
| 观察 | 解析端调用次数、正文出现次数、IR 字节、提交次数、终态、前后文档版本、资源与日志统计 |
| 判定 | 预期、实际、通过或失败、缺失项、证据位置、遗留风险 |
| 后续 | 根因、修复提交、复验记录、受影响的前序项、是否允许进入下一阶段 |
